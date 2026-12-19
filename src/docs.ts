/**
 * The documents Gety indexes.
 *
 * One page is one document, plus one document per attachment. `metadata.url` is
 * what Gety opens when a result is clicked, so it always points at the Roam app
 * — the page itself, or the block that holds an attachment — never at a raw
 * download URL.
 *
 * The metadata is what makes a hit useful before the document is read: which
 * page a block lives on, what date a daily note is for, which namespace it sits
 * in, and which other pages it links to. Those are filters and facets for the
 * search layer, not decoration.
 */

import type { WireDoc } from '@gety-ai/connector-sdk';
import { attachmentDocId, type AttachmentRef } from './attachments/refs.ts';
import { ATTACHMENT_DOC_TYPE, DOC_TYPE } from './state.ts';
import {
	buildBlockUrl,
	buildPageUrl,
	isDailyNoteUid,
	type OpenTarget,
	parseDailyNoteUid,
} from './roam/links.ts';
import { namespaceOf } from './roam/titles.ts';
import type { BlockLineUid } from './roam/render.ts';
import type { RoamPage } from './roam/types.ts';
import { toRfc3339 } from './roam/values.ts';

/**
 * A page this large is not a note anybody reads; it is an import accident, and
 * handing it to the host risks a multi-megabyte IPC frame.
 */
export const MAX_PAGE_CONTENT_BYTES = 4 * 1024 * 1024;

/**
 * Bumped whenever the metadata of a page document changes meaning.
 *
 * The snapshot compares content hashes, so a metadata-only correction would
 * never reach a document Gety already holds. Folding the version into the hash
 * input re-emits every page once, and only once: the next poll digests the same
 * string and finds it unchanged.
 *
 * v2: `metadata.backlinks` lists the pages that reference this one (it used to
 * hold the uids this page references, self included).
 * v3: `metadata.block_uids` maps rendered 1-based line numbers to block uids.
 * v4: `((uid))` block references render as their expanded text only.
 * v5: Roam style-macro stripping only matches presentation prefixes; normal hyphenated tags survive and re-emit once.
 */
export const PAGE_DOC_VERSION = 5;

/**
 * Cap for the `metadata.block_uids` map, in UTF-8 JSON bytes. Gety 0.8.0
 * returns metadata untouched through `gety doc` (a 32 KB page metadata was
 * verified round-trip) and documents a 10 MB cap only for document content;
 * 16 KiB keeps even huge pages comfortably below any IPC/metadata ceiling.
 */
export const MAX_BLOCK_UIDS_BYTES = 16 * 1024;

/** What the page snapshot hashes: the rendered body, tagged with its shape. */
export function pageHashInput(content: string): string {
	return `v${PAGE_DOC_VERSION}:${content}`;
}

/** Cut to a byte budget without splitting a UTF-8 character. */
export function truncateToBytes(
	text: string,
	maxBytes: number,
): { text: string; truncated: boolean } {
	const limit = Math.max(0, Math.floor(maxBytes));
	// Four bytes per character is the worst case, so slicing a character count
	// this much larger always covers the byte limit without encoding the whole
	// string just to throw it away.
	const candidate = text.length > limit * 2 ? text.slice(0, limit * 2) : text;
	const bytes = new TextEncoder().encode(candidate);
	if (bytes.length <= limit && candidate.length === text.length) {
		return { text, truncated: false };
	}
	const head = new TextDecoder('utf-8').decode(bytes.subarray(0, limit))
		.replace(/\uFFFD+$/, '');
	return { text: head, truncated: true };
}

export function buildPageDoc(options: {
	page: RoamPage;
	content: string;
	hash: string;
	graph: string;
	openTarget?: OpenTarget;
	/**
	 * Titles of the pages this one references, resolved by the caller against
	 * the pages it actually read. A reference outside the walk cannot be named,
	 * and a uid in the index is worse than nothing.
	 */
	linkedPages?: readonly string[];
	/**
	 * The pages that reference this one, named. Named rather than keyed by uid:
	 * the field is a facet for search, and nobody filters on a uid.
	 */
	backlinkTitles?: readonly string[];
	/**
	 * Rendered block line -> uid pairs (1-based lines of `content` before the
	 * daily-note header and backlinks are applied here).
	 */
	lineUids?: readonly BlockLineUid[];
}): WireDoc {
	const { page, content, hash, graph, openTarget = 'desktop' } = options;
	const createdAt = toRfc3339(page.createdAtMs);
	// Gety orders and filters by this; without it every page looks as if it
	// changed the moment it was indexed.
	const updatedAt = toRfc3339(page.editedAtMs) ?? createdAt;
	const backlinks = inboundTitles(options.backlinkTitles ?? [], page.title);
	const linkedPages = linkedTitles(options.linkedPages ?? [], page.title);
	const namespace = namespaceOf(page.title);
	const dailyDate = parseDailyNoteUid(page.uid);
	// Roam titles a daily note "October 19th, 2026", which no Chinese query will
	// ever match; the ISO form goes in the title and again in the body.
	const capped = truncateToBytes(
		dailyDate == null ? content : withDailyHeader(content, dailyDate),
		MAX_PAGE_CONTENT_BYTES,
	);
	const body = capped.text;
	const title = dailyDate == null
		? page.title
		: `${page.title} (${dailyDate} 每日笔记)`;
	const blockUids = buildBlockUidMap(
		options.lineUids ?? [],
		body,
		dailyDate == null ? 0 : 2,
	);

	return {
		id: page.uid,
		title,
		content: body,
		content_format: 'markdown',
		doc_type: DOC_TYPE,
		...(updatedAt == null ? {} : { doc_updated_at: updatedAt }),
		original_file_size: content.length,
		metadata: {
			url: buildPageUrl(graph, page.uid, openTarget),
			web_url: buildPageUrl(graph, page.uid, 'web'),
			app_url: buildPageUrl(graph, page.uid, 'desktop'),
			graph,
			uid: page.uid,
			type: isDailyNoteUid(page.uid) ? 'daily_note' : 'page',
			block_count: page.blocks.length,
			content_hash: hash,
			...(createdAt == null ? {} : { created_at: createdAt }),
			// ISO, so a daily note sorts and ranges with the rest of the corpus
			// instead of needing the localized title parsed back out.
			...(dailyDate == null ? {} : { daily_date: dailyDate }),
			...(namespace == null ? {} : {
				namespace: namespace.name,
				namespace_path: namespace.path,
			}),
			...(linkedPages.length === 0 ? {} : {
				linked_pages: linkedPages.join(' '),
			}),
			...(backlinks.length === 0 ? {} : { backlinks: backlinks.join(' ') }),
			...(blockUids.map == null ? {} : { block_uids: blockUids.map }),
			...(blockUids.truncated ? { block_uids_truncated: true } : {}),
			...(capped.truncated ? { truncated: true } : {}),
		},
	};
}

/**
 * Build the compact line -> uid map while honouring the byte cap. Only lines
 * that survived the body truncation are kept; the daily-note header inserts two
 * lines after the H1, so block line numbers shift by two on daily notes.
 */
function buildBlockUidMap(
	lineUids: readonly BlockLineUid[],
	body: string,
	lineShift: number,
): { map?: Record<string, string>; truncated: boolean } {
	if (lineUids.length === 0) return { truncated: false };
	const bodyLines = body.split('\n').length;
	const encoder = new TextEncoder();
	const map: Record<string, string> = {};
	let bytes = 2; // "{}"
	let truncated = false;
	for (const [rawLine, uid] of lineUids) {
		const line = rawLine + lineShift;
		if (line > bodyLines) continue;
		const key = String(line);
		const entryBytes = encoder.encode(
			`${JSON.stringify(key)}:${JSON.stringify(uid)}`,
		).length;
		const separator = Object.keys(map).length === 0 ? 0 : 1;
		if (bytes + separator + entryBytes > MAX_BLOCK_UIDS_BYTES) {
			truncated = true;
			break;
		}
		map[key] = uid;
		bytes += separator + entryBytes;
	}
	return { map, truncated };
}

/**
 * The names of the pages that link here, deduped and without this page's own
 * name: a page that mentions its own title is not referencing itself.
 */
function inboundTitles(
	titles: readonly string[],
	ownTitle: string,
): string[] {
	const unique = new Set<string>();
	for (const title of titles) {
		const trimmed = title.trim();
		if (trimmed !== '' && trimmed !== ownTitle) unique.add(trimmed);
	}
	return [...unique].sort();
}

/**
 * An attachment, filed under the page it sits on.
 *
 * `parent_id` is the page so a search result can be read in context, and the
 * block uid (when the reference came from a known block) makes the link land on
 * the line that holds the file.
 *
 * The title prefers the link text the author wrote — `![Q3 预算](…)` says more
 * than `kR2xF9.png` — and falls back to the file name.
 */
export function buildAttachmentDoc(options: {
	ref: AttachmentRef;
	text: string;
	/** How the text was obtained: always the engine inside Gety. */
	method: 'engine';
	pageTitle: string;
	graph: string;
	fileSize: number;
	/** When the owning page was last edited; attachments have no clock of it own. */
	updatedAtMs?: number | null;
	openTarget?: OpenTarget;
}): WireDoc {
	const { ref, text, method, pageTitle, graph, fileSize } = options;
	const openTarget = options.openTarget ?? 'desktop';
	const label = ref.alias ?? ref.name;
	const title = pageTitle === '' ? label : `${label} — ${pageTitle}`;
	const lineage = pageTitle === '' ? {} : {
		// The attachment's own body has no idea which page it came from; the
		// header makes the chunk self-describing when it is retrieved alone.
		page_url: buildPageUrl(graph, ref.pageUid, openTarget),
		page_title: pageTitle,
	};

	const updatedAt = toRfc3339(options.updatedAtMs ?? null);
	const header = attachmentHeader(pageTitle, ref.blockUid);
	return {
		id: attachmentDocId(ref.pageUid, ref.url),
		title,
		// The text alone does not say where it came from, and a chunk retrieved
		// on its own cannot be opened by the reader without that context.
		content: header === '' ? text : `${header}${text}`,
		content_format: header === '' ? 'plaintext' : 'markdown',
		doc_type: ATTACHMENT_DOC_TYPE,
		...(updatedAt == null ? {} : { doc_updated_at: updatedAt }),
		parent_id: ref.pageUid,
		original_file_size: fileSize,
		metadata: {
			url: ref.blockUid == null
				? buildPageUrl(graph, ref.pageUid, openTarget)
				: buildBlockUrl(graph, ref.blockUid, openTarget),
			web_url: buildPageUrl(graph, ref.pageUid, 'web'),
			app_url: buildPageUrl(graph, ref.pageUid, 'desktop'),
			file_url: ref.url,
			...lineage,
			graph,
			page_uid: ref.pageUid,
			attachment_name: ref.name,
			attachment_kind: ref.kind,
			extraction: method,
		},
	};
}

/**
 * The one-line provenance block that opens an attachment document.
 *
 * Kept short on purpose: it repeats for every attachment of a page, so a long
 * preamble would weigh more than the text it introduces.
 */
const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];

/**
 * `> 📅 日期: 2026-10-19 | 星期: 一` right under the heading.
 *
 * The date is already a metadata field; repeating it in the text is what makes
 * a chunk that is retrieved on its own answer "what did I write on the 19th".
 */
function withDailyHeader(content: string, isoDate: string): string {
	const header = `> 📅 **日期**: ${isoDate} | **星期**: ${weekdayOf(isoDate)}`;
	if (!content.startsWith('# ')) {
		return `${header}\n\n${content}`;
	}
	const end = content.indexOf('\n');
	return `${content.slice(0, end)}\n\n${header}${content.slice(end)}`;
}

function weekdayOf(isoDate: string): string {
	const date = new Date(`${isoDate}T00:00:00Z`);
	if (Number.isNaN(date.getTime())) return '';
	return WEEKDAYS[date.getUTCDay()] ?? '';
}

function attachmentHeader(pageTitle: string, blockUid?: string): string {
	if (pageTitle === '' && blockUid == null) return '';
	const lines = [pageTitle === '' ? null : `> Roam page: [[${pageTitle}]]`]
		.filter((line): line is string => line != null);
	if (blockUid != null) lines.push(`> Block: ((${blockUid}))`);
	return `${lines.join('\n')}\n\n`;
}

/**
 * The reference set, deduped and without self-references.
 *
 * A page that mentions its own title is not linking to itself in any useful
 * sense, and the field is a facet — duplicates would only inflate it.
 */
/**
 * Roam's styling refs live in the same `:block/refs` list as real pages:
 * `#.bg-red-200` and `#c-red` become references to pseudo-pages named after the
 * class or the colour. They are not notes, and listing them in `linked_pages`
 * buries the two or three pages that actually matter under style noise.
 */
const STYLE_REF_PATTERN = /^(?:\.|r?c-|bc-|bg-|text-|hover:)/i;

export function isStyleRefTitle(title: string): boolean {
	return STYLE_REF_PATTERN.test(title.trim());
}

function linkedTitles(
	titles: readonly string[],
	ownTitle: string,
): string[] {
	const unique = new Set<string>();
	for (const title of titles) {
		const trimmed = title.trim();
		if (trimmed !== '' && trimmed !== ownTitle && !isStyleRefTitle(trimmed)) {
			unique.add(trimmed);
		}
	}
	return [...unique].sort();
}
