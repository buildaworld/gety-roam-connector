/**
 * The local OCR engine.
 *
 * Gety already extracts text from files: that is what an fs connector does. So
 * instead of shipping a page to a vision model, the connector drops the file
 * into a folder Gety indexes, asks Gety to poll that folder, and reads the
 * text back out of the index. Nothing leaves the machine and no key is needed.
 *
 * It is asynchronous by nature: the drop is indexed by a poll, not by the call.
 * `extract` therefore waits a little, and a file that has not been indexed yet
 * comes back as `pending` — the attachment stays recorded and is retried on a
 * later poll instead of being written off as unreadable.
 */

import {
	getyDatabasePath,
	isMissingTableError,
	pickDatabase,
	readNativeRows,
} from './db.ts';
import { folderSources, resolveCliPath, runGety } from './cli.ts';

export type NativeStatus = 'completed' | 'no_text' | 'failed' | 'pending';

export type NativeExtraction = { status: NativeStatus; text: string };

export type NativeEngine = {
	extract(file: { name: string; bytes: Uint8Array }): Promise<NativeExtraction>;
	/**
	 * Poll a copy that is already staged. Null when it is no longer on disk, so
	 * the caller knows to download it again.
	 */
	extractStaged(name: string): Promise<NativeExtraction | null>;
};

export type NativeEngineOptions = {
	stagingDir: string;
	waitMs: number;
	signal: AbortSignal;
	/** Host-resolved home and connector data directories (fallback: env). */
	homeDir?: string;
	dataDir?: string;
	/** Overrides the CLI lookup; `GETY_CLI_PATH` also works. */
	cliPath?: string;
	/** How long a poll covers the burst of files that follows it. */
	pollDebounceMs?: number;
	/**
	 * Names the poll is still waiting for.
	 *
	 * The orphan sweep must not take the bytes out from under a retry that is
	 * about to read them; reserved files are kept regardless of age.
	 */
	reserved?: ReadonlySet<string>;
	/** Injected in tests so the engine never has to spawn a process. */
	gety?: (args: string[]) => Promise<unknown>;
	readRows?: (
		sourceId: string,
		names: string[],
	) => Promise<Map<string, { content?: unknown; extraction_status?: unknown }>>;
	sleep?: (ms: number) => Promise<void>;
};

/** How often the index is checked while waiting for one file. */
const POLL_INTERVAL_MS = 400;
const POLL_DEBOUNCE_MS = 1000;

/**
 * A staged file's name is its content hash plus its extension.
 *
 * The hash is what makes the round trip safe: the file is written and read back
 * by name through the index, so the name has to be unique per content and
 * stable across polls, and it must not collide with the user's own files.
 */
export async function stagingNameFor(
	bytes: Uint8Array,
	originalName: string,
): Promise<string> {
	const digest = await crypto.subtle.digest(
		'SHA-256',
		bytes as unknown as BufferSource,
	);
	const hash = [...new Uint8Array(digest).slice(0, 16)]
		.map((byte) => byte.toString(16).padStart(2, '0'))
		.join('');
	return `${hash}${extensionOf(originalName)}`;
}

function extensionOf(name: string): string {
	const match = /\.([A-Za-z0-9]{1,8})$/.exec(name.trim());
	return match == null ? '' : `.${match[1].toLowerCase()}`;
}

/** The folder source this connector registers in Gety. */
const SOURCE_NAME = 'Roam staging (internal)';

/** Last path segment plus a short hash: unique per staging directory. */
function shortPathTag(path: string): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < path.length; i += 1) {
		hash ^= path.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	const segment = path.split('/').filter((part) => part !== '').at(-1) ??
		'staging';
	return `${segment.slice(0, 12)}-${hash.toString(16).slice(0, 6)}`;
}

export function createNativeEngine(
	options: NativeEngineOptions,
): NativeEngine {
	const cliPath = options.cliPath ?? resolveCliPath();
	const gety = options.gety ??
		((args: string[]) => runGety(cliPath, args));
	const stagingDir = expandHome(options.stagingDir, options.homeDir);
	const readRows = options.readRows ??
		((sourceId: string, names: string[]) =>
			readNativeRows(
				sourceId,
				names,
				pickDatabase(getyDatabasePath({
					homeDir: options.homeDir,
					dataDir: options.dataDir,
				})),
			));
	const sleep = options.sleep ??
		((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
	let sourceId: string | null = null;
	// A promise, not a flag: ten attachments can reach this line at the same
	// time, and only one of them may run `connector add`.
	let ensurePromise: Promise<string> | null = null;
	// Orphan sweep: a crash between write and read leaves the file behind, and
	// nothing else will ever look at it again.
	let sweepPromise: Promise<number> | null = null;

	function ensureSource(): Promise<string> {
		if (sourceId != null) return Promise.resolve(sourceId);
		ensurePromise ??= doEnsureSource().finally(() => {
			ensurePromise = null;
		});
		return ensurePromise;
	}

	function sweep(): Promise<number> {
		sweepPromise ??= sweepStaging(
			stagingDir,
			Date.now(),
			options.reserved,
			stagingSweepMaxAgeMs(options.waitMs),
		).catch(() => 0);
		return sweepPromise;
	}

	/** Sweep abandoned copies and make the folder source forget their ghost rows. */
	async function sweepAndPoll(): Promise<void> {
		const removed = await sweep();
		if (removed === 0) return;
		const source = await ensureSource();
		await requestPoll(source);
	}

	async function doEnsureSource(): Promise<string> {
		await Deno.mkdir(stagingDir, { recursive: true });
		const existing = await findSource();
		if (existing != null) {
			sourceId = existing;
			return existing;
		}

		try {
			sourceId = await addSource(SOURCE_NAME);
		} catch (error) {
			// Changing `staging_path` leaves the old source registered under the
			// same name, and the host rejects a duplicate name with a bare
			// "internal error". Look again (the add may have landed anyway), then
			// fall back to a name that is unique to this directory.
			const raced = await findSource();
			if (raced != null) {
				sourceId = raced;
				return raced;
			}
			if (!(error instanceof Error) || !/internal error/i.test(error.message)) {
				throw error;
			}
			sourceId = await addSource(`${SOURCE_NAME} ${shortPathTag(stagingDir)}`);
		}
		return sourceId;
	}

	async function findSource(): Promise<string | null> {
		const list = folderSources(
			await gety(['connector', 'list', '--kind', 'fs', '--json']),
		);
		const match = list.find((source) =>
			source.root_path != null && samePath(source.root_path, stagingDir)
		);
		return match?.id ?? null;
	}

	async function addSource(name: string): Promise<string> {
		const added = await gety([
			'connector',
			'add',
			stagingDir,
			'--name',
			name,
			'--json',
		]);
		const id = added != null && typeof added === 'object'
			? (added as Record<string, unknown>).id
			: null;
		if (typeof id !== 'string' || id === '') {
			throw new Error(
				`Could not determine the folder source id for ${stagingDir}.`,
			);
		}
		return id;
	}

	// Files land in a burst, so one poll covers the batch: asking Gety to scan
	// again for every attachment only multiplies processes. A call inside the
	// debounce window schedules one trailing poll instead of being dropped: the
	// cleanup poll after deleting a staged file must still run to clear its
	// ghost row from the folder source.
	let lastPollAt = 0;
	let trailingTimer: ReturnType<typeof setTimeout> | null = null;
	async function runPoll(source: string): Promise<void> {
		lastPollAt = Date.now();
		await gety(['connector', 'poll', source, '--json']).catch(() => null);
	}
	async function requestPoll(source: string): Promise<void> {
		const debounce = options.pollDebounceMs ?? POLL_DEBOUNCE_MS;
		const elapsed = Date.now() - lastPollAt;
		if (elapsed < debounce) {
			if (trailingTimer == null) {
				trailingTimer = setTimeout(() => {
					trailingTimer = null;
					void runPoll(source);
				}, Math.max(0, debounce - elapsed));
				try {
					Deno.unrefTimer(trailingTimer);
				} catch {
					// Older runtimes without unrefTimer still work; tests finish first.
				}
			}
			return;
		}
		await runPoll(source);
	}

	// Every waiter for the same tick is served by one sqlite3 call. Without
	// this, ten files waiting three seconds spawn ~75 processes.
	const waiters = new Map<string, Array<(row: unknown) => void>>();
	const rejected = new Map<string, Array<(error: unknown) => void>>();
	let flushTimer: ReturnType<typeof setTimeout> | null = null;
	let readingSource = '';

	function readOne(source: string, name: string): Promise<unknown> {
		readingSource = source;
		return new Promise((resolve, reject) => {
			const list = waiters.get(name) ?? [];
			list.push(resolve);
			waiters.set(name, list);
			const errors = rejected.get(name) ?? [];
			errors.push(reject);
			rejected.set(name, errors);
			flushTimer ??= setTimeout(() => {
				flushTimer = null;
				void flush();
			}, 0);
		});
	}

	async function flush(): Promise<void> {
		const names = [...waiters.keys()];
		if (names.length === 0) return;
		const pending = new Map(waiters);
		const pendingErrors = new Map(rejected);
		waiters.clear();
		rejected.clear();
		let rows: Map<string, unknown>;
		try {
			rows = await readRows(readingSource, names).catch((error) => {
				if (isMissingTableError(error)) return new Map<string, unknown>();
				throw error;
			});
		} catch (error) {
			for (const list of pendingErrors.values()) {
				for (const reject of list) reject(error);
			}
			return;
		}
		for (const [name, resolvers] of pending) {
			const row = rows.get(name) ?? null;
			for (const resolve of resolvers) resolve(row);
		}
	}

	/** Poll the source until the row for `name` settles, or the wait runs out. */
	async function waitForRow(
		source: string,
		name: string,
	): Promise<NativeExtraction> {
		const deadline = Date.now() + options.waitMs;
		let extraction: NativeExtraction = { status: 'pending', text: '' };
		for (;;) {
			const row = await readOne(source, name);
			if (row != null) {
				extraction = fromRow(row);
				if (extraction.status !== 'pending') break;
			}
			if (options.signal.aborted || Date.now() >= deadline) break;
			await sleep(Math.min(POLL_INTERVAL_MS, deadline - Date.now()));
		}
		return extraction;
	}

	async function extract(
		file: { name: string; bytes: Uint8Array },
	): Promise<NativeExtraction> {
		const name = await stagingNameFor(file.bytes, file.name);
		const path = `${stagingDir}/${name}`;
		await Deno.mkdir(stagingDir, { recursive: true });
		// Once per engine lifetime, before the directory grows further.
		await sweepAndPoll();

		// A finished file has served its purpose, and a failed one must not be
		// left behind: a broken engine would otherwise fill the disk with
		// copies of every attachment it could not read.
		let keep = false;
		let source: string | null = null;
		let tempPath: string | null = null;
		try {
			// Write under a .tmp name then rename atomically: the folder watcher
			// must never see half of a large PDF under the final name.
			tempPath = `${path}.${Date.now()}-${
				Math.random().toString(36).slice(2)
			}.tmp`;
			await Deno.writeFile(tempPath, file.bytes);
			await Deno.rename(tempPath, path);
			tempPath = null;
			source = await ensureSource();
			await requestPoll(source);
			const extraction = await waitForRow(source, name);
			// Still pending means the engine has not reached it: the file stays so
			// the next poll reads the row it is about to write.
			keep = extraction.status === 'pending';
			return extraction;
		} finally {
			if (tempPath != null) await removeQuietly(tempPath).catch(() => {});
			if (!keep) {
				await removeQuietly(path);
				// The folder indexer keeps a row for a file removed before its next
				// scan; one debounced poll after deletion clears that ghost.
				if (source != null) await requestPoll(source);
			}
		}
	}

	/**
	 * Read a file that is already staged, without downloading it again.
	 *
	 * A pending file is deliberately left on disk, so a retry only needs the
	 * row: the bytes are under the name the last attempt used. Null means the
	 * copy is gone (a sweep, or a staging directory cleared by hand) and the
	 * caller has to fetch the file again.
	 */
	async function extractStaged(name: string): Promise<NativeExtraction | null> {
		// A retry that reuses a copy never calls `extract`, so this is the only
		// place the orphan sweep can run while downloads have stopped.
		await sweepAndPoll();
		const path = `${stagingDir}/${name}`;
		const present = await Deno.stat(path).then(() => true).catch(() => false);
		if (!present) return null;

		let keep = false;
		let source: string | null = null;
		try {
			source = await ensureSource();
			await requestPoll(source);
			const extraction = await waitForRow(source, name);
			keep = extraction.status === 'pending';
			return extraction;
		} finally {
			if (!keep) {
				await removeQuietly(path);
				if (source != null) await requestPoll(source);
			}
		}
	}

	return { extract, extractStaged };
}

function fromRow(value: unknown): NativeExtraction {
	if (value == null || typeof value !== 'object') {
		return { status: 'pending', text: '' };
	}
	const row = value as {
		content?: unknown;
		extraction_status?: unknown;
	};
	const content = typeof row.content === 'string' ? row.content.trim() : '';
	if (content !== '') return { status: 'completed', text: content };
	const status = typeof row.extraction_status === 'string'
		? row.extraction_status.toLowerCase()
		: '';
	if (status.includes('no_text')) return { status: 'no_text', text: '' };
	if (status.includes('fail') || status.includes('error')) {
		return { status: 'failed', text: '' };
	}
	// `full_complete` is the engine saying it read the file and found nothing
	// worth quoting: a photo of a wall, a scanned page with no text layer. It is
	// an answer, not a queue slot. Treating it as pending kept the copy on disk
	// forever and asked again on every retry, because only a settled result
	// removes the file.
	if (status.includes('full_complete')) return { status: 'no_text', text: '' };
	// Everything else — `awaiting_deep`, `fast_complete`, a null status — may
	// still be upgraded later: PDFs read their text layer first and only then
	// queue for OCR, so an empty row there is work in progress, not an answer.
	return { status: 'pending', text: '' };
}

function samePath(left: string, right: string): boolean {
	return left.replace(/\/+$/, '') === right.replace(/\/+$/, '');
}

async function removeQuietly(path: string): Promise<void> {
	try {
		await Deno.remove(path);
	} catch (error) {
		if (!(error instanceof Deno.errors.NotFound)) throw error;
	}
}

/** Expand `~` once, so the staging path can travel through config unchanged. */
export function expandHome(
	path: string,
	home = Deno.env.get('HOME') ?? '',
): string {
	if (!path.startsWith('~')) return path;
	const resolvedHome = (home ?? '').trim().replace(/[\\/]+$/, '') ||
		Deno.env.get('HOME') || Deno.env.get('USERPROFILE') || '';
	return `${resolvedHome}${path.slice(1)}`;
}

/** Extra grace after the engine wait before an unreferenced copy is abandoned. */
export const STAGING_SWEEP_GRACE_MS = 60 * 1000;

/** `native_wait_seconds + 60`: abort threshold for unreferenced staged copies. */
export function stagingSweepMaxAgeMs(waitMs: number): number {
	return Math.max(0, waitMs) + STAGING_SWEEP_GRACE_MS;
}

/** Default standalone sweep threshold (10s wait + 60s grace). */
export const STAGING_MAX_AGE_MS = stagingSweepMaxAgeMs(10_000);

export type SweepExistingStagingOptions = {
	stagingDir: string;
	/** Host-resolved home directory (fallback: HOME env). */
	homeDir?: string;
	/** `native_wait_seconds` converted to milliseconds. */
	waitMs: number;
	/** Names of staged copies still referenced by state records. */
	reserved?: ReadonlySet<string>;
	/** Injected in tests; production calls the Gety CLI. */
	gety?: (args: string[]) => Promise<unknown>;
};

/**
 * Sweep an already-existing staging directory at poll entry.
 *
 * Unlike `createNativeEngine`, this never creates the directory and never adds a
 * folder source: users who keep attachments off must have zero side effects. A
 * folder poll is sent only when files were actually removed, and only for a
 * source that is already registered for this directory.
 */
export async function sweepExistingStaging(
	options: SweepExistingStagingOptions,
): Promise<number> {
	const stagingDir = expandHome(options.stagingDir, options.homeDir);
	const info = await Deno.stat(stagingDir).catch((error) => {
		if (error instanceof Deno.errors.NotFound) return null;
		throw error;
	});
	if (info == null || !info.isDirectory) return 0;
	const removed = await sweepStaging(
		stagingDir,
		Date.now(),
		options.reserved,
		stagingSweepMaxAgeMs(options.waitMs),
	);
	if (removed === 0) return 0;
	const gety = options.gety ??
		((args: string[]) => runGety(resolveCliPath(), args));
	const list = folderSources(
		await gety(['connector', 'list', '--kind', 'fs', '--json']),
	);
	const match = list.find((source) =>
		source.root_path != null && samePath(source.root_path, stagingDir)
	);
	if (match != null) {
		await gety(['connector', 'poll', match.id, '--json']).catch(() => null);
	}
	return removed;
}

/**
 * Delete staging files nobody is waiting for any more.
 *
 * A file is written before the engine is asked to read it, so a crash or a
 * cancelled poll can leave an orphan. Once the configured engine wait plus the
 * 60s grace has passed, an unreserved copy is abandoned; reserved names are
 * still waiting for a retry and are never swept.
 */
export async function sweepStaging(
	dir: string,
	now = Date.now(),
	keep?: string | ReadonlySet<string>,
	maxAgeMs = STAGING_MAX_AGE_MS,
): Promise<number> {
	let removed = 0;
	try {
		for await (const entry of Deno.readDir(dir)) {
			if (!entry.isFile) continue;
			// The copy a retry is about to read can be older than the sweep
			// threshold; preserve every reserved name.
			if (
				typeof keep === 'string' ? entry.name === keep : keep?.has(entry.name)
			) {
				continue;
			}
			const path = `${dir}/${entry.name}`;
			const info = await Deno.stat(path).catch(() => null);
			const mtime = info?.mtime?.getTime();
			if (mtime == null || now - mtime < maxAgeMs) continue;
			await Deno.remove(path).catch(() => {});
			removed += 1;
		}
	} catch {
		// No directory yet: nothing to sweep.
	}
	return removed;
}
