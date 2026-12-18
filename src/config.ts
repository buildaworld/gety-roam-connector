/**
 * The manifest's config object, resolved into what the poll actually uses.
 *
 * Gety passes whatever is stored, which may predate a field's existence, may be
 * a string where a number is expected, or may be empty. Every default and clamp
 * lives here so the rest of the connector can take the values at face value.
 */

import type { OpenTarget } from './roam/links.ts';

/**
 * The config fields this connector reads.
 *
 * Structural rather than the generated `ManifestConfig`, and every field is
 * `unknown`: a stored value may predate a field's existence or be the wrong
 * type, and normalising that is exactly this module's job.
 */
export type ConfigFields = {
	graph?: unknown;
	api_token?: unknown;
	namespace?: unknown;
	page_mode?: unknown;
	include_daily_notes?: unknown;
	enable_deletes?: unknown;
	rescan_interval_polls?: unknown;
	extract_attachments?: unknown;
	ocr_mode?: unknown;
	staging_path?: unknown;
	max_staging_files?: unknown;
	max_file_size_mb?: unknown;
	native_wait_seconds?: unknown;
	attachment_poll_cap?: unknown;
	attachment_concurrency?: unknown;
	open_target?: unknown;
};

export type PageMode = 'full' | 'new_pages';

export type OcrMode = 'off' | 'images' | 'pdf';

export type SyncInputs = {
	namespace: string;
	page_mode: PageMode;
	include_daily_notes: boolean;
	enable_deletes: boolean;
	rescan_interval_polls: number;
	extract_attachments: boolean;
	ocr_mode: OcrMode;
	staging_path: string;
	max_staging_files: number;
	max_file_size_mb: number;
	native_wait_seconds: number;
	attachment_poll_cap: number;
	attachment_concurrency: number;
	open_target: OpenTarget;
};

/** Twelve polls is roughly a day at the shipped interval. */
/**
 * Twenty-four polls. At the five-minute schedule the manifest ships, that is a
 * full walk every two hours: often enough to rebuild backlinks for pages no
 * short poll touched, rare enough not to re-read a three-thousand-page graph
 * every fifteen minutes.
 */
const DEFAULT_RESCAN_INTERVAL_POLLS = 24;

/** Enough to make progress on a backlog without eating a whole poll's budget. */
const DEFAULT_ATTACHMENT_CAP = 100;

const DEFAULT_ATTACHMENT_CONCURRENCY = 12;

/**
 * Bounded at 32: every slot is a file on disk and a row in the engine's queue, so
 * a wider pool only saturates the indexer.
 */
const MAX_ATTACHMENT_CONCURRENCY = 32;

export function syncInputs(config: ConfigFields): SyncInputs {
	return {
		namespace: trimmed(config.namespace),
		page_mode: config.page_mode === 'new_pages' ? 'new_pages' : 'full',
		include_daily_notes: config.include_daily_notes !== false,
		enable_deletes: config.enable_deletes !== false,
		rescan_interval_polls: resolveRescanInterval(config.rescan_interval_polls),
		extract_attachments: config.extract_attachments !== false,
		ocr_mode: normalizeOcrMode(config.ocr_mode),
		staging_path: trimmed(config.staging_path) ||
			DEFAULT_STAGING_PATH,
		max_staging_files: resolveMaxStagingFiles(config.max_staging_files),
		max_file_size_mb: resolveMaxFileSizeMb(config.max_file_size_mb),
		native_wait_seconds: resolveNativeWait(config.native_wait_seconds),
		attachment_poll_cap: resolveAttachmentCap(config.attachment_poll_cap),
		attachment_concurrency: resolveAttachmentConcurrency(
			config.attachment_concurrency,
		),
		open_target: normalizeOpenTarget(config.open_target),
	};
}

/**
 * The manifest's default is `images`, so an unset field must mean that too.
 *
 * Anything unrecognised — a value from a newer version, a typo — keeps extraction
 * on rather than silently indexing a graph's scans as empty documents. The engine
 * is local and free, so the accident this guards against is missing text, not a
 * bill.
 */
export function normalizeOcrMode(value: unknown): OcrMode {
	return value === 'off' || value === 'pdf' ? value : 'images';
}

/** Where staged files land; a dot-directory the user never has to look at. */
const DEFAULT_STAGING_PATH = '~/.gety-roam-staging';

/**
 * Seconds to wait for the local engine before giving up on one file.
 *
 * The engine indexes the drop on its own schedule, so a file can come back in
 * under a second or after the poll that was already running finishes. Three
 * seconds covers the common case; a miss is retried on a later poll, not lost.
 */
/*
 * Ten seconds, not three: a file dropped into a *new* staging folder waits for
 * Gety to register the folder and finish its first scan, which was measured at
 * over eight seconds. Once the folder is warm a row appears in about half a
 * second, so this only costs time on the very first file.
 */
const DEFAULT_NATIVE_WAIT_SECONDS = 10;
const MAX_NATIVE_WAIT_SECONDS = 28;

/**
 * How many files may be mid-extraction at once.
 *
 * Each one is a file on disk and a row in the indexer's queue, so this is a disk
 * and engine-load bound rather than a network one.
 */
const DEFAULT_MAX_STAGING_FILES = 10;
const MAX_MAX_STAGING_FILES = 100;

export function resolveMaxStagingFiles(value: unknown): number {
	const parsed = Number(value);
	if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_MAX_STAGING_FILES;
	return Math.min(Math.round(parsed), MAX_MAX_STAGING_FILES);
}

/**
 * The size a single attachment may reach, in MB.
 *
 * Documents are held in memory between download and extraction, so this is the
 * real bound on peak memory: 50 MB at the default concurrency is a few hundred
 * megabytes at worst, not gigabytes.
 */
const DEFAULT_MAX_FILE_SIZE_MB = 50;
const MAX_MAX_FILE_SIZE_MB = 500;

export function resolveMaxFileSizeMb(value: unknown): number {
	const parsed = Number(value);
	if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_MAX_FILE_SIZE_MB;
	return Math.min(Math.round(parsed), MAX_MAX_FILE_SIZE_MB);
}

export function resolveNativeWait(value: unknown): number {
	const parsed = Number(value);
	if (!Number.isFinite(parsed) || parsed <= 0) {
		return DEFAULT_NATIVE_WAIT_SECONDS;
	}
	return Math.min(Math.round(parsed), MAX_NATIVE_WAIT_SECONDS);
}

export function normalizeOpenTarget(value: unknown): OpenTarget {
	return value === 'web' ? 'web' : 'desktop';
}

export function resolveRescanInterval(value: unknown): number {
	const parsed = Number(value);
	if (!Number.isFinite(parsed) || parsed <= 0) {
		return DEFAULT_RESCAN_INTERVAL_POLLS;
	}
	return Math.max(1, Math.floor(parsed));
}

export function resolveAttachmentCap(value: unknown): number {
	const parsed = Number(value);
	if (!Number.isFinite(parsed) || parsed <= 0) {
		return DEFAULT_ATTACHMENT_CAP;
	}
	return Math.max(1, Math.floor(parsed));
}

export function resolveAttachmentConcurrency(value: unknown): number {
	const parsed = Number(value);
	if (!Number.isFinite(parsed) || parsed <= 0) {
		return DEFAULT_ATTACHMENT_CONCURRENCY;
	}
	return Math.min(MAX_ATTACHMENT_CONCURRENCY, Math.max(1, Math.floor(parsed)));
}

function trimmed(value: unknown): string {
	return typeof value === 'string' ? value.trim() : '';
}
