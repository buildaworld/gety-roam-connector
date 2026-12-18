/**
 * Page content as Markdown.
 *
 * Roam blocks are already an outline, so the renderer is mostly a serialiser:
 * block text is emitted on a bullet and only the nesting becomes indentation.
 * What it does change is the handful of Roam-specific spellings that would be
 * noise in a search index:
 *
 * - `{{[[TODO]]}}` / `{{[[DONE]]}}` become task checkboxes,
 * - `^^highlight^^` becomes `==highlight==`,
 * - `#.bg-red-200` style macros are dropped,
 * - `((uid))` block references gain the referenced text after them,
 * - SmartBlock buttons and `{{[[query]]}}` blocks become readable labels,
 * - blocks nested three or more levels deep say which outline they sit in.
 *
 * Nothing else is rewritten: a table or a bold run inside a block is text the
 * author typed, not structure this layer invents.
 */

import type { RoamBlock, RoamPage } from './types.ts';

const INDENT_WIDTH = 3;

/** Beyond this the outline stops getting wider; deeper blocks still render. */
const MAX_INDENT_LEVELS = 12;

/** Long enough to identify a referenced block, short enough not to bloat a page. */
const MAX_EXCERPT_CHARS = 200;

const INDENTS = Array.from(
	{ length: MAX_INDENT_LEVELS + 1 },
	(_, level) => ' '.repeat(level * INDENT_WIDTH),
);

const TASK_PATTERN = /^\{\{\[\[(TODO|DONE)\]\]\}\}\s*/i;

/** `#.bg-red-200`, `#c-aqua`, `#rc-red` — presentation, never content. */
const STYLE_MACRO_PATTERN = /(^|\s)#(?:\.|\w+-)[\w/-]+/g;

const BLOCK_REF_PATTERN = /\(\(([A-Za-z0-9_-]{4,})\)\)/g;

const HIGHLIGHT_PATTERN = /\^\^([^^]+)\^\^/g;

/** `{{提交周报:42SmartBlock:提交周报}}` — a button, not prose. */
const SMARTBLOCK_PATTERN = /\{\{([^{}:]+):42SmartBlock:[^{}]*\}\}/g;

/** `{{[[query]]: {and: [[todo]] [[today]]}}}` — a dynamic view. */
const QUERY_PATTERN = /\{\{\[\[query\]\]:\s*\{([^{}]*)\}\}\}/g;

/** `{{[[embed]]: ((uid))}}` — another block's body, shown inside this one. */
const EMBED_PATTERN =
	/\{\{(?:\[\[embed\]\]|embed):\s*\(\(([A-Za-z0-9_-]{4,})\)\)\}\}/gi;

/**
 * `作者:: [[卡尼曼]]` — Roam's attribute syntax.
 *
 * In Roam this line *is* a key/value fact, and models read `**作者:**` far more
 * reliably than a bare `作者::` when the chunk is retrieved on its own.
 */
const ATTRIBUTE_PATTERN =
	/^([A-Za-z0-9_\u4e00-\u9fa5][A-Za-z0-9_ .\-\u4e00-\u9fa5]{0,30})::\s+(.+)$/;

/** `[关于快思考的论述]([[思考，快与慢]])` — a link with the author's own words. */
const PAGE_ALIAS_PATTERN = /\[([^\]]+)\]\(\[\[([^\]]+)\]\]\)/g;

/** `[核心定价公式](((abc123)))` — the same, for a block. */
const BLOCK_ALIAS_PATTERN = /\[([^\]]+)\]\(\(\(([A-Za-z0-9_-]{4,})\)\)\)/g;

/** `{{calc: 100 * 1.2}}`, `{{[[kanban]]}}` — UI, not prose. */
const COMPONENT_PATTERN =
	/\{\{(?:\[\[)?(calc|kanban|pomodoro|word-count|toc|table)(?:\]\])?[^{}]*\}\}/gi;

/**
 * `{{c1::答案}}` / `{{cloze: 记忆点}}` — spaced-repetition cards.
 *
 * The braces and the card number are noise in every search and in the preview,
 * while the hidden text is the point of the sentence.
 */
const CLOZE_PATTERN = /\{\{(?:c\d+::|cloze:\s*)([^}]+)\}\}/gi;

/**
 * Media components: the URL is the only part worth keeping, and it is what
 * makes the line clickable in Gety's preview.
 */
const VIDEO_PATTERN = /\{\{(?:\[\[video\]\]|video):\s*([^{}]+)\}\}/gi;
const AUDIO_PATTERN = /\{\{(?:\[\[audio\]\]|audio):\s*([^{}]+)\}\}/gi;
const DIAGRAM_PATTERN = /\{\{(?:\[\[diagram\]\]|diagram)[^{}]*\}\}/gi;
const COMPONENT_LABELS: Record<string, string> = {
	calc: '🧮 [计算结果]',
	kanban: '🗂 [看板视图]',
	pomodoro: '⏱ [番茄钟]',
	'word-count': '🔢 [字数统计]',
	toc: '📑 [目录]',
	table: '📊 [表格视图]',
};

/**
 * `$E=mc^2$` and `$$…$$`.
 *
 * Every rewrite below works on a line of prose, and two of them would damage a
 * formula: the whitespace collapse eats significant spacing, and `$1` in a
 * replacement string is a group reference, not a dollar sign. Formulas are
 * therefore lifted out before the pipeline and put back afterwards.
 */
const LATEX_PATTERN = /(\$\$[\s\S]+?\$\$|\$[^$\n]+?\$)/g;

/** Markdown has no level past six, and Roam's own headings stop at three. */
const MAX_HEADING_LEVEL = 6;

/** How much of a referencing block a backlink shows. */
const MAX_BACKLINK_EXCERPT = 120;

/** Pages above this many references would drown out the page's own text. */
export const MAX_BACKLINKS = 12;

/** Depth from which a bare leaf block stops describing itself. */
const BREADCRUMB_FROM_LEVEL = 3;

/** How many ancestors a breadcrumb names, and how much of each. */
const BREADCRUMB_DEPTH = 2;
const MAX_BREADCRUMB_CHARS = 40;

export type RenderOptions = {
	/**
	 * Block uid -> block text, for the whole walk.
	 *
	 * A `((uid))` only names the block; without this the reference is a hash the
	 * reader (and the index) cannot use. A short poll only knows the pages it
	 * read, so an unresolved reference is left exactly as it was.
	 */
	blockText?: ReadonlyMap<string, string>;
};

/** A 1-based line number in the rendered page and the block rendered on it. */
export type BlockLineUid = [line: number, uid: string];

export type RenderedPage = {
	content: string;
	lineUids: BlockLineUid[];
};

export function renderPageContent(
	page: RoamPage,
	options: RenderOptions = {},
): string {
	return renderPageContentWithUids(page, options).content;
}

/**
 * Render the page and keep the 1-based line number of every block line.
 * The content is byte-for-byte identical to `renderPageContent`; the map is
 * only for `WireDoc.metadata` so agents can jump from a line to its block uid.
 */
export function renderPageContentWithUids(
	page: RoamPage,
	options: RenderOptions = {},
): RenderedPage {
	const { roots, childrenOf } = buildTree(page.blocks);
	// A reference inside this page can always be resolved from this page; the
	// caller's map only adds the pages it read elsewhere in the walk.
	const blockText = options.blockText ?? collectBlockText([page]);
	const lines: string[] = [`# ${normalizeText(page.title)}`, ''];
	const lineUids: BlockLineUid[] = [];
	for (const root of roots) {
		renderBlock(root, 0, [], childrenOf, lines, {
			...options,
			blockText,
		}, lineUids);
	}
	return {
		content: `${lines.join('\n').replace(/\n+$/, '')}\n`,
		lineUids,
	};
}

function renderBlock(
	block: RoamBlock,
	level: number,
	ancestors: readonly RoamBlock[],
	childrenOf: Map<string, RoamBlock[]>,
	lines: string[],
	options: RenderOptions,
	lineUids?: BlockLineUid[],
): void {
	const indent = INDENTS[Math.min(level, MAX_INDENT_LEVELS)];
	const text = normalizeText(block.string);
	const isTask = renderTask(text);
	const breadcrumb = breadcrumbOf(level, ancestors);

	if (block.heading != null && text !== '') {
		// A heading is a section boundary, so it is promoted out of the indent:
		// a `#` behind three spaces is a code block to most Markdown readers.
		// One level down, though: the page title is the document's only H1, and
		// a second H1 reads to a chunker as a second root.
		const level = Math.min(MAX_HEADING_LEVEL, block.heading + 1);
		lines.push(`${'#'.repeat(level)} ${renderText(text, options)}`);
	} else if (text === '') {
		// An empty block is Roam's paragraph separator, so it keeps its bullet.
		lines.push(`${indent}-`);
	} else if (isTask != null) {
		// The word TODO/DONE is repeated on purpose: a Markdown checkbox alone is
		// punctuation once tokenised, so "TODO" would not be searchable at all.
		lines.push(
			`${indent}- [${isTask === 'DONE' ? 'x' : ' '}] [${isTask}] ${breadcrumb}${
				renderText(text, options)
			}`,
		);
	} else {
		lines.push(`${indent}- ${breadcrumb}${renderText(text, options)}`);
	}
	if (lineUids != null) lineUids.push([lines.length, block.uid]);

	const children = childrenOf.get(block.uid);
	if (children == null) {
		return;
	}
	const path = [...ancestors, block];
	for (const child of children) {
		renderBlock(child, level + 1, path, childrenOf, lines, options, lineUids);
	}
}

/**
 * `[grandparent > parent] ` for a block deep enough to be ambiguous.
 *
 * A retriever splitting the page into chunks can hand a leaf block over with no
 * idea what it is about — "must support PKCE" says nothing on its own. The
 * ancestors are copied in, not restructured: the outline stays the outline.
 */
function breadcrumbOf(
	level: number,
	ancestors: readonly RoamBlock[],
): string {
	if (level < BREADCRUMB_FROM_LEVEL || ancestors.length === 0) {
		return '';
	}
	const named = ancestors
		.filter((block) => block.heading == null)
		.slice(-BREADCRUMB_DEPTH)
		// The same cleaning as a backlink excerpt: a breadcrumb built from raw
		// text reads `[{{[[kanban]]}} > 昨天的记录]`.
		.map((block) => truncate(backlinkExcerpt(block.string)))
		.filter((text) => text !== '');
	return named.length === 0 ? '' : `[${named.join(' > ')}] `;
}

function truncate(text: string): string {
	return text.length <= MAX_BREADCRUMB_CHARS
		? text
		: `${text.slice(0, MAX_BREADCRUMB_CHARS).trimEnd()}…`;
}

/** `{{[[TODO]]}}` at the start of a block makes the bullet a checkbox. */
function renderTask(text: string): 'TODO' | 'DONE' | null {
	const match = TASK_PATTERN.exec(text);
	return match == null ? null : match[1].toUpperCase() as 'TODO' | 'DONE';
}

/** The inline rewrites, applied in an order that keeps them from colliding. */
function renderText(text: string, options: RenderOptions): string {
	const { text: held, restore } = protectLatex(text);
	let out = held.replace(TASK_PATTERN, '');
	// TODO/DONE also appear mid-block, where there is no checkbox to attach to.
	out = out.replace(/\{\{\[\[(?:TODO|DONE)\]\]\}\}/gi, '');
	out = out.replace(SMARTBLOCK_PATTERN, '🔘 [$1]');
	out = out.replace(QUERY_PATTERN, '🔍 [Roam Query: $1]');
	out = out.replace(
		COMPONENT_PATTERN,
		(_match, name: string) =>
			COMPONENT_LABELS[name.toLowerCase()] ?? '🔧 [组件]',
	);
	out = out.replace(
		CLOZE_PATTERN,
		(_match, answer: string) => `==${answer.trim()}==`,
	);
	out = out.replace(
		VIDEO_PATTERN,
		(_match, url: string) => `[🎥 嵌入视频](${url.trim()})`,
	);
	out = out.replace(
		AUDIO_PATTERN,
		(_match, url: string) => `[🎵 嵌入音频](${url.trim()})`,
	);
	out = out.replace(DIAGRAM_PATTERN, '📊 [架构/流程图]');
	out = out.replace(EMBED_PATTERN, (_match, uid: string) => {
		const target = options.blockText?.get(uid);
		const excerpt = target == null ? '' : excerptOf(target, uid);
		return excerpt === ''
			? `📦 [嵌入块: ((${uid}))]`
			: `📦 [嵌入块] ${excerpt}`;
	});
	out = out.replace(STYLE_MACRO_PATTERN, '$1');
	out = out.replace(HIGHLIGHT_PATTERN, '==$1==');
	out = out.replace(PAGE_ALIAS_PATTERN, '$1 ([[$2]])');
	out = out.replace(BLOCK_ALIAS_PATTERN, '$1 ((($2)))');
	out = toAttribute(out);
	out = dereference(out, options.blockText);
	// Whitespace first, then the formulas back: their spacing is meaningful.
	return restore(out.replace(/\s{2,}/g, ' ').trim());
}

/**
 * Lift formulas out of the pipeline and put them back untouched.
 *
 * Placeholders use private-use characters so no pattern below can match them.
 */
function protectLatex(
	text: string,
): { text: string; restore: (value: string) => string } {
	const formulas: string[] = [];
	const held = text.replace(LATEX_PATTERN, (match) => {
		formulas.push(match);
		return `\uE000${formulas.length - 1}\uE001`;
	});
	return {
		text: held,
		restore: (value) =>
			value.replace(/\uE000(\d+)\uE001/g, (_match, index: string) => {
				return formulas[Number(index)] ?? '';
			}),
	};
}

function toAttribute(text: string): string {
	const match = ATTRIBUTE_PATTERN.exec(text);
	if (match == null) return text;
	const [, key, value] = match;
	return `**${key.trim()}:** ${value.trim()}`;
}

/**
 * `((uid))` → `((uid)) ↳ *first words of the block*`.
 *
 * The original reference is kept: it is what the author wrote, and two
 * references to the same block should still read as two references.
 */
function dereference(
	text: string,
	blockText: ReadonlyMap<string, string> | undefined,
): string {
	if (blockText == null) {
		return text;
	}
	return text.replace(BLOCK_REF_PATTERN, (match, uid: string) => {
		const target = blockText.get(uid);
		const excerpt = target == null ? '' : excerptOf(target, uid);
		return excerpt === '' ? match : `${match} ↳ *${excerpt}*`;
	});
}

function excerptOf(value: string, ownUid: string): string {
	// The excerpt is quoted into another page's text, so it cannot carry raw
	// macros: `{{[[DONE]]}}` would survive as noise in a second document.
	const text = normalizeText(value)
		.replace(/\{\{\[\[(TODO|DONE)\]\]\}\}/gi, '[$1]')
		.replace(/\{\{[^{}]*\}\}/g, '')
		.replace(BLOCK_REF_PATTERN, '')
		.replace(/\s{2,}/g, ' ')
		.trim();
	if (text === '' || text === ownUid) {
		return '';
	}
	return text.length <= MAX_EXCERPT_CHARS
		? text
		: `${text.slice(0, MAX_EXCERPT_CHARS).trimEnd()}…`;
}

/**
 * Every block's text, keyed by uid, for reference dereferencing.
 *
 * Built once per walk rather than per page: a page can reference a block that
 * lives anywhere in the graph.
 */
export function collectBlockText(
	pages: readonly RoamPage[],
): Map<string, string> {
	const text = new Map<string, string>();
	// Refs carry the text of the block they point at, so a block on a page this
	// walk never read is still expandable. A block read in full wins: its own
	// occurrence is the authoritative string.
	for (const page of pages) {
		for (const [uid, string] of Object.entries(page.refTexts ?? {})) {
			if (string !== '') text.set(uid, string);
		}
	}
	for (const page of pages) {
		for (const block of page.blocks) {
			if (block.string !== '') {
				text.set(block.uid, block.string);
			}
		}
	}
	return text;
}

/** Roam blocks are single line, but pasted newlines do happen. */
function normalizeText(value: string): string {
	return value.replace(/\s*\n\s*/g, ' ').trim();
}

/**
 * Group blocks by parent.
 *
 * A block whose parent is missing from the list is promoted to a root rather
 * than dropped: it is still content someone wrote on this page.
 */
export function buildTree(blocks: readonly RoamBlock[]): {
	roots: RoamBlock[];
	childrenOf: Map<string, RoamBlock[]>;
} {
	// A block uid can be listed twice when two parents both pull it; rendering it
	// twice would duplicate its text in the document.
	const byUid = new Map<string, RoamBlock>();
	for (const block of blocks) {
		if (!byUid.has(block.uid)) {
			byUid.set(block.uid, block);
		}
	}

	const roots: RoamBlock[] = [];
	const childrenOf = new Map<string, RoamBlock[]>();

	for (const block of byUid.values()) {
		const parent = block.parent;
		if (parent != null && parent !== block.uid && byUid.has(parent)) {
			const siblings = childrenOf.get(parent);
			if (siblings == null) {
				childrenOf.set(parent, [block]);
			} else {
				siblings.push(block);
			}
			continue;
		}
		roots.push(block);
	}

	for (const siblings of childrenOf.values()) {
		sortSiblings(siblings);
	}
	sortSiblings(roots);

	return { roots, childrenOf };
}

/** Roam's own order, with the uid as a stable tie-break. */
export function sortSiblings(siblings: RoamBlock[]): void {
	siblings.sort((a, b) => a.order - b.order || a.uid.localeCompare(b.uid));
}

export type BacklinkEntry = { title: string; excerpt: string };

/**
 * What other pages say about this one, appended as a section.
 *
 * A Roam page is often a one-line definition that a hundred journal entries
 * point at. Indexed alone it answers nothing; with its backlinks attached, the
 * retrieved chunk carries the thinking that actually happened around it.
 *
 * Entries are sorted so the document hash does not depend on the order the API
 * happened to return pages in.
 */
export function renderBacklinks(entries: readonly BacklinkEntry[]): string {
	const seen = new Set<string>();
	const unique = entries
		.filter((entry) => {
			const key = `${entry.title}\u0000${entry.excerpt}`;
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		})
		.sort((a, b) =>
			a.title === b.title
				? a.excerpt.localeCompare(b.excerpt)
				: a.title.localeCompare(b.title)
		);
	if (unique.length === 0) return '';
	const shown = unique.slice(0, MAX_BACKLINKS);
	const lines = shown.map((entry) => {
		const excerpt = truncateExcerpt(entry.excerpt, MAX_BACKLINK_EXCERPT);
		return excerpt === ''
			? `- **[[${entry.title}]]**`
			: `- **[[${entry.title}]]**: ${excerpt}`;
	});
	// The cap keeps the page readable; the count must still say how much of the
	// graph talks about it, or a hub page looks like it has twelve references.
	const label = unique.length > shown.length
		? `全图共被 ${unique.length} 篇笔记引用，显示前 ${shown.length} 篇`
		: `被 ${unique.length} 篇笔记引用`;
	return `\n### 🔗 反向链接 (${label})\n${lines.join('\n')}\n`;
}

/**
 * A referencing block, reduced to the words a reader would quote.
 *
 * Backlinks are context, not content: macros, image syntax and emphasis marks
 * cost tokens and say nothing, and a raw `{{[[TODO]]}}` in the middle of an
 * excerpt reads as noise to a model.
 */
export function backlinkExcerpt(text: string): string {
	return text
		.replace(/\{\{[^{}]*\}\}/g, ' ')
		.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
		.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
		.replace(/\(\([A-Za-z0-9_-]{4,}\)\)/g, ' ')
		.replace(/[*_`~]+/g, '')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, MAX_BACKLINK_EXCERPT);
}

function truncateExcerpt(value: string, limit: number): string {
	const text = value.replace(/\s+/g, ' ').trim();
	return text.length <= limit ? text : `${text.slice(0, limit).trimEnd()}…`;
}
