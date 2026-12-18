/**
 * Turning the backend's pull reply into pages and blocks.
 *
 * The reply is a tree of maps that may repeat a block several times (once as a
 * full pull, once as a bare `{:block/uid …}` stub where another block refers to
 * it), so parsing merges by uid and keeps the first position.
 */

import type { JsonObject, RoamBlock, RoamPage } from './types.ts';
import { asMs, asObject, asString } from './values.ts';

/**
 * The entity a row carries.
 *
 * The find clause selects the positioning variable *and* the pull, so a row is
 * `[uid, map]`. Older shapes returned the map alone, and a stub row can be a
 * bare uid string; everything that is not a map is skipped.
 */
export function pullFromRow(row: unknown): unknown {
	if (!Array.isArray(row)) {
		return row;
	}
	return row.find((cell) => asObject(cell) != null) ?? null;
}

export function parsePageRow(row: unknown): RoamPage | null {
	const page = asObject(row);
	if (page == null) {
		return null;
	}

	const uid = asString(page[':block/uid']);
	const title = asString(page[':node/title']);
	if (uid == null || title == null) {
		return null;
	}

	const { blocks, refTitles, refTexts } = parseBlocks(page);

	return {
		uid,
		title,
		createdAtMs: asMs(page[':create/time']),
		editedAtMs: asMs(page[':edit/time']),
		blocks,
		refTitles,
		...(Object.keys(refTexts).length === 0 ? {} : { refTexts }),
	};
}

/**
 * Flatten the pulled tree, depth first, in first-seen order.
 *
 * A block can appear more than once — a parent pulls its children, and a `refs`
 * entry pulls the same block again as a stub — so later occurrences only fill in
 * what the first one left empty.
 */
export function parseBlocks(page: JsonObject): {
	blocks: RoamBlock[];
	refTitles: Record<string, string>;
	refTexts: Record<string, string>;
} {
	const blocks = new Map<string, RoamBlock>();
	const refTitles: Record<string, string> = {};
	const refTexts: Record<string, string> = {};
	collectBlocks(page[':block/children'], null, blocks, refTitles, refTexts);
	return { blocks: [...blocks.values()], refTitles, refTexts };
}

function collectBlocks(
	value: unknown,
	parentUid: string | null,
	blocks: Map<string, RoamBlock>,
	refTitles: Record<string, string>,
	refTexts: Record<string, string>,
): void {
	if (!Array.isArray(value)) {
		return;
	}

	for (const entry of value) {
		const node = asObject(entry);
		if (node == null) {
			continue;
		}
		const uid = asString(node[':block/uid']);
		if (uid == null) {
			continue;
		}

		let block = blocks.get(uid);
		if (block == null) {
			block = {
				uid,
				parent: parentUid,
				string: '',
				order: 0,
				createdAtMs: null,
				editedAtMs: null,
				refs: [],
				heading: null,
			};
			blocks.set(uid, block);
		} else if (parentUid != null && block.parent == null) {
			// A bare stub seen first has no parent; a later, deeper occurrence does.
			block.parent = parentUid;
		}

		const text = asString(node[':block/string']);
		if (text != null) {
			block.string = text;
		}
		const order = asMs(node[':block/order']);
		if (order != null) {
			block.order = order;
		}
		const createdAtMs = asMs(node[':create/time']);
		if (createdAtMs != null) {
			block.createdAtMs = createdAtMs;
		}
		const editedAtMs = asMs(node[':edit/time']);
		if (editedAtMs != null) {
			block.editedAtMs = editedAtMs;
		}
		const heading = parseHeading(node[':block/heading']);
		if (heading != null) {
			block.heading = heading;
		}
		// The same block can be pulled under two parents, so its refs arrive
		// twice; the set keeps `backlinks` honest.
		for (const ref of parseRefs(node[':block/refs'])) {
			block.refs.push(ref.uid);
			// A block reference carries no title; only a page reference does.
			if (ref.title != null && refTitles[ref.uid] === undefined) {
				refTitles[ref.uid] = ref.title;
			}
			if (ref.text != null && refTexts[ref.uid] === undefined) {
				refTexts[ref.uid] = ref.text;
			}
		}
		block.refs = [...new Set(block.refs)];

		// Recurse even when this occurrence was a stub: its children may not have
		// been pulled anywhere else.
		collectBlocks(node[':block/children'], uid, blocks, refTitles, refTexts);
	}
}

function parseRefs(
	value: unknown,
): { uid: string; title?: string; text?: string }[] {
	if (!Array.isArray(value)) {
		return [];
	}
	const refs: { uid: string; title?: string; text?: string }[] = [];
	for (const entry of value) {
		const node = asObject(entry);
		const uid = asString(node?.[':block/uid']);
		if (uid == null) {
			continue;
		}
		const title = asString(node?.[':node/title']);
		const text = asString(node?.[':block/string']);
		const ref: { uid: string; title?: string; text?: string } = { uid };
		if (title != null) ref.title = title;
		if (text != null) ref.text = text;
		refs.push(ref);
	}
	return refs;
}

/**
 * `:block/heading` is a level (1-3). It arrives as a number, but a ref-shaped
 * reply carries an entity instead, so anything else is treated as "not a
 * heading" rather than guessed at.
 */
function parseHeading(value: unknown): number | null {
	const level = typeof value === 'string' ? Number(value) : value;
	if (typeof level !== 'number' || !Number.isFinite(level)) {
		return null;
	}
	const rounded = Math.floor(level);
	return rounded >= 1 && rounded <= 3 ? rounded : null;
}

/** Every block uid this page references, sorted and deduplicated. */
export function collectRefUids(page: RoamPage): string[] {
	const refs = new Set<string>();
	for (const block of page.blocks) {
		for (const uid of block.refs) {
			refs.add(uid);
		}
	}
	return [...refs].sort();
}
