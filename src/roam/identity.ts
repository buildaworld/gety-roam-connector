/**
 * Content identity for a document.
 *
 * Gety needs to know whether a page still matches what it holds. The hash is
 * over the rendered content, so it changes exactly when the document would.
 */

/**
 * Bumped when the *shape* of a document changes without its text changing —
 * a new metadata key, a new link form. Without the bump every snapshot would
 * still match and the improvement would never reach documents already indexed.
 */
const CONTENT_VERSION = 3;

/** SHA-256 of the versioned content, first 128 bits, lowercase hex. */
export async function fingerprint(content: string): Promise<string> {
	const encoded = new TextEncoder().encode(`${CONTENT_VERSION}\n${content}`);
	const digest = await crypto.subtle.digest('SHA-256', encoded);
	return [...new Uint8Array(digest)]
		.map((byte) => byte.toString(16).padStart(2, '0'))
		.join('')
		.slice(0, 32);
}
