/**
 * Page titles that encode structure.
 *
 * Roam has no folders, so people build them out of titles: `Projects/2026/Q3
 * budget` is a page three levels deep. Those slashes are the only hierarchy the
 * API gives us, so they are parsed here once instead of in every caller.
 */

export type Namespace = {
	/** The top-level segment: `Projects`. */
	name: string;
	/** The whole chain: `Projects > 2026`. */
	path: string;
};

/**
 * The namespace a title belongs to, or null when it has none.
 *
 * A title that is nothing but slashes (`/`) has no segment to name, so it is
 * treated as a plain page rather than as an empty namespace.
 */
export function namespaceOf(title: string): Namespace | null {
	const segments = title
		.split('/')
		.map((segment) => segment.trim())
		.filter((segment) => segment !== '');
	if (segments.length < 2) {
		return null;
	}
	return { name: segments[0], path: segments.join(' > ') };
}
