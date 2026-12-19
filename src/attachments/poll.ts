/**
 * The attachment phase of a poll: probe, plan, extract, yield, clean up.
 *
 * Extraction is the expensive half of a sync — a download, sometimes an OCR call
 * — so the phase is budgeted (`attachment_poll_cap`) and run with a small
 * concurrency pool.
 *
 * State is checkpointed every few chunks rather than once at the end. A record
 * written but not yielded is a record the next poll does not know about, and
 * the file it describes gets downloaded and OCR'd again; the checkpoint limits
 * that rework to one checkpoint window. It is not once per chunk because the
 * record map grows with the graph: repeating several megabytes of state after
 * every dozen files would cost more than the rework it protects against.
 */

import type { PollResult } from '@gety-ai/connector-sdk';
import { del, upsert } from '@gety-ai/connector-sdk';
import type { SyncInputs } from '../config.ts';
import type { OpenTarget } from '../roam/links.ts';
import { buildAttachmentDoc } from '../docs.ts';
import type { RoamClient } from '../roam/types.ts';
import { refreshAttachmentDocs, type RoamState } from '../state.ts';
import type { CleanupDatabase } from '../native/db.ts';
import {
	createNativeEngine,
	expandHome,
	type NativeEngine,
	sweepExistingStaging,
} from '../native/engine.ts';
import {
	type EngineSettings,
	extractAttachment,
	type ExtractResult,
	extractStagedAttachment,
} from './extract.ts';
import { reconcileAttachments } from './cleanup.ts';
import { downloadAttachment, isAbortError, probeAttachment } from './fetch.ts';
import { LINK_VERSION, planAttachments } from './plan.ts';
import {
	attachmentDocId,
	type AttachmentKind,
	attachmentName,
	type AttachmentRef,
	classifyAttachment,
} from './refs.ts';

/** Six hours: long enough that a broken file cannot dominate a day of polls. */
const FAILURE_COOLDOWN_MS = 6 * 60 * 60 * 1000;

/**
 * First wait after a transient failure, doubling on each repeat.
 *
 * Six hours from the very first failure is too blunt: a single reset while a
 * burst of downloads is in flight parks the file for the rest of the working
 * day. Fifteen minutes clears a blip, and the ladder still ends at six hours so
 * a genuinely dead URL does not hammer anything.
 */
const FIRST_RETRY_MS = 15 * 60 * 1000;

export function cooldownFor(
	failures: number,
	minimumMs = 0,
): { retryAfterMs: number; failures: number } {
	const attempts = failures + 1;
	const stepped = Math.min(
		FAILURE_COOLDOWN_MS,
		FIRST_RETRY_MS * 2 ** (attempts - 1),
	);
	return {
		// A caller that names its own wait ("not indexed yet") knows better than
		// the ladder: the file is fine, the engine just has not caught up.
		retryAfterMs: minimumMs > 0 ? minimumMs : stepped,
		failures: attempts,
	};
}

/** Probes are cheap but not free; eight at a time saturates a walk nicely. */
const PROBE_CONCURRENCY = 8;

export type AttachmentContext = {
	graph: string;
	signal: AbortSignal;
	/** Host-resolved home and connector data directories (fallback: env). */
	homeDir?: string;
	dataDir?: string;
	pageTitles: ReadonlyMap<string, string>;
	/** Last edit time of each page, so attachments inherit a real timestamp. */
	pageUpdatedAt: ReadonlyMap<string, number | null>;
	openTarget: OpenTarget;
	/**
	 * Pages whose document this poll rewrote.
	 *
	 * A file can only have changed if the page embedding it changed: Roam gives
	 * every upload a fresh URL, so an untouched page cannot point at different
	 * bytes. Probing is restricted to those pages instead of the whole graph —
	 * thousands of HEAD requests per poll to learn that nothing moved.
	 *
	 * Undefined means "no evidence either way", and every known file is probed.
	 */
	changedPages?: ReadonlySet<string>;
	/** Injected in tests; otherwise built from config on first use. */
	native?: NativeEngine;
	/** Roam client for resolving legacy suffix-less attachment kinds. */
	client?: RoamClient;
	/** Injected in tests; production uses the read-only Gety database. */
	cleanupDatabase?: CleanupDatabase;
	/** Injected in tests; production runs the poll-entry staging sweep via CLI. */
	stagingSweep?: { gety: (args: string[]) => Promise<unknown> };
};

/**
 * What the extraction step is allowed to do this poll.
 *
 * `ocr_mode` is the only switch: the engine needs no credential and no model
 * name, so there is nothing else that can be misconfigured.
 */
export function engineSettingsFrom(
	inputs: SyncInputs,
	native?: NativeEngine,
): EngineSettings {
	return {
		enabled: inputs.ocr_mode !== 'off',
		images: inputs.ocr_mode === 'images',
		native,
	};
}

function nativeEngineFor(
	inputs: SyncInputs,
	context: AttachmentContext,
	reserved: ReadonlySet<string>,
): NativeEngine | undefined {
	if (inputs.ocr_mode === 'off') {
		return undefined;
	}
	const stagingDir = requireWritableStaging(
		inputs.staging_path,
		context.homeDir,
	);
	return createNativeEngine({
		stagingDir,
		waitMs: inputs.native_wait_seconds * 1000,
		signal: context.signal,
		homeDir: context.homeDir,
		dataDir: context.dataDir,
		reserved,
	});
}

/** Copies the poll is still waiting for; the sweep must leave them alone. */
function reservedStagedNames(state: RoamState): ReadonlySet<string> {
	const names = new Set<string>();
	for (const record of Object.values(state.attachments)) {
		if (record.stagedName != null) names.add(record.stagedName);
	}
	return names;
}

/**
 * A staging directory the engine cannot write to is not a per-file failure.
 *
 * Without this check every attachment lands in a six-hour cooldown with the
 * same message, and the real cause ("the default path is not writable") never
 * reaches the person who can fix it.
 */
export function requireWritableStaging(
	path: string,
	home = Deno.env.get('HOME') ?? '',
): string {
	// Expand before touching the disk. Gety runs the connector from a working
	// directory it cannot write to, so a literal "~/…" reaches mkdir as a
	// relative path named "~" and fails with a read-only file system.
	const dir = expandHome(path, home);
	try {
		Deno.mkdirSync(dir, { recursive: true });
	} catch (error) {
		throw new Error(
			`The local OCR engine cannot use the staging directory "${dir}" ` +
				`(${(error as Error).message}). Set "staging_path" to a writable ` +
				'directory such as "~/gety-roam-staging".',
		);
	}
	return dir;
}

/**
 * Refs for records that still owe a document.
 *
 * A short poll reads a handful of pages, so it would never see the file that
 * went pending two minutes ago on some page nobody touched. Its record is
 * enough to try again: the bytes and the validator are already known.
 */
export function dueRetryRefs(state: RoamState): AttachmentRef[] {
	const refs: AttachmentRef[] = [];
	for (const record of Object.values(state.attachments)) {
		if (record.emitted === true || record.permanent === true) continue;
		refs.push({
			pageUid: record.pageUid,
			url: record.url,
			name: attachmentName(record.url),
			kind: record.kind ?? classifyAttachment(record.url),
		});
	}
	return refs;
}

function canRunStagingCli(): boolean {
	try {
		return Deno.permissions.querySync({ name: 'run' }).state === 'granted';
	} catch {
		// Runtimes without permission introspection still get the host CLI path.
		return true;
	}
}

/**
 * Lightweight cleanup for a staging directory left behind by an interrupted
 * poll. Runs even when there is nothing to extract (attachments off/off mode or
 * a batch of zero), but never creates a directory or registers a folder source.
 */
async function sweepStagingAtEntry(
	state: RoamState,
	inputs: SyncInputs,
	context: AttachmentContext,
): Promise<void> {
	const injected = context.stagingSweep;
	if (injected == null && !canRunStagingCli()) return;
	try {
		await sweepExistingStaging({
			stagingDir: inputs.staging_path,
			homeDir: context.homeDir,
			waitMs: inputs.native_wait_seconds * 1000,
			reserved: reservedStagedNames(state),
			gety: injected?.gety,
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.warn(
			`roam: staging cleanup skipped: ${message.slice(0, 200)}`,
		);
	}
}

export async function* pollAttachments(
	state: RoamState,
	inputs: SyncInputs,
	attachmentRefs: readonly AttachmentRef[],
	context: AttachmentContext,
	/** True when this poll read every page, so absences prove deletions. */
	authoritative: boolean,
): AsyncGenerator<PollResult, void, unknown> {
	if (context.signal.aborted) return;
	// Strategy convergence happens before anything else: narrowing ocr_mode or
	// turning attachments off retires the documents that are no longer in scope
	// via the official delete event, in resumable chunks.
	yield* reconcileAttachments(state, inputs, context.client, {
		graph: context.graph,
		homeDir: context.homeDir,
		dataDir: context.dataDir,
		database: context.cleanupDatabase,
	});
	if (context.signal.aborted) return;
	// Stale copies from an interrupted poll must also be cleaned when this poll
	// has no extraction work at all (attachments disabled, off mode, or batch 0).
	await sweepStagingAtEntry(state, inputs, context);
	if (context.signal.aborted || !inputs.extract_attachments) {
		return;
	}

	const settings = engineSettingsFrom(
		inputs,
		context.native ??
			nativeEngineFor(inputs, context, reservedStagedNames(state)),
	);
	const rawRefs = authoritative
		? attachmentRefs
		: [...attachmentRefs, ...dueRetryRefs(state)];
	// A persisted record.kind is authoritative: a suffix-less image the bytes
	// already identified must stay `image` even though its Markdown link looks
	// like `file`.
	const refs = rawRefs.map((ref) => {
		const record = state.attachments[attachmentDocId(ref.pageUid, ref.url)];
		return record?.kind != null && record.kind !== ref.kind
			? { ...ref, kind: record.kind }
			: ref;
	});

	// Only a file that already has a record is worth probing: a new one is
	// downloaded anyway, so a probe would be an extra request. A record whose
	// page did not change is equally unpromising: the bytes behind an unchanged
	// link are unchanged, so the answer would be "same fingerprint" every time.
	const knownUrls = new Set(
		Object.values(state.attachments).map((record) => record.url),
	);
	const pagesByUrl = new Map<string, Set<string>>();
	for (const ref of refs) {
		const pages = pagesByUrl.get(ref.url) ?? new Set<string>();
		pages.add(ref.pageUid);
		pagesByUrl.set(ref.url, pages);
	}
	// Images are out of scope for both `off` and `pdf` modes: never probe them,
	// so skipping image OCR costs zero network requests.
	const imageUrls = new Set(
		settings.images
			? []
			: refs.filter((ref) => ref.kind === 'image').map((ref) => ref.url),
	);
	const changed = context.changedPages;
	const toProbe = [...new Set(refs.map((ref) => ref.url))]
		.filter((url) => !imageUrls.has(url))
		.filter((url) => knownUrls.has(url))
		.filter((url) => {
			if (changed == null) return true;
			for (const page of pagesByUrl.get(url) ?? []) {
				if (changed.has(page)) return true;
			}
			return false;
		});

	const validators = new Map<string, string | null>();
	await runLimited(toProbe, PROBE_CONCURRENCY, async (url) => {
		if (context.signal.aborted) return;
		const validator = await probeAttachment(url, context.signal);
		if (!context.signal.aborted) validators.set(url, validator);
	});
	if (context.signal.aborted) return;

	const plan = planAttachments(refs, state, {
		enabled: true,
		validators,
		now: Date.now(),
		ocrEnabled: settings.enabled,
		ocrImages: settings.images,
		authoritative,
	});

	// Images are out of scope when `ocr_mode` is `off` or `pdf`. They must not
	// consume the download budget or be re-downloaded every poll; only non-image
	// files (PDF/Office/...) remain actionable in `pdf` mode.
	const deferrable = settings.images
		? new Set<AttachmentRef>()
		: new Set(plan.pending.filter((ref) => ref.kind === 'image'));
	const actionable = plan.pending.filter((ref) => !deferrable.has(ref));

	const budget = Math.max(1, inputs.attachment_poll_cap);
	const batch = actionable.slice(0, budget);
	const remaining = actionable.length - batch.length;
	// Every file becomes one staged copy while it waits for the engine, so its own
	// ceiling applies on top of the download concurrency.
	const concurrency = Math.min(
		Math.max(1, inputs.attachment_concurrency),
		inputs.max_staging_files,
	);
	const maxBytes = inputs.max_file_size_mb * 1024 * 1024;

	let extracted = 0;
	/** The engine said no, or the file itself is unreadable. */
	let failed = 0;
	/** Still queued: no engine yet, or the engine has not reached the file. */
	let pending = 0;
	let deferred = 0;

	for (let start = 0; start < batch.length; start += concurrency) {
		if (context.signal.aborted) return;
		const chunk = batch.slice(start, start + concurrency);
		let results: OneResult[];
		try {
			results = await Promise.all(
				chunk.map((ref) => extractOne(ref, state, settings, context, maxBytes)),
			);
		} catch (error) {
			if (context.signal.aborted || isAbortError(error)) return;
			throw error;
		}
		if (
			context.signal.aborted ||
			results.some((result) =>
				(result as { aborted?: boolean }).aborted === true
			)
		) {
			return;
		}

		const upserts: ReturnType<typeof upsert>[] = [];
		for (const result of results) {
			if (result.ok) {
				extracted += 1;
				upserts.push(upsert(result.doc));
			} else if (result.deferred) {
				deferred += 1;
			} else if (result.pending === true) {
				pending += 1;
			} else {
				failed += 1;
			}
		}

		// One frame per chunk: the documents and the state that records them
		// travel together, so an interrupted poll cannot resend a file whose
		// document the host already stored — and a small batch gets the same
		// protection as a large one.
		refreshAttachmentDocs(state);
		yield { updates: upserts, state: structuredClone(state) };
	}

	// A burst of documents no longer floods one frame: the chunk loop above
	// already handed them over in pieces, each with the state that records it.
	const removedIds = inputs.enable_deletes ? plan.removedIds : [];
	const removed = removedIds.map((id) => del(id));
	for (const id of removedIds) {
		delete state.attachments[id];
	}
	refreshAttachmentDocs(state);
	if (removed.length > 0) {
		yield { updates: removed };
	}

	if (extracted + failed + deferred + removed.length > 0) {
		console.warn(
			`roam: attachments extracted=${extracted} failed=${failed} ` +
				`deferred=${deferred} remaining=${remaining} ` +
				`unchanged=${plan.unchanged.length} removed=${removed.length}`,
		);
	}
}

type OneResult =
	| {
		ok: true;
		method: 'engine';
		doc: ReturnType<typeof buildAttachmentDoc>;
	}
	| {
		ok: false;
		deferred: boolean;
		/** Still queued rather than answered: no engine, not indexed yet. */
		pending?: boolean;
		/** Cancelled by the host; state must stay untouched. */
		aborted?: boolean;
	};

/** The wait this failure earns, given how many came before it. */
function backoff(
	previous: { failures?: number } | undefined,
	minimumMs?: number,
): { retryAfterMs: number; failures: number } {
	return cooldownFor(previous?.failures ?? 0, minimumMs ?? 0);
}

/** Downloads and extracts one file, recording the outcome in `state`. */
async function extractOne(
	ref: AttachmentRef,
	state: RoamState,
	settings: EngineSettings,
	context: AttachmentContext,
	maxBytes: number,
): Promise<OneResult> {
	if (context.signal.aborted) {
		return { ok: false, deferred: false, aborted: true };
	}
	const docId = attachmentDocId(ref.pageUid, ref.url);
	const hadRecord = Object.prototype.hasOwnProperty.call(
		state.attachments,
		docId,
	);
	const previousRecord = state.attachments[docId];
	const aborted = (): OneResult => {
		if (hadRecord) state.attachments[docId] = previousRecord;
		else delete state.attachments[docId];
		return { ok: false, deferred: false, aborted: true };
	};
	try {
		const result = await extractOneInner(
			ref,
			state,
			settings,
			context,
			maxBytes,
		);
		return context.signal.aborted ? aborted() : result;
	} catch (error) {
		if (context.signal.aborted || isAbortError(error)) return aborted();
		throw error;
	}
}

/** The un-cancelled body of {@link extractOne}; outer wrapper guards state. */
async function extractOneInner(
	ref: AttachmentRef,
	state: RoamState,
	settings: EngineSettings,
	context: AttachmentContext,
	maxBytes: number,
): Promise<OneResult> {
	const docId = attachmentDocId(ref.pageUid, ref.url);
	const previous = state.attachments[docId];
	const stagedName = previous?.stagedName ?? '';
	let size = previous?.stagedSize ?? 0;

	// A file the engine has not reached yet is still on disk under its content
	// hash: asking about it again costs a row read, not a download. Null back
	// means the copy is gone, so the file is fetched again below.
	let result: ExtractResult | null = stagedName === ''
		? null
		: await extractStagedAttachment(ref, stagedName, settings, context.signal);

	let fingerprint = previous?.fingerprint ?? '';
	if (result == null) {
		const fetched = await downloadAttachment(
			ref.url,
			context.signal,
			maxBytes,
		);

		if ('permanent' in fetched) {
			state.attachments[docId] = {
				pageUid: ref.pageUid,
				url: ref.url,
				docId,
				fingerprint: '',
				kind: previous?.kind ?? ref.kind,
				...backoff(previous),
				retryAfter: fetched.permanent
					? undefined
					: Date.now() + backoff(previous).retryAfterMs,
				permanent: fetched.permanent === true ? true : undefined,
				error: fetched.reason,
			};
			return { ok: false, deferred: false };
		}

		fingerprint = fetched.fingerprint;
		size = fetched.bytes.length;
		result = await extractAttachment(ref, fetched, settings, context.signal);
	}

	if (!result.ok) {
		const kind = result.kind ?? previous?.kind ?? ref.kind;
		if (result.deferred) {
			state.attachments[docId] = {
				pageUid: ref.pageUid,
				url: ref.url,
				docId,
				fingerprint,
				kind,
				deferred: true,
				...(result.blockedByOcrMode === true ? { blockedByOcrMode: true } : {}),
			};
			return { ok: false, deferred: true };
		}

		state.attachments[docId] = {
			pageUid: ref.pageUid,
			url: ref.url,
			docId,
			fingerprint,
			kind,
			...(result.permanent ? {} : backoff(previous, result.retryAfterMs)),
			retryAfter: result.permanent
				? undefined
				: Date.now() + backoff(previous, result.retryAfterMs).retryAfterMs,
			permanent: result.permanent === true ? true : undefined,
			error: result.reason,
			// Still queued: keep the name of the copy that is waiting, so the
			// next attempt asks the engine again instead of starting the file
			// from a fresh download.
			...(result.stagedName == null ? {} : {
				stagedName: result.stagedName,
				stagedSize: size,
			}),
		};
		return {
			ok: false,
			deferred: false,
			pending: result.permanent !== true,
		};
	}

	const kind: AttachmentKind = result.kind ?? ref.kind;
	state.attachments[docId] = {
		pageUid: ref.pageUid,
		url: ref.url,
		docId,
		fingerprint,
		kind,
		emitted: true,
		linkVersion: LINK_VERSION,
	};

	return {
		ok: true,
		method: result.method,
		doc: buildAttachmentDoc({
			ref: { ...ref, kind },
			text: result.text,
			method: result.method,
			pageTitle: context.pageTitles.get(ref.pageUid) ?? '',
			graph: context.graph,
			fileSize: size,
			updatedAtMs: context.pageUpdatedAt.get(ref.pageUid) ?? null,
			openTarget: context.openTarget,
		}),
	};
}

/** A cursor shared by `limit` workers: no queue, no per-task promises. */
async function runLimited<T>(
	items: readonly T[],
	limit: number,
	worker: (item: T) => Promise<void>,
): Promise<void> {
	let cursor = 0;
	const runners = Array.from(
		{ length: Math.min(limit, items.length) },
		async () => {
			while (true) {
				const index = cursor;
				cursor += 1;
				if (index >= items.length) {
					return;
				}
				await worker(items[index]);
			}
		},
	);
	await Promise.all(runners);
}
