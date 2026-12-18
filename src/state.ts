/**
 * What the connector remembers between polls.
 *
 * Two records carry the whole job: `snapshot` maps a page uid to the hash of
 * the content Gety already holds, and `known` lists the pages the index is
 * supposed to contain so a page can be told apart from one that was never
 * fetched. Everything else is a cursor for the walk.
 *
 * A walk may not fit in one poll — `:limit` caps a response — so the state also
 * records where the walk is (`phase`) and what it has seen so far (`seen`).
 * Deletions are only settled once a walk has been through the whole graph, or a
 * read that was capped would look like "everything else was deleted".
 */

import type { SyncInputs } from './config.ts';
import type { AttachmentKind } from './attachments/refs.ts';
import type { RoamCapabilities } from './roam/types.ts';
import type { BacklinkRef } from './sync/backlinks.ts';

export const DOC_TYPE = 'roam:page';

export const ATTACHMENT_DOC_TYPE = 'roam:attachment';

/** `uids` and `uid_prune` only run when a page read was capped. */
export type SyncPhase = 'pages' | 'uids' | 'uid_prune';

/** One attachment Gety holds, and how the last attempt went. */
export type AttachmentRecord = {
	pageUid: string;
	url: string;
	docId: string;
	/**
	 * The source's validator (etag / last-modified / length) at extraction time.
	 * Compared as an opaque string; `''` means the download failed before there
	 * was one.
	 */
	fingerprint: string;
	/**
	 * Transient failures seen in a row. Each one backs off further, so a file
	 * behind a flaky CDN is not retried every poll forever.
	 */
	failures?: number;
	/**
	 * Earliest time a retryable failure may be tried again. Six hours by default,
	 * or whatever the provider asked for when it rate-limited us.
	 */
	retryAfter?: number;
	/** Last failure reason, for the poll log. */
	error?: string;
	/** True once a document has been written for this attachment. */
	emitted?: boolean;
	/** Waits for an OCR key instead of a cooldown: no key, no point retrying. */
	deferred?: boolean;
	/**
	 * Unreadable for good: gone, an HTML page where a file should be, or no text
	 * in it. Retrying would spend a download and an OCR call on every poll.
	 */
	permanent?: boolean;
	/** Latest known attachment kind (persisted so cleanup never guesses). */
	kind?: AttachmentKind;
	/**
	 * Set when an image was byte-sniffed as an image while `ocr_mode` excludes
	 * images. Keeps the record as a cheap skip marker under `pdf`/`off` so the
	 * same suffix-less image is not downloaded again every poll.
	 */
	blockedByOcrMode?: boolean;
	/** Document shape this record was written with; see `LINK_VERSION`. */
	linkVersion?: number;
	/**
	 * The copy of the file still waiting in staging, under the name the engine
	 * was asked about. Present only while the engine has not indexed it yet, so
	 * a retry can ask again without downloading the bytes a second time.
	 */
	stagedName?: string;
	/** Size of that copy, so a reused file still reports the document size. */
	stagedSize?: number;
};

export type RoamState = {
	phase: SyncPhase;
	/** Page uid -> content hash of the document Gety holds for it. */
	snapshot: Record<string, string>;
	/** Page uids the index is meant to contain. */
	known: string[];
	attachments: Record<string, AttachmentRecord>;
	/** Ids of attachment documents that were actually written. */
	attachment_docs: string[];
	/** True once a walk has covered the whole graph at least once. */
	snapshot_authoritative: boolean;
	/** Page uids this walk has seen; cleared when it finishes. */
	seen: string[];
	/** Newest `create/time` seen, for the cheap new-page probe. */
	created_watermark: number | null;
	/**
	 * Newest `edit/time` seen. Creation alone misses the common case: a page
	 * made months ago that the user appended to this morning.
	 */
	edited_watermark: number | null;
	/**
	 * Page uid -> title, learned as pages are read. A short poll only sees the
	 * pages it reads, so a link to an old page resolves from here instead of
	 * vanishing from `linked_pages`.
	 */
	titles: Record<string, string>;
	/** Poll counter, used to decide when a full rescan is due. */
	polls: number;
	/** `polls` at the end of the last complete walk. */
	last_full_scan_poll: number;
	/**
	 * Learned query capabilities. The same object is handed to the API client,
	 * which mutates it in place, so a rewrite that cloned it would lose this.
	 */
	capabilities: RoamCapabilities;
	namespace: string;
	page_mode: 'full' | 'new_pages' | null;
	/**
	 * Who links to whom, kept between polls. A short poll reads only the pages
	 * that changed, so a backlink section built from that walk alone would drop
	 * every reference coming from pages it did not read.
	 */
	page_refs: Record<string, string[]>;
	backlinks: Record<string, BacklinkRef[]>;
	/**
	 * Pages that gained or lost an inbound reference in a poll that did not read
	 * them. Their stored document still shows the old list, so the next poll
	 * reads them by uid and rewrites whatever changed.
	 */
	refresh_uids: string[];
};

export type ResolvedState = {
	state: RoamState;
	/** A short poll is enough: the last walk was complete and still fresh. */
	probeNewPages: boolean;
};

/** Recompute `attachment_docs` from the emitted attachment records. */
export function refreshAttachmentDocs(state: RoamState): void {
	state.attachment_docs = Object.values(state.attachments)
		.filter((record) => record.emitted === true)
		.map((record) => record.docId)
		.sort();
}

export function createInitialState(): RoamState {
	return {
		phase: 'pages',
		snapshot: {},
		known: [],
		attachments: {},
		attachment_docs: [],
		snapshot_authoritative: false,
		seen: [],
		created_watermark: null,
		edited_watermark: null,
		titles: {},
		polls: 0,
		last_full_scan_poll: 0,
		capabilities: {},
		namespace: '',
		page_mode: null,
		page_refs: {},
		backlinks: {},
		refresh_uids: [],
	};
}

/**
 * Bring a stored state forward.
 *
 * A namespace or sync-mode change alters which pages belong in the index, so
 * the snapshot cannot be trusted and the walk restarts from scratch. The
 * attachment records are kept: they belong to pages that still exist, and a
 * config change should not silently drop an extracted PDF from the index.
 */
export function resolveState(
	lastState: unknown,
	inputs: SyncInputs,
): ResolvedState {
	const previous = asState(lastState);
	const invalidated = previous == null ||
		(previous.page_mode ?? null) !== inputs.page_mode ||
		(previous.namespace ?? '') !== inputs.namespace;

	const state = previous == null ? createInitialState() : invalidated
		? {
			...createInitialState(),
			// Kept across an invalidation: still true of the source.
			known: previous.known ?? [],
			attachments: previous.attachments ?? {},
			attachment_docs: previous.attachment_docs ?? [],
			titles: previous.titles ?? {},
			capabilities: previous.capabilities ?? {},
			// Page uids mean nothing under another namespace, so the edges go.
			page_refs: {},
			backlinks: {},
			refresh_uids: [],
		}
		: {
			...createInitialState(),
			...previous,
			snapshot: previous.snapshot ?? {},
			known: previous.known ?? [],
			attachments: previous.attachments ?? {},
			attachment_docs: previous.attachment_docs ?? [],
			seen: previous.seen ?? [],
			titles: previous.titles ?? {},
			capabilities: previous.capabilities ?? {},
			...backlinkState(previous),
			refresh_uids: previous.refresh_uids ?? [],
		};

	state.namespace = inputs.namespace;
	state.page_mode = inputs.page_mode;
	state.polls = Math.max(1, Math.floor((previous?.polls ?? 0) + 1));

	const midCycle = state.phase !== 'pages';
	const rescanInterval = Math.max(1, inputs.rescan_interval_polls);
	const dueForFullScan = invalidated ||
		state.last_full_scan_poll === 0 ||
		state.polls - state.last_full_scan_poll >= rescanInterval;

	return {
		state,
		probeNewPages: !midCycle &&
			inputs.page_mode === 'new_pages' &&
			state.created_watermark != null &&
			!dueForFullScan,
	};
}

/**
 * Edges from a stored state.
 *
 * Older states predate the index, so both maps have to default to empty rather
 * than to `undefined` — `applyPage` writes into them on the very next poll.
 */
function backlinkState(
	previous: RoamState,
): { page_refs: Record<string, string[]>; backlinks: RoamState['backlinks'] } {
	return {
		page_refs: previous.page_refs ?? {},
		backlinks: previous.backlinks ?? {},
	};
}

function asState(value: unknown): RoamState | null {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return null;
	}
	return value as RoamState;
}

/** Union, keeping the order of first appearance. */
export function mergeUids(
	known: readonly string[],
	fresh: readonly string[],
): string[] {
	const merged = new Set(known);
	for (const uid of fresh) {
		merged.add(uid);
	}
	return [...merged];
}

/** Keep only the entries the walk still saw; anything else is stale. */
export function pruneSnapshot(
	snapshot: Record<string, string>,
	seen: readonly string[],
): Record<string, string> {
	const pruned: Record<string, string> = {};
	for (const uid of seen) {
		pruned[uid] = snapshot[uid] ?? '';
	}
	return pruned;
}

export function mergeSnapshots(
	current: Record<string, string>,
	fresh: Record<string, string>,
): Record<string, string> {
	return { ...current, ...fresh };
}

export function maxNullable(
	candidate: number | null,
	current: number | null,
): number | null {
	if (candidate == null) {
		return current;
	}
	if (current == null) {
		return candidate;
	}
	return Math.max(candidate, current);
}
