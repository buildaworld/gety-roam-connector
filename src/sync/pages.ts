/**
 * The page walk.
 *
 * A poll reads pages, writes the ones whose content changed, and then deletes
 * the ones that disappeared. Reads cannot page: Roam's datalog has no usable
 * cursor (`:limit` returns the first rows again, `(compare ?uid ?cursor)` is
 * read as a binding, `(> ?uid ?cursor)` filters nothing), so a walk asks for the
 * whole graph at once and `:limit` acts as a cap, not an offset.
 *
 * That cap is why the walk has phases. A capped read is not evidence that the
 * rest of the graph is gone, so when it fills the limit the deletion pass runs
 * from the cheaper uid walk instead.
 */

import type { PollResult } from '@gety-ai/connector-sdk';
import { del, upsert } from '@gety-ai/connector-sdk';
import type { SyncInputs } from '../config.ts';
import { buildPageDoc, isStyleRefTitle, pageHashInput } from '../docs.ts';
import { PAGE_READ_LIMIT, type RoamClient } from '../roam/client.ts';
import { fingerprint } from '../roam/identity.ts';
import {
	hotDailyNoteUids,
	isDailyNoteUid,
	type OpenTarget,
} from '../roam/links.ts';
import { collectRefUids } from '../roam/parse.ts';
import {
	collectBlockText,
	renderBacklinks,
	renderPageContentWithUids,
} from '../roam/render.ts';
import type { RoamBlock, RoamPage } from '../roam/types.ts';
import {
	maxNullable,
	mergeSnapshots,
	mergeUids,
	pruneSnapshot,
	type RoamState,
} from '../state.ts';
import { pollAttachments } from '../attachments/poll.ts';
import { collectAttachments } from '../attachments/refs.ts';
import { isAttributeError } from '../roam/client.ts';
import {
	applyPage,
	type BacklinkIndex,
	cloneIndex,
	dropPage,
	emptyIndex,
} from './backlinks.ts';
import { namespaceForQuery } from './namespace.ts';

/**
 * How many pages the cheap probe is willing to read.
 *
 * The window is filtered by creation time in the database, so filling it means
 * there really are that many new pages — and then a full walk is the only way
 * to be sure nothing is missed.
 */
const NEW_PAGE_READ_LIMIT = 200;

/**
 * Pages per request during a full walk.
 *
 * 150 pages measured at 0.53 MB on a real graph (heavier pages reach 1.8 MB per
 * 100), so a reset costs one small retry instead of the whole 13 MB walk.
 */
export const PAGE_CHUNK_SIZE = 150;

/** One document write, as the SDK's `upsert` builds it. */
type WireDocUpdate = ReturnType<typeof upsert>;

/** Documents per frame when a walk has a lot to hand over. */
const YIELD_BATCH_SIZE = 100;

/**
 * How many edited pages a short poll accepts before giving up on being short.
 * Past this a full read is cheaper than pulling hundreds of pages one by one.
 */
export const EDIT_PROBE_LIMIT = 100;

/** How many stale backlink sections one short poll repairs. */
export const MAX_REFRESH_PER_POLL = 20;

export type WalkContext = {
	client: RoamClient;
	inputs: SyncInputs;
	graph: string;
	signal: AbortSignal;
	/** Host-resolved home and connector data directories (fallback: env). */
	homeDir?: string;
	dataDir?: string;
	state: RoamState;
	/** The last walk was complete and recent, so a short poll suffices. */
	probeNewPages: boolean;
};

/** The page scope shared by the page walk and attachment collection. */
export function isIndexablePage(
	page: RoamPage,
	includeDailyNotes: boolean,
): boolean {
	if (!includeDailyNotes && isDailyNoteUid(page.uid)) return false;
	if (page.blocks.length === 0 && isStyleRefTitle(page.title)) return false;
	return true;
}

export type PagePlan = {
	updates: ReturnType<typeof upsert>[];
	seen: string[];
	snapshot: Record<string, string>;
	watermark: number | null;
	/** Newest `edit/time` this plan read, for the next edit probe. */
	editedWatermark: number | null;
	/** uid → title for the pages this plan read, kept across polls. */
	titles: Record<string, string>;
	/** The edge index after this walk, to be stored back in the state. */
	backlinks: BacklinkIndex;
	/**
	 * Pages whose document this walk rewrote. Their attachments are the only
	 * ones whose bytes can have changed, so they are the only ones a probe is
	 * worth sending for.
	 */
	changed: string[];
	/**
	 * Pages whose backlink section is now out of date but that this poll did not
	 * read. A short poll has no way to rewrite them, so the next poll reads them
	 * by uid and lets the hash difference do the work.
	 */
	refresh: string[];
};

/**
 * Which pages need writing, and the snapshot that says so.
 *
 * Every page is fingerprinted even when nothing changes: the hash is what the
 * next poll compares against, so skipping the work here would just move it.
 */
export async function buildPagePlan(
	pages: readonly RoamPage[],
	options: {
		snapshot: Record<string, string>;
		watermark: number | null;
		includeDailyNotes: boolean;
		graph: string;
		openTarget: OpenTarget;
		/**
		 * Titles learned on earlier polls. A short poll reads a handful of new
		 * pages, so a link to a page created years ago has no title in this walk.
		 */
		knownTitles?: Record<string, string>;
		/** Newest edit time already planned, so a short poll keeps it. */
		editedWatermark?: number | null;
		/** Edges learned on earlier polls; a short poll adds to them. */
		backlinks?: BacklinkIndex;
		/** Drop every edge and rebuild from this walk (a complete read). */
		rebuildBacklinks?: boolean;
		signal?: AbortSignal;
	},
): Promise<PagePlan> {
	const snapshot: Record<string, string> = {};
	const titles: Record<string, string> = {};
	const seen: string[] = [];
	const updates: PagePlan['updates'] = [];
	const changed: string[] = [];
	let watermark = options.watermark;
	let editedWatermark = options.editedWatermark ?? null;
	// Built once for the whole walk: a block reference can point anywhere in the
	// graph, so a per-page map would resolve almost nothing.
	const blockText = collectBlockText(pages);
	// A page's own text is often two lines; what makes it worth retrieving is
	// what the rest of the graph says about it. A complete walk rebuilds the
	// index (which also clears edges of pages deleted while we were off); a
	// short poll folds in only the pages it read.
	const backlinks = options.rebuildBacklinks
		? emptyIndex()
		: cloneIndex(options.backlinks);
	const read = new Set(pages.map((page) => page.uid));
	const refresh = new Set<string>();
	for (const page of pages) {
		// A target that gained or lost a reference has a stale section, and this
		// poll can only fix it if it read that target too.
		const before = options.rebuildBacklinks
			? null
			: new Set(options.backlinks?.page_refs[page.uid] ?? []);
		// Every page read, including the ones excluded below: their references
		// still exist in the graph even when they are not indexed themselves.
		applyPage(backlinks, page);
		if (before == null) continue;
		for (const target of changedTargets(before, backlinks, page.uid)) {
			if (!read.has(target)) refresh.add(target);
		}
	}
	// Same reason: a reference is stored as a uid, and only pages read in this
	// walk can be named.
	const titleByUid = new Map(pages.map((page) => [page.uid, page.title]));

	for (const page of pages) {
		if (options.signal?.aborted) {
			throw new DOMException('Aborted', 'AbortError');
		}
		// Excluded before `seen` and the watermark so an excluded page cannot
		// keep the walk looking incomplete.
		if (!isIndexablePage(page, options.includeDailyNotes)) {
			continue;
		}

		seen.push(page.uid);
		titles[page.uid] = page.title;
		// Titles travel with the refs, so a page that names a page this walk never
		// read still teaches us what that uid is called — a free, growing index.
		for (const [uid, title] of Object.entries(page.refTitles)) {
			if (title !== '' && titles[uid] === undefined) titles[uid] = title;
		}
		watermark = maxNullable(page.createdAtMs, watermark);
		editedWatermark = maxNullable(page.editedAtMs, editedWatermark);

		const rendered = renderPageContentWithUids(page, { blockText });
		const content = rendered.content +
			renderBacklinks(backlinks.backlinks[page.uid] ?? []);
		const hash = await fingerprint(pageHashInput(content));
		snapshot[page.uid] = hash;

		if (options.snapshot[page.uid] === hash) {
			continue;
		}
		changed.push(page.uid);
		updates.push(
			upsert(buildPageDoc({
				page,
				content,
				hash,
				lineUids: rendered.lineUids,
				graph: options.graph,
				openTarget: options.openTarget,
				linkedPages: linkedTitlesFor(
					page,
					titleByUid,
					options.knownTitles ?? {},
				),
				// Who points here, from the edge index this walk just updated.
				backlinkTitles: (backlinks.backlinks[page.uid] ?? []).map((ref) =>
					ref.title
				),
			})),
		);
	}

	return {
		updates,
		seen,
		snapshot,
		watermark,
		editedWatermark,
		titles,
		backlinks,
		changed,
		refresh: [...refresh],
	};
}

export async function* syncGraph(
	context: WalkContext,
): AsyncGenerator<PollResult, void, unknown> {
	if (context.signal.aborted) return;
	if (context.probeNewPages && context.client.capabilities.created !== false) {
		yield* probeNewPages(context);
		return;
	}

	switch (context.state.phase) {
		case 'pages':
			yield* readAllPages(context);
			return;
		case 'uids':
			yield* readUids(context);
			return;
		default:
			// An unknown phase from an older state falls through here too: the uid
			// scan has already happened, so settling deletions is safe.
			yield* settleDeletions(context);
	}
}

/** Targets this page referenced before but not now, and the other way round. */
function changedTargets(
	before: ReadonlySet<string>,
	index: BacklinkIndex,
	pageUid: string,
): string[] {
	const after = new Set(index.page_refs[pageUid] ?? []);
	const changed: string[] = [];
	for (const uid of before) {
		if (!after.has(uid)) changed.push(uid);
	}
	for (const uid of after) {
		if (!before.has(uid)) changed.push(uid);
	}
	return changed;
}

/** The state's two edge maps, in the shape the index helpers expect. */
function indexOf(state: RoamState): BacklinkIndex {
	return { page_refs: state.page_refs, backlinks: state.backlinks };
}

/** A complete read of the graph: the normal path. */
async function* readAllPages(
	context: WalkContext,
): AsyncGenerator<PollResult, void, unknown> {
	const { state, inputs, graph, client, signal } = context;
	state.seen = [];

	// The uids first, then the pages a chunk at a time: one pull of the whole
	// graph is a ~30 MB reply on a large graph, and a body that size is what a
	// flaky connection gives up on. The uid list is a few hundred kilobytes.
	const namespace = namespaceForQuery(inputs.namespace);
	const uids = await client.listPageUids({
		limit: PAGE_READ_LIMIT,
		namespace,
	});
	const pages: RoamPage[] = [];
	for (let start = 0; start < uids.length; start += PAGE_CHUNK_SIZE) {
		if (signal.aborted) return;
		const chunk = uids.slice(start, start + PAGE_CHUNK_SIZE);
		const read = await client.listPages({
			limit: chunk.length,
			namespace,
			uids: chunk,
		});
		if (signal.aborted) return;
		pages.push(...read);
	}
	if (signal.aborted) return;

	const plan = await buildPagePlan(pages, {
		snapshot: state.snapshot,
		watermark: state.created_watermark,
		includeDailyNotes: inputs.include_daily_notes,
		graph,
		openTarget: inputs.open_target,
		knownTitles: state.titles,
		editedWatermark: state.edited_watermark,
		rebuildBacklinks: true,
		signal,
	});

	state.snapshot = mergeSnapshots(state.snapshot, plan.snapshot);
	state.page_refs = plan.backlinks.page_refs;
	state.backlinks = plan.backlinks.backlinks;
	// Queued targets this poll could not reach stay queued for the next one.
	state.refresh_uids = [
		...new Set([
			...plan.refresh,
			...state.refresh_uids.slice(MAX_REFRESH_PER_POLL),
		]),
	];
	state.seen = plan.seen;
	state.known = mergeUids(state.known, plan.seen);
	state.created_watermark = plan.watermark;
	state.edited_watermark = plan.editedWatermark;
	// A complete read knows every title, so it replaces the map instead of
	// growing it with pages that may since have been renamed.
	state.titles = plan.titles;
	// Every page was rewritten from the rebuilt index, so nothing is pending.
	state.refresh_uids = [];

	if (signal.aborted) return;
	yield* emitUpdates(plan.updates);
	yield { updates: [], state: { ...state } };

	if (uids.length >= PAGE_READ_LIMIT) {
		// The read was capped, so absent uids prove nothing. Finish the walk with
		// the uid scan, which is much cheaper than reading every page again.
		state.phase = 'uids';
		yield { updates: [], state: { ...state } };
		return;
	}

	yield* finishWalk(context, pages, plan.changed);
}

/** Only pages created since the watermark, as a short poll. */
async function* probeNewPages(
	context: WalkContext,
): AsyncGenerator<PollResult, void, unknown> {
	const { state, inputs, graph, client, signal, homeDir, dataDir } = context;
	const previous = state.created_watermark;
	const namespace = namespaceForQuery(inputs.namespace);
	const window = { limit: NEW_PAGE_READ_LIMIT, namespace };

	let pages: RoamPage[];
	try {
		pages = await client.listPages(
			previous == null ? window : { ...window, sinceCreatedMs: previous },
		);
	} catch (error) {
		// A graph that refuses the filtered form is still worth a short poll; the
		// client-side test below keeps it correct, just less precise.
		if (!isAttributeError(error)) {
			throw error;
		}
		pages = await client.listPages(window);
	}

	if (signal.aborted) return;
	const byUid = new Map<string, RoamPage>();
	const fresh = pages.filter((page: RoamPage) =>
		previous == null || page.createdAtMs == null || page.createdAtMs > previous
	);
	for (const page of fresh) byUid.set(page.uid, page);

	// Creation time alone answers "what did I start writing"; it never answers
	// "what did I add to a page I made last year", which is how a daily journal
	// is actually used. This second probe closes that gap.
	if (client.capabilities.edited !== false && state.edited_watermark != null) {
		try {
			const edited = await client.listPages({
				limit: EDIT_PROBE_LIMIT,
				namespace,
				sinceEditedMs: state.edited_watermark,
			});
			if (edited.length >= EDIT_PROBE_LIMIT) {
				yield* readAllPages(context);
				return;
			}
			for (const page of edited) {
				// The reply may carry edit times the query did not ask for; those
				// read as null and are simply kept.
				if (
					page.editedAtMs != null &&
					page.editedAtMs > (state.edited_watermark ?? 0)
				) {
					byUid.set(page.uid, page);
				}
			}
		} catch (error) {
			if (!isAttributeError(error)) throw error;
		}
	}

	// Today's journal is where most writing happens, and its uid is a date:
	// reading it costs one tiny query instead of waiting for the edit probe to
	// catch up. An unchanged page is dropped by the hash comparison below.
	if (inputs.include_daily_notes) {
		for (const uid of hotDailyNoteUids(new Date())) {
			if (byUid.has(uid)) continue;
			try {
				const page = await client.findPage(uid);
				if (page != null) byUid.set(page.uid, page);
			} catch (error) {
				// A hot probe that fails must not take the poll down with it.
				if (!isAttributeError(error)) throw error;
			}
		}
	}

	// Pages whose inbound list changed in an earlier short poll: they still show
	// the old section, and only a read can rewrite them.
	const refreshQueue = state.refresh_uids.slice(0, MAX_REFRESH_PER_POLL);
	for (const uid of refreshQueue) {
		if (byUid.has(uid)) continue;
		try {
			const page = await client.findPage(uid);
			if (page != null) byUid.set(page.uid, page);
		} catch (error) {
			// A queued page that cannot be read is dropped: it is either gone or
			// the graph refuses the read, and neither fixes itself by retrying.
			if (!isAttributeError(error)) throw error;
		}
	}

	if (pages.length >= NEW_PAGE_READ_LIMIT) {
		// The window filled up, so the probe cannot be trusted as a full index.
		yield* readAllPages(context);
		return;
	}

	if (signal.aborted) return;
	const plan = await buildPagePlan([...byUid.values()], {
		snapshot: state.snapshot,
		watermark: state.created_watermark,
		includeDailyNotes: inputs.include_daily_notes,
		graph,
		openTarget: inputs.open_target,
		knownTitles: state.titles,
		editedWatermark: state.edited_watermark,
		// A short poll only read a few pages, so its edges are merged into the
		// ones learned before instead of replacing them.
		backlinks: { page_refs: state.page_refs, backlinks: state.backlinks },
		signal,
	});

	// The probe is not a complete index, so the snapshot only grows here and
	// `snapshot_authoritative` keeps whatever the last full walk decided.
	state.snapshot = mergeSnapshots(state.snapshot, plan.snapshot);
	state.page_refs = plan.backlinks.page_refs;
	state.backlinks = plan.backlinks.backlinks;
	// Queued targets this poll could not reach stay queued for the next one.
	state.refresh_uids = [
		...new Set([
			...plan.refresh,
			...state.refresh_uids.slice(MAX_REFRESH_PER_POLL),
		]),
	];
	state.known = mergeUids(state.known, plan.seen);
	state.created_watermark = plan.watermark;
	state.edited_watermark = plan.editedWatermark;
	state.titles = { ...state.titles, ...plan.titles };
	state.seen = [];
	state.phase = 'pages';

	if (signal.aborted) return;
	yield* emitUpdates(plan.updates);
	yield { updates: [], state: { ...state } };
	if (signal.aborted) return;

	// A short poll still has attachments to deal with: the pages it just read may
	// have gained a file, and a record left pending by an earlier poll needs
	// another attempt. Without this the image someone pasted would wait for the
	// next full scan, two hours away.
	const posted = [...byUid.values()];
	const eligiblePosted = posted.filter((page) =>
		isIndexablePage(page, inputs.include_daily_notes)
	);
	yield* pollAttachments(
		state,
		inputs,
		eligiblePosted.flatMap((page) => collectAttachments(page)),
		{
			graph,
			signal,
			homeDir,
			dataDir,
			// Titles from the whole graph, not just this poll: a retried record
			// belongs to a page that was not read, and its lineage header must
			// still name that page.
			pageTitles: new Map([
				...Object.entries(state.titles),
				...eligiblePosted.map((page) =>
					[page.uid, page.title] as [string, string]
				),
			]),
			pageUpdatedAt: new Map(
				eligiblePosted.map((page) => [page.uid, page.editedAtMs]),
			),
			openTarget: inputs.open_target,
			// A page this poll read but did not change cannot have gained a file,
			// so nothing on it is worth a probe.
			changedPages: new Set(plan.changed),
			client,
		},
		false,
	);
}

/** The deletion pass of a capped read: uids only, no content. */
async function* readUids(
	context: WalkContext,
): AsyncGenerator<PollResult, void, unknown> {
	const uids = await context.client.listPageUids({
		limit: PAGE_READ_LIMIT,
		namespace: namespaceForQuery(context.inputs.namespace),
	});

	context.state.seen = mergeUids(context.state.seen, uids);
	context.state.phase = 'uid_prune';

	yield { updates: [], state: { ...context.state } };
}

async function* settleDeletions(
	context: WalkContext,
): AsyncGenerator<PollResult, void, unknown> {
	const { state, inputs } = context;
	const live = new Set(state.seen);
	const deletions = inputs.enable_deletes
		? state.known.filter((uid) => !live.has(uid)).sort()
		: [];
	const gone = new Set(deletions);
	// Edges die with the page even when deletions are disabled: the blocks that
	// carried them are gone from the graph, so nothing can bring them back.
	for (const uid of state.known) {
		if (!live.has(uid)) dropPage(indexOf(state), uid);
	}

	state.snapshot = pruneSnapshot(state.snapshot, state.seen);
	state.known = state.known.filter((uid) => !gone.has(uid)).sort();
	state.phase = 'pages';
	state.seen = [];
	state.snapshot_authoritative = true;
	state.last_full_scan_poll = state.polls;
	state.refresh_uids = [];

	yield { updates: deletions.map((uid) => del(uid)), state: { ...state } };
}

/** The last step of a complete walk. */
async function* finishWalk(
	context: WalkContext,
	pages: readonly RoamPage[],
	/** Pages whose document this walk rewrote; see `pollAttachments`. */
	changed: readonly string[],
): AsyncGenerator<PollResult, void, unknown> {
	const { state, inputs, graph, signal, client, homeDir, dataDir } = context;
	const live = new Set(state.seen);
	const deletions = inputs.enable_deletes
		? state.known.filter((uid) => !live.has(uid)).sort()
		: [];

	if (signal.aborted) return;
	// Deletions are yielded first so the index never holds both a removed page
	// and its attachments.
	if (deletions.length > 0) {
		yield { updates: deletions.map((uid) => del(uid)), state: { ...state } };
	}

	const gone = new Set(deletions);
	// A complete walk rebuilt the index from the pages that exist, but a page
	// that vanished can still sit in other pages' `page_refs`; its own inbound
	// list has no document left to appear on.
	for (const uid of state.known) {
		if (!live.has(uid)) dropPage(indexOf(state), uid);
	}
	state.known = state.known.filter((uid) => !gone.has(uid)).sort();
	state.snapshot = pruneSnapshot(state.snapshot, [...live]);

	const eligiblePages = pages.filter((page) =>
		isIndexablePage(page, inputs.include_daily_notes)
	);
	if (signal.aborted) return;
	const pageTitles = new Map(
		eligiblePages.map((page) => [page.uid, page.title]),
	);
	yield* pollAttachments(
		state,
		inputs,
		eligiblePages.flatMap((page) => collectAttachments(page)),
		{
			graph,
			signal,
			homeDir,
			dataDir,
			pageTitles,
			pageUpdatedAt: new Map(
				eligiblePages.map((page) => [page.uid, page.editedAtMs]),
			),
			openTarget: inputs.open_target,
			changedPages: new Set(changed),
			client,
		},
		// Every page was read, so an attachment that is no longer referenced can
		// be deleted.
		true,
	);

	state.phase = 'pages';
	state.seen = [];
	state.snapshot_authoritative = true;
	state.last_full_scan_poll = state.polls;

	yield { updates: [], state: { ...state } };
}

export type { RoamBlock };

/**
 * The titles of everything a page links to.
 *
 * The walk's own map only names pages it read, so refs to a daily note that was
 * filtered out, or to a page in another namespace, would vanish; the title the
 * pull carried is the fallback that keeps them.
 */
function linkedTitlesFor(
	page: RoamPage,
	titleByUid: ReadonlyMap<string, string>,
	knownTitles: Record<string, string>,
): string[] {
	const titles: string[] = [];
	for (const uid of collectRefUids(page)) {
		const title = page.refTitles[uid] ?? titleByUid.get(uid) ??
			knownTitles[uid];
		if (title !== undefined) {
			titles.push(title);
		}
	}
	return titles;
}

/**
 * Hand the documents over in batches rather than one array.
 *
 * A first walk of a large graph builds thousands of documents at once; passing
 * them through IPC in a single frame makes the host's index writer stall while
 * it ingests the whole burst. The yield between batches lets it drain.
 */
async function* emitUpdates(
	updates: readonly WireDocUpdate[],
): AsyncGenerator<PollResult, void, unknown> {
	for (let index = 0; index < updates.length; index += YIELD_BATCH_SIZE) {
		yield { updates: updates.slice(index, index + YIELD_BATCH_SIZE) };
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
}
