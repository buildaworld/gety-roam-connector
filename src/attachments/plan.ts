/**
 * Deciding, without touching the network, which files are worth downloading.
 *
 * Order matters here. A permanent failure outranks everything, so an
 * unreadable file cannot be re-downloaded just because the document shape
 * changed. A cooldown outranks a changed validator, so a provider that is
 * having a bad day is not hammered for the six hours it asked for.
 */

import type { AttachmentRecord, RoamState } from '../state.ts';
import { ATTACHMENT_MIN_CHARS } from './extract.ts';
import { attachmentDocId, type AttachmentRef } from './refs.ts';

/**
 * Bumped whenever the shape of an attachment document changes.
 *
 * A record written by an older version is re-extracted once so the change
 * reaches documents Gety already holds; without it the validator gate would
 * keep every existing document on the old shape forever.
 */
export const LINK_VERSION = 3;

export type AttachmentPlan = {
	pending: AttachmentRef[];
	unchanged: AttachmentRef[];
	removedIds: string[];
	liveIds: string[];
};

// `ocr:` is what the retired hosted-OCR path wrote before the engine moved in.
const THIN_TEXT = /^(?:engine|ocr): only (\d+) non-space characters/;

/**
 * Whether a file was written off only because it had less text than we now
 * accept.
 *
 * The floor moves: when it drops, every short file already retired for
 * thinness gets one more chance, without a manual reset of the state.
 */
function shorterFloorNowApplies(record: AttachmentRecord): boolean {
	const match = THIN_TEXT.exec(record.error ?? '');
	return match != null && Number(match[1]) >= ATTACHMENT_MIN_CHARS;
}

export function planAttachments(
	refs: readonly AttachmentRef[],
	state: RoamState,
	options: {
		enabled: boolean;
		/** Probe results by URL; absent means the probe failed. */
		validators: ReadonlyMap<string, string | null>;
		now: number;
		ocrEnabled: boolean;
		/** Whether image refs may wake a deferred record (settings.images). */
		ocrImages?: boolean;
		/**
		 * True only for a poll that saw every page. A short poll reads a handful
		 * of pages, so an attachment it did not see is probably still there;
		 * deleting on that evidence would wipe the index every five minutes.
		 * Defaults to false: only a caller that really read everything may
		 * delete.
		 */
		authoritative?: boolean;
	},
): AttachmentPlan {
	if (!options.enabled) {
		return { pending: [], unchanged: [], removedIds: [], liveIds: [] };
	}

	const byDocId = new Map<string, AttachmentRef>();
	for (const ref of refs) {
		byDocId.set(attachmentDocId(ref.pageUid, ref.url), ref);
	}

	const pending: AttachmentRef[] = [];
	const unchanged: AttachmentRef[] = [];

	for (const [docId, ref] of byDocId) {
		const record = state.attachments[docId];
		if (record == null) {
			pending.push(ref);
			continue;
		}

		if (record.retryAfter != null && record.retryAfter > options.now) {
			unchanged.push(ref);
			continue;
		}

		// Unreadable and known to stay that way. This test comes before the shape
		// migration: re-extracting would fail again, at the cost of a download.
		if (record.permanent === true && !shorterFloorNowApplies(record)) {
			unchanged.push(ref);
			continue;
		}

		// Waiting for an OCR key: no cooldown, no point retrying until it exists.
		// Images wake only when images are in scope; other formats keep following
		// the global extraction switch.
		if (record.deferred === true) {
			const awake = ref.kind === 'image'
				? (options.ocrImages ?? options.ocrEnabled)
				: options.ocrEnabled;
			if (awake) {
				pending.push(ref);
			} else {
				unchanged.push(ref);
			}
			continue;
		}

		if ((record.linkVersion ?? 0) < LINK_VERSION) {
			pending.push(ref);
			continue;
		}

		// A record that never produced a document is never "unchanged": the
		// bytes matched, but the extraction did not finish, and the validator
		// gate would otherwise retire the file for good the moment its cooldown
		// lapsed.
		const validator = options.validators.get(ref.url) ?? null;
		if (
			record.emitted === true && validator != null &&
			validator === record.fingerprint
		) {
			unchanged.push(ref);
			continue;
		}

		// Some image CDNs answer HEAD with 403 while GET works. Without a
		// validator the stored fingerprint is the only evidence there is, and
		// re-downloading (and re-OCRing) on every poll would burn the budget.
		if (
			record.emitted === true && validator == null &&
			typeof record.fingerprint === 'string' &&
			record.fingerprint !== ''
		) {
			unchanged.push(ref);
			continue;
		}

		pending.push(ref);
	}

	return {
		pending,
		unchanged,
		liveIds: [...byDocId.keys()].sort(),
		// Derived from what was actually written, so a file that never produced a
		// document has nothing to delete. Only a complete read can decide that a
		// document is gone.
		removedIds: options.authoritative === true
			? state.attachment_docs.filter((id) => !byDocId.has(id)).sort()
			: [],
	};
}
