/**
 * The namespace filter, in the one form both the query and the walk need.
 *
 * An empty namespace means "no filter at all", not "pages whose title starts
 * with the empty string" — the query is left without a clause in that case.
 */
export function namespaceForQuery(namespace: string): string | undefined {
	const trimmed = namespace.trim();
	return trimmed === '' ? undefined : trimmed;
}
