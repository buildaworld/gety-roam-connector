/**
 * The persisted edge index.
 *
 * The interesting case is not the first write but the second: a page is re-read
 * and its old edges have to disappear before the new ones go in, or a page that
 * dropped a link would keep claiming it forever.
 */

import { assertEquals } from 'jsr:@std/assert@^1.0.0';
import {
	applyPage,
	cloneIndex,
	dropPage,
	emptyIndex,
	outgoingRefs,
} from './backlinks.ts';
import type { RoamBlock, RoamPage } from '../roam/types.ts';

function block(uid: string, text: string, refs: string[] = []): RoamBlock {
	return {
		uid,
		parent: null,
		string: text,
		order: 0,
		createdAtMs: 0,
		editedAtMs: 0,
		refs,
		heading: null,
	};
}

function page(uid: string, title: string, blocks: RoamBlock[]): RoamPage {
	return {
		uid,
		title,
		createdAtMs: 0,
		editedAtMs: 0,
		blocks,
		refTitles: {},
	};
}

Deno.test('a page contributes one edge per target, using its first mention', () => {
	const index = emptyIndex();
	applyPage(
		index,
		page('journal', 'Journal', [
			block('b1', 'first thought about 认知偏差', ['concept']),
			block('b2', 'second thought about 认知偏差', ['concept']),
		]),
	);

	assertEquals(index.page_refs.journal, ['concept']);
	assertEquals(index.backlinks.concept.length, 1);
	assertEquals(
		index.backlinks.concept[0].excerpt,
		'first thought about 认知偏差',
	);
});

Deno.test('re-reading a page replaces its edges instead of adding to them', () => {
	const index = emptyIndex();
	applyPage(
		index,
		page('journal', 'Journal', [
			block('b1', 'thought about 认知偏差', ['concept']),
		]),
	);
	applyPage(
		index,
		page('journal', 'Journal', [
			block('b1', 'thought about 确认偏误', ['bias']),
		]),
	);

	assertEquals(index.page_refs.journal, ['bias']);
	// The old target would otherwise keep a reference from a block that no
	// longer mentions it.
	assertEquals(index.backlinks.concept, undefined);
	assertEquals(index.backlinks.bias.length, 1);
});

Deno.test('a page that mentions itself is not its own backlink', () => {
	assertEquals(
		outgoingRefs(
			page('self', 'Self', [block('b1', 'see also 认知', ['self'])]),
		),
		[],
	);
});

Deno.test('dropping a page removes the edges it made and the ones made to it', () => {
	const index = emptyIndex();
	applyPage(index, page('a', 'A', [block('b1', 'about B', ['b'])]));
	applyPage(index, page('b', 'B', [block('b2', 'about C', ['c'])]));

	dropPage(index, 'b');

	assertEquals(index.page_refs.b, undefined);
	assertEquals(index.backlinks.b, undefined);
	assertEquals(index.backlinks.c, undefined);
});

Deno.test('a clone can be edited without touching the index it came from', () => {
	const original = emptyIndex();
	applyPage(original, page('a', 'A', [block('b1', 'about B', ['b'])]));
	const clone = cloneIndex(original);

	applyPage(clone, page('a', 'A', [block('b1', 'no links now')]));
	dropPage(clone, 'b');

	assertEquals(original.page_refs.a, ['b']);
	assertEquals(original.backlinks.b.length, 1);
	assertEquals(clone.page_refs.a, undefined);
});
