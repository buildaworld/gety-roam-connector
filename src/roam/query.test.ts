/**
 * Which query shapes get tried, and in what order.
 *
 * The order is the whole point: every shape is a guess about what the graph's
 * spec allows, and the guess that succeeds becomes the persisted capability set.
 * Try the bare minimum first and the connector permanently believes the graph
 * has no timestamps — which is how "new pages first" silently degraded into a
 * full scan of every page on every poll.
 */

import { assertEquals } from 'jsr:@std/assert@^1.0.0';
import {
	buildPageQueryVariants,
	buildUidQueryVariants,
	queryShapeCandidates,
} from './query.ts';
import type { RoamCapabilities } from './types.ts';

Deno.test('the richest shape is tried first when nothing is known', () => {
	const [first] = queryShapeCandidates({});
	assertEquals(first, {
		created: true,
		edited: true,
		order: true,
		heading: true,
	});
});

Deno.test('shapes are ordered from richest to plainest', () => {
	const shapes = queryShapeCandidates({});
	const scores = shapes.map((shape) =>
		Number(shape.created) * 4 + Number(shape.edited) * 2 +
		Number(shape.order) + Number(shape.heading)
	);
	assertEquals([...scores].sort((a, b) => b - a), scores);
	// Every combination is reachable, so any rejection can be worked around:
	// created/edited have three valid pairs (edited needs created), times
	// order and heading.
	assertEquals(shapes.length, 12);
});

Deno.test('a learned rejection is never offered again', () => {
	const noCreated: RoamCapabilities = { created: false };
	assertEquals(
		queryShapeCandidates(noCreated).every((shape) => !shape.created),
		true,
	);
	// `:block/edit/time` is only served alongside `:block/create/time`.
	assertEquals(
		queryShapeCandidates(noCreated).every((shape) => !shape.edited),
		true,
	);

	const noHeading: RoamCapabilities = { heading: false };
	assertEquals(
		queryShapeCandidates(noHeading).every((shape) => !shape.heading),
		true,
	);
});

Deno.test('a uid walk does not ask for block attributes it cannot use', () => {
	for (const shape of queryShapeCandidates({}, 'uids')) {
		assertEquals(shape.order, false);
		assertEquals(shape.heading, false);
		assertEquals(shape.edited, false);
	}
});

Deno.test('the first page query asks for everything worth having', () => {
	const [first] = buildPageQueryVariants({ limit: 10 }, {});
	assertEquals(first.query.includes(':create/time'), true);
	assertEquals(first.query.includes(':edit/time'), true);
	assertEquals(first.query.includes(':block/order'), true);
	assertEquals(first.query.includes(':block/heading'), true);
});

Deno.test('a learned shape is reflected in the generated query', () => {
	const [first] = buildPageQueryVariants({ limit: 10 }, {
		created: false,
		edited: false,
		order: true,
		heading: false,
	});
	assertEquals(first.query.includes(':create/time'), false);
	assertEquals(first.query.includes(':block/heading'), false);
	assertEquals(first.query.includes(':block/order'), true);
	assertEquals(first.uses, {
		created: false,
		edited: false,
		order: true,
		heading: false,
	});
});

Deno.test('the first uid query asks for creation time', () => {
	const [first] = buildUidQueryVariants({ limit: 10 }, {});
	assertEquals(first.uses.created, true);
	assertEquals(first.query.includes(':create/time'), true);
});

Deno.test('the namespace filter is a title prefix, not a substring', () => {
	const [variant] = buildPageQueryVariants(
		{ limit: 10, namespace: 'project' },
		{},
	);
	// The pattern travels as an argument: Roam's reader rejects `\Q` in the
	// query body ("Unsupported escape character"). `(?:/|$)` is what makes
	// `project` match `project/page` but not `project-notes`.
	assertEquals(variant.query.includes('(re-pattern ?namespace0)'), true);
	assertEquals(variant.args, ['^project(?:/|$)']);
	assertEquals(variant.query.includes(':in $ ?namespace0'), true);
});

Deno.test('namespace metacharacters are matched literally', () => {
	const [variant] = buildPageQueryVariants(
		{ limit: 10, namespace: 'a.b+c' },
		{},
	);
	assertEquals(variant.args, ['^a\\.b\\+c(?:/|$)']);
});

Deno.test('references are pulled as text and as title', () => {
	// A ref points at either a page or a block. Asking for both attributes costs
	// nothing (Datomic omits what an entity does not have) and saves a request
	// per dereferenced block reference.
	const [query] = buildPageQueryVariants({ limit: 1 }, {});
	assertEquals(
		query.query.includes(
			'{:block/refs [:block/uid :node/title :block/string]}',
		),
		true,
	);
});

Deno.test('a uid chunk is a bracketed or-clause', () => {
	// Roam's parser reads a bare `(or ...)` as the rules clause and rejects the
	// query with "Missing rules var '%'". Only the bracketed form binds data.
	const [variant] = buildPageQueryVariants({
		limit: 2,
		uids: ['aaa', 'bbb'],
	}, {});

	assertEquals(
		variant.query.includes('[(or (= ?uid ?chunk0) (= ?uid ?chunk1))]'),
		true,
	);
	assertEquals(variant.args, ['aaa', 'bbb']);
});
