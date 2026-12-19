/**
 * Roam Research → Gety connector.
 *
 * The entry point is deliberately thin: it reads config, restores state, builds
 * the API client and hands the poll to `syncGraph`. Everything interesting is in
 * `sync/` (the page walk), `attachments/` (files) and `roam/` (the API).
 */

import { Connector, type PollResult } from '@gety-ai/connector-sdk';
import type { ManifestConfig } from './gen/manifest.d.ts';
import { syncInputs } from './config.ts';
import { createRoamClient } from './roam/client.ts';
import { resolveState, type RoamState } from './state.ts';
import { syncGraph } from './sync/pages.ts';

export default class RoamConnector extends Connector<
	ManifestConfig,
	RoamState
> {
	async *poll(): AsyncGenerator<PollResult, void, unknown> {
		if (this.signal.aborted) return;
		try {
			const inputs = syncInputs(this.config);
			const { graph, apiToken } = requireCredentials(this.config);

			const { state, probeNewPages } = resolveState(this.lastState, inputs);
			const client = createRoamClient({
				graph,
				apiToken,
				// Same object as `state.capabilities`: the client records what the
				// graph accepted on it, and the state persists that in place.
				capabilities: state.capabilities,
				signal: this.signal,
			});

			// One cheap query learns which attributes the graph serves, instead of
			// discovering it again on every poll through failed reads.
			await client.probe();
			if (this.signal.aborted) return;

			yield* syncGraph({
				client,
				inputs,
				graph,
				signal: this.signal,
				state,
				probeNewPages,
				homeDir: this.homeDir,
				dataDir: this.dataDir,
			});
		} catch (error) {
			// Cooperative cancel: the host turns signal.aborted into Cancelled;
			// rethrowing would make it look like a connector failure.
			if (this.signal.aborted) return;
			throw error;
		}
	}
}

function requireCredentials(config: ManifestConfig): {
	graph: string;
	apiToken: string;
} {
	return {
		graph: requireField(config.graph, 'graph'),
		apiToken: requireField(config.api_token, 'api_token'),
	};
}

function requireField(value: unknown, field: string): string {
	if (typeof value !== 'string' || value.trim() === '') {
		throw new Error(
			`Roam connector config field "${field}" is required. ` +
				'Set it in the Gety connector settings.',
		);
	}
	return value.trim();
}
