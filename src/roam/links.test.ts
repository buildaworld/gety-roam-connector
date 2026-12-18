/**
 * Link building and daily-note identity.
 *
 * Both are pure functions with one right answer each, and both are easy to get
 * subtly wrong — a dropped `?` made every block link land at the top of the
 * page for months, and a date parsed in the wrong order silently files notes
 * under the wrong day.
 */

import { assertEquals } from 'jsr:@std/assert@^1.0.0';
import {
	buildBlockUrl,
	buildPageUrl,
	dailyNoteUid,
	hotDailyNoteUids,
	isDailyNoteUid,
	parseDailyNoteUid,
} from './links.ts';

Deno.test('buildPageUrl uses the desktop scheme by default', () => {
	assertEquals(
		buildPageUrl('demo', 'abc123'),
		'roam://#/app/demo/page/abc123',
	);
});

Deno.test('buildPageUrl can target the web app', () => {
	assertEquals(
		buildPageUrl('demo', 'abc123', 'web'),
		'https://roamresearch.com/#/app/demo/page/abc123',
	);
});

Deno.test('buildBlockUrl puts the block uid in the page slot', () => {
	// `?block=<uid>` is dropped by the app's matcher, so the uid replaces the
	// page uid instead of being passed as a query.
	assertEquals(
		buildBlockUrl('demo', 'block9', 'web'),
		'https://roamresearch.com/#/app/demo/page/block9',
	);
});

Deno.test('link building encodes the graph and the uid', () => {
	assertEquals(
		buildPageUrl('my graph', 'a/b'),
		'roam://#/app/my%20graph/page/a%2Fb',
	);
});

Deno.test('parseDailyNoteUid reads month-first dates', () => {
	assertEquals(parseDailyNoteUid('08-30-2022'), '2022-08-30');
	assertEquals(parseDailyNoteUid('01-05-2024'), '2024-01-05');
});

Deno.test('parseDailyNoteUid resolves day-first dates by arithmetic', () => {
	// A first field above 12 can only be a day.
	assertEquals(parseDailyNoteUid('30-08-2022'), '2022-08-30');
	assertEquals(parseDailyNoteUid('25-12-1999'), '1999-12-25');
});

Deno.test('parseDailyNoteUid rejects what is not a date', () => {
	assertEquals(parseDailyNoteUid('13-13-2022'), null);
	assertEquals(parseDailyNoteUid('02-30-2022'), null);
	assertEquals(parseDailyNoteUid('00-10-2022'), null);
	assertEquals(parseDailyNoteUid('08-30-1800'), null);
	assertEquals(parseDailyNoteUid('Notes'), null);
	assertEquals(parseDailyNoteUid('8-30-2022'), null);
});

Deno.test('isDailyNoteUid only accepts dates that resolve', () => {
	assertEquals(isDailyNoteUid('08-30-2022'), true);
	assertEquals(isDailyNoteUid('08-30-2022!'), false);
	assertEquals(isDailyNoteUid('abc123'), false);
});

Deno.test('dailyNoteUid is the inverse of parseDailyNoteUid', () => {
	const date = new Date(2026, 9, 19, 23, 30);
	assertEquals(dailyNoteUid(date), '10-19-2026');
	assertEquals(parseDailyNoteUid(dailyNoteUid(date)), '2026-10-19');
});

Deno.test('the hot probe covers today and yesterday', () => {
	// A poll just after midnight still belongs to the previous session.
	assertEquals(hotDailyNoteUids(new Date(2026, 0, 1, 0, 3)), [
		'01-01-2026',
		'12-31-2025',
	]);
});
