/**
 * Reading the local engine's results out of Gety's own database.
 *
 * An fs connector's documents land in `index_idx_<connector id>` with the file
 * name as the title, so the staged file's name is the key back to its text. The
 * database is opened read-only: this connector writes nothing to it, and a
 * second writer while Gety is indexing would be a way to corrupt the index.
 */

const DATABASE_DIR_RELATIVE =
	'Library/Application Support/ai.gety/data/database';

export const NATIVE_REQUIRED_COLUMNS = [
	'title',
	'extraction_status',
	'content_format',
	'content',
] as const;

/** The host's private index table changed shape under us: fail loudly. */
export class SchemaDriftError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'SchemaDriftError';
	}
}

/** The table is only there once the source has indexed something. */
export function isMissingTableError(error: unknown): boolean {
	return error instanceof SchemaDriftError
		? false
		: messageOf(error).includes('no such table');
}

export function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function getyDatabasePath(home = Deno.env.get('HOME') ?? ''): string {
	return `${home}/${DATABASE_DIR_RELATIVE}`;
}

/** The stable name first, then whatever date-stamped database exists. */
export function pickDatabase(datasetDir: string): string {
	const standard = `${datasetDir}/gety_data_v1.db`;
	try {
		if (Deno.statSync(standard).isFile) return standard;
	} catch (error) {
		if (!(error instanceof Deno.errors.NotFound)) throw error;
	}
	let newest: { path: string; mtime: number } | null = null;
	let entries: Deno.DirEntry[];
	try {
		entries = [...Deno.readDirSync(datasetDir)];
	} catch (error) {
		// A machine that has Gety installed but has never opened it has no
		// database directory. That is a state to report, not a crash.
		if (error instanceof Deno.errors.NotFound) {
			throw new Error(
				`Gety database directory does not exist yet (${datasetDir}). ` +
					'Open Gety once so it creates its database.',
			);
		}
		throw error;
	}
	for (const item of entries) {
		if (!item.isFile || !/^gety_data_.*\.db$/.test(item.name)) continue;
		const path = `${datasetDir}/${item.name}`;
		try {
			const mtime = Deno.statSync(path).mtime?.getTime() ?? 0;
			if (newest == null || mtime > newest.mtime) newest = { path, mtime };
		} catch (error) {
			if (!(error instanceof Deno.errors.NotFound)) throw error;
		}
	}
	if (newest == null) {
		throw new Error(
			`Gety database not found in ${datasetDir} (expected gety_data_*.db).`,
		);
	}
	return newest.path;
}

export async function runSqliteOnce(
	dbPath: string,
	sql: string,
): Promise<unknown> {
	// SQL goes on stdin: a long IN (...) list would otherwise run into ARG_MAX.
	// The busy timeout keeps a read from failing while Gety commits its own
	// extraction state.
	const command = new Deno.Command('/usr/bin/sqlite3', {
		args: ['-readonly', '-json', '-cmd', '.timeout 5000', dbPath],
		stdin: 'piped',
		stdout: 'piped',
		stderr: 'piped',
	});
	const child = command.spawn();
	const writer = child.stdin.getWriter();
	await writer.write(new TextEncoder().encode(sql));
	await writer.close();
	const result = await child.output();
	if (!result.success) {
		const stderr = new TextDecoder().decode(result.stderr).trim();
		throw new Error(`sqlite3 failed: ${stderr.slice(0, 400)}`);
	}
	const text = new TextDecoder().decode(result.stdout).trim();
	if (text === '') return [];
	try {
		return JSON.parse(text);
	} catch {
		throw new Error(`sqlite3 returned non-JSON output: ${text.slice(0, 200)}`);
	}
}

export function isSqliteBusyError(error: unknown): boolean {
	const message = messageOf(error).toLowerCase();
	return message.includes('database is locked') ||
		message.includes('database table is locked') ||
		message.includes('sqlite_busy');
}

export async function runSqliteWithRetry(
	dbPath: string,
	sql: string,
	maxAttempts = 3,
	sleep: (ms: number) => Promise<void> = defaultSleep,
	once: (dbPath: string, sql: string) => Promise<unknown> = runSqliteOnce,
): Promise<unknown> {
	const attempts = maxAttempts > 0 ? maxAttempts : 1;
	for (let attempt = 1; attempt <= attempts; attempt++) {
		try {
			return await once(dbPath, sql);
		} catch (error) {
			if (!isSqliteBusyError(error) || attempt === attempts) throw error;
			await sleep(300 * 2 ** (attempt - 1));
		}
	}
	throw new Error('sqlite retry loop exhausted');
}

export type NativeRow = {
	title: string;
	extraction_status: string | null;
	content_format: string | null;
	content_length: number | null;
	content: string | null;
};

function parseColumnNames(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	const names: string[] = [];
	for (const item of value) {
		if (typeof item === 'string') {
			names.push(item);
			continue;
		}
		if (item == null || typeof item !== 'object') continue;
		const name = (item as Record<string, unknown>).name;
		if (typeof name === 'string') names.push(name);
	}
	return names;
}

export function parseNativeRows(value: unknown): NativeRow[] {
	if (!Array.isArray(value)) return [];
	const rows: NativeRow[] = [];
	for (const item of value) {
		if (item == null || typeof item !== 'object') continue;
		const row = item as Record<string, unknown>;
		if (typeof row.title !== 'string') continue;
		rows.push({
			title: row.title,
			extraction_status: typeof row.extraction_status === 'string'
				? row.extraction_status
				: null,
			content_format: typeof row.content_format === 'string'
				? row.content_format
				: null,
			content_length: typeof row.content_length === 'number'
				? row.content_length
				: null,
			content: typeof row.content === 'string' ? row.content : null,
		});
	}
	return rows;
}

export function quoteSql(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

/**
 * Rows for the staged file names, keyed by name.
 *
 * A missing table means the source has not indexed anything yet — the caller
 * treats that as "still pending", not as an error worth failing a poll over.
 */
export async function readNativeRows(
	sourceId: string,
	names: readonly string[],
	dbPath: string,
	run: (sql: string) => Promise<unknown> = (sql) =>
		runSqliteWithRetry(dbPath, sql),
): Promise<Map<string, NativeRow>> {
	if (names.length === 0) return new Map();
	if (!/^[A-Za-z0-9_]+$/.test(sourceId)) {
		throw new Error(`Unsafe staging source id: ${sourceId}`);
	}
	const table = `index_idx_${sourceId}`;
	// A missing table simply means the staging source has not indexed anything
	// yet; a table whose columns changed is a host schema drift and must not be
	// mistaken for "still empty".
	const columns = parseColumnNames(
		await run(`PRAGMA table_info("${table}")`),
	);
	if (columns.length === 0) {
		throw new Error(`no such table: ${table}`);
	}
	const missing = NATIVE_REQUIRED_COLUMNS.filter((column) =>
		!columns.includes(column)
	);
	if (missing.length > 0) {
		throw new SchemaDriftError(
			`Gety index table ${table} schema drift: missing required column(s): ${
				missing.join(', ')
			}`,
		);
	}
	const list = names.map(quoteSql).join(', ');
	const sql =
		`SELECT title, extraction_status, content_format, length(content) AS content_length, content ` +
		`FROM "${table}" WHERE title IN (${list})`;
	const rows = parseNativeRows(await run(sql));
	return new Map(rows.map((row) => [row.title, row]));
}

function defaultSleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
