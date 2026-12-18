/**
 * Deep links into Roam, and how a uid is classified.
 *
 * Two channels, because they answer different questions: the desktop app is
 * what a Roam user clicks, while the web app is what survives on a machine
 * without Roam installed (and what a browser can open from a search result).
 * The connector renders `metadata.url` for the configured channel and always
 * keeps both in metadata, so a link is never a dead end.
 *
 * The desktop app is an Electron shell around `electron-deeplink`; its receiver
 * matches `#/app/<graph>` and hands the rest to the renderer, which routes
 * `page/:uid`. A block uid resolves through the same route: Roam looks the uid
 * up, finds its page, opens it and scrolls to the block.
 */

/** `scheme://#/app`, without the graph. */
export const APP_URL_SCHEME = 'roam://#/app';

/** The web app's equivalent prefix. */
export const WEB_URL_SCHEME = 'https://roamresearch.com/#/app';

export type OpenTarget = 'desktop' | 'web';

/** Which channel links point at. */
export function baseUrlFor(target: OpenTarget): string {
	return target === 'web' ? WEB_URL_SCHEME : APP_URL_SCHEME;
}

/**
 * A link to a page, or to a block inside it.
 *
 * The uid goes in the `page` slot for both. `?block=<uid>` does not work: the
 * shell's matcher treats `?` as the end of the route and the query is dropped,
 * so the app opens the page at the top and never scrolls.
 *
 * Only the graph and the uid are encoded — `#` and `/` are structural.
 */
export function buildPageUrl(
	graph: string,
	uid: string,
	target: OpenTarget = 'desktop',
): string {
	return `${baseUrlFor(target)}/${encodeURIComponent(graph)}/page/${
		encodeURIComponent(uid)
	}`;
}

export function buildBlockUrl(
	graph: string,
	blockUid: string,
	target: OpenTarget = 'desktop',
): string {
	return `${baseUrlFor(target)}/${encodeURIComponent(graph)}/page/${
		encodeURIComponent(blockUid)
	}`;
}

/**
 * Roam names a daily note page with its own date as the uid.
 *
 * Keyed on the uid rather than the title so a normal page that happens to be
 * called `08-30-2022` is not mistaken for one.
 */
export function isDailyNoteUid(uid: string): boolean {
	return parseDailyNoteUid(uid) != null;
}

/**
 * `08-30-2022` → `2022-08-30`.
 *
 * The order of the first two fields follows the graph's date format setting,
 * which the API does not expose. When one field is greater than 12 the
 * ambiguity is resolved by arithmetic; otherwise month-first is assumed, since
 * that is Roam's default.
 */
export function parseDailyNoteUid(uid: string): string | null {
	const match = /^(\d{2})-(\d{2})-(\d{4})$/.exec(uid);
	if (match == null) {
		return null;
	}
	const first = Number(match[1]);
	const second = Number(match[2]);
	const year = Number(match[3]);
	if (year < 1970 || year > 2999) {
		return null;
	}

	let month = first;
	let day = second;
	if (first > 12 && second <= 12) {
		day = first;
		month = second;
	} else if (first > 12) {
		// Both fields are > 12: not a date in either order.
		return null;
	}
	if (month < 1 || month > 12 || day < 1 || day > 31) {
		return null;
	}
	const iso = `${match[3]}-${String(month).padStart(2, '0')}-${
		String(day).padStart(2, '0')
	}`;
	// Reject impossible calendar days (Feb 30) instead of inventing a date.
	const parsed = new Date(`${iso}T00:00:00Z`);
	return Number.isNaN(parsed.getTime()) ||
			parsed.getUTCMonth() !== month - 1
		? null
		: iso;
}

/**
 * The uid Roam gives a daily note: `MM-DD-YYYY`, zero padded, local time.
 *
 * This is the inverse of `parseDailyNoteUid`, and it is what makes the hot
 * probe cheap: today's journal can be read by uid without a query.
 */
export function dailyNoteUid(date: Date): string {
	const month = String(date.getMonth() + 1).padStart(2, '0');
	const day = String(date.getDate()).padStart(2, '0');
	return `${month}-${day}-${date.getFullYear()}`;
}

/**
 * The two daily notes worth re-reading on every short poll.
 *
 * Yesterday is included because a poll at 00:03 usually still belongs to the
 * previous day's session, and Roam users keep writing past midnight.
 */
export function hotDailyNoteUids(now: Date): string[] {
	const yesterday = new Date(
		now.getFullYear(),
		now.getMonth(),
		// Day 0 of next month is the last day of this one; the Date constructor
		// normalises `getDate() - 1` across months and DST for us.
		now.getDate() - 1,
	);
	const uids = [dailyNoteUid(now), dailyNoteUid(yesterday)];
	return [...new Set(uids)];
}
