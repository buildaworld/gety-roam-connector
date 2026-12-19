/**
 * Turning a downloaded file into text.
 *
 * There is exactly one reader: the engine that ships inside Gety. PDFs, scans,
 * spreadsheets, Word files, a screenshot pasted into a block — the engine
 * already opens all of them, and it is the same pass a Dropbox file gets. A
 * separate JavaScript parser per format would be a second implementation to keep
 * correct, shipped to every start, doing work the host does better.
 *
 * The only judgement left here is what the engine's answer means for the
 * planner: finished, permanently unreadable, or not indexed yet.
 */

import { judgeText } from '../extract/text.ts';
import { SchemaDriftError } from '../native/db.ts';
import type { NativeEngine, NativeExtraction } from '../native/engine.ts';
import { stagingNameFor } from '../native/engine.ts';
import { abortReason, type Downloaded } from './fetch.ts';
import { type AttachmentKind, extensionKind } from './refs.ts';
import type { AttachmentRef } from './refs.ts';
import {
	extensionOfName,
	stagedType,
	withStagingExtension,
} from './staging-name.ts';

export type EngineSettings = {
	/** False when `ocr_mode` is `off`: files stay metadata-only. */
	enabled: boolean;
	/** Whether images are in scope; false means documents only. */
	images: boolean;
	/** The engine, or undefined when it could not be built. */
	native?: NativeEngine;
};

/**
 * How little text is still worth a document for an attachment.
 *
 * Below the reader's default floor of 50, because the files people staple into
 * notes are labels, receipts and one-line notices, not pages. A screenshot
 * holding a single "NOTICE - do not remove" is a real answer; noise like "1" or
 * a date fragment still falls under the floor.
 */
export const ATTACHMENT_MIN_CHARS = 24;

/** A file the engine has not indexed yet; retried, not written off. */
const ENGINE_RETRY_MS = 2 * 60 * 1000;

/** A refusal: the shape every non-document answer has. */
type Rejected = {
	ok: false;
	reason: string;
	permanent: boolean;
	needsOcr: boolean;
	deferred?: boolean;
	retryAfterMs?: number;
	stagedName?: string;
	/** The kind resolved from the bytes/extensions, when it was learned. */
	kind?: AttachmentKind;
	/** True when an image was blocked only because `ocr_mode` excludes images. */
	blockedByOcrMode?: boolean;
};

export type ExtractResult =
	| { ok: true; text: string; method: 'engine'; kind?: AttachmentKind }
	| {
		ok: false;
		reason: string;
		/** Retrying cannot help. */
		permanent: boolean;
		/** The engine is what this file needs, if it is available. */
		needsOcr: boolean;
		/** No engine yet: the file waits instead of burning a cooldown. */
		deferred?: boolean;
		/** The engine asked for this long before the next attempt. */
		retryAfterMs?: number;
		/** The copy waiting in staging, so a retry needs no download. */
		stagedName?: string;
		kind?: AttachmentKind;
		blockedByOcrMode?: boolean;
	};

/**
 * Read one downloaded file, staging it under an extension a reader claims.
 *
 * The extension is not cosmetic: the folder indexer the engine reads through
 * decides a file's type from its name, and a file it cannot type never gets a
 * row — the poll would wait for an answer that cannot arrive. Roam's own upload
 * links carry no extension, so it is recovered from the content type or the
 * bytes; see `staging-name.ts`.
 */
export async function extractAttachment(
	ref: AttachmentRef,
	downloaded: Downloaded,
	settings: EngineSettings,
	signal: AbortSignal,
): Promise<ExtractResult> {
	const type = stagedType(
		ref.name,
		downloaded.mimeType,
		downloaded.bytes,
		ref.kind,
	);
	const kind = extensionKind(type.extension) ?? ref.kind;
	// A suffix-less link (`[doc](url-without-extension)`) reaches this point as
	// `file`; the bytes have just revealed it is an image. Under `pdf`/`off` the
	// engine must not be asked to read it, but the resolved kind is still
	// persisted so the next poll can skip it without downloading again.
	if (kind === 'image' && !settings.images) {
		return {
			ok: false,
			reason: settings.enabled
				? 'engine: images are excluded by ocr_mode'
				: 'engine: extraction is off',
			permanent: false,
			needsOcr: true,
			deferred: true,
			kind: 'image',
			blockedByOcrMode: true,
		};
	}
	const blocked = scopeProblem(ref, settings, kind);
	if (blocked != null) return blocked;
	const engine = settings.native;
	if (engine == null) return noEngine(kind);
	if (!type.readable) return unreadable(type.extension, kind);
	const name = withStagingExtension(ref.name, type.extension);

	try {
		if (signal.aborted) throw abortReason(signal);
		const result = await engine.extract({ name, bytes: downloaded.bytes });
		const verdict = settled(result, kind);
		if (verdict != null) return verdict;
		// Still queued: the file stays on disk, so record the name it is under.
		return {
			...notIndexed(kind),
			stagedName: await stagingNameFor(downloaded.bytes, name),
		};
	} catch (error) {
		if (signal.aborted) throw abortReason(signal);
		if (error instanceof SchemaDriftError) throw error;
		return engineFailure(error, kind);
	}
}

/**
 * Ask the engine about a file that is already staged, without fetching it.
 *
 * Null means the copy is gone and the caller has to download again: a staging
 * sweep, a cleared folder, or a record written before the file was named this
 * way.
 */
export async function extractStagedAttachment(
	ref: AttachmentRef,
	stagedName: string,
	settings: EngineSettings,
	signal: AbortSignal,
): Promise<ExtractResult | null> {
	const kind = extensionKind(extensionOfName(stagedName)) ?? ref.kind;
	if (kind === 'image' && !settings.images) {
		return {
			ok: false,
			reason: settings.enabled
				? 'engine: images are excluded by ocr_mode'
				: 'engine: extraction is off',
			permanent: false,
			needsOcr: true,
			deferred: true,
			kind: 'image',
			blockedByOcrMode: true,
		};
	}
	const blocked = scopeProblem(ref, settings, kind);
	if (blocked != null) return blocked;
	const engine = settings.native;
	if (engine == null) return noEngine(kind);

	try {
		if (signal.aborted) throw abortReason(signal);
		const result = await engine.extractStaged(stagedName);
		if (result == null) return null;
		return settled(result, kind) ?? { ...notIndexed(kind), stagedName };
	} catch (error) {
		if (signal.aborted) throw abortReason(signal);
		if (error instanceof SchemaDriftError) throw error;
		return engineFailure(error, kind);
	}
}

/** The verdict for a row the engine has finished with, or null while pending. */
function settled(
	result: NativeExtraction,
	kind: AttachmentKind,
): ExtractResult | null {
	if (result.status === 'completed') {
		const verdict = judgeText(result.text, { minChars: ATTACHMENT_MIN_CHARS });
		if (!verdict.ok) {
			// The engine read the file and produced a few characters: a mostly
			// blank scan, or a cover page. Nothing to index, and nothing that
			// will change on the next attempt.
			return {
				ok: false,
				reason: `engine: ${verdict.detail}`,
				permanent: true,
				needsOcr: false,
				kind,
			};
		}
		return { ok: true, text: result.text, method: 'engine', kind };
	}

	if (result.status === 'no_text') {
		// The engine looked at the file and found no writing. That is an answer,
		// not a failure.
		return {
			ok: false,
			reason: 'engine: the file holds no text',
			permanent: true,
			needsOcr: false,
			kind,
		};
	}

	if (result.status === 'failed') {
		return {
			ok: false,
			reason: 'engine: the engine could not read this file',
			permanent: true,
			needsOcr: false,
			kind,
		};
	}

	return null;
}

/** Off by setting, or an image while `ocr_mode` covers documents only. */
function scopeProblem(
	ref: AttachmentRef,
	settings: EngineSettings,
	kind: AttachmentKind = ref.kind,
): ExtractResult | null {
	const inScope = kind === 'image' ? settings.images : true;
	if (!settings.enabled || !inScope) {
		// Nothing will read this file, but that is a setting, not a fact about
		// the file: it waits, so changing the setting takes effect at once.
		return {
			ok: false,
			reason: settings.enabled
				? 'engine: images are excluded by ocr_mode'
				: 'engine: extraction is off',
			permanent: false,
			needsOcr: true,
			deferred: true,
			kind,
			...(settings.enabled && kind === 'image'
				? { blockedByOcrMode: true }
				: {}),
		};
	}
	return null;
}

function noEngine(kind?: AttachmentKind): ExtractResult {
	return {
		ok: false,
		reason: 'engine: the local engine is not available',
		permanent: false,
		needsOcr: true,
		deferred: true,
		...(kind == null ? {} : { kind }),
	};
}

/**
 * A file no reader will claim. The engine has no way to answer, so waiting only
 * spends a download a poll; the attachment is written off instead.
 */
function unreadable(extension: string, kind?: AttachmentKind): Rejected {
	return {
		ok: false,
		reason: extension === ''
			? 'engine: the file type could not be identified'
			: `engine: no reader for ${extension} files`,
		permanent: true,
		needsOcr: false,
		...(kind == null ? {} : { kind }),
	};
}

function notIndexed(kind?: AttachmentKind): Rejected {
	return {
		ok: false,
		reason: 'engine: the engine has not indexed this file yet',
		permanent: false,
		needsOcr: true,
		retryAfterMs: ENGINE_RETRY_MS,
		...(kind == null ? {} : { kind }),
	};
}

function engineFailure(error: unknown, kind?: AttachmentKind): Rejected {
	// A missing CLI, a missing database or a busy index all land here. The
	// file stays queued: the engine is a local dependency that can come back.
	return {
		ok: false,
		reason: `engine: ${messageOf(error)}`,
		permanent: false,
		needsOcr: true,
		retryAfterMs: ENGINE_RETRY_MS,
		...(kind == null ? {} : { kind }),
	};
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
