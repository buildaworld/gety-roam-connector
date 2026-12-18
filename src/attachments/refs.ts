/**
 * Finding the files a page refers to.
 *
 * Roam stores an uploaded file as a plain Markdown link, so a page's attachments
 * are whatever its block text links to. Two rules keep that from becoming a
 * crawler: images are collected from any host (readers and CDNs legitimately
 * serve them), while anything else must live on Roam's own storage, and private
 * addresses are refused outright — page text is user content, and a link in it
 * must not make the connector fetch an internal host.
 */

export type AttachmentKind =
	| 'image'
	| 'pdf'
	| 'document'
	| 'spreadsheet'
	| 'file';

export type AttachmentRef = {
	pageUid: string;
	/** The block holding the link, when the caller knows block uids. */
	blockUid?: string;
	url: string;
	/** File name recovered from the URL path. */
	name: string;
	/** Link text the author wrote, when it says something the name does not. */
	alias?: string;
	kind: AttachmentKind;
};

/** `![alt](url)` — the only form that can carry an image without an extension. */
const IMAGE_PATTERN = /!\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g;

/** `{{[[pdf]]: url}}` or `{{pdf: url}}` — a component, not Markdown. */
const PDF_COMPONENT_PATTERN =
	/\{\{(?:\[\[pdf\]\]|pdf)\s*:\s*(https?:\/\/[^}\s]+)\}\}/gi;

/** Any Markdown link; whether it is downloadable is decided later. */
const FILE_LINK_PATTERN = /\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/gi;

/** Longer than this and the "alias" is a pasted sentence, not a label. */
const MAX_ALIAS_CHARS = 120;

/** A pathological page must not turn one poll into a thousand-file batch. */
const MAX_ATTACHMENTS_PER_PAGE = 200;

const ROAM_HOST_SUFFIXES = [
	'firebasestorage.googleapis.com',
	'roam-research.firebaseapp.com',
];

const IMAGE_EXTENSIONS = new Set([
	'png',
	'jpg',
	'jpeg',
	'gif',
	'webp',
	'bmp',
	'tif',
	'tiff',
	'heic',
]);

const DOCUMENT_EXTENSIONS = new Set([
	'doc',
	'docx',
	'dot',
	'rtf',
	'odt',
	'pages',
	'ppt',
	'pptx',
	'key',
]);

const SPREADSHEET_EXTENSIONS = new Set([
	'xls',
	'xlsx',
	'xlsm',
	'csv',
	'ods',
	'numbers',
]);

/** Uploaded files live on Firebase Storage or the legacy appspot bucket. */
export function isRoamHosted(url: string): boolean {
	let host: string;
	try {
		host = new URL(url).host.toLowerCase();
	} catch {
		return false;
	}
	return ROAM_HOST_SUFFIXES.some((suffix) =>
		host === suffix || host.endsWith(`.${suffix}`)
	);
}

/**
 * Loopback, link-local and private ranges, plus anything that is not http(s).
 *
 * Only the first two octets of an IPv4 literal are inspected — enough to reject
 * every reserved private block without pretending to be an address parser.
 */
export function isPrivateAddress(url: string): boolean {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return true;
	}
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
		return true;
	}

	const host = parsed.hostname.toLowerCase();
	if (
		host === 'localhost' || host.endsWith('.localhost') ||
		host.endsWith('.local')
	) {
		return true;
	}

	const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
	if (ipv4 != null) {
		const [first, second] = [Number(ipv4[1]), Number(ipv4[2])];
		if (
			first === 0 || first === 10 || first === 127 || first === 169 ||
			(first === 172 && second >= 16 && second <= 31) ||
			(first === 192 && second === 168)
		) {
			return true;
		}
	}

	// Only a colon makes this an IPv6 literal; without the guard a host such as
	// "fcbank.example" would look like a unique-local address.
	if (host.includes(':')) {
		const bare = host.replace(/^\[|\]$/g, '');
		if (
			bare === '::1' || bare === '::' || bare.startsWith('fe80:') ||
			bare.startsWith('fc') || bare.startsWith('fd')
		) {
			return true;
		}
	}

	return false;
}

/**
 * The file name in a URL path.
 *
 * Roam's upload URLs carry the original path percent-encoded
 * (`…/o/imgs%2Fapp%2Fg%2Fmy%20scan.pdf`), so the path is decoded before the
 * last segment is taken.
 */
export function attachmentName(url: string): string {
	let path: string;
	try {
		path = new URL(url).pathname;
	} catch {
		path = url;
	}

	let decoded = path;
	try {
		decoded = decodeURIComponent(path);
	} catch {
		// Not valid percent-encoding: the raw path is the best available name.
	}

	const segments = decoded.split('/').filter((segment) => segment !== '');
	return segments.length === 0 ? 'attachment' : segments[segments.length - 1];
}

export function extensionOf(name: string): string {
	const index = name.lastIndexOf('.');
	// A leading dot is a hidden file, not an extension.
	if (index <= 0 || index === name.length - 1) {
		return '';
	}
	return name.slice(index + 1).toLowerCase();
}

/** Map a staged file extension (with or without dot) to its attachment kind. */
export function extensionKind(extension: string): AttachmentKind | null {
	const ext = extension.replace(/^\./, '').toLowerCase();
	if (IMAGE_EXTENSIONS.has(ext)) return 'image';
	if (ext === 'pdf') return 'pdf';
	if (DOCUMENT_EXTENSIONS.has(ext)) return 'document';
	if (SPREADSHEET_EXTENSIONS.has(ext)) return 'spreadsheet';
	return null;
}

export function classifyAttachment(
	url: string,
	name?: string,
): AttachmentKind {
	const extension = extensionOf(name ?? attachmentName(url));
	if (IMAGE_EXTENSIONS.has(extension)) {
		return 'image';
	}
	if (extension === 'pdf') {
		return 'pdf';
	}
	if (DOCUMENT_EXTENSIONS.has(extension)) {
		return 'document';
	}
	if (SPREADSHEET_EXTENSIONS.has(extension)) {
		return 'spreadsheet';
	}
	return 'file';
}

/**
 * The image type from its first bytes.
 *
 * Roam uploads often have no extension at all (`imgs%2Fapp%2Fg%2FiBzPkqMdn`)
 * and are served as `application/octet-stream`, so the declared type is not
 * evidence.
 */
export function sniffImageMime(bytes: Uint8Array): string | null {
	if (bytes.length < 4) {
		return null;
	}
	const starts = (offset: number, signature: number[]): boolean =>
		signature.every((byte, index) => bytes[offset + index] === byte);

	if (starts(0, [0xff, 0xd8, 0xff])) {
		return 'image/jpeg';
	}
	if (starts(0, [0x89, 0x50, 0x4e, 0x47])) {
		return 'image/png';
	}
	if (starts(0, [0x47, 0x49, 0x46, 0x38])) {
		return 'image/gif';
	}
	if (starts(0, [0x42, 0x4d])) {
		return 'image/bmp';
	}
	if (
		starts(0, [0x49, 0x49, 0x2a, 0x00]) || starts(0, [0x4d, 0x4d, 0x00, 0x2a])
	) {
		return 'image/tiff';
	}
	if (
		starts(0, [0x52, 0x49, 0x46, 0x46]) && starts(8, [0x57, 0x45, 0x42, 0x50])
	) {
		return 'image/webp';
	}
	return null;
}

/**
 * Every attachment a page refers to, deduplicated by URL.
 *
 * The first occurrence wins, so a file embedded twice links to the block where
 * it first appears.
 */
export function collectAttachments(page: {
	uid: string;
	blocks: readonly { uid?: string; string: string }[];
}): AttachmentRef[] {
	const found = new Map<string, AttachmentRef>();

	const add = (
		rawUrl: string,
		asImage: boolean,
		blockUid?: string,
		rawAlias?: string,
		forceKind?: AttachmentKind,
	): void => {
		if (found.size >= MAX_ATTACHMENTS_PER_PAGE) {
			return;
		}

		// A URL captured by the links above can end in closing punctuation.
		const url = rawUrl.replace(/[),.;]+$/, '');
		if (found.has(url) || isPrivateAddress(url)) {
			return;
		}

		const name = attachmentName(url);
		// Markdown image syntax is authoritative: a CDN path with no extension is
		// still an image, and an image is OCR-able wherever it is hosted.
		const kind = forceKind ??
			(asImage ? 'image' : classifyAttachment(url, name));
		if (!isRoamHosted(url) && kind !== 'image') {
			return;
		}

		const alias = cleanAlias(rawAlias, name);
		found.set(url, {
			pageUid: page.uid,
			blockUid,
			url,
			name,
			kind,
			...(alias === null ? {} : { alias }),
		});
	};

	for (const block of page.blocks) {
		if (found.size >= MAX_ATTACHMENTS_PER_PAGE) {
			break;
		}
		const text = block.string;

		for (const match of text.matchAll(IMAGE_PATTERN)) {
			add(match[2], true, block.uid, match[1]);
		}
		for (const match of text.matchAll(PDF_COMPONENT_PATTERN)) {
			// The component itself says PDF, even when the upload URL has no
			// extension (which is common for Roam's Firebase links).
			add(match[1], false, block.uid, undefined, 'pdf');
		}
		// This also re-matches the image form; the URL dedupe absorbs it.
		for (const match of text.matchAll(FILE_LINK_PATTERN)) {
			add(match[2], false, block.uid, match[1]);
		}
	}

	return [...found.values()];
}

/**
 * The link text, when it is a label rather than a repeat of the file name.
 *
 * `![Q3 budget](…/kR2xF9.png)` should be titled "Q3 budget"; `![](…)` and
 * `![](…/kR2xF9.png)` should not, so an alias identical to the name is dropped.
 */
function cleanAlias(rawAlias: string | undefined, name: string): string | null {
	if (rawAlias == null) {
		return null;
	}
	const alias = rawAlias.replace(/\s+/g, ' ').trim();
	if (alias === '' || alias === name || alias.length > MAX_ALIAS_CHARS) {
		return null;
	}
	return alias;
}

/** Stable per page and file: the same file on two pages is two documents. */
export function attachmentDocId(pageUid: string, url: string): string {
	return `${pageUid}:${shortHash(url)}`;
}

/** FNV-1a, 32 bit, always eight hex characters. */
export function shortHash(value: string): string {
	let hash = 0x811c9dc5;
	for (let index = 0; index < value.length; index += 1) {
		hash ^= value.charCodeAt(index);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash.toString(16).padStart(8, '0');
}
