/**
 * Getting the bytes.
 *
 * Two shapes of failure matter, and they are not the same thing:
 *
 * - The request failed (timeout, connection refused, 5xx, an expired signed
 *   link). Retrying later is the only sensible answer.
 * - The response is not the file (too large to index, or a login page where a
 *   file should be). Retrying cannot change that, so it must not be retried.
 *
 * `probeAttachment` exists to avoid downloading: a file Gety already holds is
 * skipped when its validator did not change. Some image CDNs answer HEAD with
 * 403 while GET works, so a failed probe is never treated as an error — the
 * planner falls back to the stored fingerprint.
 */

import { sniffImageMime } from './refs.ts';

/** Gety's own content cap; the configurable limit is clamped by this. */
export const MAX_DOWNLOAD_BYTES = 12 * 1024 * 1024;

/**
 * The largest file a poll will download.
 *
 * The bytes are held in memory until extraction is done, so the limit is what
 * stands between a graph full of scans and a stalled poll. It is raised per
 * install rather than fixed: a graph of text-only pages has no reason to pay.
 */
export const DEFAULT_MAX_BYTES = MAX_DOWNLOAD_BYTES;

const DOWNLOAD_TIMEOUT_MS = 60_000;

class BodyTooLargeError extends Error {}

/** Why a caller signal aborted, preserving the standard AbortError shape. */
export function abortReason(signal: AbortSignal): unknown {
	const reason = signal.reason;
	if (reason instanceof Error) return reason;
	if (typeof DOMException !== 'undefined' && reason instanceof DOMException) {
		return reason;
	}
	return new DOMException('Aborted', 'AbortError');
}

export function isAbortError(error: unknown): boolean {
	return typeof error === 'object' && error !== null &&
		(error as { name?: unknown }).name === 'AbortError';
}

/**
 * A plain `fetch` identifies as Deno, which several image CDNs answer with 403,
 * so the download presents itself as a browser.
 */
const DOWNLOAD_HEADERS = {
	'User-Agent':
		'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
	'Accept':
		'image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8,*/*;q=0.5',
};

export type Downloaded = {
	bytes: Uint8Array;
	/** Validator of the GET response, comparable with a probe's. */
	fingerprint: string;
	/** Declared content type, without parameters. May be empty. */
	mimeType: string;
};

export type DownloadFailure = {
	/** True when retrying cannot help: the file is gone, or unusable. */
	permanent: boolean;
	reason: string;
};

/**
 * A cheap "did this change" answer, or null when the server will not say.
 *
 * No headers on purpose: the HEAD request is the one that has to stay
 * indistinguishable from a browser's, and adding a UA here is what makes the
 * probe start failing on hosts that only allow GET.
 */
export async function probeAttachment(
	url: string,
	signal: AbortSignal,
): Promise<string | null> {
	if (signal.aborted) return null;
	try {
		const response = await fetch(url, {
			method: 'HEAD',
			signal: AbortSignal.any([
				signal,
				AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
			]),
		});
		if (!response.ok) {
			await response.body?.cancel().catch(() => {});
			return null;
		}
		await response.body?.cancel().catch(() => {});
		return validatorOf(response);
	} catch {
		return null;
	}
}

/**
 * The validator is compared as an opaque string, so the probe and the download
 * must build it identically or every poll would look changed.
 */
export function validatorOf(response: Response): string {
	return [
		response.headers.get('etag') ?? '',
		response.headers.get('last-modified') ?? '',
		response.headers.get('content-length') ?? '',
	].join('|');
}

/**
 * A connection that died before the request was sent.
 *
 * Firebase Storage drops the occasional handshake when a poll opens a burst of
 * connections (`tls handshake eof`), which has nothing to do with the file and
 * is usually gone on a fresh connection. Distinguishing it from a timeout
 * matters: a retry of a request that already spent its budget only doubles the
 * wait.
 */
export function isConnectFailure(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return /tls|handshake|connect|connection reset|connection refused|broken pipe|ECONNRESET/i
		.test(message);
}

/** One second attempt, on a fresh connection, before the cooldown ladder runs. */
async function fetchOnce(
	url: string,
	init: RequestInit,
	signal: AbortSignal,
): Promise<Response> {
	try {
		return await fetch(url, init);
	} catch (error) {
		if (signal.aborted || !isConnectFailure(error)) throw error;
		await new Promise((resolve) => setTimeout(resolve, 400));
		if (signal.aborted) throw abortReason(signal);
		return await fetch(url, init);
	}
}

async function readBodyLimited(
	response: Response,
	maxBytes: number,
): Promise<Uint8Array> {
	const body = response.body;
	if (body == null) return new Uint8Array(0);
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (value == null || value.byteLength === 0) continue;
			if (total + value.byteLength > maxBytes) {
				await reader.cancel().catch(() => {});
				throw new BodyTooLargeError();
			}
			chunks.push(value);
			total += value.byteLength;
		}
	} finally {
		try {
			reader.releaseLock();
		} catch {
			// The stream may already be closed/errored; nothing else to release.
		}
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}

export async function downloadAttachment(
	url: string,
	signal: AbortSignal,
	maxBytes = DEFAULT_MAX_BYTES,
): Promise<Downloaded | DownloadFailure> {
	if (signal.aborted) throw abortReason(signal);
	const requestSignal = AbortSignal.any([
		signal,
		AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
	]);
	let response: Response;
	try {
		response = await fetchOnce(
			url,
			{ headers: DOWNLOAD_HEADERS, signal: requestSignal },
			requestSignal,
		);
	} catch (error) {
		if (signal.aborted) throw abortReason(signal);
		return { permanent: false, reason: `download failed: ${messageOf(error)}` };
	}
	if (signal.aborted) {
		await response.body?.cancel().catch(() => {});
		throw abortReason(signal);
	}

	if (!response.ok) {
		await response.body?.cancel().catch(() => {});
		// A signed Firebase link that expired answers 403 while the file still
		// exists, so only 404 and 410 mean "gone for good".
		const permanent = response.status === 404 || response.status === 410;
		return { permanent, reason: `HTTP ${response.status}` };
	}

	const declared = Number(response.headers.get('content-length') ?? '0');
	if (Number.isFinite(declared) && declared > maxBytes) {
		await response.body?.cancel().catch(() => {});
		return {
			permanent: true,
			reason: `${Math.round(declared / 1048576)} MB exceeds the fetch limit`,
		};
	}

	const mimeType =
		response.headers.get('content-type')?.split(';')[0]?.trim() ??
			'';

	let bytes: Uint8Array;
	try {
		bytes = await readBodyLimited(response, maxBytes);
	} catch (error) {
		if (signal.aborted) throw abortReason(signal);
		if (error instanceof BodyTooLargeError) {
			return { permanent: true, reason: 'exceeds the fetch limit' };
		}
		return { permanent: false, reason: `read failed: ${messageOf(error)}` };
	}

	if (signal.aborted) throw abortReason(signal);

	// A share link that needs a login answers 200 with a web page; indexing that
	// HTML as if it were the document would be worse than leaving it out.
	if (looksLikeHtml(bytes, mimeType)) {
		return {
			permanent: true,
			reason: 'server returned a web page instead of the file',
		};
	}

	return { bytes, fingerprint: validatorOf(response), mimeType };
}

/**
 * Whether these bytes are a web page.
 *
 * The declared type is not enough: some CDNs label a login page
 * `application/octet-stream`, so the first bytes are inspected too.
 */
export function looksLikeHtml(bytes: Uint8Array, mimeType: string): boolean {
	if (mimeType === 'text/html' || mimeType === 'application/xhtml+xml') {
		return true;
	}

	const head = new TextDecoder('utf-8')
		.decode(bytes.subarray(0, 512))
		.trimStart()
		.toLowerCase();

	return head.startsWith('<!doctype html') ||
		head.startsWith('<html') ||
		(head.startsWith('<?xml') && head.includes('<html'));
}

/**
 * What to claim the file is when handing it to OCR.
 *
 * Only Office and PDF are passed through as declared; for images the extension
 * and then the bytes are consulted, because Roam uploads frequently arrive as
 * `application/octet-stream`.
 */
export function mimeForUpload(
	declared: string,
	extension: string,
	bytes: Uint8Array,
): string {
	const known = MIME_BY_EXTENSION[extension];
	if (declared !== '' && declared !== 'application/octet-stream') {
		return declared;
	}
	if (known != null) {
		return known;
	}
	return sniffImageMime(bytes) ??
		(declared === '' ? 'application/octet-stream' : declared);
}

const MIME_BY_EXTENSION: Record<string, string> = {
	png: 'image/png',
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	gif: 'image/gif',
	webp: 'image/webp',
	bmp: 'image/bmp',
	tif: 'image/tiff',
	tiff: 'image/tiff',
	heic: 'image/heic',
	pdf: 'application/pdf',
};

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
