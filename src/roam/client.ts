/**
 * The Backend API client: auth, capability discovery, and the walks.
 *
 * The interesting part is capability discovery. Roam validates a datalog query
 * against a fixed spec and rejects the whole request when it names an attribute
 * the graph does not serve, so "which attributes work" can only be learned by
 * trying a shape and falling back. That knowledge is kept on
 * `client.capabilities` — the same object the caller passed in — so it survives
 * across polls instead of being rediscovered each time.
 */

import { fetchJsonWithRetry } from './http.ts';
import { parsePageRow, pullFromRow } from './parse.ts';
import { buildPageQueryVariants, buildUidQueryVariants } from './query.ts';
import type {
	RoamCapabilities,
	RoamClient,
	RoamClientOptions,
	RoamPage,
	RoamQuery,
} from './types.ts';
import { asObject, asString } from './values.ts';

export const BACKEND_BASE_URL = 'https://api.roamresearch.com/api/graph';

/** No cursor exists: `:limit` caps a response, it does not advance a walk. */
const PAGE_READ_LIMIT = 100_000;

/**
 * True for "this attribute is not part of the query surface", which is the one
 * rejection worth answering with a different query rather than an error.
 *
 * Message-based because the backend reports it in prose, and no status code
 * separates it from a genuinely fatal 400.
 */
export function isAttributeError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return /input error|does not conform to spec|invalid keyword|incorrect input|unknown attribute|unrecognized|invalid attribute|missing attribute|no such/i
		.test(message);
}

export function createRoamClient(options: RoamClientOptions): RoamClient {
	const transport = options.transport ?? fetch;
	const base = `${BACKEND_BASE_URL}/${encodeURIComponent(options.graph)}`;
	const token = options.apiToken.trim();

	// `Authorization` is what the docs show, but the API answers with a redirect
	// to a shard host and only `X-Authorization` survives that cross-origin hop.
	const headers = {
		'Accept': 'application/json',
		'Content-Type': 'application/json',
		'X-Authorization': `Bearer ${token}`,
		'Authorization': `Bearer ${token}`,
	};

	// Shared by reference on purpose: `runVariants` writes what it learned, and
	// the caller persists that object in the connector state.
	const capabilities: RoamCapabilities = options.capabilities ?? {};

	async function call(route: string, body: unknown): Promise<unknown[]> {
		const container = asObject(
			await fetchJsonWithRetry(
				`${base}/${route}`,
				{ method: 'POST', headers, body: JSON.stringify(body) },
				transport,
				route,
				options.signal,
			),
		);
		if (container == null || !('result' in container)) {
			throw new Error(`Roam ${route} response did not contain a result.`);
		}
		const { result } = container;
		return Array.isArray(result) ? result : [result];
	}

	async function runVariants<T>(
		variants: RoamQuery[],
		transform: (rows: unknown[], variant: RoamQuery) => T,
	): Promise<T> {
		let lastError: unknown;
		const attempted = {
			created: false,
			edited: false,
			order: false,
			heading: false,
		};

		for (const variant of variants) {
			attempted.created ||= variant.uses.created;
			attempted.edited ||= variant.uses.edited;
			attempted.order ||= variant.uses.order;
			attempted.heading ||= variant.uses.heading;

			let rows: unknown[];
			try {
				rows = await call('q', {
					query: variant.query,
					args: variant.args,
				});
			} catch (error) {
				if (!isAttributeError(error)) {
					throw error;
				}
				lastError = error;
				continue;
			}

			// The shape that worked is authoritative for what it used. An
			// attribute is only cleared when some attempt included it and it was
			// not already accepted, so a rejection of one attribute cannot erase
			// what another query proved.
			//
			// A walk that never asks about an attribute at all — the uid walk
			// selects no edit time — must leave its flag alone. Clearing on
			// "not used" would make the first uid read of a poll erase what the
			// page read had just established, and the edit probe would go dark.
			const learned = (
				used: boolean,
				tried: boolean,
				current: boolean | undefined,
			): boolean | undefined =>
				used ? true : tried ? current === true : current;

			capabilities.created = learned(
				variant.uses.created,
				attempted.created,
				capabilities.created,
			);
			capabilities.edited = learned(
				variant.uses.edited,
				attempted.edited,
				capabilities.edited,
			);
			capabilities.order = learned(
				variant.uses.order,
				attempted.order,
				capabilities.order,
			);
			capabilities.heading = learned(
				variant.uses.heading,
				attempted.heading,
				capabilities.heading,
			);

			return transform(rows, variant);
		}

		throw lastError ?? new Error('Roam query failed.');
	}

	async function list(
		options: {
			limit: number;
			namespace?: string;
			sinceCreatedMs?: number;
			sinceEditedMs?: number;
			uid?: string;
			uids?: readonly string[];
		},
	): Promise<RoamPage[]> {
		const variants = buildPageQueryVariants(options, capabilities);
		return await runVariants(variants, (rows, variant) =>
			rows
				.map((row) => parsePageRow(pullFromRow(row)))
				.filter((page): page is RoamPage => page != null)
				.map((page) =>
					variant.uses.created
						? page
						// The reply may echo attributes the query never asked for.
						// Trusting them would make the parser depend on that, so the
						// timestamps this walk did not request read as absent.
						: { ...page, createdAtMs: null, editedAtMs: null }
				));
	}

	return {
		capabilities,

		async probe(): Promise<RoamCapabilities> {
			if (
				capabilities.created !== undefined &&
				capabilities.edited !== undefined &&
				capabilities.order !== undefined
			) {
				return capabilities;
			}
			try {
				await list({ limit: 1 });
			} catch (error) {
				// An attribute rejection here means "not settled yet", not "broken":
				// leaving the flags undefined lets the next poll try again.
				if (!isAttributeError(error)) {
					throw error;
				}
			}
			return capabilities;
		},

		listPages(options): Promise<RoamPage[]> {
			return list(options);
		},

		async findPage(uid: string): Promise<RoamPage | null> {
			// One page by uid: a few milliseconds, and the reply either holds it
			// or holds nothing.
			const pages = await list({ limit: 1, uid });
			return pages[0] ?? null;
		},

		async listPageUids(options): Promise<string[]> {
			const variants = buildUidQueryVariants(options, capabilities);
			return await runVariants(variants, (rows) => {
				const uids = new Set<string>();
				for (const row of rows) {
					const cells = Array.isArray(row) ? row : [row];
					const uid = asString(cells[0]);
					if (uid != null) {
						uids.add(uid);
					}
				}
				return [...uids].sort();
			});
		},
	};
}

export { PAGE_READ_LIMIT };
export type { RoamClient };
