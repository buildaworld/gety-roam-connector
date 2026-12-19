/**
 * The retry boundary, narrowed to the failure that actually happens.
 *
 * A large reply can arrive as headers and then die halfway through the body.
 * The request itself succeeded, so retrying only the request would give up on a
 * perfectly repeatable read.
 */

import { assertEquals } from 'jsr:@std/assert@^1.0.0';
import { createRoamClient } from './client.ts';
import type { Transport } from './types.ts';

function json(body: unknown): Response {
	return new Response(JSON.stringify(body), {
		status: 200,
		headers: { 'Content-Type': 'application/json' },
	});
}

Deno.test('a body that dies mid-read is retried, not fatal', async () => {
	let calls = 0;
	const transport: Transport = () => {
		calls += 1;
		if (calls === 1) {
			return Promise.resolve(
				new Response(
					new ReadableStream({
						start(controller) {
							controller.error(
								new TypeError('error reading a body from connection'),
							);
						},
					}),
					{ status: 200 },
				),
			);
		}
		return Promise.resolve(json({ result: [['09-10-2021']] }));
	};

	const client = createRoamClient({
		graph: 'demo',
		apiToken: 'token',
		transport,
		capabilities: {},
	});

	assertEquals(await client.listPageUids({ limit: 1 }), ['09-10-2021']);
	assertEquals(calls, 2);
});

Deno.test('a rejected query is not retried, only cheaper shapes are tried', async () => {
	let calls = 0;
	const transport: Transport = () => {
		calls += 1;
		return Promise.resolve(
			new Response(
				JSON.stringify({ message: 'Input error: Invalid keyword: :bad' }),
				{ status: 400 },
			),
		);
	};

	const client = createRoamClient({
		graph: 'demo',
		apiToken: 'token',
		transport,
		capabilities: {},
	});

	let message = '';
	try {
		await client.listPageUids({ limit: 1 });
	} catch (error) {
		message = error instanceof Error ? error.message : String(error);
	}

	// Two attempts, not four: the second is the next shape in the ladder, not a
	// backoff retry of the same request. A 400 from the server is an answer.
	assertEquals(calls, 2);
	assertEquals(message.includes('400'), true);
	assertEquals(message.includes('Invalid keyword'), true);
});

Deno.test('caller abort stops Roam HTTP retries immediately', async () => {
	const controller = new AbortController();
	let calls = 0;
	const transport: Transport = () => {
		calls += 1;
		controller.abort();
		return Promise.reject(new DOMException('Aborted', 'AbortError'));
	};
	const client = createRoamClient({
		graph: 'demo',
		apiToken: 'token',
		transport,
		signal: controller.signal,
		capabilities: {},
	});
	let abortError: unknown = null;
	try {
		await client.listPageUids({ limit: 1 });
	} catch (error) {
		abortError = error;
	}
	assertEquals((abortError as { name?: string } | null)?.name, 'AbortError');
	// No backoff retries after the caller cancelled the poll.
	assertEquals(calls, 1);
});
