/**
 * Strategy convergence for attachment documents.
 *
 * When `ocr_mode` narrows (to `pdf` / `off`) or attachments are disabled, the
 * documents that are no longer in scope are removed via the official connector
 * delete event. Every frame carries the pruned state alongside the deletes, so
 * an interrupted poll resumes with only the remaining ids.
 */

import type { PollResult } from '@gety-ai/connector-sdk';
import { del } from '@gety-ai/connector-sdk';
import type { SyncInputs } from '../config.ts';
import type { RoamClient, RoamPage } from '../roam/types.ts';
import type { AttachmentRecord, RoamState } from '../state.ts';
import { refreshAttachmentDocs } from '../state.ts';
import {
	type AttachmentKind,
	attachmentName,
	classifyAttachment,
	collectAttachments,
} from './refs.ts';

/** Ids per delete frame: keeps one IPC frame bounded while clearing in seconds. */
export const CLEANUP_CHUNK_SIZE = 200;

/** Page uids per fallback read: a whole-graph `uids` query can be megabytes. */
export const CLEANUP_PAGE_BATCH = 40;

type ResolvedKind = AttachmentKind | 'orphan' | 'unknown';

/**
 * Learn the kind of every attachment record. New records already carry `kind`;
 * legacy records are classified by URL suffix first, and only suffix-less
 * `file` refs fall back to reading their page's Markdown syntax once.
 */
async function resolveKinds(
	state: RoamState,
	client?: RoamClient,
): Promise<{ kinds: Map<string, ResolvedKind>; backfilled: boolean }> {
	const resolved = new Map<string, ResolvedKind>();
	const ambiguous: AttachmentRecord[] = [];
	let backfilled = false;
	for (const [docId, record] of Object.entries(state.attachments)) {
		if (record.kind != null) {
			resolved.set(docId, record.kind);
			continue;
		}
		const fromUrl = classifyAttachment(
			record.url,
			attachmentName(record.url),
		);
		if (fromUrl !== 'file') {
			resolved.set(docId, fromUrl);
			record.kind = fromUrl;
			backfilled = true;
			continue;
		}
		ambiguous.push(record);
	}
	if (ambiguous.length === 0) return { kinds: resolved, backfilled };
	if (client == null) {
		for (const record of ambiguous) resolved.set(record.docId, 'unknown');
		return { kinds: resolved, backfilled };
	}

	const pageUids = [...new Set(ambiguous.map((record) => record.pageUid))];
	const pages: RoamPage[] = [];
	for (let start = 0; start < pageUids.length; start += CLEANUP_PAGE_BATCH) {
		const batch = pageUids.slice(start, start + CLEANUP_PAGE_BATCH);
		pages.push(
			...await client.listPages({
				uids: batch,
				limit: Math.max(1, batch.length),
			}),
		);
	}
	const byUid = new Map(pages.map((page) => [page.uid, page]));
	const refsByPage = new Map<string, Map<string, AttachmentKind>>();
	for (const page of pages) {
		const byUrl = new Map<string, AttachmentKind>();
		for (const ref of collectAttachments(page)) {
			if (!byUrl.has(ref.url)) byUrl.set(ref.url, ref.kind);
		}
		refsByPage.set(page.uid, byUrl);
	}
	for (const record of ambiguous) {
		const page = byUid.get(record.pageUid);
		if (page == null) {
			resolved.set(record.docId, 'orphan');
			continue;
		}
		const kind = refsByPage.get(record.pageUid)?.get(record.url);
		if (kind == null) {
			resolved.set(record.docId, 'orphan');
			continue;
		}
		resolved.set(record.docId, kind);
		record.kind = kind;
		backfilled = true;
	}
	return { kinds: resolved, backfilled };
}

/** One attachment-scope reconciliation pass for the current poll. */
export async function* reconcileAttachments(
	state: RoamState,
	inputs: SyncInputs,
	client?: RoamClient,
): AsyncGenerator<PollResult, void, unknown> {
	if (!inputs.enable_deletes) return;
	const deleteAll = !inputs.extract_attachments || inputs.ocr_mode === 'off';
	if (!deleteAll && inputs.ocr_mode !== 'pdf') return;

	let changedState = false;
	const targetIds: string[] = [];

	if (deleteAll) {
		for (const id of state.attachment_docs) targetIds.push(id);
	} else {
		const { kinds, backfilled } = await resolveKinds(state, client);
		if (backfilled) changedState = true;
		for (const id of state.attachment_docs) {
			// A doc id without a state record cannot be justified by `pdf`, so
			// it is an orphan too.
			const kind = kinds.get(id) ?? 'orphan';
			if (kind === 'image' || kind === 'orphan') targetIds.push(id);
		}
		// Drop legacy non-emitted image retry items; v0.3.0 byte-sniffed markers
		// stay as a cheap skip cache so the same image is never downloaded twice.
		for (const [docId, record] of Object.entries(state.attachments)) {
			if (record.emitted === true || record.blockedByOcrMode === true) continue;
			const kind = kinds.get(docId);
			if (kind === 'image' || kind === 'orphan') {
				delete state.attachments[docId];
				changedState = true;
			}
		}
	}

	for (let start = 0; start < targetIds.length; start += CLEANUP_CHUNK_SIZE) {
		const chunk = targetIds.slice(start, start + CLEANUP_CHUNK_SIZE);
		for (const id of chunk) delete state.attachments[id];
		refreshAttachmentDocs(state);
		yield {
			updates: chunk.map((id) => del(id)),
			state: structuredClone(state),
		};
	}
	if (targetIds.length === 0 && changedState) {
		yield { updates: [], state: structuredClone(state) };
	}
}
