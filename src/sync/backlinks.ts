/**
 * A persisted map of who links to whom.
 *
 * Backlinks used to be recomputed from whatever pages a poll happened to read.
 * That works in a full walk and fails in a short poll: the pages read are the
 * handful that changed, so an edited page would be rewritten with the two
 * backlinks visible in that poll and lose the sixty-eight it really has, until
 * the next full walk two hours later. The fix is to remember the edges.
 *
 * Two maps, because both directions are needed:
 *
 * - `page_refs` — page → the pages it points at. Dropping a page's previous
 *   edges when it is re-read is O(its own out-degree), not O(the graph).
 * - `backlinks` — page → the pages pointing at it, with the sentence that
 *   mentioned it. This is what the document embeds.
 *
 * Invariant: an edge is in `backlinks[t]` exactly when `t` is in
 * `page_refs[s]` for the same `s`, and one page contributes at most one edge per
 * target (the first sentence that mentions it).
 */

import type { RoamPage } from '../roam/types.ts';
import { backlinkExcerpt } from '../roam/render.ts';

/** One page's sentence about another, stored under the target's uid. */
export type BacklinkRef = {
	/** The page doing the referencing; also the key for removal. */
	uid: string;
	title: string;
	excerpt: string;
};

export type BacklinkIndex = {
	page_refs: Record<string, string[]>;
	backlinks: Record<string, BacklinkRef[]>;
};

export function emptyIndex(): BacklinkIndex {
	return { page_refs: {}, backlinks: {} };
}

/**
 * A shallow copy: `applyPage` replaces arrays instead of pushing into them, so
 * a half-applied walk cannot corrupt the caller's index.
 */
export function cloneIndex(index: BacklinkIndex | undefined): BacklinkIndex {
	return {
		page_refs: { ...(index?.page_refs ?? {}) },
		backlinks: { ...(index?.backlinks ?? {}) },
	};
}

/** The edges a page has now, one per target, keeping the first mention. */
export function outgoingRefs(
	page: RoamPage,
): { uid: string; excerpt: string }[] {
	const seen = new Set<string>();
	const refs: { uid: string; excerpt: string }[] = [];
	for (const block of page.blocks) {
		const excerpt = backlinkExcerpt(block.string);
		for (const uid of block.refs) {
			// A page mentioning itself is the page's own content, not a backlink.
			if (uid === page.uid || seen.has(uid)) continue;
			seen.add(uid);
			refs.push({ uid, excerpt });
		}
	}
	return refs;
}

/** Re-read a page: drop what it said before, record what it says now. */
export function applyPage(index: BacklinkIndex, page: RoamPage): void {
	for (const target of index.page_refs[page.uid] ?? []) {
		dropRef(index, target, page.uid);
	}

	const refs = outgoingRefs(page);
	if (refs.length === 0) {
		delete index.page_refs[page.uid];
		return;
	}

	index.page_refs[page.uid] = refs.map((ref) => ref.uid);
	for (const ref of refs) {
		const entry: BacklinkRef = {
			uid: page.uid,
			title: page.title,
			excerpt: ref.excerpt,
		};
		index.backlinks[ref.uid] = [...(index.backlinks[ref.uid] ?? []), entry];
	}
}

/** A page is gone: neither its own edges nor references to it survive. */
export function dropPage(index: BacklinkIndex, uid: string): void {
	for (const target of index.page_refs[uid] ?? []) {
		dropRef(index, target, uid);
	}
	delete index.page_refs[uid];
	// References *to* the page stay in their authors' `page_refs`, but the page
	// has no document left to display them on.
	delete index.backlinks[uid];
}

function dropRef(index: BacklinkIndex, target: string, source: string): void {
	const list = index.backlinks[target];
	if (list == null) return;
	const next = list.filter((entry) => entry.uid !== source);
	if (next.length === 0) {
		delete index.backlinks[target];
	} else {
		index.backlinks[target] = next;
	}
}
