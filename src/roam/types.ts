/**
 * Shapes shared by the Roam Backend API layer.
 *
 * Kept free of the Gety SDK and of `fetch` so the whole layer can be exercised
 * against canned responses: `Transport` is the only seam a test needs.
 */

export type JsonObject = Record<string, unknown>;

export type Transport = (url: string, init: RequestInit) => Promise<Response>;

/**
 * One datalog query, plus what it asked the backend to project.
 *
 * `uses` records which optional attributes the query names. Roam validates the
 * whole query against a fixed spec and answers 400 for the entire request when
 * any named attribute is outside it, so the walk has to know what a rejection
 * would have been about.
 */
export type RoamQuery = {
	query: string;
	/** EDN, not JSON: strings are quoted, numbers are sent as numbers. */
	args: (string | number)[];
	uses: QueryShape;
};

export type RoamBlock = {
	uid: string;
	parent: string | null;
	string: string;
	order: number;
	createdAtMs: number | null;
	editedAtMs: number | null;
	refs: string[];
	/** `:block/heading` 1-3 when the block is a heading, else null. */
	heading: number | null;
};

export type RoamPage = {
	uid: string;
	title: string;
	createdAtMs: number | null;
	editedAtMs: number | null;
	blocks: RoamBlock[];
	/**
	 * Titles of the pages/blocks this page references, keyed by uid.
	 *
	 * Roam stores `((uid))` and `[[page]]` links as refs to entities, so the uid
	 * alone is what the blocks carry. The titles are pulled along with them
	 * because a bare uid is unusable in a searchable document.
	 */
	refTitles: Record<string, string>;
	/**
	 * Text of the blocks this page references, keyed by uid.
	 *
	 * Pulled alongside the refs so `((uid))` can be expanded even when the block
	 * lives on a page this poll never reads — the short poll only sees a handful
	 * of pages.
	 */
	refTexts?: Record<string, string>;
};

/**
 * Which optional attributes the graph accepts.
 *
 * Tri-state on purpose: `false` means a query naming it was rejected and it is
 * never projected again, `undefined` means untested, `true` means accepted.
 */
export type RoamCapabilities = {
	created?: boolean;
	edited?: boolean;
	order?: boolean;
	heading?: boolean;
};

export type RoamClientOptions = {
	graph: string;
	apiToken: string;
	capabilities?: RoamCapabilities;
	transport?: Transport;
	signal?: AbortSignal;
};

export type RoamClient = {
	readonly capabilities: RoamCapabilities;
	probe(): Promise<RoamCapabilities>;
	listPages(
		options: {
			limit: number;
			namespace?: string;
			sinceCreatedMs?: number;
			sinceEditedMs?: number;
			uid?: string;
			uids?: readonly string[];
		},
	): Promise<RoamPage[]>;
	/** One page, or null when the uid names nothing this graph can see. */
	findPage(uid: string): Promise<RoamPage | null>;
	listPageUids(
		options: { limit: number; namespace?: string },
	): Promise<string[]>;
};

/** One candidate attribute set, before it becomes a query string. */
export type QueryShape = {
	created: boolean;
	edited: boolean;
	order: boolean;
	heading: boolean;
};
