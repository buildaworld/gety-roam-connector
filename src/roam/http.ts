/**
 * HTTP plumbing for the Backend API: timeouts, retries, and turning an error
 * response into a message that names the real problem.
 */

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Roam's read endpoints give up after 20 s; a request that outlives that is
 * already dead, and a fresh timeout per attempt keeps the walk from stalling.
 */
const REQUEST_TIMEOUT_MS = 25_000;

const MAX_ATTEMPTS = 4;

const MAX_BACKOFF_MS = 10_000;

/** `Retry-After` is honoured but never waited out for longer than this. */
const MAX_RETRY_AFTER_MS = 30_000;

/** A read that ran too long comes back as a 500, so 5xx is worth a retry. */
export function isRetryableStatus(status: number): boolean {
	return status === 408 || status === 429 || status >= 500;
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.resolve();
	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			resolve();
		};
		signal?.addEventListener('abort', onAbort, { once: true });
	});
}

export function abortReason(signal?: AbortSignal): unknown {
	const reason = signal?.reason;
	if (reason instanceof Error) return reason;
	if (typeof DOMException !== 'undefined' && reason instanceof DOMException) {
		return reason;
	}
	return new DOMException('Aborted', 'AbortError');
}

export async function requestWithRetry(
	url: string,
	init: RequestInit,
	fetcher: Fetcher,
	callerSignal?: AbortSignal,
): Promise<Response> {
	let lastError: unknown;

	for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
		if (callerSignal?.aborted) throw abortReason(callerSignal);
		const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
		const signal = callerSignal
			? AbortSignal.any([callerSignal, timeoutSignal])
			: timeoutSignal;
		let response: Response;
		try {
			response = await fetcher(url, { ...init, signal });
			if (callerSignal?.aborted) throw abortReason(callerSignal);
		} catch (error) {
			if (callerSignal?.aborted) throw abortReason(callerSignal);
			lastError = error;
			if (attempt === MAX_ATTEMPTS) {
				break;
			}
			await sleep(Math.min(1000 * 2 ** attempt, MAX_BACKOFF_MS), callerSignal);
			if (callerSignal?.aborted) throw abortReason(callerSignal);
			continue;
		}

		if (!isRetryableStatus(response.status) || attempt === MAX_ATTEMPTS) {
			return response;
		}
		// The body is not read; release the connection before waiting.
		await response.body?.cancel().catch(() => {});
		await sleep(retryDelayMs(response, attempt), callerSignal);
	}

	if (callerSignal?.aborted) throw abortReason(callerSignal);
	const message = lastError instanceof Error
		? lastError.message
		: String(lastError);
	throw new Error(`Roam Backend API is unreachable: ${message}`);
}

function retryDelayMs(response: Response, attempt: number): number {
	const header = Number(response.headers.get('retry-after'));
	if (Number.isFinite(header) && header > 0) {
		return Math.min(header * 1000, MAX_RETRY_AFTER_MS);
	}
	return Math.min(1000 * 2 ** attempt, MAX_BACKOFF_MS);
}

/**
 * A response the server actually produced. Worth reporting verbatim, never
 * worth retrying: the same request would be answered the same way.
 */
export class ApiError extends Error {}

export async function readJson(
	route: string,
	response: Response,
): Promise<unknown> {
	const text = await response.text();
	if (text.trim() === '') {
		throw new ApiError(`Roam ${route} returned an empty response.`);
	}
	try {
		return JSON.parse(text);
	} catch {
		throw new ApiError(
			`Roam ${route} returned a non-JSON response: ${text.slice(0, 200)}`,
		);
	}
}

/**
 * A failed response as an Error, with auth failures spelled out.
 *
 * A 401 is the one failure a user can act on, so it says what to do instead of
 * echoing the status.
 */
/**
 * The whole exchange — request, status, body — under one retry loop.
 *
 * A large reply is where a read fails in practice: the headers arrive, then the
 * connection is reset halfway through the body. Retrying only the request would
 * never see that, because the request itself succeeded; the read has to be
 * inside the loop.
 */
export async function fetchJsonWithRetry(
	url: string,
	init: RequestInit,
	fetcher: Fetcher,
	route: string,
	callerSignal?: AbortSignal,
): Promise<unknown> {
	let lastError: unknown;

	for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
		if (callerSignal?.aborted) throw abortReason(callerSignal);
		const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
		const signal = callerSignal
			? AbortSignal.any([callerSignal, timeoutSignal])
			: timeoutSignal;
		try {
			const response = await fetcher(url, { ...init, signal });
			if (callerSignal?.aborted) {
				await response.body?.cancel().catch(() => {});
				throw abortReason(callerSignal);
			}
			if (!response.ok) {
				if (isRetryableStatus(response.status) && attempt < MAX_ATTEMPTS) {
					await response.body?.cancel().catch(() => {});
					await sleep(retryDelayMs(response, attempt), callerSignal);
					if (callerSignal?.aborted) throw abortReason(callerSignal);
					continue;
				}
				throw await describeHttpError(route, response);
			}
			return await readJson(route, response);
		} catch (error) {
			if (callerSignal?.aborted) throw abortReason(callerSignal);
			// A reply from the server is final; a broken pipe is not.
			if (error instanceof ApiError) {
				throw error;
			}
			lastError = error;
			if (attempt === MAX_ATTEMPTS) {
				break;
			}
			await sleep(Math.min(1000 * 2 ** attempt, MAX_BACKOFF_MS), callerSignal);
		}
	}

	if (callerSignal?.aborted) throw abortReason(callerSignal);
	const message = lastError instanceof Error
		? lastError.message
		: String(lastError);
	throw new Error(
		`Roam Backend API ${route} is unreachable after ${MAX_ATTEMPTS} attempts: ${message}`,
	);
}

export async function describeHttpError(
	route: string,
	response: Response,
): Promise<Error> {
	const detail = extractErrorMessage(await response.text());
	const suffix = detail === '' ? '' : `: ${detail}`;

	if (response.status === 401 || response.status === 403) {
		return new ApiError(
			`Roam rejected the API token on ${route} (HTTP ${response.status}${suffix}). ` +
				'Create a read-only token under Roam Settings -> Graph -> API tokens.',
		);
	}
	return new ApiError(
		`Roam ${route} failed with HTTP ${response.status}${suffix}`,
	);
}

/** The useful part of a Roam error body, whichever shape it arrived in. */
function extractErrorMessage(text: string): string {
	if (text.trim() === '') {
		return '';
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return text.slice(0, 300).trim();
	}

	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
		return text.slice(0, 300).trim();
	}

	const body = parsed as Record<string, unknown>;
	for (const key of ['message', 'error', 'detail']) {
		const value = body[key];
		if (typeof value === 'string') {
			return value.slice(0, 300);
		}
		if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
			const nested = (value as Record<string, unknown>).message;
			if (typeof nested === 'string') {
				return nested.slice(0, 300);
			}
		}
	}
	return text.slice(0, 300).trim();
}
