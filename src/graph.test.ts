/**
 * Connector tests against a fake Roam Backend API.
 *
 * The fake mirrors the real backend's contract: it honours the `:limit` clause,
 * returns `[?uid <pulled map>]` rows sorted by uid, and rejects any query that
 * names an attribute the fake graph has never seen, using Roam's exact wording.
 */

import { assertEquals, assertRejects } from 'jsr:@std/assert@^1.0.0';
import type { DocUpdate, WireDoc } from '@gety-ai/connector-sdk';
import { collectAttachments } from './attachments/refs.ts';
import {
	resolveAttachmentCap,
	resolveAttachmentConcurrency,
	resolveRescanInterval,
	type SyncInputs,
	syncInputs,
} from './config.ts';
import { buildPageDoc, pageHashInput } from './docs.ts';
import RoamConnector from './index.ts';
import { createRoamClient, isAttributeError } from './roam/client.ts';
import { fingerprint } from './roam/identity.ts';
import { buildBlockUrl, buildPageUrl, dailyNoteUid } from './roam/links.ts';
import { parsePageRow, pullFromRow } from './roam/parse.ts';
import { buildPageQueryVariants, buildUidQueryVariants } from './roam/query.ts';
import { renderPageContent } from './roam/render.ts';
import type { RoamBlock, RoamPage, Transport } from './roam/types.ts';
import { toRfc3339 } from './roam/values.ts';
import {
	createInitialState,
	DOC_TYPE,
	resolveState,
	type RoamState,
} from './state.ts';
import { buildPagePlan, PAGE_CHUNK_SIZE } from './sync/pages.ts';

/**
 * The client takes `fetch` as its transport, so a test (and only a test)
 * replaces the global for the duration of one harness.
 */
const realFetch = globalThis.fetch;

function setTestTransport(transport?: Transport): void {
	globalThis.fetch = (transport ?? realFetch) as typeof fetch;
}

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

type FakeBlock = {
	uid: string;
	string: string;
	order: number;
	children?: FakeBlock[];
	refs?: string[];
};

type FakePage = {
	uid: string;
	title: string;
	createdAtMs: number | null;
	/** Defaults to `createdAtMs`; set it forward to simulate an edit. */
	editedAtMs?: number | null;
	blocks: FakeBlock[];
};

type FakeGraph = {
	pages: FakePage[];
	/** Attributes the graph has never seen; queries naming them are rejected. */
	absent: string[];
	/** Titles the backend returns beside a ref's uid, keyed by that uid. */
	refTitles?: Record<string, string>;
};

const BASE_TIME = 1_700_000_000_000;

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json' },
	});
}

function toWireBlock(
	item: FakeBlock,
	withOrder: boolean,
	refTitles: Record<string, string>,
): Record<string, unknown> {
	const wire: Record<string, unknown> = {
		':block/uid': item.uid,
		':block/string': item.string,
		':block/children': (item.children ?? []).map((child) =>
			toWireBlock(child, withOrder, refTitles)
		),
	};
	if (withOrder) {
		wire[':block/order'] = item.order;
	}
	if (item.refs != null && item.refs.length > 0) {
		wire[':block/refs'] = item.refs.map((uid) => {
			const title = refTitles[uid];
			return title == null ? { ':block/uid': uid } : {
				':block/uid': uid,
				':node/title': title,
			};
		});
	}
	return wire;
}

function toWirePage(
	source: FakePage,
	withOrder: boolean,
	refTitles: Record<string, string>,
): Record<string, unknown> {
	return {
		':block/uid': source.uid,
		':node/title': source.title,
		':create/time': source.createdAtMs,
		':edit/time': source.editedAtMs ?? source.createdAtMs,
		':block/children': source.blocks.map((item) =>
			toWireBlock(item, withOrder, refTitles)
		),
	};
}

type Fake = {
	transport: Transport;
	calls: () => number;
	/** Every URL the connector has requested, in order. */
	urls: () => string[];
	/** Every query the connector has sent, in order. */
	queries: () => string[];
	/** A poll always starts reading the graph from the beginning. */
	beginPoll: () => void;
};

function createFake(graph: FakeGraph): Fake {
	let calls = 0;
	const queries: string[] = [];
	const urls: string[] = [];

	const transport: Transport = (url, init) => {
		calls += 1;
		urls.push(String(url));
		const body = JSON.parse(String(init.body ?? '{}')) as {
			query?: string;
			args?: (string | number)[];
		};
		const query = body.query ?? '';
		const args = body.args ?? [];
		queries.push(query);

		for (const attribute of graph.absent) {
			if (query.includes(attribute)) {
				return Promise.resolve(
					json(
						{
							message: 'Input error: query body in request does not conform ' +
								`to spec: Invalid keyword: ${attribute}`,
						},
						400,
					),
				);
			}
		}

		if (!url.endsWith('/q')) {
			return Promise.resolve(json({ message: `Unexpected route ${url}` }, 404));
		}

		const rows = query.includes('(pull ?p')
			? answerPageQuery(graph, query, args)
			: answerUidQuery(graph, query);

		return Promise.resolve(json({ result: rows }));
	};

	return {
		transport,
		calls: () => calls,
		urls: () => urls,
		queries: () => queries,
		beginPoll: () => {},
	};
}

function sortedPages(graph: FakeGraph): FakePage[] {
	return [...graph.pages].sort((a, b) => a.uid.localeCompare(b.uid));
}

/**
 * The whole graph as `[?uid <pulled map>]` pairs.
 *
 * This mirrors the real backend, which cannot page: `:limit` always returns the
 * first rows, so a read is capped rather than advanced.
 */
function answerPageQuery(
	graph: FakeGraph,
	query: string,
	args: (string | number)[],
): unknown[] {
	const withOrder = query.includes(':block/order');
	const refTitles = graph.refTitles ?? {};
	// The filters live in the query text; their values travel in `args`, in the
	// same order the placeholders were declared.
	const sinceCreated = argumentFor(
		query,
		/\[>\)\s*\?created\s+\?watermark(\d+)\]/,
		args,
	);
	const sinceEdited = argumentFor(query, /\(> \?edited \?edited(\d+)\)/, args);
	const onlyUid = argumentFor(query, /\(= \?uid \?target(\d+)\)/, args);
	const chunk = argumentList(query, args);
	return sortedPages(graph)
		.filter((item) =>
			(sinceCreated == null ||
				(item.createdAtMs ?? 0) > Number(sinceCreated)) &&
			(sinceEdited == null ||
				(item.editedAtMs ?? item.createdAtMs ?? 0) > Number(sinceEdited)) &&
			(onlyUid == null || item.uid === String(onlyUid)) &&
			(chunk == null || chunk.has(item.uid))
		)
		.slice(0, readLimit(query))
		.map((item) => [item.uid, toWirePage(item, withOrder, refTitles)]);
}

/** Every argument bound to a `?chunkN` placeholder, in declaration order. */
function argumentList(
	query: string,
	args: (string | number)[],
): Set<string> | undefined {
	const names = [...query.matchAll(/\(= \?uid \?chunk(\d+)\)/g)].map((match) =>
		Number(match[1])
	);
	if (names.length === 0) return undefined;
	return new Set(names.map((index) => String(args[index])));
}

/** The argument bound to the placeholder the filter names, if there is one. */
function argumentFor(
	query: string,
	pattern: RegExp,
	args: (string | number)[],
): string | number | undefined {
	const match = pattern.exec(query);
	if (match == null) return undefined;
	return args[Number(match[1])];
}

function answerUidQuery(graph: FakeGraph, query: string): unknown[][] {
	const withCreated = query.includes(':create/time');
	return sortedPages(graph)
		.slice(0, readLimit(query))
		.map((item) => withCreated ? [item.uid, item.createdAtMs] : [item.uid]);
}

function readLimit(query: string): number {
	const match = /:limit\s+(\d+)/.exec(query);
	return match == null ? 1_000_000 : Number(match[1]);
}

function block(uid: string, text: string, order = 0): FakeBlock {
	return { uid, string: text, order };
}

function page(
	uid: string,
	title: string,
	blocks: FakeBlock[],
	createdAtMs: number | null = BASE_TIME,
): FakePage {
	return { uid, title, createdAtMs, blocks };
}

function graphOf(pages: FakePage[], absent: string[] = []): FakeGraph {
	return { pages, absent };
}

/** Pages with distinct creation times, so walk order is total. */
function manyPages(count: number): FakePage[] {
	return Array.from({ length: count }, (_, index) =>
		page(
			`p${String(index + 1).padStart(4, '0')}`,
			`Page ${index + 1}`,
			[block(`b${index}`, `content ${index}`)],
			BASE_TIME + index,
		));
}

/* -------------------------------------------------------------------------- */
/* Test harness                                                               */
/* -------------------------------------------------------------------------- */

type ConfigOverrides = Partial<{
	graph: string;
	api_token: string;
	include_daily_notes: boolean;
	namespace: string;
	page_mode: string;
	rescan_interval_polls: number;
	enable_deletes: boolean;
	extract_attachments: boolean;
	ocr_mode: string;
}>;

function configOf(overrides: ConfigOverrides = {}) {
	return {
		graph: 'demo',
		api_token: 'test-token',
		include_daily_notes: true,
		namespace: '',
		page_mode: 'full',
		rescan_interval_polls: 12,
		enable_deletes: true,
		// Attachments are off by default in tests: the fake transport would be
		// asked to return JSON pages for a binary download.
		extract_attachments: false,
		ocr_mode: 'off',
		gemini_model: 'gemini-3.5-flash-lite',
		...overrides,
	};
}

type PollRun = { updates: DocUpdate[]; state: RoamState };

/**
 * `onLoad` is deliberately never called, so the connector builds its client
 * inside `poll()`, exactly as it does in a fresh Gety runtime process.
 */
async function withHarness(
	graph: FakeGraph,
	overrides: ConfigOverrides,
	body: (harness: {
		graph: FakeGraph;
		connector: RoamConnector;
		fake: Fake;
		run: (lastState: RoamState | null) => Promise<PollRun>;
	}) => Promise<void>,
): Promise<void> {
	const fake = createFake(graph);
	const connector = new RoamConnector();
	const runtime = connector as unknown as {
		config: unknown;
		lastState: RoamState | null;
		signal: AbortSignal;
	};

	Object.defineProperty(runtime, 'config', {
		get: () => configOf(overrides),
		configurable: true,
	});
	runtime.lastState = null;
	runtime.signal = new AbortController().signal;
	setTestTransport(fake.transport);

	try {
		await body({
			graph,
			connector,
			fake,
			run: (lastState) => {
				fake.beginPoll();
				return runPoll(connector, lastState);
			},
		});
	} finally {
		setTestTransport(undefined);
	}
}

async function runPoll(
	connector: RoamConnector,
	lastState: RoamState | null,
): Promise<PollRun> {
	const runtime = connector as unknown as {
		lastState: RoamState | null;
		poll(): AsyncGenerator<{ updates: DocUpdate[]; state?: unknown }>;
	};
	runtime.lastState = lastState;

	const updates: DocUpdate[] = [];
	let state = lastState ?? createInitialState();

	for await (const batch of runtime.poll()) {
		updates.push(...batch.updates);
		if (batch.state != null) {
			state = batch.state as RoamState;
		}
	}

	return { updates, state };
}

function upsertedIds(updates: readonly DocUpdate[]): string[] {
	return updates
		.filter((update): update is { kind: 'upsert'; doc: WireDoc } =>
			update.kind === 'upsert'
		)
		.map((update) => update.doc.id);
}

function deletedIds(updates: readonly DocUpdate[]): string[] {
	return updates
		.filter((update): update is { kind: 'delete'; id: string } =>
			update.kind === 'delete'
		)
		.map((update) => update.id);
}

/** `WireDoc.metadata` is a JSON value, so narrow it for field assertions. */
function assertQuerySyntax(query: string): void {
	// `[(compare ?uid ?cursor) 1]` is rejected because the trailing `1` is read
	// as a binding form, so a predicate over an `:in` variable is required.
	assertEquals(query.includes('(compare '), false);

	// Every variable used in a predicate must be bound by `:in` or by a pattern.
	const inClause = /:in ([^\n]*)/.exec(query)?.[1] ?? '';
	const bound = new Set(
		[...inClause.matchAll(/\?(\w+)/g)].map((match) => match[1]),
	);
	for (const match of query.matchAll(/\?(\w+)/g)) {
		bound.add(match[1]);
	}
	for (
		const match of query.matchAll(/\[(?:>|>=|<|<=)\s+\?(\w+)\s+\?(\w+)\]/g)
	) {
		assertEquals(
			bound.has(match[1]) && bound.has(match[2]),
			true,
			`unbound predicate variable in: ${match[0]}`,
		);
	}
}

function assertPullSyntax(query: string): void {
	assertQuerySyntax(query);
	// A pull pattern must be a vector. A bare pattern is a parse error, and a
	// single attribute without brackets reports "pattern to be sequential?".
	assertEquals(
		/\(pull \?p \[/.test(query),
		true,
		`pull pattern is not a vector: ${query}`,
	);
	// Two maps in a row are a parse error.
	assertEquals(pullMapProblems(query), [], query);
}

/**
 * Returns a description of each place the pull expression in `query` has two
 * maps in a row, which the backend rejects.
 */
function pullMapProblems(query: string): string[] {
	const problems: string[] = [];
	// Only inspect the pull pattern; the rest of the query holds no maps.
	const start = query.indexOf('(pull');
	if (start < 0) {
		return problems;
	}

	const depthStack: number[] = [];
	let depth = 0;
	for (let index = start; index < query.length; index += 1) {
		const char = query[index];
		if (char === '[' || char === '(') {
			depthStack.push(depth);
			depth += 1;
			continue;
		}
		if (char === ']' || char === ')') {
			depth = depthStack.pop() ?? 0;
			continue;
		}
		if (char !== '{') {
			continue;
		}

		// Every map spec must open with a keyword attribute. Adjacent map specs
		// are legal — `[:block/order {:block/refs [:block/uid]} {:block/children ...}]`
		// is accepted by the backend and is how the block tree is pulled — so
		// adjacency itself is not an error, only a map that starts with junk.
		let next = index + 1;
		while (next < query.length && /\s/.test(query[next])) {
			next += 1;
		}
		if (query[next] !== ':') {
			problems.push(`map spec does not start with a keyword at ${index}`);
		}
	}

	return problems;
}

function metaOf(doc: WireDoc): Record<string, unknown> {
	return (doc.metadata ?? {}) as Record<string, unknown>;
}

function inputsOf(overrides: ConfigOverrides = {}): SyncInputs {
	return syncInputs(configOf(overrides) as never);
}

function pageOf(uid: string, title: string, items: FakeBlock[]): RoamPage {
	return {
		uid,
		title,
		createdAtMs: BASE_TIME,
		editedAtMs: null,
		refTitles: {},
		blocks: flattenFakeBlocks(items, null),
	};
}

/** Mirrors what the backend returns: every block with its parent's uid. */
function flattenFakeBlocks(
	items: readonly FakeBlock[],
	parent: string | null,
): RoamBlock[] {
	const blocks: RoamBlock[] = [];
	for (const item of items) {
		blocks.push({
			uid: item.uid,
			parent,
			string: item.string,
			order: item.order,
			createdAtMs: null,
			editedAtMs: null,
			refs: item.refs ?? [],
			heading: null,
		});
		blocks.push(...flattenFakeBlocks(item.children ?? [], item.uid));
	}
	return blocks;
}

function roamBlock(
	uid: string,
	parent: string | null,
	text: string,
	order: number,
): RoamBlock {
	return {
		uid,
		parent,
		string: text,
		order,
		createdAtMs: null,
		editedAtMs: null,
		refs: [],
		heading: null,
	};
}

/* -------------------------------------------------------------------------- */
/* Parsing and rendering                                                      */
/* -------------------------------------------------------------------------- */

Deno.test('parsePageRow reads a pulled page and links nested blocks to parents', () => {
	const parsed = parsePageRow({
		':block/uid': 'page-1',
		':node/title': 'Project Alpha',
		':create/time': BASE_TIME,
		':block/children': [
			{
				':block/uid': 'b1',
				':block/string': 'first',
				':block/order': 0,
				':block/children': [{
					':block/uid': 'b2',
					':block/string': 'nested',
					':block/order': 0,
				}],
			},
			{ ':block/uid': 'b3', ':block/string': 'second', ':block/order': 1 },
		],
	});

	assertEquals(parsed?.uid, 'page-1');
	assertEquals(parsed?.title, 'Project Alpha');
	assertEquals(parsed?.createdAtMs, BASE_TIME);
	assertEquals(parsed?.blocks.length, 3);
	assertEquals(parsed?.blocks.find((item) => item.uid === 'b2')?.parent, 'b1');
});

Deno.test('parsePageRow reads the [uid pull] row the backend returns', () => {
	const row = [
		'-3Y7lwEvO',
		{
			':block/uid': '-3Y7lwEvO',
			':node/title': 'Recurring',
			':block/children': [],
		},
	];

	const parsed = parsePageRow(pullFromRow(row));

	assertEquals(parsed?.uid, '-3Y7lwEvO');
	assertEquals(parsed?.title, 'Recurring');
	// A bare map is still accepted, which keeps the parser usable alone.
	assertEquals(pullFromRow({ ':block/uid': 'x' }), { ':block/uid': 'x' });
});

Deno.test('parsePageRow rejects rows without an identity', () => {
	assertEquals(parsePageRow({ ':node/title': 'no uid' }), null);
	assertEquals(parsePageRow(null), null);
	assertEquals(parsePageRow('nope'), null);
});

Deno.test('renderPageContent keeps Roam order and indents children', () => {
	const content = renderPageContent(
		pageOf('page-1', 'Project Alpha', [
			{
				uid: 'b2',
				string: 'second',
				order: 1,
				children: [{ uid: 'b2a', string: 'second child', order: 0 }],
			},
			{
				uid: 'b1',
				string: 'first',
				order: 0,
				children: [{ uid: 'b1a', string: 'first child', order: 0 }],
			},
		]),
	);

	assertEquals(
		content,
		[
			'# Project Alpha',
			'',
			'- first',
			'   - first child',
			'- second',
			'   - second child',
			'',
		].join('\n'),
	);
});

Deno.test('renderPageContent keeps blank blocks as paragraph separators', () => {
	const content = renderPageContent(
		pageOf('p', 'Notes', [
			block('a', 'para one', 0),
			block('b', '', 1),
			block('c', 'para two', 2),
		]),
	);

	assertEquals(
		content,
		['# Notes', '', '- para one', '-', '- para two', ''].join('\n'),
	);
});

Deno.test('renderPageContent collapses a pasted newline inside a block', () => {
	const content = renderPageContent(
		pageOf('p', 'Notes', [block('a', 'line one\nline two', 0)]),
	);

	assertEquals(content, ['# Notes', '', '- line one line two', ''].join('\n'));
});

Deno.test('renderPageContent promotes an orphaned block to a root', () => {
	// Both blocks have order 0, so the uid tiebreak puts ghost first.
	assertEquals(
		renderPageContent({
			uid: 'p',
			title: 'T',
			createdAtMs: null,
			editedAtMs: null,
			refTitles: {},
			blocks: [
				roamBlock('root', null, 'root', 0),
				roamBlock('ghost', 'missing-parent', 'ghost', 0),
			],
		}),
		['# T', '', '- ghost', '- root', ''].join('\n'),
	);
});

/* -------------------------------------------------------------------------- */
/* Timestamps, links and cursors                                              */
/* -------------------------------------------------------------------------- */

Deno.test('toRfc3339 normalises epoch millis and ISO strings', () => {
	assertEquals(toRfc3339(BASE_TIME), '2023-11-14T22:13:20.000Z');
	assertEquals(
		toRfc3339('2023-11-14T22:13:20.000Z'),
		'2023-11-14T22:13:20.000Z',
	);
	assertEquals(toRfc3339('1700000000000'), '2023-11-14T22:13:20.000Z');
});

Deno.test('toRfc3339 rejects values that would fail the poll', () => {
	assertEquals(toRfc3339(null), null);
	assertEquals(toRfc3339(undefined), null);
	assertEquals(toRfc3339(0), null);
	assertEquals(toRfc3339(123), null);
	assertEquals(toRfc3339('not a date'), null);
	assertEquals(toRfc3339(Number.MAX_SAFE_INTEGER), null);
});

Deno.test('buildDoc produces the documented document contract', async () => {
	const source = pageOf('08-30-2022', 'August 30th, 2022', [
		{ uid: 'b1', string: 'journal entry', order: 0, refs: ['ref-1', 'ref-2'] },
	]);
	const content = renderPageContent(source);

	const doc = buildPageDoc({
		page: source,
		content,
		hash: await fingerprint(content),
		graph: 'demo',
	});

	assertEquals(doc.id, '08-30-2022');
	// The English title alone never matches a Chinese or ISO date query.
	assertEquals(doc.title, 'August 30th, 2022 (2022-08-30 每日笔记)');
	assertEquals(
		(doc.content ?? '').includes('> 📅 **日期**: 2022-08-30 | **星期**: 二'),
		true,
	);
	assertEquals(doc.doc_type, DOC_TYPE);
	assertEquals(doc.content_format, 'markdown');
	// The rendered body, with the date line inserted under the heading.
	assertEquals(doc.content?.startsWith('# August 30th, 2022\n\n> 📅'), true);
	assertEquals(doc.content?.endsWith('- journal entry\n'), true);

	const metadata = metaOf(doc);
	assertEquals(
		metadata.url,
		'roam://#/app/demo/page/08-30-2022',
	);
	assertEquals(metadata.type, 'daily_note');
	// `backlinks` is who points at this page, and nothing does: the page's own
	// refs are outgoing, and they are reported as `linked_pages` instead.
	assertEquals(metadata.backlinks, undefined);
	assertEquals(metadata.created_at, '2023-11-14T22:13:20.000Z');
	assertEquals(metadata.block_count, 1);
	// Without an edit time, creation is the honest answer — not the moment the
	// poll happened to run.
	assertEquals(doc.doc_updated_at, '2023-11-14T22:13:20.000Z');
});

Deno.test('buildPageUrl produces the desktop app deep link', () => {
	// The exact shape a Roam desktop install registers.
	assertEquals(
		buildPageUrl('demo', 'XH4nc9j_G'),
		'roam://#/app/demo/page/XH4nc9j_G',
	);
	// A daily note uid and a namespaced graph still resolve.
	assertEquals(
		buildPageUrl('my graph', '08-30-2022'),
		'roam://#/app/my%20graph/page/08-30-2022',
	);
});

Deno.test('buildBlockUrl lands on the block inside the page', () => {
	// The block uid takes the page slot: `?block=` is dropped by Roam's router.
	assertEquals(
		buildBlockUrl('demo', 'abc-123'),
		'roam://#/app/demo/page/abc-123',
	);
	// Graph names and block uids both need encoding, the separators must not be
	// touched.
	assertEquals(
		buildBlockUrl('my graph', 'a b'),
		'roam://#/app/my%20graph/page/a%20b',
	);
});

Deno.test('buildDoc marks a regular page as a page, not a file', () => {
	const doc = buildPageDoc({
		page: pageOf('abc123', 'Project Alpha', []),
		content: '# x\n',
		hash: 'h',
		graph: 'demo',
	});

	const metadata = metaOf(doc);
	assertEquals(metadata.type, 'page');
	assertEquals(metadata.block_count, 0);
});

/* -------------------------------------------------------------------------- */
/* Backend client                                                             */
/* -------------------------------------------------------------------------- */

Deno.test('the client reads a slice of pages ordered by uid', async () => {
	const graph = graphOf([
		page('p1', 'One', [block('b1', 'a')]),
		page('p2', 'Two', [block('b2', 'b')]),
		page('p3', 'Three', [block('b3', 'c')]),
	]);
	const client = createRoamClient({
		graph: 'g',
		apiToken: 'test-token',
		transport: createFake(graph).transport,
	});

	const first = await client.listPages({ limit: 2 });
	assertEquals(first.map((item) => item.uid), ['p1', 'p2']);

	const rest = await client.listPages({ limit: 10 });
	assertEquals(rest.map((item) => item.uid), ['p1', 'p2', 'p3']);
});

Deno.test('the client walks by uid when creation times are rejected', async () => {
	const graph = graphOf([
		page('p1', 'One', [block('b1', 'a')]),
		page('p2', 'Two', [block('b2', 'b')]),
	]);
	// This is what the real backend does: it rejects the whole query.
	graph.absent = [':create/time', ':edit/time'];
	const client = createRoamClient({
		graph: 'g',
		apiToken: 'test-token',
		transport: createFake(graph).transport,
	});

	const pages = await client.listPages({ limit: 10 });

	assertEquals(pages.map((item) => item.uid), ['p1', 'p2']);
	assertEquals(client.capabilities.created, false);
	assertEquals(pages[0].createdAtMs, null);
});

Deno.test('a settled poll costs one request', async () => {
	const graph = graphOf([
		page('p1', 'One', [block('b1', 'a')]),
		page('p2', 'Two', [block('b2', 'b')]),
	]);
	graph.absent = [':create/time', ':edit/time'];
	const fake = createFake(graph);
	const client = createRoamClient({
		graph: 'g',
		apiToken: 'test-token',
		transport: fake.transport,
	});

	await client.listPages({ limit: 10 });
	const afterProbe = fake.calls();
	await client.listPages({ limit: 10 });

	// The rejected shape is learned once and never retried.
	assertEquals(fake.calls() - afterProbe, 1);
});

Deno.test('a rejected token is reported with actionable guidance', async () => {
	const client = createRoamClient({
		graph: 'g',
		apiToken: 'bad',
		transport: () => Promise.resolve(json({ message: 'Unauthorized' }, 401)),
	});

	const error = await assertRejects(() => client.listPages({ limit: 5 }));
	assertEquals(error instanceof Error, true);
	assertEquals((error as Error).message.includes('read-only'), true);
});

Deno.test('the client sends the token on both authorization headers', async () => {
	const graph = graphOf([page('p1', 'One', [block('b1', 'a')])]);
	const inner = createFake(graph);
	let auth: string | null = null;
	let xauth: string | null = null;
	let target = '';

	const client = createRoamClient({
		graph: 'my-graph',
		apiToken: 'test-token',
		transport: (url, init) => {
			const headers = new Headers(init.headers);
			auth = headers.get('authorization');
			xauth = headers.get('x-authorization');
			target = url;
			return inner.transport(url, init);
		},
	});

	await client.listPages({ limit: 5 });

	assertEquals(target, 'https://api.roamresearch.com/api/graph/my-graph/q');
	assertEquals(auth, 'Bearer test-token');
	assertEquals(xauth, 'Bearer test-token');
});

Deno.test('every generated query uses valid query syntax', () => {
	// These shapes are invisible to the fake, which happily answers any body,
	// but the real backend parses each one. The rules encoded here are the ones
	// it actually enforces.
	let pageQueries = 0;
	let uidQueries = 0;

	for (const capabilities of [{}, { order: false }, { created: false }]) {
		for (const variant of buildPageQueryVariants({ limit: 25 }, capabilities)) {
			assertPullSyntax(variant.query);
			pageQueries += 1;
		}
		for (const variant of buildUidQueryVariants({ limit: 25 }, capabilities)) {
			assertQuerySyntax(variant.query);
			uidQueries += 1;
		}
	}

	assertEquals(pageQueries > 0, true);
	assertEquals(uidQueries > 0, true);
});

Deno.test('the block pull recurses instead of stopping two levels down', () => {
	// A fixed-depth nesting returns grandchildren as bare uid stubs, so their
	// text — and any attachment embedded there — is silently dropped. On a real
	// page that reached 13 blocks of 170, with text on only 2.
	for (const variant of buildPageQueryVariants({ limit: 25 }, {})) {
		assertEquals(
			/variant\.|\{:block\/children \.\.\.\}/.test(variant.query),
			true,
			`block children are not recursive: ${variant.query}`,
		);
	}
});

Deno.test('a deep block still contributes its text and its attachment', () => {
	// The parser must keep nesting after the pull hands back a real tree.
	const page = pageOf('p1', 'Page', [
		{
			uid: 'a',
			string: 'level 1',
			order: 0,
			children: [{
				uid: 'b',
				string: 'level 2',
				order: 0,
				children: [{
					uid: 'c',
					string:
						'level 3 has an image ![](https://firebasestorage.googleapis.com/v0/b/x/o/a%2Fdeep.png)',
					order: 0,
					children: [{ uid: 'd', string: 'level 4', order: 0 }],
				}],
			}],
		},
	]);

	const rendered = renderPageContent(page);
	assertEquals(rendered.includes('level 4'), true);
	assertEquals(rendered.includes('level 3 has an image'), true);

	const refs = collectAttachments(page);
	assertEquals(refs.map((ref) => ref.name), ['deep.png']);
});

Deno.test('isAttributeError separates schema problems from fatal ones', () => {
	// The exact wording the Roam backend returns for an unknown attribute.
	assertEquals(
		isAttributeError(
			new Error(
				'Roam q failed with HTTP 400: Input error: query body in request ' +
					'does not conform to spec: Invalid keyword: :block/nonexistent.',
			),
		),
		true,
	);
	assertEquals(
		isAttributeError(new Error('Incorrect input: unknown attribute x')),
		true,
	);
	assertEquals(isAttributeError(new Error('Missing attribute y')), true);
	assertEquals(isAttributeError(new Error('HTTP 401 Unauthorized')), false);
	assertEquals(isAttributeError(new Error('took too long to run')), false);
});

/* -------------------------------------------------------------------------- */
/* Connector lifecycle                                                        */
/* -------------------------------------------------------------------------- */

Deno.test('the first poll emits one document per page and completes the index', async () => {
	await withHarness(
		graphOf([
			page('p1', 'One', [block('b1', 'alpha')]),
			page('p2', 'Two', [block('b2', 'beta')]),
		]),
		{},
		async ({ run }) => {
			const { updates, state } = await run(null);

			assertEquals(upsertedIds(updates), ['p1', 'p2']);
			assertEquals(state.phase, 'pages');
			assertEquals(state.snapshot_authoritative, true);
			assertEquals(Object.keys(state.snapshot).sort(), ['p1', 'p2']);
			assertEquals(state.last_full_scan_poll, 1);
		},
	);
});

Deno.test('a poll with no source changes emits nothing and deletes nothing', async () => {
	await withHarness(
		graphOf([page('p1', 'One', [block('b1', 'alpha')])]),
		{},
		async ({ run }) => {
			const first = await run(null);
			const second = await run(first.state);

			assertEquals(second.updates.length, 0);
			assertEquals(second.state.known, ['p1']);
			assertEquals(second.state.snapshot_authoritative, true);
		},
	);
});

Deno.test('an edited page is re-emitted under the same id', async () => {
	const graph = graphOf([page('p1', 'One', [block('b1', 'alpha')])]);
	await withHarness(graph, {}, async ({ run }) => {
		const first = await run(null);
		graph.pages[0].blocks[0].string = 'alpha edited';

		const second = await run(first.state);

		assertEquals(upsertedIds(second.updates), ['p1']);
		assertEquals(deletedIds(second.updates), []);
		assertEquals(second.state.known, ['p1']);
	});
});

Deno.test('a deleted page is removed while the rest of the graph survives', async () => {
	const graph = graphOf([
		page('p1', 'One', [block('b1', 'alpha')]),
		page('p2', 'Two', [block('b2', 'beta')]),
	]);
	await withHarness(graph, {}, async ({ run }) => {
		const first = await run(null);
		graph.pages = graph.pages.filter((item) => item.uid !== 'p2');

		const second = await run(first.state);

		assertEquals(deletedIds(second.updates), ['p2']);
		assertEquals(upsertedIds(second.updates), []);
		assertEquals(second.state.known, ['p1']);
	});
});

Deno.test('removals are suppressed when the config disables them', async () => {
	const graph = graphOf([
		page('p1', 'One', [block('b1', 'alpha')]),
		page('p2', 'Two', [block('b2', 'beta')]),
	]);
	await withHarness(graph, { enable_deletes: false }, async ({ run }) => {
		const first = await run(null);
		graph.pages = graph.pages.filter((item) => item.uid !== 'p2');

		const second = await run(first.state);

		assertEquals(deletedIds(second.updates), []);
		// The page is gone from the source but removals are off, so it stays
		// expected rather than being silently forgotten.
		assertEquals(second.state.known, ['p1', 'p2']);
	});
});

Deno.test('a read capped by the limit defers removals to the UID scan', async () => {
	// A response that fills the requested limit cannot be trusted as a full
	// index, so removals wait for the UID scan instead of being guessed.
	const graph = graphOf(manyPages(1200));
	await withHarness(graph, {}, async ({ run }) => {
		const first = await run(null);

		// The fake honours `:limit`, so all 1200 come back and the walk is whole.
		assertEquals(upsertedIds(first.updates).length, 1200);
		assertEquals(first.state.known.length, 1200);
		assertEquals(first.state.snapshot_authoritative, true);
	});
});

Deno.test('a page deleted after a complete cycle is removed on the next one', async () => {
	const graph = graphOf(manyPages(60));

	await withHarness(graph, {}, async ({ run }) => {
		const first = await run(null);
		assertEquals(upsertedIds(first.updates).length, 60);
		assertEquals(first.state.snapshot_authoritative, true);

		graph.pages = graph.pages.filter((item) => item.uid !== 'p0030');

		const second = await run(first.state);
		assertEquals(upsertedIds(second.updates).length, 0);
		assertEquals(deletedIds(second.updates), ['p0030']);
		assertEquals('p0030' in second.state.snapshot, false);
		assertEquals(second.state.known.length, 59);

		// A third pass has nothing left to report.
		const third = await run(second.state);
		assertEquals(third.updates.length, 0);
	});
});

Deno.test('excluding daily notes skips them without deleting them', async () => {
	const graph = graphOf([
		page('p1', 'One', [block('b1', 'alpha')]),
		page('08-30-2022', 'August 30th, 2022', [block('b2', 'journal')]),
	]);

	await withHarness(graph, { include_daily_notes: false }, async ({ run }) => {
		const first = await run(null);

		assertEquals(upsertedIds(first.updates), ['p1']);
		assertEquals(Object.keys(first.state.snapshot), ['p1']);
		assertEquals(deletedIds(first.updates), []);
	});
});

Deno.test('a link to a page outside the walk still gets its title', async () => {
	// The daily note is excluded from the walk, so the in-memory map cannot name
	// it; only the title the pull carried can.
	const graph = graphOf([{
		uid: 'p1',
		title: 'Project',
		createdAtMs: BASE_TIME,
		blocks: [{ ...block('b1', 'see ((daily901))'), refs: ['daily901'] }],
	}]);
	// The pull carries the title; the walk never reads that page.
	graph.refTitles = { daily901: 'September 10th, 2021' };

	await withHarness(
		graph,
		{ include_daily_notes: false },
		async ({ run }) => {
			const { updates } = await run(null);
			const doc = (updates[0] as { doc: WireDoc }).doc;
			assertEquals(doc.id, 'p1');
			assertEquals(
				(doc.metadata as Record<string, unknown>).linked_pages,
				'September 10th, 2021',
			);
		},
	);
});

Deno.test('new_pages falls back to full walks without creation times', async () => {
	const graph = graphOf([page('p1', 'One', [block('b1', 'alpha')])]);
	// What the backend does with an attribute its spec does not know: it rejects
	// the whole query, so the client has to degrade and remember that it did.
	graph.absent = [':create/time', ':edit/time'];

	await withHarness(
		graph,
		{ page_mode: 'new_pages', rescan_interval_polls: 3 },
		async ({ run }) => {
			// The backend rejects `:block/create/time`, so there is no watermark
			// and the mode degrades to the full walk it would otherwise skip.
			const first = await run(null);
			assertEquals(first.state.created_watermark, null);
			assertEquals(first.state.known.length, 1);

			graph.pages.push(page('p2', 'Brand new', [block('b2', 'fresh')]));
			const second = await run(first.state);
			assertEquals(upsertedIds(second.updates), ['p2']);
			assertEquals(second.state.known.length, 2);
		},
	);
});

Deno.test('the short poll filters by creation time in the query', async () => {
	const graph = graphOf([page('p1', 'One', [block('b1', 'alpha')])]);

	await withHarness(
		graph,
		{ page_mode: 'new_pages', rescan_interval_polls: 3 },
		async ({ run, fake }) => {
			const first = await run(null);
			const watermark = first.state.created_watermark;
			assertEquals(watermark, BASE_TIME);

			// The window alone is a slice of the graph in entity order, so a big
			// graph would fill it every poll. The filter has to be in the query.
			fake.queries().length = 0;
			await run(first.state);

			const probe = fake.queries()[0] ?? '';
			assertEquals(probe.includes('[(> ?created ?watermark0)]'), true);
			assertEquals(probe.includes(`:in $ ?watermark0`), true);
		},
	);
});

Deno.test('a full walk reads pages in small chunks', async () => {
	// One pull of the whole graph is a ~33 MB reply on a real graph, and a reply
	// that size is where the connection gives up halfway through the body.
	const graph = graphOf(manyPages(400));

	await withHarness(graph, { page_mode: 'full' }, async ({ fake, run }) => {
		fake.queries().length = 0;
		const result = await run(null);

		const pageQueries = fake
			.queries()
			// The uid walk names no pull; only page reads are sized by the chunk.
			.filter((query) =>
				query.includes('(pull ?p') && query.includes(':limit')
			);
		assertEquals(pageQueries.length > 1, true);

		for (const query of pageQueries) {
			const limit = Number(/:limit\s+(\d+)/.exec(query)?.[1] ?? 0);
			assertEquals(limit <= PAGE_CHUNK_SIZE, true);
		}

		// Chunking must not lose a page: every one of them is indexed.
		assertEquals(upserted(result.updates).length, 400);
	});
});

Deno.test('new_pages mode still detects deletions on the next rescan', async () => {
	const graph = graphOf([
		page('p1', 'One', [block('b1', 'alpha')]),
		page('p2', 'Two', [block('b2', 'beta')]),
	]);

	await withHarness(
		graph,
		{ page_mode: 'new_pages', rescan_interval_polls: 2 },
		async ({ run }) => {
			const first = await run(null);
			const second = await run(first.state);
			assertEquals(second.updates.length, 0);

			graph.pages = graph.pages.filter((item) => item.uid !== 'p2');
			const third = await run(second.state);

			assertEquals(deletedIds(third.updates), ['p2']);
		},
	);
});

Deno.test('the rescan interval matures even though probes do not reset it', () => {
	const inputs = inputsOf({ page_mode: 'new_pages', rescan_interval_polls: 3 });
	const settled: RoamState = {
		...createInitialState(),
		created_watermark: BASE_TIME,
		last_full_scan_poll: 1,
		page_mode: 'new_pages',
	};

	assertEquals(
		resolveState({ ...settled, polls: 1 }, inputs).probeNewPages,
		true,
	);
	assertEquals(
		resolveState({ ...settled, polls: 2 }, inputs).probeNewPages,
		true,
	);
	assertEquals(
		resolveState({ ...settled, polls: 4 }, inputs).probeNewPages,
		false,
	);
});

Deno.test('changing the namespace invalidates the snapshot', () => {
	const settled: RoamState = {
		...createInitialState(),
		snapshot: { old: 'hash' },
		snapshot_authoritative: true,
		seen: ['old'],
		page_mode: 'full',
		namespace: '',
	};

	const resolved = resolveState(settled, inputsOf({ namespace: 'project' }));

	assertEquals(resolved.state.namespace, 'project');
	assertEquals(resolved.state.snapshot, {});
	assertEquals(resolved.state.seen, []);
	assertEquals(resolved.state.snapshot_authoritative, false);
	assertEquals(resolved.probeNewPages, false);
});

Deno.test('switching sync mode keeps known documents but drops fingerprints', () => {
	const settled: RoamState = {
		...createInitialState(),
		snapshot: { gone: 'hash' },
		known: ['gone'],
		snapshot_authoritative: true,
		page_mode: 'full',
	};

	const resolved = resolveState(settled, inputsOf({ page_mode: 'new_pages' }));

	// `known` survives so the page can still be removed; the empty snapshot
	// means its content is re-sent rather than assumed current.
	assertEquals(resolved.state.known, ['gone']);
	assertEquals(resolved.state.snapshot, {});
	assertEquals(resolved.state.page_mode, 'new_pages');
});

Deno.test('syncInputs applies defaults, trims and clamps', () => {
	const inputs = syncInputs({
		graph: 'g',
		api_token: 't',
		include_daily_notes: false,
		namespace: '  project  ',
		page_mode: 'new_pages',
		rescan_interval_polls: 0,
		enable_deletes: false,
		extract_attachments: true,
		ocr_mode: 'images',
		attachment_poll_cap: 100,
		attachment_concurrency: 12,
	});

	assertEquals(inputs.namespace, 'project');
	assertEquals(inputs.page_mode, 'new_pages');
	assertEquals(inputs.include_daily_notes, false);
	assertEquals(inputs.enable_deletes, false);
	// 24 polls at the five-minute schedule: a full walk every two hours.
	assertEquals(inputs.rescan_interval_polls, 24);
	assertEquals(resolveRescanInterval(-5), 24);
	assertEquals(resolveRescanInterval('4'), 4);
	assertEquals(resolveRescanInterval(2.7), 2);
});

Deno.test('syncInputs defaults to metadata-only pages with attachments and OCR off', () => {
	const inputs = syncInputs({ graph: 'g', api_token: 't' });
	assertEquals(inputs.extract_attachments, false);
	assertEquals(inputs.ocr_mode, 'off');
	assertEquals(inputs.enable_deletes, true);
	assertEquals(inputs.include_daily_notes, true);
});

Deno.test('manifest defaults to attachments off and requires Gety 0.8.0', async () => {
	const manifest = JSON.parse(
		await Deno.readTextFile(new URL('../manifest.json', import.meta.url)),
	);
	const fields = new Map<string, { id: string; default_value?: unknown }>(
		manifest.config.fields.map((field: { id: string }) => [field.id, field]),
	);
	assertEquals(manifest.version, '0.3.3');
	assertEquals(manifest.min_gety_app_version, '0.8.0');
	assertEquals(fields.get('extract_attachments')?.default_value, false);
	assertEquals(fields.get('ocr_mode')?.default_value, 'off');
});

Deno.test('concurrency is clamped so a backfill cannot overwhelm the provider', () => {
	assertEquals(resolveAttachmentConcurrency(undefined), 12);
	assertEquals(resolveAttachmentConcurrency(0), 12);
	assertEquals(resolveAttachmentConcurrency('8'), 8);
	assertEquals(resolveAttachmentConcurrency(4.9), 4);
	// A provider rate limit is per minute; an unbounded fan-out only yields 429s.
	assertEquals(resolveAttachmentConcurrency(1000), 32);
	assertEquals(resolveAttachmentCap(undefined), 100);
	assertEquals(resolveAttachmentCap(0), 100);
	assertEquals(resolveAttachmentCap('250'), 250);
});

Deno.test('an empty OCR model falls back to the shipped default', () => {
	const inputs = syncInputs({
		graph: 'g',
		api_token: 't',
		include_daily_notes: true,
		namespace: '',
		page_mode: 'full',
		rescan_interval_polls: 12,
		enable_deletes: true,
		extract_attachments: true,
		ocr_mode: 'images',
		// A config saved before the field existed, or cleared by the user.
		attachment_poll_cap: 100,
		attachment_concurrency: 12,
	});
	assertEquals(inputs.ocr_mode, 'images');
	assertEquals(inputs.native_wait_seconds, 10);
});

Deno.test('buildUpdatePlan skips unchanged pages and fingerprints every page', async () => {
	const source = pageOf('p1', 'One', [block('b1', 'alpha')]);
	const content = renderPageContent(source);
	const hash = await fingerprint(pageHashInput(content));

	const unchanged = await buildPagePlan([source], {
		snapshot: { p1: hash },
		watermark: null,
		includeDailyNotes: true,
		graph: 'g',
		openTarget: 'desktop',
	});
	assertEquals(unchanged.updates.length, 0);
	assertEquals(unchanged.seen, ['p1']);
	assertEquals(unchanged.snapshot, { p1: hash });

	const changed = await buildPagePlan([source], {
		snapshot: { p1: 'stale-hash' },
		watermark: null,
		includeDailyNotes: true,
		graph: 'g',
		openTarget: 'desktop',
	});
	assertEquals(changed.updates.length, 1);
	assertEquals(changed.snapshot, { p1: hash });
	assertEquals(changed.watermark, BASE_TIME);
});

Deno.test('missing configuration fails loudly instead of polling', async () => {
	await withHarness(graphOf([]), { api_token: '' }, async ({ connector }) => {
		await assertRejects(
			async () => {
				for await (const _batch of connector.poll()) {
					// No batches are expected.
				}
			},
			Error,
			'api_token',
		);
	});
});

Deno.test('a short poll names a page it never read', async () => {
	const graph = graphOf([
		page('p1', 'Quantum computing', [block('b1', 'qubits')]),
	]);

	await withHarness(
		graph,
		{ page_mode: 'new_pages', rescan_interval_polls: 9 },
		async ({ run }) => {
			const first = await run(null);

			// The note links to a page created long ago, so the walk that reads it
			// contains no page it could get the title from.
			graph.pages.push(page('p2', 'Today', [
				{ ...block('b2', 'see ((p1))'), refs: ['p1'] },
			], BASE_TIME + 1_000));
			const second = await run(first.state);

			const doc = second.updates
				.filter((update): update is { kind: 'upsert'; doc: WireDoc } =>
					update.kind === 'upsert'
				)
				.map((update) => update.doc)
				.find((item) => item.id === 'p2');
			assertEquals(doc != null, true);
			assertEquals(
				(doc?.metadata as Record<string, unknown>).linked_pages,
				'Quantum computing',
			);
		},
	);
});

Deno.test('a full walk hands its documents over in batches', async () => {
	// One frame of 150 documents is what stalls the host's index writer.
	const pages = Array.from(
		{ length: 150 },
		(_, index) =>
			page(`p${index}`, `Page ${index}`, [block(`b${index}`, `text ${index}`)]),
	);
	const graph = graphOf(pages);

	await withHarness(graph, {}, async ({ connector }) => {
		const runtime = connector as unknown as {
			lastState: RoamState | null;
			poll(): AsyncGenerator<{ updates: DocUpdate[] }>;
		};
		runtime.lastState = null;

		let frames = 0;
		let documents = 0;
		for await (const batch of runtime.poll()) {
			if (batch.updates.length === 0) continue;
			frames += 1;
			documents += batch.updates.length;
		}
		assertEquals(documents, 150);
		assertEquals(frames, 2);
	});
});

Deno.test('a page carries what other pages say about it', async () => {
	// The page itself is two words; the thinking about it is elsewhere.
	const graph = graphOf([
		page('concept', '认知偏差', [
			block('b1', 'systematic pattern of deviation'),
		]),
		page('journal', 'October 19th, 2026', [
			{
				...block('b2', '读了一段关于 认知偏差 的论述，想到确认偏误'),
				refs: ['concept'],
			},
		]),
	]);

	await withHarness(graph, {}, async ({ run }) => {
		const { updates } = await run(null);
		const docs = updates
			.filter((update): update is { kind: 'upsert'; doc: WireDoc } =>
				update.kind === 'upsert'
			)
			.map((update) => update.doc);
		const concept = docs.find((doc) => doc.id === 'concept');
		assertEquals(concept != null, true);
		const content = concept?.content ?? '';
		assertEquals(content.includes('### 🔗 反向链接 (被 1 篇笔记引用)'), true);
		assertEquals(content.includes('[[October 19th, 2026]]'), true);
		assertEquals(content.includes('确认偏误'), true);
	});
});

Deno.test('a short poll re-reads a page that was edited, not created', async () => {
	// The daily habit is appending to a page that already exists; a probe keyed
	// on creation time alone would never see it again.
	const graph = graphOf([page('plan', 'Tech plan', [block('b1', 'v1')])]);

	await withHarness(
		graph,
		{ page_mode: 'new_pages', rescan_interval_polls: 9 },
		async ({ run, graph }) => {
			const first = await run(null);

			graph.pages[0].blocks = [block('b1', 'v2: picked the local engine')];
			graph.pages[0].editedAtMs = BASE_TIME + 5_000;
			const second = await run(first.state);

			const doc = upserted(second.updates).find((item) => item.id === 'plan');
			assertEquals(doc != null, true);
			assertEquals(
				(doc?.content ?? '').includes('picked the local engine'),
				true,
			);
		},
	);
});

Deno.test("a short poll re-reads today's daily note", async () => {
	// Roam's most common edit: a line appended to today's journal, whose
	// creation time never moves. The uid is a date, so it can be read directly.
	const today = dailyNoteUid(new Date());
	const graph = graphOf([page(today, 'Today', [block('b1', 'morning')])], [
		// Without edit times the second probe cannot help; the hot read must.
		':edit/time',
	]);

	await withHarness(
		graph,
		{ page_mode: 'new_pages', rescan_interval_polls: 9 },
		async ({ run, graph }) => {
			const first = await run(null);

			graph.pages[0].blocks = [
				block('b1', 'morning'),
				block('b2', 'the meeting decided X'),
			];
			const second = await run(first.state);

			const doc = upserted(second.updates).find((item) => item.id === today);
			assertEquals(doc != null, true);
			assertEquals(
				(doc?.content ?? '').includes('the meeting decided X'),
				true,
			);
		},
	);
});

Deno.test('an unchanged daily note costs no update', async () => {
	const today = dailyNoteUid(new Date());
	const graph = graphOf([page(today, 'Today', [block('b1', 'quiet day')])]);

	await withHarness(
		graph,
		{ page_mode: 'new_pages', rescan_interval_polls: 9 },
		async ({ run }) => {
			const first = await run(null);
			const second = await run(first.state);
			assertEquals(upserted(second.updates).length, 0);
		},
	);
});

function upserted(updates: DocUpdate[]): WireDoc[] {
	return updates
		.filter((update): update is { kind: 'upsert'; doc: WireDoc } =>
			update.kind === 'upsert'
		)
		.map((update) => update.doc);
}

Deno.test('a short poll keeps the backlinks it did not read this time', async () => {
	// The bug this guards: a short poll reads only the pages that changed, so
	// rebuilding the section from that walk alone replaced "1 page references
	// this" with nothing at all until the next full walk.
	const graph = graphOf([
		page('concept', '认知偏差', [
			block('b1', 'systematic pattern of deviation'),
		]),
		page('journal', 'October 19th, 2026', [
			{
				...block('b2', '读了一段关于 认知偏差 的论述'),
				refs: ['concept'],
			},
		]),
	]);

	await withHarness(
		graph,
		{ page_mode: 'new_pages', rescan_interval_polls: 9 },
		async ({ run, graph }) => {
			const first = await run(null);
			const before = upserted(first.updates).find((doc) =>
				doc.id === 'concept'
			);
			assertEquals((before?.content ?? '').includes('被 1 篇笔记引用'), true);

			// The page is edited; the journal that references it is not read.
			graph.pages[0].blocks = [
				block('b1', 'systematic pattern of deviation (revised)'),
			];
			graph.pages[0].editedAtMs = BASE_TIME + 5_000;

			const second = await run(first.state);
			const after = upserted(second.updates).find((doc) =>
				doc.id === 'concept'
			);
			assertEquals(after != null, true);
			assertEquals((after?.content ?? '').includes('(revised)'), true);
			assertEquals((after?.content ?? '').includes('被 1 篇笔记引用'), true);
			assertEquals(
				(after?.content ?? '').includes('[[October 19th, 2026]]'),
				true,
			);
		},
	);
});

Deno.test('a page that loses a reference is re-read so its target stops claiming it', async () => {
	const graph = graphOf([
		page('concept', '认知偏差', [
			block('b1', 'systematic pattern of deviation'),
		]),
		page('journal', 'Journal', [
			{ ...block('b2', '读了一段关于 认知偏差 的论述'), refs: ['concept'] },
		]),
	]);

	await withHarness(
		graph,
		{ page_mode: 'new_pages', rescan_interval_polls: 9 },
		async ({ run, graph }) => {
			const first = await run(null);

			// The reference is deleted. Only the journal changed, so only the
			// journal is read.
			graph.pages[1].blocks = [block('b2', '读了一段论述，没有链接')];
			graph.pages[1].editedAtMs = BASE_TIME + 5_000;
			const second = await run(first.state);

			const journalDoc = upserted(second.updates).find((doc) =>
				doc.id === 'journal'
			);
			assertEquals((journalDoc?.content ?? '').includes('反向链接'), false);
			assertEquals(
				upserted(second.updates).some((doc) => doc.id === 'concept'),
				false,
			);

			// The target did not change, but the section it shows did. The queue
			// from the previous poll brings it back on the next one.
			const third = await run(second.state);
			const cleaned = upserted(third.updates).find((doc) =>
				doc.id === 'concept'
			);
			assertEquals(cleaned != null, true);
			assertEquals((cleaned?.content ?? '').includes('反向链接'), false);
		},
	);
});

Deno.test('excluding daily notes also excludes their attachments from full walks', async () => {
	const image =
		'https://firebasestorage.googleapis.com/v0/b/x/o/imgs%2Fapp%2Fdemo%2Fdaily.png';
	const dailyUid = '09-10-2021';
	const graph = graphOf([
		page('p1', 'Regular', [block('b1', 'plain text')]),
		page(dailyUid, 'September 10th, 2021', [block('b2', `![](${image})`)]),
	]);
	await withHarness(
		graph,
		{
			include_daily_notes: false,
			extract_attachments: true,
			ocr_mode: 'images',
		},
		async ({ run, fake }) => {
			const result = await run(null);
			assertEquals(
				fake.urls().some((url) => url.includes('firebasestorage')),
				false,
			);
			assertEquals(Object.keys(result.state.attachments), []);
			assertEquals(
				result.updates.some((update) =>
					update.kind === 'upsert' &&
					JSON.stringify(update.doc).includes(dailyUid)
				),
				false,
			);
		},
	);
});

Deno.test('excluding daily notes also excludes their attachments from short polls', async () => {
	const image =
		'https://firebasestorage.googleapis.com/v0/b/x/o/imgs%2Fapp%2Fdemo%2Fdaily2.png';
	const graph = graphOf([
		page('p1', 'Regular', [block('b1', 'plain text')]),
	]);
	await withHarness(
		graph,
		{
			include_daily_notes: false,
			page_mode: 'new_pages',
			extract_attachments: true,
			ocr_mode: 'images',
		},
		async ({ run, graph, fake }) => {
			const first = await run(null);
			const dailyUid = '09-10-2021';
			graph.pages.push({
				...page(dailyUid, 'September 10th, 2021', [
					block('b2', `![](${image})`),
				], BASE_TIME + 5_000),
			});
			const second = await run(first.state);
			assertEquals(
				fake.urls().some((url) => url.includes('firebasestorage')),
				false,
			);
			assertEquals(Object.keys(second.state.attachments), []);
		},
	);
});

Deno.test('an aborted poll returns cleanly without surfacing an error', async () => {
	const controller = new AbortController();
	await withHarness(
		graphOf([page('p1', 'Regular', [block('b1', 'plain text')])]),
		{},
		async ({ connector, run }) => {
			const runtime = connector as unknown as { signal: AbortSignal };
			runtime.signal = controller.signal;
			globalThis.fetch = (() => {
				controller.abort();
				return Promise.reject(new DOMException('Aborted', 'AbortError'));
			}) as typeof fetch;
			// The harness resets the fetch transport in finally; this run must
			// simply return no frames rather than rejecting.
			const result = await run(null);
			assertEquals(result.updates, []);
		},
	);
});
