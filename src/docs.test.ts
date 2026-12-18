/**
 * Document shape.
 *
 * The metadata is what a search result shows before anything is opened, so these
 * tests pin down the fields that make a hit identifiable: which page, which day,
 * which namespace, which channel the link opens.
 */

import { assertEquals } from 'jsr:@std/assert@^1.0.0';
import type { WireDoc } from '@gety-ai/connector-sdk';
import {
	buildAttachmentDoc,
	buildPageDoc,
	MAX_BLOCK_UIDS_BYTES,
	MAX_PAGE_CONTENT_BYTES,
	truncateToBytes,
} from './docs.ts';
import { renderPageContentWithUids } from './roam/render.ts';
import type { RoamPage } from './roam/types.ts';

function pageOf(overrides: Partial<RoamPage> = {}): RoamPage {
	return {
		uid: 'p1',
		title: 'Notes',
		createdAtMs: 1_700_000_000_000,
		editedAtMs: null,
		blocks: [],
		refTitles: {},
		...overrides,
	};
}

function metaOf(doc: WireDoc): Record<string, unknown> {
	return (doc.metadata ?? {}) as Record<string, unknown>;
}

Deno.test('buildPageDoc points the url at the configured channel', () => {
	const desktop = buildPageDoc({
		page: pageOf(),
		content: 'body',
		hash: 'h',
		graph: 'g',
	});
	const web = buildPageDoc({
		page: pageOf(),
		content: 'body',
		hash: 'h',
		graph: 'g',
		openTarget: 'web',
	});

	assertEquals(metaOf(desktop).url, 'roam://#/app/g/page/p1');
	assertEquals(metaOf(web).url, 'https://roamresearch.com/#/app/g/page/p1');
	// Both channels are always recorded, so switching the setting does not have
	// to re-index the graph to produce working links.
	assertEquals(metaOf(web).app_url, 'roam://#/app/g/page/p1');
	assertEquals(
		metaOf(desktop).web_url,
		'https://roamresearch.com/#/app/g/page/p1',
	);
});

Deno.test('buildPageDoc labels a daily note with an ISO date', () => {
	const doc = buildPageDoc({
		page: pageOf({ uid: '08-30-2022', title: 'August 30th, 2022' }),
		content: 'body',
		hash: 'h',
		graph: 'g',
	});

	assertEquals(metaOf(doc).type, 'daily_note');
	assertEquals(metaOf(doc).daily_date, '2022-08-30');
});

Deno.test('buildPageDoc records the namespace of a slashed title', () => {
	const doc = buildPageDoc({
		page: pageOf({ title: 'Projects/2026/Q3 budget' }),
		content: 'body',
		hash: 'h',
		graph: 'g',
	});

	assertEquals(metaOf(doc).namespace, 'Projects');
	assertEquals(metaOf(doc).namespace_path, 'Projects > 2026 > Q3 budget');
});

Deno.test('buildPageDoc omits namespace fields for a plain title', () => {
	const doc = buildPageDoc({
		page: pageOf({ title: 'Notes' }),
		content: 'body',
		hash: 'h',
		graph: 'g',
	});

	assertEquals('namespace' in metaOf(doc), false);
	assertEquals('namespace_path' in metaOf(doc), false);
});

Deno.test('buildPageDoc lists linked pages by title, deduped', () => {
	const doc = buildPageDoc({
		page: pageOf({ title: 'Notes' }),
		content: 'body',
		hash: 'h',
		graph: 'g',
		// The walk resolves uids to titles; an unnamed or self reference is
		// dropped rather than indexed as a hash.
		linkedPages: ['Beta', 'Alpha', 'Beta', '', 'Notes'],
	});

	assertEquals(metaOf(doc).linked_pages, 'Alpha Beta');
});

Deno.test('buildPageDoc drops styling references from linked pages', () => {
	// Roam stores `#.bg-red-200` and `#c-red` in `:block/refs` next to real
	// pages; on a real graph they otherwise outnumber the pages that matter.
	const doc = buildPageDoc({
		page: pageOf({ title: 'Notes' }),
		content: 'body',
		hash: 'h',
		graph: 'g',
		linkedPages: ['.bg-red-200', 'c-red', 'rc-blue', '真实页面'],
	});

	assertEquals(metaOf(doc).linked_pages, '真实页面');
});

Deno.test('buildPageDoc omits linked pages when there are none', () => {
	const doc = buildPageDoc({
		page: pageOf(),
		content: 'body',
		hash: 'h',
		graph: 'g',
	});

	assertEquals('linked_pages' in metaOf(doc), false);
});

Deno.test('buildAttachmentDoc prefers the link text the author wrote', () => {
	const doc = buildAttachmentDoc({
		ref: {
			pageUid: 'p1',
			blockUid: 'b1',
			url: 'https://firebasestorage.googleapis.com/v0/b/x/o/a%2FkR2xF9.png',
			name: 'kR2xF9.png',
			alias: 'Q3 budget chart',
			kind: 'image',
		},
		text: 'chart text',
		method: 'engine',
		pageTitle: 'Planning',
		graph: 'g',
		fileSize: 4424,
	});

	assertEquals(doc.title, 'Q3 budget chart — Planning');
	assertEquals(metaOf(doc).attachment_name, 'kR2xF9.png');
	assertEquals(metaOf(doc).original_file_size ?? doc.original_file_size, 4424);
});

Deno.test('buildAttachmentDoc links the block and keeps the page as lineage', () => {
	const doc = buildAttachmentDoc({
		ref: {
			pageUid: 'p1',
			blockUid: 'b1',
			url: 'https://firebasestorage.googleapis.com/v0/b/x/o/a%2Fscan.pdf',
			name: 'scan.pdf',
			kind: 'pdf',
		},
		text: 'text',
		method: 'engine',
		pageTitle: 'Planning',
		graph: 'g',
		fileSize: 10,
	});

	assertEquals(doc.parent_id, 'p1');
	assertEquals(metaOf(doc).url, 'roam://#/app/g/page/b1');
	assertEquals(metaOf(doc).page_url, 'roam://#/app/g/page/p1');
	assertEquals(metaOf(doc).page_title, 'Planning');
	assertEquals(
		metaOf(doc).file_url,
		'https://firebasestorage.googleapis.com/v0/b/x/o/a%2Fscan.pdf',
	);
});

Deno.test('buildAttachmentDoc falls back to the page when the block is unknown', () => {
	const doc = buildAttachmentDoc({
		ref: {
			pageUid: 'p1',
			url: 'https://firebasestorage.googleapis.com/v0/b/x/o/a%2Fscan.pdf',
			name: 'scan.pdf',
			kind: 'pdf',
		},
		text: 'text',
		method: 'engine',
		pageTitle: '',
		graph: 'g',
		fileSize: 10,
	});

	assertEquals(metaOf(doc).url, 'roam://#/app/g/page/p1');
	assertEquals('page_title' in metaOf(doc), false);
	// With no page title there is nothing to disambiguate; the file name stands.
	assertEquals(doc.title, 'scan.pdf');
});

Deno.test('an edit time wins over creation for the timeline', () => {
	const doc = buildPageDoc({
		page: pageOf({ editedAtMs: 1_700_000_500_000 }),
		content: '# Notes\n',
		hash: 'h',
		graph: 'demo',
	});
	// Gety sorts and filters by this; anything else makes an old page look new.
	assertEquals(doc.doc_updated_at, '2023-11-14T22:21:40.000Z');
});

Deno.test('an attachment inherits the timestamp of its page', () => {
	const doc = buildAttachmentDoc({
		ref: {
			pageUid: 'p1',
			url: 'https://firebasestorage.googleapis.com/v0/b/x/o/a%2Fk.png',
			name: 'k.png',
			kind: 'image',
		},
		text: 'scanned text',
		method: 'engine',
		pageTitle: 'Notes',
		graph: 'demo',
		fileSize: 12,
		updatedAtMs: 1_700_000_500_000,
	});
	assertEquals(doc.doc_updated_at, '2023-11-14T22:21:40.000Z');
});

Deno.test('an attachment with no clock of its own leaves the field out', () => {
	const doc = buildAttachmentDoc({
		ref: {
			pageUid: 'p1',
			url: 'https://firebasestorage.googleapis.com/v0/b/x/o/a%2Fk.png',
			name: 'k.png',
			kind: 'image',
		},
		text: 'text',
		method: 'engine',
		pageTitle: '',
		graph: 'demo',
		fileSize: 12,
		updatedAtMs: null,
	});
	assertEquals(doc.doc_updated_at, undefined);
});

Deno.test('a daily note carries both date spellings', () => {
	const doc = buildPageDoc({
		page: pageOf({ uid: '10-19-2026', title: 'October 19th, 2026' }),
		content: '# October 19th, 2026\n\n- entry\n',
		hash: 'h',
		graph: 'demo',
	});
	assertEquals(doc.title, 'October 19th, 2026 (2026-10-19 每日笔记)');
	assertEquals(
		(doc.content ?? '').startsWith(
			'# October 19th, 2026\n\n> 📅 **日期**: 2026-10-19 | **星期**: 一',
		),
		true,
	);
	// A regular page is left exactly as it was.
	const plain = buildPageDoc({
		page: pageOf(),
		content: '# Notes\n\n- x\n',
		hash: 'h',
		graph: 'demo',
	});
	assertEquals(plain.title, 'Notes');
	assertEquals(plain.content, '# Notes\n\n- x\n');
});

Deno.test('byte truncation keeps UTF-8 characters whole', () => {
	const result = truncateToBytes('你好世界', 7);
	assertEquals(result.truncated, true);
	// Two characters are 6 bytes; the third would be split, so it is dropped.
	assertEquals(result.text, '你好');
	assertEquals(truncateToBytes('short', 100), {
		text: 'short',
		truncated: false,
	});
});

Deno.test('an oversized page is capped and flagged', () => {
	const doc = buildPageDoc({
		page: pageOf(),
		content: 'x'.repeat(MAX_PAGE_CONTENT_BYTES + 10),
		hash: 'h',
		graph: 'g',
	});
	assertEquals(doc.content?.length, MAX_PAGE_CONTENT_BYTES);
	assertEquals(metaOf(doc).truncated, true);
	const normal = buildPageDoc({
		page: pageOf(),
		content: 'body',
		hash: 'h',
		graph: 'g',
	});
	assertEquals('truncated' in metaOf(normal), false);
});

Deno.test('backlinks names the pages that reference this one', () => {
	const doc = buildPageDoc({
		page: pageOf({ uid: 'p1', title: '认知偏差' }),
		content: 'body',
		hash: 'h',
		graph: 'g',
		// Two spellings of one page, this page naming itself, and an empty title.
		backlinkTitles: ['日记 2026-10-19', '认知偏差', ' 日记 2026-10-19 ', ''],
	});

	// Sorted, deduped, and never this page: a self-mention is not a backlink.
	assertEquals(metaOf(doc).backlinks, '日记 2026-10-19');
});

function blockOf(uid: string, text: string, order: number) {
	return {
		uid,
		parent: null,
		string: text,
		order,
		createdAtMs: null,
		editedAtMs: null,
		refs: [],
		heading: null,
	};
}

Deno.test('buildPageDoc adds a clean block_uids line map without changing content', () => {
	const page = pageOf({
		uid: 'p-map',
		title: 'Mapping',
		blocks: [
			blockOf('u-root', 'Root block', 0),
			blockOf('u-child', 'Child block', 1),
		],
	});
	const rendered = renderPageContentWithUids(page);
	const doc = buildPageDoc({
		page,
		content: rendered.content,
		hash: 'h',
		graph: 'g',
		lineUids: rendered.lineUids,
	});
	assertEquals(doc.content, rendered.content);
	const meta = metaOf(doc);
	assertEquals(meta.block_uids, { '3': 'u-root', '4': 'u-child' });
	assertEquals(meta.block_uids_truncated, undefined);
});

Deno.test('block_uids line numbers match the daily-note body and backlinks never shift them', () => {
	const page = pageOf({
		uid: '08-30-2022',
		title: 'August 30th, 2022',
		blocks: [blockOf('u-day', 'Daily block', 0)],
	});
	const rendered = renderPageContentWithUids(page);
	const doc = buildPageDoc({
		page,
		content: rendered.content + '\n### backlinks\n- [[Other]]\n',
		hash: 'h',
		graph: 'g',
		lineUids: rendered.lineUids,
	});
	const meta = metaOf(doc);
	const map = meta.block_uids as Record<string, string>;
	const line = Number(Object.keys(map)[0]);
	assertEquals(map[String(line)], 'u-day');
	// The daily header adds two lines after the H1, so block starts on line 5.
	assertEquals(line, 5);
	const bodyLine = (doc.content ?? '').split('\n')[line - 1];
	assertEquals(bodyLine.includes('Daily block'), true);
});

Deno.test('block_uids map honours MAX_BLOCK_UIDS_BYTES on huge pages', () => {
	const blocks = Array.from(
		{ length: 3000 },
		(_, index) => blockOf(`u-${index}`, `Block ${index}`, index),
	);
	const page = pageOf({ uid: 'p-big', title: 'Big', blocks });
	const rendered = renderPageContentWithUids(page);
	const doc = buildPageDoc({
		page,
		content: rendered.content,
		hash: 'h',
		graph: 'g',
		lineUids: rendered.lineUids,
	});
	const meta = metaOf(doc);
	const bytes =
		new TextEncoder().encode(JSON.stringify(meta.block_uids)).length;
	assertEquals(bytes <= MAX_BLOCK_UIDS_BYTES, true);
	assertEquals(meta.block_uids_truncated, true);
	assertEquals(
		Object.keys(meta.block_uids as Record<string, string>).length > 0,
		true,
	);
});
