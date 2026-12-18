/**
 * Deciding whether bytes are text, and whether extracted text is good enough to
 * index.
 *
 * Extension names are not trustworthy — `.command` is a shell script while
 * `.b01` is a binary segment, and `.atp` is both depending on the producer — so
 * unknown extensions are classified from their actual bytes.
 */

/** Leading byte sequences that rule a file out as text. */
const BINARY_MAGIC: { label: string; bytes: number[] }[] = [
	{ label: 'ZIP', bytes: [0x50, 0x4b, 0x03, 0x04] },
	{ label: 'PDF', bytes: [0x25, 0x50, 0x44, 0x46] },
	{ label: 'OLE2', bytes: [0xd0, 0xcf, 0x11, 0xe0] },
	{ label: 'PNG', bytes: [0x89, 0x50, 0x4e, 0x47] },
	{ label: 'JPEG', bytes: [0xff, 0xd8, 0xff] },
	{ label: 'GZIP', bytes: [0x1f, 0x8b] },
	{ label: 'ELF', bytes: [0x7f, 0x45, 0x4c, 0x46] },
	{ label: 'SQLite', bytes: [0x53, 0x51, 0x4c, 0x69] },
];

const MIN_PRINTABLE_RATIO = 0.9;

export type SniffVerdict = { text: boolean; reason: string };

export function sniffText(bytes: Uint8Array): SniffVerdict {
	if (bytes.length === 0) {
		return { text: false, reason: 'empty' };
	}

	const magic = BINARY_MAGIC.find((candidate) =>
		candidate.bytes.every((byte, index) => bytes[index] === byte)
	);
	if (magic != null) {
		return { text: false, reason: `${magic.label} signature` };
	}

	try {
		new TextDecoder('utf-8', { fatal: true }).decode(bytes);
	} catch {
		return { text: false, reason: 'not valid UTF-8' };
	}

	const sample = new TextDecoder('utf-8').decode(bytes.subarray(0, 8192));
	let printable = 0;
	for (const character of sample) {
		const code = character.codePointAt(0) ?? 0;
		if (code === 9 || code === 10 || code === 13) {
			printable += 1;
			continue;
		}
		if (code < 32 || code === 127) {
			continue;
		}
		printable += 1;
	}

	const ratio = printable / Math.max(1, sample.length);
	if (ratio < MIN_PRINTABLE_RATIO) {
		return {
			text: false,
			reason: `only ${(ratio * 100).toFixed(0)}% printable`,
		};
	}
	return { text: true, reason: 'valid UTF-8 text' };
}

export type QualityOptions = {
	/** Page count when the format has pages (PDF). */
	pages?: number;
	/** Non-space character count per page, which makes the median meaningful. */
	pageChars?: readonly number[];
	/**
	 * Rejects text that does not read like language at all, which is what a
	 * broken font map produces. Language-agnostic on purpose: pairing it with a
	 * "filename is Chinese so the text must be" rule would reject genuine
	 * English documents that happen to have Chinese names.
	 */
	checkLanguage?: boolean;
	/** Absolute floor: below this the document has nothing worth indexing. */
	minChars?: number;
	/** Median-per-page floor. Catches scans and header-only text layers. */
	minMedianCharsPerPage?: number;
};

export type QualityVerdict = {
	ok: boolean;
	chars: number;
	perPage: number;
	meaningfulRatio: number;
	detail: string;
};

const DEFAULT_MIN_CHARS = 50;
/**
 * Deliberately low. Slides, invoices, work orders and engineering drawings carry
 * far less text per page than a book and are still worth indexing; the
 * meaningful-ratio check below is what rejects a broken text layer.
 */
const DEFAULT_MIN_MEDIAN_CHARS_PER_PAGE = 100;
const DEFAULT_MIN_MEANINGFUL_RATIO = 0.5;
const MAX_REPLACEMENT_RATIO = 0.01;

export function judgeText(
	raw: string,
	options: QualityOptions = {},
): QualityVerdict {
	const chars = raw.replace(/\s/g, '').length;
	const pages = options.pages ?? 0;
	const perPage = pages > 0 ? chars / pages : chars;
	const meaningfulRatio = meaningfulShare(raw);

	if (chars < (options.minChars ?? DEFAULT_MIN_CHARS)) {
		return {
			ok: false,
			chars,
			perPage,
			meaningfulRatio,
			detail: `only ${chars} non-space characters`,
		};
	}

	if (pages > 0) {
		const median = options.pageChars == null || options.pageChars.length === 0
			? perPage
			: medianOf(options.pageChars);
		const floor = options.minMedianCharsPerPage ??
			DEFAULT_MIN_MEDIAN_CHARS_PER_PAGE;
		if (median < floor) {
			return {
				ok: false,
				chars,
				perPage,
				meaningfulRatio,
				detail: `median ${median.toFixed(0)} chars/page over ${pages} pages`,
			};
		}
	}

	if (options.checkLanguage === true) {
		if (meaningfulRatio < DEFAULT_MIN_MEANINGFUL_RATIO) {
			return {
				ok: false,
				chars,
				perPage,
				meaningfulRatio,
				detail: `only ${
					(meaningfulRatio * 100).toFixed(0)
				}% of characters form words`,
			};
		}
	}

	const replacements = (raw.match(/\uFFFD/g) ?? []).length;
	if (replacements / Math.max(1, raw.length) > MAX_REPLACEMENT_RATIO) {
		return {
			ok: false,
			chars,
			perPage,
			meaningfulRatio,
			detail: `${replacements} replacement characters`,
		};
	}

	return {
		ok: true,
		chars,
		perPage,
		meaningfulRatio,
		detail: `${chars} characters`,
	};
}

/**
 * Share of non-space characters that belong to a word.
 *
 * CJK characters count on their own (Chinese has no word spacing) and Latin runs
 * of three or more letters count as one word. A broken font map yields mostly
 * single letters, digits and punctuation, so the share collapses to ~16%, while
 * any real document — including English text in a Chinese-named file — stays
 * above 70%.
 */
export function meaningfulShare(raw: string): number {
	const nonSpace = raw.replace(/\s/g, '');
	if (nonSpace.length === 0) {
		return 0;
	}
	let meaningful = (nonSpace.match(/[\u3400-\u4dbf\u4e00-\u9fff]/g) ?? [])
		.length;
	for (const word of raw.match(/[A-Za-z\u00c0-\u024f]{3,}/g) ?? []) {
		meaningful += word.length;
	}
	return meaningful / nonSpace.length;
}

function medianOf(values: readonly number[]): number {
	const sorted = [...values].sort((left, right) => left - right);
	return sorted[Math.floor(sorted.length / 2)] ?? 0;
}
