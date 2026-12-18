/**
 * The suffix a downloaded file needs to be read at all.
 *
 * Gety decides what a file is from its extension: the row the connector waits
 * for only appears once some reader claims the extension. A file named
 * `0264e5f78ea0ab8c9cd9f52c65e0e868` has no type, so no reader claims it, the
 * row never appears, and the connector waits forever.
 *
 * Roam's own uploads are exactly that case: a Firebase media link
 * (`…/o/imgs%2Fapp%2Fdemo%2FL0yHqsEqx?alt=media`) carries no
 * extension anywhere. The type is still known — the response declares it, and
 * the first bytes prove it — so the extension is recovered rather than guessed.
 */

import type { AttachmentKind } from './refs.ts';

/** Declared content types worth trusting, mapped to the extension to use. */
const MIME_EXTENSIONS: Record<string, string> = {
	'application/pdf': '.pdf',
	'application/msword': '.doc',
	'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
		'.docx',
	'application/vnd.ms-excel': '.xls',
	'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
	'application/vnd.openxmlformats-officedocument.presentationml.presentation':
		'.pptx',
	'text/plain': '.txt',
	'text/markdown': '.md',
	'text/csv': '.csv',
	'text/html': '.html',
	'image/jpeg': '.jpg',
	'image/jpg': '.jpg',
	'image/pjpeg': '.jpg',
	'image/png': '.png',
	'image/gif': '.gif',
	'image/webp': '.webp',
	'image/bmp': '.bmp',
	'image/tiff': '.tiff',
	// Named so the log says what the file was, not that it was unknown.
	'application/zip': '.zip',
	'audio/mpeg': '.mp3',
	'video/mp4': '.mp4',
	'video/quicktime': '.mov',
};

/**
 * Extensions the engine reads. A file outside this set is written off instead
 * of queued: no reader will ever claim it, so waiting only burns a download a
 * poll. Deliberately generous inside the set — a reader that rejects the bytes
 * answers `failed`, which is also permanent.
 */
export const READABLE_EXTENSIONS: ReadonlySet<string> = new Set([
	'.bmp',
	'.csv',
	'.doc',
	'.docx',
	'.gif',
	'.htm',
	'.html',
	'.jpeg',
	'.jpg',
	'.md',
	'.pdf',
	'.png',
	'.pptx',
	'.tif',
	'.tiff',
	'.txt',
	'.webp',
	'.xls',
	'.xlsx',
]);

/** Spellings no indexer knows, and the spelling it does. */
const EXTENSION_ALIASES: Record<string, string> = {
	'.jpe': '.jpg',
	'.jfif': '.jpg',
	'.tif': '.tiff',
};

/** The reader-compatible spelling of `extension`, aliases resolved. */
export function normalizeExtension(extension: string): string {
	const lower = extension.toLowerCase();
	return EXTENSION_ALIASES[lower] ?? lower;
}

/** The trailing extension of a name, or `''` when it has none. */
export function extensionOfName(name: string): string {
	const match = /\.([A-Za-z0-9]{1,8})$/.exec(name.trim());
	return match == null ? '' : normalizeExtension(`.${match[1]}`);
}

/**
 * The format the first bytes prove, or null when they prove nothing.
 *
 * Only formats whose signature is unambiguous belong here: a wrong answer is
 * worse than none, because a mislabelled file is a failed read.
 */
export function sniffExtension(bytes: Uint8Array): string | null {
	const at = (offset: number, ...signature: number[]): boolean =>
		signature.every((value, index) => bytes[offset + index] === value);

	if (at(0, 0x89, 0x50, 0x4e, 0x47)) return '.png';
	if (at(0, 0xff, 0xd8, 0xff)) return '.jpg';
	if (at(0, 0x47, 0x49, 0x46, 0x38)) return '.gif';
	if (at(0, 0x25, 0x50, 0x44, 0x46)) return '.pdf';
	if (at(0, 0x42, 0x4d)) return '.bmp';
	if (at(0, 0x49, 0x49, 0x2a, 0x00) || at(0, 0x4d, 0x4d, 0x00, 0x2a)) {
		return '.tiff';
	}
	if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) {
		return '.webp';
	}
	if (at(4, 0x66, 0x74, 0x79, 0x70)) {
		// ISO base media: a video or audio container, never a document.
		return at(8, 0x71, 0x74, 0x20) ? '.mov' : '.mp4';
	}
	if (at(0, 0x50, 0x4b, 0x03, 0x04)) {
		// Office files are zip containers; the directory names tell them apart.
		const head = new TextDecoder('latin1').decode(bytes.subarray(0, 4096));
		if (head.includes('word/')) return '.docx';
		if (head.includes('xl/')) return '.xlsx';
		if (head.includes('ppt/')) return '.pptx';
		return '.zip';
	}
	return null;
}

export type StagedType = {
	/** Extension including the dot, or `''` when nothing identified the file. */
	extension: string;
	/** False when no reader exists for it: waiting cannot help. */
	readable: boolean;
};

/**
 * The extension to stage `bytes` under.
 *
 * Declared type first (the server knows), then the bytes themselves, then the
 * name the link carried, then what the link kind implies. A file named `.jpe`
 * is staged as `.jpg` because that is the spelling the reader knows.
 */
export function stagedType(
	name: string,
	mimeType: string,
	bytes: Uint8Array,
	kind: AttachmentKind,
): StagedType {
	const declared = MIME_EXTENSIONS[mimeType.toLowerCase().trim()];
	const sniffed = sniffExtension(bytes);
	const extension = declared ?? sniffed ?? extensionOfName(name) ??
		(kind === 'image' ? '.jpg' : kind === 'pdf' ? '.pdf' : '');
	return { extension, readable: READABLE_EXTENSIONS.has(extension) };
}

/** `name` with its extension replaced by `extension`. */
export function withStagingExtension(name: string, extension: string): string {
	const base = name.trim().replace(/\.[A-Za-z0-9]{1,8}$/, '');
	return extension === '' ? base : `${base}${extension}`;
}
