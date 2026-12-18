/**
 * Talking to the Gety CLI.
 *
 * The local OCR engine is not a library call: it is the Gety indexer, which is
 * driven through the same CLI the user has. Every call goes through here so the
 * one place that spawns a process is also the one place that reports how it
 * failed.
 */

/** Bundle paths, newest first. `gety` on PATH is the fallback. */
const CLI_CANDIDATES = [
	'/Applications/Gety.app/Contents/MacOS/gety',
	'/Applications/Gety.app/Contents/MacOS/Gety',
];

export function resolveCliPath(explicit = ''): string {
	const configured = explicit.trim() || Deno.env.get('GETY_CLI_PATH') || '';
	if (configured !== '') return configured;
	for (const candidate of CLI_CANDIDATES) {
		try {
			if (Deno.statSync(candidate).isFile) return candidate;
		} catch (error) {
			if (!(error instanceof Deno.errors.NotFound)) throw error;
		}
	}
	return 'gety';
}

/**
 * Run one CLI command and parse its JSON output.
 *
 * `--json` is the caller's job: a few commands change their output shape with
 * it, and guessing here would hide that. A non-zero exit throws with stderr
 * attached — the host logs it, and a silent empty result would look like "no
 * files" rather than "the CLI is not there".
 */
export async function runGety(
	cliPath: string,
	args: readonly string[],
): Promise<unknown> {
	const command = new Deno.Command(cliPath, {
		args: [...args],
		stdin: 'null',
		stdout: 'piped',
		stderr: 'piped',
	});
	const result = await command.output();
	if (!result.success) {
		const stderr = new TextDecoder().decode(result.stderr).trim();
		throw new Error(
			`gety ${args.join(' ')} failed (${result.code}): ${stderr.slice(0, 400)}`,
		);
	}
	const text = new TextDecoder().decode(result.stdout).trim();
	if (text === '') return null;
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}

export type FolderSource = { id: string; root_path?: string };

/** Normalise `connector list` output: it is either an array or `{connectors}`. */
export function folderSources(value: unknown): FolderSource[] {
	const list = Array.isArray(value)
		? value
		: value != null && typeof value === 'object' &&
				Array.isArray((value as Record<string, unknown>).connectors)
		? (value as Record<string, unknown>).connectors as unknown[]
		: [];
	const sources: FolderSource[] = [];
	for (const item of list) {
		if (item == null || typeof item !== 'object') continue;
		const row = item as Record<string, unknown>;
		if (typeof row.id !== 'string' || row.id === '') continue;
		sources.push({
			id: row.id,
			root_path: typeof row.root_path === 'string' ? row.root_path : undefined,
		});
	}
	return sources;
}
