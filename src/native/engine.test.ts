/**
 * The local engine, driven without Gety.
 *
 * The engine's contract is small — drop a file, ask for a poll, read the row
 * back — so the whole flow is testable by injecting the two side effects and
 * pointing the staging directory at a temporary folder.
 */
import { requireWritableStaging } from '../attachments/poll.ts';

import {
	assert,
	assertEquals,
	assertRejects,
	assertThrows,
} from 'jsr:@std/assert@^1.0.0';
import {
	createNativeEngine,
	expandHome,
	STAGING_MAX_AGE_MS,
	stagingNameFor,
	stagingSweepMaxAgeMs,
	sweepStaging,
} from './engine.ts';
import { resolve } from 'node:path';
import {
	findRoamConnectorIds,
	getyDatabasePath,
	isMissingTableError,
	isSqliteBusyError,
	listIndexedAttachmentDocIds,
	parseNativeRows,
	pickDatabase,
	quoteSql,
	readNativeRows,
	runSqliteWithRetry,
	SchemaDriftError,
} from './db.ts';

async function withStagingDir<T>(
	body: (dir: string) => Promise<T>,
): Promise<T> {
	const dir = await Deno.makeTempDir({ prefix: 'roam-native-' });
	try {
		return await body(dir);
	} finally {
		await Deno.remove(dir, { recursive: true }).catch(() => {});
	}
}

/** The staged files currently on disk, sorted. */
async function namesIn(dir: string): Promise<string[]> {
	const names: string[] = [];
	for await (const entry of Deno.readDir(dir)) names.push(entry.name);
	return names.sort();
}

function fakeGety(
	calls: string[][],
	sources: { id: string; root_path: string }[],
) {
	return (args: string[]) => {
		calls.push(args);
		if (args[0] === 'connector' && args[1] === 'list') {
			return Promise.resolve(sources);
		}
		if (args[0] === 'connector' && args[1] === 'add') {
			return Promise.resolve({ id: 'folder_added' });
		}
		return Promise.resolve(null);
	};
}

/** One row under the name the engine is looking for. */
function rowFor(name: string, content: string, status = 'completed') {
	return new Map([[name, { content, extraction_status: status }]]);
}

Deno.test('a staged name keeps the extension and follows the bytes', async () => {
	const one = await stagingNameFor(
		new TextEncoder().encode('same'),
		'scan.JPG',
	);
	const two = await stagingNameFor(
		new TextEncoder().encode('same'),
		'other.jpg',
	);
	const three = await stagingNameFor(
		new TextEncoder().encode('diff'),
		'scan.JPG',
	);

	assertEquals(one.endsWith('.jpg'), true);
	assertEquals(one.length, 32 + 4);
	// The name is the content, so the same bytes staged twice land on one file.
	assertEquals(one, two);
	assertEquals(one === three, false);
});

Deno.test('an indexed file comes back as text and its copy is removed', async () => {
	await withStagingDir(async (dir) => {
		const calls: string[][] = [];
		const engine = createNativeEngine({
			stagingDir: dir,
			waitMs: 1_000,
			signal: new AbortController().signal,
			gety: fakeGety(calls, [{ id: 'folder_test', root_path: dir }]),
			readRows: (sourceId, names) => {
				assertEquals(sourceId, 'folder_test');
				assertEquals(names.length, 1);
				return Promise.resolve(rowFor(names[0], 'Invoice 42'));
			},
			sleep: () => Promise.resolve(),
		});

		const result = await engine.extract({
			name: 'scan.png',
			bytes: new Uint8Array([1, 2, 3]),
		});

		assertEquals(result, { status: 'completed', text: 'Invoice 42' });
		// One poll after discovering the source, and no `connector add`.
		assertEquals(calls.map((call) => call[1]), ['list', 'poll']);
		assertEquals(await namesIn(dir), []);
	});
});

Deno.test('a file the engine reads as empty is reported as no_text', async () => {
	await withStagingDir(async (dir) => {
		const engine = createNativeEngine({
			stagingDir: dir,
			waitMs: 1_000,
			signal: new AbortController().signal,
			gety: fakeGety([], [{ id: 'folder_test', root_path: dir }]),
			readRows: (_sourceId, names) =>
				Promise.resolve(rowFor(names[0], '', 'no_text')),
			sleep: () => Promise.resolve(),
		});
		const result = await engine.extract({
			name: 'photo.jpg',
			bytes: new Uint8Array([9]),
		});
		assertEquals(result.status, 'no_text');
		assertEquals(await namesIn(dir), []);
	});
});

Deno.test('a file the engine has not reached yet stays staged for a retry', async () => {
	await withStagingDir(async (dir) => {
		const engine = createNativeEngine({
			stagingDir: dir,
			waitMs: 20,
			signal: new AbortController().signal,
			gety: fakeGety([], [{ id: 'folder_test', root_path: dir }]),
			readRows: () => Promise.resolve(new Map()),
			sleep: () => Promise.resolve(),
		});
		const result = await engine.extract({
			name: 'slow.png',
			bytes: new Uint8Array([7]),
		});
		assertEquals(result.status, 'pending');
		// The row is still being written; deleting the file would lose the link
		// between the staged name and the text that is about to appear.
		assertEquals((await namesIn(dir)).length, 1);
	});
});

Deno.test('a file the engine finished with no text is not kept', async () => {
	await withStagingDir(async (dir) => {
		const engine = createNativeEngine({
			stagingDir: dir,
			waitMs: 1_000,
			signal: new AbortController().signal,
			gety: fakeGety([], [{ id: 'folder_test', root_path: dir }]),
			// `full_complete` with an empty body: a photo of a wall, a scan with
			// no text layer. The engine is done, so the copy must go.
			readRows: (_sourceId, names) =>
				Promise.resolve(
					new Map(names.map((n) => [
						n,
						{ content: '\n\n', extraction_status: 'full_complete' },
					])),
				),
			sleep: () => Promise.resolve(),
		});

		const result = await engine.extract({
			name: 'wall.jpg',
			bytes: new Uint8Array([1, 2, 3]),
		});

		assertEquals(result, { status: 'no_text', text: '' });
		assertEquals(await namesIn(dir), []);
	});
});

Deno.test('a file queued for a deeper read keeps its copy', async () => {
	await withStagingDir(async (dir) => {
		const engine = createNativeEngine({
			stagingDir: dir,
			waitMs: 20,
			signal: new AbortController().signal,
			gety: fakeGety([], [{ id: 'folder_test', root_path: dir }]),
			// A scanned PDF between its text layer and OCR: empty now, text later.
			readRows: (_sourceId, names) =>
				Promise.resolve(
					new Map(names.map((n) => [
						n,
						{ content: '', extraction_status: 'awaiting_deep' },
					])),
				),
			sleep: () => Promise.resolve(),
		});

		const result = await engine.extract({
			name: 'scan.pdf',
			bytes: new Uint8Array([4, 5]),
		});

		assertEquals(result.status, 'pending');
		assertEquals((await namesIn(dir)).length, 1);
	});
});

Deno.test('the sweep keeps the copy a retry is about to read', async () => {
	await withStagingDir(async (dir) => {
		const old = Date.now() - STAGING_MAX_AGE_MS - 60_000;
		const mine = `${dir}/mine.jpg`;
		const orphan = `${dir}/orphan.jpg`;
		await Deno.writeTextFile(mine, 'x');
		await Deno.writeTextFile(orphan, 'y');
		await Deno.utime(mine, new Date(old), new Date(old));
		await Deno.utime(orphan, new Date(old), new Date(old));

		const removed = await sweepStaging(dir, Date.now(), 'mine.jpg');

		assertEquals(removed, 1);
		assertEquals(await namesIn(dir), ['mine.jpg']);

		// The poll passes every name it is waiting for, not just one.
		assertEquals(await sweepStaging(dir, Date.now(), new Set(['mine.jpg'])), 0);
	});
});

Deno.test('a file left in staging is asked about again, not written again', async () => {
	await withStagingDir(async (dir) => {
		const bytes = new Uint8Array([1, 2, 3]);
		const name = await stagingNameFor(bytes, 'slow.png');
		const rows = new Map<
			string,
			{ content: string; extraction_status: string }
		>();
		const engine = createNativeEngine({
			stagingDir: dir,
			waitMs: 10,
			signal: new AbortController().signal,
			gety: fakeGety([], [{ id: 'folder_test', root_path: dir }]),
			readRows: (_sourceId, names) => {
				const found = new Map<
					string,
					{ content: string; extraction_status: string }
				>();
				for (const n of names) {
					const row = rows.get(n);
					if (row != null) found.set(n, row);
				}
				return Promise.resolve(found);
			},
			sleep: () => Promise.resolve(),
		});

		// A pending attempt leaves its copy behind on purpose.
		const first = await engine.extract({ name: 'slow.png', bytes });
		assertEquals(first.status, 'pending');
		assertEquals(await namesIn(dir), [name]);

		// The row lands later; the second ask needs no bytes at all.
		rows.set(name, { content: 'Invoice 9', extraction_status: 'completed' });
		const second = await engine.extractStaged(name);
		assertEquals(second, { status: 'completed', text: 'Invoice 9' });
		assertEquals(await namesIn(dir), []);

		// The copy is gone now, so a third ask says so instead of guessing.
		assertEquals(await engine.extractStaged(name), null);
	});
});

Deno.test('a staging folder that is not indexed yet is added once', async () => {
	await withStagingDir(async (dir) => {
		const calls: string[][] = [];
		const engine = createNativeEngine({
			stagingDir: dir,
			waitMs: 10,
			signal: new AbortController().signal,
			gety: fakeGety(calls, []),
			readRows: () => Promise.resolve(new Map()),
			sleep: () => Promise.resolve(),
		});
		await engine.extract({ name: 'a.png', bytes: new Uint8Array([1]) });
		await engine.extract({ name: 'b.png', bytes: new Uint8Array([2]) });

		const adds = calls.filter((call) => call[1] === 'add');
		assertEquals(adds.length, 1);
		assertEquals(adds[0][2], dir);
		assertEquals(adds[0].includes('Roam staging (internal)'), true);
		// One poll covers the whole burst: Gety scanning the folder again for
		// every attachment is the process storm this debounce exists to stop.
		const polls = calls.filter((call) => call[1] === 'poll');
		assertEquals(polls.map((call) => call[2]), ['folder_added']);
	});
});

Deno.test('the staging path expands a home prefix', () => {
	const home = Deno.env.get('HOME') ?? '';
	assertEquals(
		expandHome('~/.gety-roam-staging'),
		`${home}/.gety-roam-staging`,
	);
	assertEquals(expandHome('/tmp/staging'), '/tmp/staging');
	assertEquals(
		expandHome('~/roam-staging', '/host/homedir'),
		'/host/homedir/roam-staging',
	);
	// An explicit empty host homeDir must fall back to HOME/USERPROFILE, never "/".
	const fallbackHome = (Deno.env.get('HOME') ??
		Deno.env.get('USERPROFILE') ?? '').replace(/[\\/]+$/, '');
	assertEquals(expandHome('~/x', ''), `${fallbackHome}/x`);
	assertEquals(
		expandHome('~/x', '   '),
		`${fallbackHome}/x`,
	);
});

Deno.test('getyDatabasePath prefers 4-level connector dataDir and falls back to legacy HOME', () => {
	const dataDir = '/host/data/connectors/deno/roam/data';
	assertEquals(
		getyDatabasePath({ homeDir: '/nonexistent-home', dataDir }),
		resolve(dataDir, '../../../../database'),
	);
	assertEquals(
		getyDatabasePath('/nonexistent-home', dataDir),
		resolve(dataDir, '../../../../database'),
	);
	assertEquals(
		getyDatabasePath('/legacy/account'),
		'/legacy/account/Library/Application Support/ai.gety/data/database',
	);
});

Deno.test('getyDatabasePath probes existing 4-level/3-level dataDir layouts and legacy home', async () => {
	const root = await Deno.makeTempDir({ prefix: 'roam-dbpath-' });
	try {
		// Real Gety 0.8 layout: <app_data>/connectors/deno/roam/data -> ../../../../database
		const data4 = `${root}/app4/connectors/deno/roam/data`;
		const db4 = `${root}/app4/database`;
		await Deno.mkdir(data4, { recursive: true });
		await Deno.mkdir(db4, { recursive: true });
		assertEquals(getyDatabasePath({ dataDir: data4 }), db4);

		// Older 3-level assumption: <root>/level3/connectors/deno/roam -> ../../../database
		const data3 = `${root}/level3/connectors/deno/roam`;
		const db3 = `${root}/level3/database`;
		await Deno.mkdir(data3, { recursive: true });
		await Deno.mkdir(db3, { recursive: true });
		assertEquals(getyDatabasePath({ dataDir: data3 }), db3);

		// Last-resort host homeDir when neither relative database layout exists.
		const dataEmpty = `${root}/empty/connectors/deno/roam/data`;
		const legacyHome = `${root}/legacyhome`;
		const legacyDb =
			`${legacyHome}/Library/Application Support/ai.gety/data/database`;
		await Deno.mkdir(dataEmpty, { recursive: true });
		await Deno.mkdir(legacyDb, { recursive: true });
		assertEquals(
			getyDatabasePath({ homeDir: legacyHome, dataDir: dataEmpty }),
			legacyDb,
		);

		// Virtual non-existent paths default to the 4-level layout when the
		// fallback home also has no legacy database directory.
		const virtual = '/host/data/connectors/deno/roam/data';
		assertEquals(
			getyDatabasePath({ homeDir: '/nonexistent-home', dataDir: virtual }),
			resolve(virtual, '../../../../database'),
		);
	} finally {
		await Deno.remove(root, { recursive: true }).catch(() => {});
	}
});

Deno.test('a staged name hashes a Uint8Array view without copying it', async () => {
	const view = new TextEncoder().encode('xbc').subarray(1);
	const one = await stagingNameFor(view, 'note.txt');
	const two = await stagingNameFor(new TextEncoder().encode('bc'), 'note.txt');
	assertEquals(one, two);
	assertEquals(one.endsWith('.txt'), true);
	assertEquals(one.length, 32 + 4);
});

Deno.test('the native engine expands staging against host homeDir', async () => {
	const home = await Deno.makeTempDir({ prefix: 'roam-home-' });
	try {
		const calls: string[][] = [];
		const staging = `${home}/roam-staging`;
		const engine = createNativeEngine({
			stagingDir: '~/roam-staging',
			homeDir: home,
			waitMs: 100,
			signal: new AbortController().signal,
			gety: fakeGety(calls, [{ id: 'folder_test', root_path: staging }]),
			readRows: (_sourceId, names) =>
				Promise.resolve(rowFor(names[0], 'Invoice 42')),
			sleep: () => Promise.resolve(),
		});
		const result = await engine.extract({
			name: 'scan.png',
			bytes: new Uint8Array([1, 2, 3]),
		});
		assertEquals(result.status, 'completed');
		assertEquals(await exists(staging), true);
	} finally {
		await Deno.remove(home, { recursive: true }).catch(() => {});
	}
});

Deno.test('native rows keep the fields the extraction needs', () => {
	const rows = parseNativeRows([
		{
			title: 'abc.png',
			extraction_status: 'completed',
			content_format: 'markdown',
			content_length: 12,
			content: 'hello',
		},
		{ title: 7 },
		'not a row',
	]);
	assertEquals(rows, [
		{
			title: 'abc.png',
			extraction_status: 'completed',
			content_format: 'markdown',
			content_length: 12,
			content: 'hello',
		},
	]);
});

const NATIVE_COLUMNS = [
	{ name: 'title' },
	{ name: 'extraction_status' },
	{ name: 'content_format' },
	{ name: 'content' },
];

Deno.test('the row query quotes names and refuses an unsafe source id', async () => {
	let sql = '';
	const rows = await readNativeRows(
		'folder_test',
		["it's.png", 'plain.png'],
		'/tmp/unused.db',
		(query) => {
			if (query.startsWith('PRAGMA table_info')) {
				return Promise.resolve(NATIVE_COLUMNS);
			}
			sql = query;
			return Promise.resolve([]);
		},
	);
	assertEquals(rows.size, 0);
	assertEquals(sql.includes('index_idx_folder_test'), true);
	assertEquals(sql.includes("'it''s.png'"), true);
	assertEquals(quoteSql("a'b"), "'a''b'");

	let threw = false;
	try {
		await readNativeRows('folder_test"; DROP TABLE x; --', ['a'], '/tmp/x.db');
	} catch {
		threw = true;
	}
	assertEquals(threw, true);
});

Deno.test('a locked database is retried, a real failure is not', async () => {
	const slept: number[] = [];
	let attempts = 0;
	const value = await runSqliteWithRetry(
		'/tmp/x.db',
		'SELECT 1',
		3,
		(ms) => {
			slept.push(ms);
			return Promise.resolve();
		},
		() => {
			attempts += 1;
			if (attempts < 3) throw new Error('database is locked');
			return Promise.resolve([{ one: 1 }]);
		},
	);
	assertEquals(value, [{ one: 1 }]);
	assertEquals(attempts, 3);
	assertEquals(slept, [300, 600]);

	// A table that does not exist is not a race: retrying it just hides the bug.
	let failures = 0;
	let threw = false;
	try {
		await runSqliteWithRetry(
			'/tmp/x.db',
			'SELECT 1',
			3,
			() => Promise.resolve(),
			() => {
				failures += 1;
				throw new Error('no such table: index_idx_x');
			},
		);
	} catch {
		threw = true;
	}
	assertEquals(threw, true);
	assertEquals(failures, 1);
	assertEquals(isSqliteBusyError(new Error('database is locked')), true);
	assertEquals(isSqliteBusyError(new Error('no such table: x')), false);
});

Deno.test('the database is the stable file when it exists', async () => {
	const dir = await Deno.makeTempDir({ prefix: 'roam-db-' });
	try {
		await Deno.writeTextFile(`${dir}/gety_data_2026.db`, '');
		assertEquals(pickDatabase(dir), `${dir}/gety_data_2026.db`);
		await Deno.writeTextFile(`${dir}/gety_data_v1.db`, '');
		assertEquals(pickDatabase(dir), `${dir}/gety_data_v1.db`);
	} finally {
		await Deno.remove(dir, { recursive: true }).catch(() => {});
	}
});

Deno.test('a failed extraction does not leave the copy behind', async () => {
	await withStagingDir(async (dir) => {
		const engine = createNativeEngine({
			stagingDir: dir,
			waitMs: 10,
			signal: new AbortController().signal,
			gety: () => Promise.reject(new Error('gety not found')),
			readRows: () => Promise.resolve(new Map()),
			sleep: () => Promise.resolve(),
		});
		let threw = false;
		try {
			await engine.extract({ name: 'x.png', bytes: new Uint8Array([5]) });
		} catch {
			threw = true;
		}
		assertEquals(threw, true);
		assertEquals(await namesIn(dir), []);
	});
});

Deno.test('a second burst after the debounce window polls again', async () => {
	await withStagingDir(async (dir) => {
		const calls: string[][] = [];
		const engine = createNativeEngine({
			stagingDir: dir,
			waitMs: 5,
			signal: new AbortController().signal,
			pollDebounceMs: 0,
			gety: fakeGety(calls, []),
			readRows: () => Promise.resolve(new Map()),
			sleep: () => Promise.resolve(),
		});
		await engine.extract({ name: 'a.png', bytes: new Uint8Array([1]) });
		await engine.extract({ name: 'b.png', bytes: new Uint8Array([2]) });
		assertEquals(calls.filter((call) => call[1] === 'poll').length, 2);
	});
});

Deno.test('concurrent extractions register the folder once', async () => {
	await withStagingDir(async (dir) => {
		const calls: string[][] = [];
		const engine = createNativeEngine({
			stagingDir: dir,
			waitMs: 5,
			signal: new AbortController().signal,
			gety: fakeGety(calls, []),
			readRows: () => Promise.resolve(new Map()),
			sleep: () => Promise.resolve(),
		});
		await Promise.all([
			engine.extract({ name: 'a.png', bytes: new Uint8Array([1]) }),
			engine.extract({ name: 'b.png', bytes: new Uint8Array([2]) }),
			engine.extract({ name: 'c.png', bytes: new Uint8Array([3]) }),
		]);
		assertEquals(calls.filter((call) => call[1] === 'add').length, 1);
	});
});

Deno.test('files waiting together share one lookup', async () => {
	await withStagingDir(async (dir) => {
		const lookups: string[][] = [];
		const engine = createNativeEngine({
			stagingDir: dir,
			waitMs: 50,
			signal: new AbortController().signal,
			gety: fakeGety([], []),
			readRows: (_source, names) => {
				lookups.push(names);
				return Promise.resolve(new Map());
			},
			sleep: () => Promise.resolve(),
		});
		await Promise.all([
			engine.extract({ name: 'a.png', bytes: new Uint8Array([1]) }),
			engine.extract({ name: 'b.png', bytes: new Uint8Array([2]) }),
			engine.extract({ name: 'c.png', bytes: new Uint8Array([3]) }),
		]);
		// How the three group on the first flush depends on disk timing; what the
		// engine guarantees is that waiting files are read together rather than
		// one process each, and that every file gets asked about.
		assert(lookups.length < 30);
		assert(lookups.some((batch) => batch.length >= 2));
		assertEquals(new Set(lookups.flat()).size, 3);
	});
});

Deno.test('an abandoned staging file is swept, a fresh one is kept', async () => {
	const dir = await Deno.makeTempDir();
	try {
		const stale = `${dir}/stale.pdf`;
		const fresh = `${dir}/fresh.pdf`;
		await Deno.writeFile(stale, new Uint8Array([1]));
		await Deno.writeFile(fresh, new Uint8Array([1]));
		const old = new Date(Date.now() - 2 * STAGING_MAX_AGE_MS);
		await Deno.utime(stale, old, old);

		const removed = await sweepStaging(dir);

		assertEquals(removed, 1);
		assertEquals(await exists(stale), false);
		assertEquals(await exists(fresh), true);
	} finally {
		await Deno.remove(dir, { recursive: true }).catch(() => {});
	}
});

async function exists(path: string): Promise<boolean> {
	return await Deno.stat(path).then(() => true, () => false);
}

Deno.test('a staging directory the engine cannot create fails loudly', async () => {
	// A path whose parent is a regular file: `mkdir -p` fails with ENOTDIR.
	const dir = await Deno.makeTempDir();
	const blocker = `${dir}/blocker`;
	await Deno.writeTextFile(blocker, 'not a directory');

	assertThrows(
		() => requireWritableStaging(`${blocker}/staging`),
		Error,
		'The local OCR engine cannot use the staging directory',
	);

	requireWritableStaging(`${dir}/staging`);
});

Deno.test('a tilde staging path is expanded before mkdir', async () => {
	// Gety starts the connector in a directory it cannot write to, so "~/x" must
	// never reach mkdir as a relative path named "~".
	const home = await Deno.makeTempDir();
	const created = requireWritableStaging('~/roam-staging', home);
	assertEquals(created, `${home}/roam-staging`);
	assertEquals(await exists(`${home}/roam-staging`), true);
	assertEquals(await exists('~'), false);
});

Deno.test('a second staging folder does not collide with the first name', async () => {
	await withStagingDir(async (dir) => {
		const calls: string[][] = [];
		// Another staging folder is already registered under the same name, which
		// the host rejects with a bare "internal error" rather than a message.
		const gety = (args: string[]) => {
			calls.push(args);
			if (args[0] === 'connector' && args[1] === 'list') {
				return Promise.resolve([{
					id: 'folder_1',
					root_path: '/somewhere/else',
				}]);
			}
			if (args[0] === 'connector' && args[1] === 'add') {
				const name = args[args.indexOf('--name') + 1];
				if (name === 'Roam staging (internal)') {
					return Promise.reject(new Error('internal error'));
				}
				return Promise.resolve({ id: 'folder_2' });
			}
			return Promise.resolve(null);
		};

		const engine = createNativeEngine({
			stagingDir: dir,
			waitMs: 10,
			signal: new AbortController().signal,
			gety,
			readRows: () => Promise.resolve(new Map()),
			sleep: () => Promise.resolve(),
		});
		await engine.extract({
			name: 'a.png',
			bytes: new Uint8Array([1, 2, 3]),
		});

		const added = calls.filter((c) => c[1] === 'add');
		assertEquals(added.length, 2);
		assertEquals(
			added[1][added[1].indexOf('--name') + 1].startsWith(
				'Roam staging (internal) ',
			),
			true,
		);
	});
});

Deno.test('readNativeRows distinguishes missing table from schema drift', async () => {
	// Missing table: initial indexing has not created it yet; callers treat it
	// as an empty result. The error still names the table for diagnostics.
	let missingThrew: unknown = null;
	try {
		await readNativeRows('folder_new', ['a.png'], '/tmp/x.db', (query) => {
			if (query.startsWith('PRAGMA table_info')) return Promise.resolve([]);
			return Promise.resolve([]);
		});
	} catch (error) {
		missingThrew = error;
	}
	assertEquals(missingThrew instanceof Error, true);
	assertEquals(isMissingTableError(missingThrew), true);
	assertEquals(
		(missingThrew as Error).message.includes('no such table'),
		true,
	);

	// Table exists but a required column vanished: fail fast, never silently
	// treat the source as not indexed.
	let driftThrew: unknown = null;
	try {
		await readNativeRows('folder_old', ['a.png'], '/tmp/x.db', (query) => {
			if (query.startsWith('PRAGMA table_info')) {
				return Promise.resolve([{ name: 'title' }, { name: 'content' }]);
			}
			return Promise.resolve([]);
		});
	} catch (error) {
		driftThrew = error;
	}
	assertEquals(driftThrew instanceof SchemaDriftError, true);
	assertEquals(isMissingTableError(driftThrew), false);
	assertEquals(
		(driftThrew as Error).message.includes('extraction_status'),
		true,
	);
});

Deno.test('staging write is atomic and one cleanup poll clears the ghost row', async () => {
	await withStagingDir(async (dir) => {
		const calls: string[][] = [];
		const seenDuringRead: string[][] = [];
		const engine = createNativeEngine({
			stagingDir: dir,
			waitMs: 1000,
			signal: new AbortController().signal,
			pollDebounceMs: 0,
			gety: fakeGety(calls, [{ id: 'folder_test', root_path: dir }]),
			readRows: (_sourceId, names) => {
				// The watcher only ever sees the final staging name; the .tmp
				// name was renamed before the poll and never polled itself.
				return namesIn(dir).then((present) => {
					seenDuringRead.push(present);
					return rowFor(names[0], 'Invoice 42');
				});
			},
			sleep: () => Promise.resolve(),
		});
		const result = await engine.extract({
			name: 'scan.pdf',
			bytes: new Uint8Array([1, 2, 3]),
		});
		assertEquals(result.status, 'completed');
		assertEquals(seenDuringRead.length, 1);
		assertEquals(seenDuringRead[0].some((n) => n.endsWith('.tmp')), false);
		assertEquals(seenDuringRead[0].length, 1);
		assertEquals(await namesIn(dir), []);
		// One poll to index the staged file, one cleanup poll after deletion.
		assertEquals(calls.filter((call) => call[1] === 'poll').length, 2);
	});
});

Deno.test('schema drift fails the extraction loudly and leaves no staged file', async () => {
	await withStagingDir(async (dir) => {
		const calls: string[][] = [];
		const engine = createNativeEngine({
			stagingDir: dir,
			waitMs: 1000,
			signal: new AbortController().signal,
			pollDebounceMs: 0,
			gety: fakeGety(calls, [{ id: 'folder_test', root_path: dir }]),
			readRows: () => Promise.reject(new SchemaDriftError('missing column')),
			sleep: () => Promise.resolve(),
		});
		await assertRejects(
			() =>
				engine.extract({
					name: 'scan.pdf',
					bytes: new Uint8Array([1, 2, 3]),
				}),
			SchemaDriftError,
		);
		assertEquals(await namesIn(dir), []);
	});
});

Deno.test('read-only cleanup helpers find the unique graph and filter image orphans', async () => {
	const queries: string[] = [];
	const ids = await findRoamConnectorIds(
		'g',
		'/tmp/unused.db',
		(sql) => {
			queries.push(sql);
			return Promise.resolve([
				{ id: 'roam_b', config: JSON.stringify({ graph: 'other' }) },
				{
					id: 'roam_a',
					config: JSON.stringify({ graph: 'g', api_token: 'x' }),
				},
				{ id: 'roam_a', config: { graph: 'g' } },
				{ id: 'roam_c', config: '{bad json' },
			]);
		},
	);
	assertEquals(ids, ['roam_a']);
	assertEquals(queries.length, 1);
	assertEquals(queries[0].includes("type = 'roam'"), true);

	const rows = [
		{ id: 'doc1', metadata: JSON.stringify({ attachment_kind: 'image' }) },
		{ id: 'doc2', metadata: JSON.stringify({ attachment_kind: 'pdf' }) },
		{ id: 'doc3', metadata: 'bad json' },
		{ id: 'doc4', metadata: { attachment_kind: 'image' } },
	];
	const all = await listIndexedAttachmentDocIds(
		'roam_a',
		'all',
		'/tmp/unused.db',
		(sql) => {
			queries.push(sql);
			return Promise.resolve(rows);
		},
	);
	assertEquals(all, ['doc1', 'doc2', 'doc3', 'doc4']);
	const images = await listIndexedAttachmentDocIds(
		'roam_a',
		'image',
		'/tmp/unused.db',
		(sql) => {
			queries.push(sql);
			return Promise.resolve(rows);
		},
	);
	assertEquals(images, ['doc1', 'doc4']);
	assertEquals(
		queries[queries.length - 1].includes(
			"doc_type = 'roam:attachment'",
		),
		true,
	);
	// A not-yet-created index table simply has no attachment documents.
	const missing = await listIndexedAttachmentDocIds(
		'roam_a',
		'all',
		'/tmp/unused.db',
		() => Promise.reject(new Error('no such table: index_idx_roam_a')),
	);
	assertEquals(missing, []);
	await assertRejects(
		() =>
			listIndexedAttachmentDocIds(
				'roam_a;drop',
				'all',
				'/tmp/unused.db',
				() => Promise.resolve([]),
			),
		Error,
	);
});

Deno.test('staging sweep uses wait time plus 60s and polls the source after removal', async () => {
	assertEquals(stagingSweepMaxAgeMs(5_000), 65_000);
	assertEquals(stagingSweepMaxAgeMs(10_000), 70_000);
	await withStagingDir(async (dir) => {
		const waitMs = 5_000;
		const stale = `${dir}/stale-image.jpg`;
		const fresh = `${dir}/fresh-image.jpg`;
		await Deno.writeTextFile(stale, 'stale');
		await Deno.writeTextFile(fresh, 'fresh');
		const now = Date.now();
		await Deno.utime(
			stale,
			new Date(now - stagingSweepMaxAgeMs(waitMs) - 5_000),
			new Date(now - stagingSweepMaxAgeMs(waitMs) - 5_000),
		);
		await Deno.utime(
			fresh,
			new Date(now - 30_000),
			new Date(now - 30_000),
		);
		const calls: string[][] = [];
		const engine = createNativeEngine({
			stagingDir: dir,
			waitMs,
			signal: new AbortController().signal,
			pollDebounceMs: 0,
			gety: fakeGety(calls, [{ id: 'folder_test', root_path: dir }]),
			readRows: (_sourceId, names) =>
				Promise.resolve(rowFor(names[0], 'Invoice 42')),
			sleep: () => Promise.resolve(),
		});
		const result = await engine.extract({
			name: 'scan.pdf',
			bytes: new Uint8Array([1, 2, 3]),
		});
		assertEquals(result.status, 'completed');
		assertEquals(await exists(stale), false);
		assertEquals(await exists(fresh), true);
		// Sweep poll for the removed ghost row, extraction poll, cleanup poll.
		assertEquals(calls.filter((call) => call[1] === 'poll').length, 3);
		assertEquals(await namesIn(dir), ['fresh-image.jpg']);
	});
});
