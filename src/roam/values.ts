/**
 * Coercion of the untyped values the backend returns.
 *
 * Roam's datalog reply is JSON assembled from EDN, so a field can arrive as a
 * number, a string, or not at all. Every accessor here answers null rather than
 * throwing: one odd row must not fail a whole walk.
 */

import type { JsonObject } from './types.ts';

/** 2001-01-01 and 2100-01-01, in epoch milliseconds. */
export const MIN_PLAUSIBLE_MS = 978_307_200_000;
export const MAX_PLAUSIBLE_MS = 4_102_444_800_000;

/** Seconds, with the zone mandatory: a zone-less time is not a Roam value. */
const ISO_WITH_ZONE =
	/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/;

export function asString(value: unknown): string | null {
	return typeof value === 'string' ? value : null;
}

/** Epoch milliseconds, or null. Also reads numeric strings. */
export function asMs(value: unknown): number | null {
	if (typeof value === 'number') {
		return Number.isFinite(value) ? value : null;
	}
	if (typeof value === 'string' && value.trim() !== '') {
		const parsed = Number(value);
		return Number.isFinite(parsed) ? parsed : null;
	}
	return null;
}

export function asObject(value: unknown): JsonObject | null {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return null;
	}
	return value as JsonObject;
}

/**
 * RFC 3339 with an offset, or null.
 *
 * Gety rejects the polling batch when `metadata.created_at` cannot be parsed,
 * so an implausible value becomes null instead of a dead poll. The plausibility
 * window only guards the epoch path: a value that already carries a zone is a
 * timestamp the backend formatted, not a number someone typed.
 */
export function toRfc3339(value: unknown): string | null {
	if (typeof value === 'string' && ISO_WITH_ZONE.test(value)) {
		const parsed = Date.parse(value);
		return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
	}

	const ms = asMs(value);
	if (ms == null || ms < MIN_PLAUSIBLE_MS || ms > MAX_PLAUSIBLE_MS) {
		return null;
	}
	return new Date(ms).toISOString();
}
