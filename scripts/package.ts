/**
 * Package the connector for a GitHub Release, following Gety's publishing
 * convention: `release/manifest.json` + `release/<id>-<version>.zip`, with the
 * zip root holding the runtime files directly (no wrapper folder).
 */
import { dirname, join, resolve } from 'node:path';

interface Manifest {
	id: string;
	version: string;
	entry: string;
	icon?: string | null;
}

const root = resolve(new URL('..', import.meta.url).pathname);
const manifestPath = join(root, 'manifest.json');
const manifest = JSON.parse(await Deno.readTextFile(manifestPath)) as Manifest;
const releaseDir = join(root, 'release');
const zipName = `${manifest.id}-${manifest.version}.zip`;
const zipPath = join(releaseDir, zipName);

// The release assets are rebuilt from the current tree every time.
await Deno.mkdir(releaseDir, { recursive: true });
for await (const entry of Deno.readDir(releaseDir)) {
	await Deno.remove(join(releaseDir, entry.name), { recursive: true });
}

const runtimeFiles = [
	'manifest.json',
	manifest.entry,
	`${manifest.entry}.map`,
	manifest.icon ?? 'icon.svg',
	'icon.png',
].filter((value, index, all) => all.indexOf(value) === index);

for (const relative of runtimeFiles) {
	const info = await Deno.stat(join(root, relative)).catch(() => null);
	if (info == null || !info.isFile) {
		throw new Error(`Runtime file missing: ${relative}`);
	}
	if (relative.startsWith('dev/') || relative.startsWith('src/')) {
		throw new Error(`Refusing non-runtime path in package: ${relative}`);
	}
}

await Deno.copyFile(manifestPath, join(releaseDir, 'manifest.json'));

// `-D` omits directory entries; `-X` omits extra attributes. Explicit file
// arguments put every file at the zip root-relative path without a wrapper.
const staging = await Deno.makeTempDir({ prefix: 'roam-package-' });
try {
	for (const relative of runtimeFiles) {
		const dest = join(staging, relative);
		await Deno.mkdir(dirname(dest), { recursive: true });
		await Deno.copyFile(join(root, relative), dest);
	}
	const result = await new Deno.Command('zip', {
		cwd: staging,
		args: ['-X', '-D', '-q', zipPath, ...runtimeFiles],
		stdout: 'piped',
		stderr: 'piped',
	}).output();
	if (!result.success) {
		throw new Error(
			`zip failed: ${new TextDecoder().decode(result.stderr).trim()}`,
		);
	}
} finally {
	await Deno.remove(staging, { recursive: true }).catch(() => {});
}

const listing = await new Deno.Command('unzip', {
	args: ['-Z1', zipPath],
	stdout: 'piped',
	stderr: 'piped',
}).output();
if (!listing.success) {
	throw new Error(
		`unzip listing failed: ${new TextDecoder().decode(listing.stderr).trim()}`,
	);
}
const entries = new TextDecoder().decode(listing.stdout).trim().split('\n')
	.filter(Boolean).sort();
const expected = [...runtimeFiles].sort();
if (JSON.stringify(entries) !== JSON.stringify(expected)) {
	throw new Error(
		`Unexpected zip entries: ${JSON.stringify(entries)}; expected ${
			JSON.stringify(expected)
		}`,
	);
}
const releaseListing: string[] = [];
for await (const entry of Deno.readDir(releaseDir)) {
	releaseListing.push(entry.name);
}
releaseListing.sort();
if (
	JSON.stringify(releaseListing) !==
		JSON.stringify(['manifest.json', zipName].sort())
) {
	throw new Error(`release/ must hold exactly 2 assets: ${releaseListing}`);
}
const justManifest = await new Deno.Command('unzip', {
	args: ['-p', zipPath, 'manifest.json'],
	stdout: 'piped',
	stderr: 'piped',
}).output();
if (!justManifest.success) {
	throw new Error('could not read manifest.json from zip');
}
const rootBytes = await Deno.readFile(manifestPath);
const releaseManifest = await Deno.readFile(join(releaseDir, 'manifest.json'));
const zipManifest = justManifest.stdout;
const eq = (a: Uint8Array, b: Uint8Array) =>
	a.length === b.length && a.every((byte, index) => byte === b[index]);
if (!eq(rootBytes, releaseManifest) || !eq(rootBytes, zipManifest)) {
	throw new Error('manifest.json differs between root, release/ and zip');
}
console.log(`Packaged ${zipName}: ${entries.join(', ')}`);
for (const entry of releaseListing) {
	const path = join(releaseDir, entry);
	const data = await Deno.readFile(path);
	const hash = await crypto.subtle.digest('SHA-256', data);
	const hex = [...new Uint8Array(hash)].map((b) =>
		b.toString(16).padStart(2, '0')
	).join('');
	console.log(`${hex}  release/${entry} (${data.length} bytes)`);
}
