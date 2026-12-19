/**
 * The renderer's Roam-specific rewrites.
 *
 * These are the only places where the text is changed rather than serialised,
 * so each one gets a test: a regression here silently rewrites what people
 * wrote, which is worse than dropping it.
 */

import { assertEquals } from 'jsr:@std/assert@^1.0.0';
import {
	backlinkExcerpt,
	MAX_BACKLINKS,
	renderBacklinks,
	renderPageContent,
} from './render.ts';
import type { RoamBlock, RoamPage } from './types.ts';

function block(
	uid: string,
	text: string,
	options: { parent?: string | null; order?: number; heading?: number } = {},
): RoamBlock {
	return {
		uid,
		parent: options.parent ?? null,
		string: text,
		order: options.order ?? 0,
		createdAtMs: null,
		editedAtMs: null,
		refs: [],
		heading: options.heading ?? null,
	};
}

function pageOf(blocks: RoamBlock[]): RoamPage {
	return {
		uid: 'p1',
		title: 'Notes',
		createdAtMs: null,
		editedAtMs: null,
		blocks,
		refTitles: {},
	};
}

Deno.test('renderPageContent turns TODO and DONE into labelled checkboxes', () => {
	const content = renderPageContent(pageOf([
		block('a', '{{[[TODO]]}} buy milk', { order: 0 }),
		block('b', '{{[[DONE]]}} ship it', { order: 1 }),
		block('c', 'a {{[[TODO]]}} in the middle', { order: 2 }),
	]));

	assertEquals(
		content,
		[
			'# Notes',
			'',
			'- [ ] [TODO] buy milk',
			'- [x] [DONE] ship it',
			'- a in the middle',
			'',
		].join('\n'),
	);
});

Deno.test('renderPageContent rewrites highlights and drops style macros', () => {
	const content = renderPageContent(pageOf([
		block('a', 'the ^^important^^ part', { order: 0 }),
		block('b', '#.bg-red-200 urgent', { order: 1 }),
		block('c', 'colour #c-aqua text', { order: 2 }),
		// A hashtag is a page reference, not a style, and must survive.
		block('d', 'see #project/alpha', { order: 3 }),
	]));

	assertEquals(
		content,
		[
			'# Notes',
			'',
			'- the ==important== part',
			'- urgent',
			'- colour text',
			'- see #project/alpha',
			'',
		].join('\n'),
	);
});

Deno.test('style macro stripping keeps ordinary hyphenated hashtags', () => {
	const content = renderPageContent(pageOf([
		block('a', 'Review #follow-up and #machine-learning in #2026-Q1', {
			order: 0,
		}),
		block(
			'b',
			'#.bg-red-200 #c-aqua #rc-red #bc-blue #bg-green-100 #text-purple-500 #hover:underline done',
			{ order: 1 },
		),
	]));

	assertEquals(
		content,
		[
			'# Notes',
			'',
			'- Review #follow-up and #machine-learning in #2026-Q1',
			'- done',
			'',
		].join('\n'),
	);
});

Deno.test('renderPageContent promotes a heading block out of the outline', () => {
	const content = renderPageContent(pageOf([
		block('a', 'Section', { order: 0, heading: 2 }),
		block('b', 'under the heading', { order: 0, parent: 'a' }),
	]));

	// Roam's H2 sits one level below the page's H1, so the outline stays a tree
	// with a single root instead of two competing documents.
	assertEquals(
		content,
		['# Notes', '', '### Section', '   - under the heading', ''].join('\n'),
	);
});

Deno.test('renderPageContent dereferences a block reference when it can', () => {
	const target = block('target1', 'the quarterly budget line');
	const content = renderPageContent(
		pageOf([block('a', 'see ((target1)) for numbers', { order: 0 })]),
		{ blockText: new Map([['target1', target.string]]) },
	);

	assertEquals(
		content,
		[
			'# Notes',
			'',
			'- see the quarterly budget line for numbers',
			'',
		].join('\n'),
	);
	assertEquals(content.includes('((target1))'), false);
	assertEquals(content.includes('↳'), false);
});

Deno.test('renderPageContent leaves a reference alone when the block is unknown', () => {
	const content = renderPageContent(
		pageOf([block('a', 'see ((missing)) for numbers', { order: 0 })]),
		{ blockText: new Map() },
	);

	// A short poll only knows the pages it read; an unresolved reference must
	// stay readable rather than become an empty excerpt.
	assertEquals(
		content,
		['# Notes', '', '- see ((missing)) for numbers', ''].join('\n'),
	);
});

Deno.test('renderPageContent truncates a long excerpt', () => {
	const long = 'x'.repeat(400);
	const content = renderPageContent(
		pageOf([block('a', 'see ((long1))', { order: 0 })]),
		{ blockText: new Map([['long1', long]]) },
	);

	const excerpt = /- see (x+…)\.?/.exec(content)?.[1] ?? '';
	assertEquals(excerpt.length, 201);
	assertEquals(content.includes('((long1))'), false);
	assertEquals(content.includes('↳'), false);
});

Deno.test('a reference whose target has no usable excerpt stays as written', () => {
	const content = renderPageContent(
		pageOf([block('a', 'see ((macro1)) here', { order: 0 })]),
		{ blockText: new Map([['macro1', '{{[[kanban]]}}']]) },
	);
	assertEquals(
		content,
		[
			'# Notes',
			'',
			'- see ((macro1)) here',
			'',
		].join('\n'),
	);
});

Deno.test('SmartBlock buttons become labels instead of macro code', () => {
	const rendered = renderPageContent(pageOf([
		block('a', '{{接下来7天的任务:42SmartBlock:接下来7天的任务}}'),
	]));
	assertEquals(rendered.includes('🔘 [接下来7天的任务]'), true);
	assertEquals(rendered.includes('42SmartBlock'), false);
});

Deno.test('a query block keeps what it asks for', () => {
	const rendered = renderPageContent(pageOf([
		block('a', '{{[[query]]: {and: [[todo]] [[September 10th, 2021]]}}}'),
	]));
	assertEquals(
		rendered.includes(
			'🔍 [Roam Query: and: [[todo]] [[September 10th, 2021]]]',
		),
		true,
	);
});

Deno.test('a deep block carries its outline with it', () => {
	const blocks = [
		block('a', '2026 战略'),
		block('b', 'Gety 连接器', { parent: 'a' }),
		block('c', '认证体系重构', { parent: 'b' }),
		block('d', '必须支持 PKCE', { parent: 'c' }),
	];
	const rendered = renderPageContent(pageOf(blocks));
	// Depth 3 is still close enough to the top to read on its own.
	assertEquals(rendered.includes('   - 认证体系重构'), true);
	assertEquals(
		rendered.includes(
			'      - [Gety 连接器 > 认证体系重构] 必须支持 PKCE',
		),
		true,
	);
});

Deno.test(
	'an embed shows the embedded block, or at least says where to look',
	() => {
		const target = block('embed7', 'the quarterly numbers');
		const source = block('b1', 'before {{[[embed]]: ((embed7))}} after');
		const text = renderPageContent(pageOf([source, target]));

		// The block body is copied in, because the embed is what the author read.
		assertEquals(text.includes('📦 [嵌入块] the quarterly numbers'), true);
		// And the reference survives, so the connection is not lost.
		assertEquals(text.includes('before'), true);
	},
);

Deno.test('an embed pointing outside the walk keeps its uid', () => {
	const text = renderPageContent(
		pageOf([block('b1', 'see {{embed: ((elsewhere9))}}')]),
	);
	assertEquals(text.includes('📦 [嵌入块: ((elsewhere9))]'), true);
});

Deno.test('a Roam attribute line becomes a Markdown fact', () => {
	const text = renderPageContent(
		pageOf([block('b1', '作者:: [[丹尼尔·卡尼曼]]')]),
	);
	// Models read a bold key far more reliably than a bare `::` line.
	assertEquals(text.includes('**作者:** [[丹尼尔·卡尼曼]]'), true);
});

Deno.test('a colon inside ordinary prose is left alone', () => {
	const text = renderPageContent(
		pageOf([block('b1', 'Note: this is not an attribute')]),
	);
	assertEquals(text.includes('Note: this is not an attribute'), true);
});

Deno.test("a link with the author's own words keeps both halves", () => {
	const text = renderPageContent(
		pageOf([block('b1', '读 [关于快思考的论述]([[思考，快与慢]]) 有感')]),
	);
	// Broken markdown would lose the target; dropping the alias would lose the
	// author's phrasing.
	assertEquals(text.includes('关于快思考的论述 ([[思考，快与慢]])'), true);
});

Deno.test('an aliased block reference keeps its uid', () => {
	const text = renderPageContent(
		pageOf([block('b1', '见 [核心定价公式](((abc123xyz)))')]),
	);
	assertEquals(text.includes('核心定价公式 (((abc123xyz)))'), true);
});

Deno.test('a component macro becomes a readable label', () => {
	const text = renderPageContent(
		pageOf([
			block('b1', '{{calc: 100 * 1.2}}'),
			block('b2', '{{[[kanban]]}}'),
		]),
	);
	assertEquals(text.includes('🧮 [计算结果]'), true);
	assertEquals(text.includes('🗂 [看板视图]'), true);
	assertEquals(text.includes('{{'), false);
});

Deno.test('a formula survives the pipeline unchanged', () => {
	const source = 'the bound is $|x - y| \\le \\epsilon$ for  $E=mc^2$';
	const text = renderPageContent(pageOf([block('b1', source)]));
	// The collapse step would otherwise flatten the double space *inside* it,
	// and `$` in a replacement string would be read as a group reference.
	assertEquals(text.includes('$|x - y| \\le \\epsilon$'), true);
	assertEquals(text.includes('$E=mc^2$'), true);
});

Deno.test('a display formula with line breaks survives', () => {
	const source = '$$\\int_0^\\infty e^{-x}dx$$';
	const text = renderPageContent(pageOf([block('b1', source)]));
	assertEquals(text.includes('$$\\int_0^\\infty e^{-x}dx$$'), true);
});

Deno.test('a page with no backlinks gains no section', () => {
	assertEquals(renderBacklinks([]), '');
});

Deno.test('backlinks are sorted and capped', () => {
	const entries = Array.from({ length: MAX_BACKLINKS + 4 }, (_, index) => ({
		title: `Note ${String(index).padStart(2, '0')}`,
		excerpt: `entry ${index}`,
	}));
	const section = renderBacklinks(entries);
	// Deterministic order: the hash must not depend on the API's page order.
	assertEquals(section.includes('[[Note 00]]'), true);
	assertEquals(section.includes(`[[Note ${MAX_BACKLINKS + 3}]]`), false);
	assertEquals(
		section.includes(`全图共被 ${MAX_BACKLINKS + 4} 篇笔记引用`),
		true,
	);
});

Deno.test('a backlink excerpt drops macros and markup', () => {
	const text = backlinkExcerpt(
		'{{[[TODO]]}} 读了 ![图](https://x/y.png) [笔记](https://a/b) 的 **第 3 章** ((abc123))',
	);
	assertEquals(text, '读了 笔记 的 第 3 章');
});

Deno.test('a breadcrumb drops the component macro in its ancestors', () => {
	// Real graph: a kanban column holds the block, so a breadcrumb built from
	// the raw string reads `[{{[[kanban]]}} > 昨天的记录]`.
	const page = pageOf([
		block('dddddddd', '十月', { order: 0 }),
		block('cccccccc', '中间层', { parent: 'dddddddd', order: 0 }),
		block('bbbbbbbb', '{{[[kanban]]}} 昨天的记录', {
			parent: 'cccccccc',
			order: 0,
		}),
		block('aaaaaaaa', '写完了', { parent: 'bbbbbbbb', order: 0 }),
	]);

	const content = renderPageContent(page);

	assertEquals(content.includes('{{'), false);
	assertEquals(content.includes('[中间层 > 昨天的记录] 写完了'), true);
});

Deno.test('a block reference is expanded from text the pull carried along', () => {
	// The short poll reads only the edited page; the referenced block lives on a
	// page it never reads, so the text has to come from `refTexts`.
	const page: RoamPage = {
		...pageOf([block('a', 'see ((historic1))', { order: 0 })]),
		refTexts: { historic1: 'the decision we made in March' },
	};
	const content = renderPageContent(page);
	assertEquals(content.includes('see the decision we made in March'), true);
	assertEquals(content.includes('((historic1))'), false);
	assertEquals(content.includes('↳'), false);
});

Deno.test('media components become clickable lines', () => {
	const content = renderPageContent(pageOf([
		block('a', '{{[[video]]: https://youtu.be/x}}', { order: 0 }),
		block('b', '{{audio: https://example.com/p.mp3}}', { order: 1 }),
		block('c', '{{[[diagram]]}}', { order: 2 }),
	]));
	assertEquals(content.includes('[🎥 嵌入视频](https://youtu.be/x)'), true);
	assertEquals(
		content.includes('[🎵 嵌入音频](https://example.com/p.mp3)'),
		true,
	);
	assertEquals(content.includes('📊 [架构/流程图]'), true);
});

Deno.test('cloze deletions keep the answer and drop the card syntax', () => {
	const content = renderPageContent(pageOf([
		block('a', 'Einstein was born in {{c1::1879}}', { order: 0 }),
		block('b', '{{cloze: memory point}}', { order: 1 }),
	]));
	assertEquals(content.includes('Einstein was born in ==1879=='), true);
	assertEquals(content.includes('==memory point=='), true);
});

Deno.test('a table component becomes a readable label', () => {
	const content = renderPageContent(pageOf([
		block('a', '{{[[table]]}}', { order: 0 }),
	]));
	assertEquals(content.includes('📊 [表格视图]'), true);
});

Deno.test('a quoted block drops its macros instead of copying them', () => {
	const content = renderPageContent(
		pageOf([
			block('a', 'see ((b4sT1))', { order: 0 }),
		]),
		{
			blockText: new Map([['b4sT1', '{{[[DONE]]}} ship the release']]),
		},
	);
	assertEquals(content.includes('see [DONE] ship the release'), true);
	assertEquals(content.includes('((b4sT1))'), false);
	assertEquals(content.includes('↳'), false);
});
