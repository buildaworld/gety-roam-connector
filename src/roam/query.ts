/**
 * The queries the connector sends, and the order in which their shapes are
 * tried.
 *
 * Roam's datalog surface is smaller than Datomic's: naming an attribute the
 * graph does not serve rejects the *whole* query with a 400, so the only way to
 * learn what a graph serves is to ask for everything and drop what it refuses.
 * The order of the shapes matters — see `queryShapeCandidates`.
 */

import type { QueryShape, RoamCapabilities, RoamQuery } from './types.ts';

type QueryOptions = {
	limit: number;
	namespace?: string;
	/**
	 * Only pages created strictly after this instant, filtered by the database.
	 *
	 * A window with no `where` constraint on time returns an arbitrary slice of
	 * the graph ordered by entity id, so a large graph fills the window on every
	 * poll and the "short" poll degenerates into a wasted request followed by a
	 * full walk. The filter has to happen in datalog to be worth anything.
	 */
	sinceCreatedMs?: number;
	/**
	 * Only pages edited strictly after this instant. Complements the creation
	 * filter: Roam users append to pages they made months ago far more often
	 * than they create new ones.
	 */
	sinceEditedMs?: number;
	/** Read exactly this page. Used for the daily-note hot probe. */
	uid?: string;
	/**
	 * Read exactly these pages.
	 *
	 * A whole-graph pull is one enormous reply (200 pages measured at 1.8 MB, so
	 * a 3,700-page graph is ~33 MB), and a body that size is where a read dies
	 * halfway with "error reading a body from connection". Asking by uid keeps
	 * every reply small, and the uid list itself is cheap to fetch.
	 */
	uids?: readonly string[];
};

/**
 * The pull that turns a page into blocks.
 *
 * It must be a vector: a bare pattern is rejected with "Cannot parse pull
 * expression, expect ['pull' src-var? variable ...]", and a single attribute
 * without brackets with "Expected pattern to be sequential?".
 *
 * `{:block/children ...}` has to recurse to the bottom. A fixed-depth pull
 * returns grandchildren as bare uid stubs, so their text — and any image or file
 * they hold — is silently dropped: on one measured page the two-level pattern
 * reached 13 blocks out of 170, with text on only 2.
 *
 * The refs pull their titles too: a reference is stored as a page or block uid,
 * and the title is only available here — the walk cannot name a page it never
 * read (a daily note excluded from the walk, a page outside the namespace).
 *
 * The refs selector must be a map, not `:block/refs [:block/uid …]`: in vector
 * pull syntax anything after an attribute is read as its *options*, so the
 * backend answers `Expected even number of opts`.
 */
function pullSelector(
	options: { order: boolean; heading: boolean },
): string {
	const parts = [':block/uid', ':block/string'];
	if (options.heading) {
		parts.push(':block/heading');
	}
	if (options.order) {
		parts.push(':block/order');
	}
	// Both shapes are needed: a reference to a page carries `:node/title`, a
	// reference to a block carries `:block/string`, and Datomic leaves out the
	// attribute an entity does not have. Pulling both means a block reference
	// can be shown as text without a second request.
	parts.push(
		'{:block/refs [:block/uid :node/title :block/string]}',
		'{:block/children ...}',
	);
	return `{:block/children [${parts.join(' ')}]}`;
}

/**
 * Which shapes to try, richest first.
 *
 * The graph is asked for everything worth having, then one attribute at a time
 * is dropped when the backend rejects the query. Roam validates the whole
 * datalog against a fixed spec, so naming an unsupported attribute rejects
 * everything — but the reverse (asking for the bare minimum first) is worse: it
 * always succeeds, so the connector would learn "no timestamps, no headings"
 * and never project them again. `:create/time` is what the new-page probe
 * needs, so that mistake silently turns every poll into a full scan.
 */
export function queryShapeCandidates(
	capabilities: RoamCapabilities,
	kind: 'pages' | 'uids' = 'pages',
): QueryShape[] {
	const flags = (value: boolean | undefined): boolean[] =>
		value === false ? [false] : [true, false];

	const createdCandidates = flags(capabilities.created);
	// A uid walk selects `[?uid ?created]` only, so an `edited` variant would be
	// the same query twice — which used to cost a request per walk.
	const editedCandidates = kind === 'pages'
		? flags(capabilities.edited)
		: [false];
	const orderCandidates = kind === 'pages'
		? flags(capabilities.order)
		: [false];
	const headingCandidates = kind === 'pages'
		? flags(capabilities.heading)
		: [false];

	const shapes: QueryShape[] = [];
	for (const created of createdCandidates) {
		for (const edited of editedCandidates) {
			// `:edit/time` only makes sense with the creation time beside it.
			if (edited && !created) {
				continue;
			}
			for (const order of orderCandidates) {
				for (const heading of headingCandidates) {
					shapes.push({ created, edited, order, heading });
				}
			}
		}
	}

	// Richest first, so the most capable shape is the one that gets tried. The
	// attribute count is the richness; ties prefer the time attributes, which
	// are the ones the walks are built around.
	return shapes.sort((a, b) => score(b) - score(a));
}

function score(shape: QueryShape): number {
	return (shape.created ? 4 : 0) + (shape.edited ? 2 : 0) +
		(shape.order ? 1 : 0) + (shape.heading ? 1 : 0);
}

export function buildPageQueryVariants(
	options: QueryOptions,
	capabilities: RoamCapabilities,
): RoamQuery[] {
	return queryShapeCandidates(capabilities, 'pages').map((shape) =>
		buildPageQuery({ ...options, ...shape })
	);
}

export function buildUidQueryVariants(
	options: QueryOptions,
	capabilities: RoamCapabilities,
): RoamQuery[] {
	return queryShapeCandidates(capabilities, 'uids').map((shape) =>
		buildUidQuery({ ...options, created: shape.created })
	);
}

function buildPageQuery(
	options: QueryOptions & QueryShape,
): RoamQuery {
	const where = ['[?p :node/title ?title]', '[?p :block/uid ?uid]'];
	const selector = [':block/uid', ':node/title'];
	const uses = {
		created: false,
		edited: false,
		order: false,
		heading: false,
	};
	const parameters: { name: string; value: string | number }[] = [];

	// The pattern is a *parameter*, not literal text in the query: Roam's EDN
	// reader rejects `\Q` ("Unsupported escape character"), so a quoted prefix
	// has to travel as a value. "project" still must not match "project-notes".
	const namespace = options.namespace ?? '';
	if (namespace !== '') {
		const name = `?namespace${parameters.length}`;
		where.push(`[(re-find (re-pattern ${name}) ?title)]`);
		parameters.push({
			name,
			// A plain string: `args` is JSON, not EDN. Quoting it here would send
			// the quote characters to `re-pattern`.
			value: namespaceRegexSource(namespace),
		});
	}

	if (options.created) {
		where.push('[?p :create/time ?created]');
		selector.push(':create/time');
		uses.created = true;
	}
	if (options.created && options.sinceCreatedMs != null) {
		const name = `?watermark${parameters.length}`;
		where.push(`[(> ?created ${name})]`);
		parameters.push({ name, value: options.sinceCreatedMs });
	}
	if (options.edited) {
		where.push('[?p :edit/time ?edited]');
		selector.push(':edit/time');
		uses.edited = true;
	}
	if (options.edited && options.sinceEditedMs != null) {
		const name = `?edited${parameters.length}`;
		where.push(`[(> ?edited ${name})]`);
		parameters.push({ name, value: options.sinceEditedMs });
	}
	if (options.uid != null) {
		const name = `?target${parameters.length}`;
		where.push(`[(= ?uid ${name})]`);
		parameters.push({ name, value: options.uid });
	}
	if (options.uids != null && options.uids.length > 0) {
		const start = parameters.length;
		const names = options.uids.map((_, index) => `?chunk${start + index}`);
		// Bracketed: Roam's parser reads a bare `(or ...)` as the rules clause
		// and fails with "Missing rules var '%'". As a data pattern it works.
		where.push(`[(or ${names.map((name) => `(= ?uid ${name})`).join(' ')})]`);
		options.uids.forEach((value, index) => {
			parameters.push({ name: names[index], value });
		});
	}
	if (options.order) {
		// No where clause: the ordering comes from the pull below.
		uses.order = true;
	}
	// Same for headings: a block attribute, projected by the pull.
	uses.heading = options.heading;

	selector.push(pullSelector(options));

	// `:in` is `$` alone when there is no parameter, and `$ ?name` otherwise.
	const input = parameters.length === 0
		? ':in $'
		: `:in $ ${parameters.map((parameter) => parameter.name).join(' ')}`;

	return {
		query: [
			`[:find (pull ?p [${selector.join(' ')}])`,
			` ${input}`,
			` :where ${where.join(' ')}`,
			` :limit ${clampLimit(options.limit)}]`,
		].join('\n'),
		args: parameters.map((parameter) => parameter.value),
		uses,
	};
}

function buildUidQuery(
	options: QueryOptions & { created: boolean },
): RoamQuery {
	const where = ['[?p :node/title ?title]', '[?p :block/uid ?uid]'];
	const parameters: { name: string; value: string }[] = [];

	const namespace = options.namespace ?? '';
	if (namespace !== '') {
		const name = `?namespace${parameters.length}`;
		where.push(`[(re-find (re-pattern ${name}) ?title)]`);
		parameters.push({
			name,
			// A plain string: `args` is JSON, not EDN. Quoting it here would send
			// the quote characters to `re-pattern`.
			value: namespaceRegexSource(namespace),
		});
	}
	if (options.created) {
		where.push('[?p :create/time ?created]');
	}

	const input = parameters.length === 0
		? ':in $'
		: `:in $ ${parameters.map((parameter) => parameter.name).join(' ')}`;
	const find = options.created ? '[:find ?uid ?created' : '[:find ?uid';

	return {
		query: [
			find,
			` ${input}`,
			` :where ${where.join(' ')}`,
			` :limit ${clampLimit(options.limit)}]`,
		].join('\n'),
		args: parameters.map((parameter) => parameter.value),
		uses: {
			created: options.created,
			edited: false,
			order: false,
			heading: false,
		},
	};
}

/** `:limit` needs a positive integer; anything else would be a syntax error. */
function clampLimit(limit: number): number {
	if (!Number.isFinite(limit)) {
		return 1;
	}
	return Math.max(1, Math.floor(limit));
}

/** A quoted EDN string: backslashes first, so escaping stays correct. */
export function ednString(value: string): string {
	return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * The namespace as a whole regex source: `^namespace(?:/|$)`.
 *
 * Every regex metacharacter in the user's text is escaped, so a namespace such
 * as `a+b` matches only the literal `a+b`. `(?:/|$)` is what makes `project`
 * match `project/x` but not `project-notes`.
 */
export function namespaceRegexSource(namespace: string): string {
	const escaped = namespace.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	return `^${escaped}(?:/|$)`;
}
