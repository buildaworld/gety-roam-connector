/**
 * Attachment planning and document shape.
 *
 * The extraction pipeline itself needs network access and, for images, an OCR
 * key, so it is exercised by the local runner. What is pinned here is the
 * decision logic that decides whether extraction happens at all: that is where a
 * mistake costs either money (re-OCR on every poll) or data (a document that
 * silently disappears).
 */
import { assertEquals, assertRejects } from 'jsr:@std/assert@^1.0.0';
import {
	attachmentDocId,
	attachmentName,
	classifyAttachment,
	collectAttachments,
	isPrivateAddress,
	isRoamHosted,
	shortHash,
} from './attachments/refs.ts';
import {
	extractAttachment,
	extractStagedAttachment,
} from './attachments/extract.ts';
import {
	sniffExtension,
	stagedType,
	withStagingExtension,
} from './attachments/staging-name.ts';
import { downloadAttachment, looksLikeHtml } from './attachments/fetch.ts';
import { LINK_VERSION, planAttachments } from './attachments/plan.ts';
import {
	cooldownFor,
	dueRetryRefs,
	engineSettingsFrom,
	pollAttachments,
} from './attachments/poll.ts';
import { buildAttachmentDoc } from './docs.ts';
import { SchemaDriftError } from './native/db.ts';
import { normalizeOcrMode, syncInputs } from './config.ts';
import {
	ATTACHMENT_DOC_TYPE,
	createInitialState,
	type RoamState,
} from './state.ts';
import type { RoamPage } from './roam/types.ts';

const FIREBASE =
	'https://firebasestorage.googleapis.com/v0/b/firescript-577a2.appspot.com/o/imgs%2Fapp%2Fdemo%2Fabc.jpg?alt=media';
const FIREBASE_PDF =
	'https://firebasestorage.googleapis.com/v0/b/firescript-577a2.appspot.com/o/imgs%2Fapp%2Fdemo%2Fscan.pdf?alt=media';
const DROPBOX = 'https://www.dropbox.com/scl/fi/xyz/report.docx?rlkey=abc&dl=0';

function pageOf(uid: string, title: string, strings: string[]): RoamPage {
	return {
		uid,
		title,
		createdAtMs: null,
		editedAtMs: null,
		refTitles: {},
		blocks: strings.map((text, index) => ({
			uid: `${uid}-b${index}`,
			parent: null,
			string: text,
			order: index,
			createdAtMs: null,
			editedAtMs: null,
			refs: [],
			heading: null,
		})),
	};
}

function stateWith(
	attachments: RoamState['attachments'],
	docIds: string[] = [],
): RoamState {
	return {
		...createInitialState(),
		attachments,
		attachment_docs: docIds,
	};
}

/* -------------------------------------------------------------------------- */
/* Hosts and names                                                            */
/* -------------------------------------------------------------------------- */

Deno.test('only Roam-hosted URLs are fetchable attachments', () => {
	assertEquals(isRoamHosted(FIREBASE), true);
	assertEquals(isRoamHosted(FIREBASE_PDF), true);
	assertEquals(
		isRoamHosted(
			'https://roam-research.firebaseapp.com/x.png',
		),
		true,
	);
	// A third-party link needs that service's credentials, so it stays text.
	assertEquals(isRoamHosted(DROPBOX), false);
	assertEquals(
		isRoamHosted('https://readwise-assets.s3.amazonaws.com/x.png'),
		false,
	);
	// A similarly named host must not pass the suffix check.
	assertEquals(
		isRoamHosted('https://evil.example.com/firebasestorage.googleapis.com/x'),
		false,
	);
	assertEquals(isRoamHosted('not a url'), false);
});

Deno.test('attachmentName recovers the file name from an encoded path', () => {
	assertEquals(attachmentName(FIREBASE), 'abc.jpg');
	assertEquals(attachmentName(FIREBASE_PDF), 'scan.pdf');
	// Firebase encodes the whole path, slashes included.
	assertEquals(
		attachmentName(
			'https://firebasestorage.googleapis.com/v0/b/x/o/imgs%2Fapp%2Fg%2Fmy%20scan.pdf?alt=media',
		),
		'my scan.pdf',
	);
	assertEquals(
		attachmentName('https://firebasestorage.googleapis.com/'),
		'attachment',
	);
});

Deno.test('classifyAttachment names the kind that gets indexed', () => {
	assertEquals(classifyAttachment(FIREBASE), 'image');
	assertEquals(classifyAttachment(FIREBASE_PDF), 'pdf');
	assertEquals(classifyAttachment('https://h/x.DOCX'), 'document');
	assertEquals(classifyAttachment('https://h/x.xlsm'), 'spreadsheet');
	assertEquals(classifyAttachment('https://h/x.zip'), 'file');
});

/* -------------------------------------------------------------------------- */
/* Reference collection                                                       */
/* -------------------------------------------------------------------------- */

Deno.test('a pdf component without brackets is still an attachment', () => {
	const refs = collectAttachments({
		uid: 'p1',
		blocks: [{ string: `{{pdf: ${FIREBASE_PDF}}}` }],
	});
	assertEquals(refs.length, 1);
	assertEquals(refs[0].kind, 'pdf');
});

Deno.test('collectAttachments reads images, the pdf component and file links', () => {
	const page = pageOf('page-1', 'Page', [
		`![cover](${FIREBASE})`,
		`{{[[pdf]]: ${FIREBASE_PDF}}}`,
		`[report](${DROPBOX})`,
	]);

	const refs = collectAttachments(page);

	// The Dropbox link is text, not an attachment document.
	assertEquals(refs.map((ref) => ref.name).sort(), ['abc.jpg', 'scan.pdf']);
	assertEquals(refs.find((ref) => ref.name === 'abc.jpg')?.kind, 'image');
	assertEquals(refs.find((ref) => ref.name === 'scan.pdf')?.kind, 'pdf');
	assertEquals(refs.every((ref) => ref.pageUid === 'page-1'), true);
});

Deno.test('an image on any public host is collected for OCR', () => {
	// Roam pages embed Reader assets, Telegram attachments and the like; the
	// text is inside the picture, so the picture has to be fetched.
	const page = pageOf('p', 'T', [
		`![](https://readwise-assets.s3.amazonaws.com/media/x.png)`,
		`![shot](https://ptn-telegram-attachments.ptn.computer/a/photos)`,
		`![](https://pbs.twimg.com/media/FAS2EpKXoAENop?format=png&name=small)`,
	]);

	const refs = collectAttachments(page);

	assertEquals(refs.length, 3);
	assertEquals(refs.every((ref) => ref.kind === 'image'), true);
	// No extension in the path, yet the Markdown image syntax decides.
	assertEquals(
		refs.find((ref) => ref.url.includes('twimg'))?.name,
		'FAS2EpKXoAENop',
	);
});

Deno.test('a third-party non-image link is still only text', () => {
	assertEquals(
		collectAttachments(
			pageOf('p', 'T', ['[deck](https://example.com/slides.pptx)']),
		),
		[],
	);
});

Deno.test('a page cannot make the connector fetch private addresses', () => {
	for (
		const url of [
			'http://127.0.0.1:19387/x.png',
			'http://localhost/x.png',
			'http://10.0.0.5/x.png',
			'http://192.168.1.1/x.png',
			'http://172.20.0.1/x.png',
			'http://169.254.169.254/latest/meta-data',
			'http://[::1]/x.png',
			'file:///etc/passwd',
		]
	) {
		assertEquals(isPrivateAddress(url), true, url);
	}
	assertEquals(
		isPrivateAddress('https://readwise-assets.s3.amazonaws.com/x.png'),
		false,
	);
	// A domain whose name merely starts with an IPv6 prefix is ordinary.
	assertEquals(isPrivateAddress('https://fcbank.example/x.png'), false);
	assertEquals(isPrivateAddress('https://172.32.0.1/x.png'), false);
	assertEquals(
		collectAttachments(pageOf('p', 'T', ['![](http://127.0.0.1:19387/a.png)'])),
		[],
	);
});

Deno.test('a share link that answers with a web page is refused', () => {
	// Dropbox answers a plain share URL with an HTML preview; indexing its
	// navigation text would be worse than indexing nothing.
	const html = new TextEncoder().encode(
		'<!DOCTYPE html><html><body>Preview</body></html>',
	);
	assertEquals(looksLikeHtml(html, 'text/html'), true);
	assertEquals(looksLikeHtml(html, 'application/octet-stream'), true);
	assertEquals(
		looksLikeHtml(new TextEncoder().encode('  <html lang="en">'), ''),
		true,
	);
	assertEquals(
		looksLikeHtml(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), 'image/jpeg'),
		false,
	);
});

Deno.test('collectAttachments dedupes a file embedded twice', () => {
	const page = pageOf('page-1', 'Page', [
		`![](<${FIREBASE}>)`.replace('<', '').replace('>', ''),
		`again ![](${FIREBASE})`,
	]);

	assertEquals(collectAttachments(page).length, 1);
});

Deno.test('collectAttachments is empty when a page has no Roam-hosted files', () => {
	assertEquals(
		collectAttachments(pageOf('p', 'T', ['plain text', '[[link]]'])),
		[],
	);
	assertEquals(collectAttachments(pageOf('p', 'T', [`[x](${DROPBOX})`])), []);
});

/* -------------------------------------------------------------------------- */
/* Identity                                                                   */
/* -------------------------------------------------------------------------- */

Deno.test('attachmentDocId is stable and page-scoped', () => {
	const a = attachmentDocId('page-1', FIREBASE);
	assertEquals(a, attachmentDocId('page-1', FIREBASE));
	// The same file on another page is a different document.
	assertEquals(a === attachmentDocId('page-2', FIREBASE), false);
	assertEquals(a.startsWith('page-1:'), true);
	assertEquals(shortHash('abc'), shortHash('abc'));
	assertEquals(shortHash('abc') === shortHash('abd'), false);
});

/* -------------------------------------------------------------------------- */
/* Planning: the expensive decisions                                          */
/* -------------------------------------------------------------------------- */

Deno.test('a new attachment is queued for extraction', () => {
	const page = pageOf('p1', 'Page', [`![](${FIREBASE})`]);
	const plan = planAttachments(refsOf(page), createInitialState(), {
		enabled: true,
		validators: new Map(),
		now: 1000,
		ocrEnabled: true,
	});

	assertEquals(plan.pending.length, 1);
	assertEquals(plan.unchanged.length, 0);
	assertEquals(plan.removedIds, []);
});

Deno.test('an unchanged validator skips the download entirely', () => {
	const page = pageOf('p1', 'Page', [`![](${FIREBASE})`]);
	const id = attachmentDocId('p1', FIREBASE);
	const state = stateWith({
		[id]: {
			pageUid: 'p1',
			url: FIREBASE,
			docId: id,
			fingerprint: 'etag-1|len-100',
			emitted: true,
			linkVersion: LINK_VERSION,
		},
	}, [id]);

	const plan = planAttachments(refsOf(page), state, {
		enabled: true,
		validators: new Map([[FIREBASE, 'etag-1|len-100']]),
		now: 1000,
		ocrEnabled: true,
	});

	// This is the property that keeps OCR from running on every poll.
	assertEquals(plan.pending.length, 0);
	assertEquals(plan.unchanged.length, 1);
});

Deno.test('a record from an older document shape is rebuilt once', () => {
	// The file is untouched, so only the stored shape version can tell that the
	// document Gety holds predates the link change.
	const page = pageOf('p1', 'Page', [`![](${FIREBASE})`]);
	const id = attachmentDocId('p1', FIREBASE);
	const stale = stateWith({
		[id]: {
			pageUid: 'p1',
			url: FIREBASE,
			docId: id,
			fingerprint: 'etag-1|len-100',
			linkVersion: LINK_VERSION - 1,
		},
	}, [id]);

	const plan = planAttachments(refsOf(page), stale, {
		enabled: true,
		validators: new Map([[FIREBASE, 'etag-1|len-100']]),
		now: 1000,
		ocrEnabled: true,
	});
	assertEquals(plan.pending.length, 1);

	// Current shape plus unchanged validator: skipped again, so the migration
	// costs exactly one pass.
	const current = stateWith({
		[id]: {
			pageUid: 'p1',
			url: FIREBASE,
			docId: id,
			fingerprint: 'etag-1|len-100',
			emitted: true,
			linkVersion: LINK_VERSION,
		},
	}, [id]);
	const settled = planAttachments(refsOf(page), current, {
		enabled: true,
		validators: new Map([[FIREBASE, 'etag-1|len-100']]),
		now: 1000,
		ocrEnabled: true,
	});
	assertEquals(settled.pending.length, 0);
});

Deno.test('a permanently unreadable file is not retried', () => {
	const page = pageOf('p1', 'Page', [`![](${FIREBASE})`]);
	const id = attachmentDocId('p1', FIREBASE);
	// No cooldown: the failure is terminal. Retrying would mean a download and an
	// OCR call on every poll, forever.
	const state = stateWith({
		[id]: {
			pageUid: 'p1',
			url: FIREBASE,
			docId: id,
			fingerprint: '',
			permanent: true,
			error: 'ocr: only 8 non-space characters',
			linkVersion: LINK_VERSION - 1,
		},
	}, [id]);

	const plan = planAttachments(refsOf(page), state, {
		enabled: true,
		validators: new Map(),
		now: 1000,
		ocrEnabled: true,
	});

	assertEquals(plan.pending.length, 0);
	assertEquals(plan.unchanged.length, 1);
});

Deno.test('a changed validator re-extracts', () => {
	const page = pageOf('p1', 'Page', [`![](${FIREBASE})`]);
	const id = attachmentDocId('p1', FIREBASE);
	const state = stateWith({
		[id]: {
			pageUid: 'p1',
			url: FIREBASE,
			docId: id,
			fingerprint: 'etag-1|len-100',
		},
	}, [id]);

	const plan = planAttachments(refsOf(page), state, {
		enabled: true,
		validators: new Map([[FIREBASE, 'etag-2|len-200']]),
		now: 1000,
		ocrEnabled: true,
	});

	assertEquals(plan.pending.length, 1);
});

Deno.test('a failed extraction is not retried before its cooldown', () => {
	const page = pageOf('p1', 'Page', [`![](${FIREBASE})`]);
	const id = attachmentDocId('p1', FIREBASE);
	const state = stateWith({
		[id]: {
			pageUid: 'p1',
			url: FIREBASE,
			docId: id,
			fingerprint: '',
			retryAfter: 5000,
			error: 'quota',
		},
	}, [id]);

	const waiting = planAttachments(refsOf(page), state, {
		enabled: true,
		validators: new Map(),
		now: 1000,
		ocrEnabled: true,
	});
	assertEquals(waiting.pending.length, 0);

	// Once the cooldown has passed the file is attempted again.
	const ready = planAttachments(refsOf(page), state, {
		enabled: true,
		validators: new Map(),
		now: 9000,
		ocrEnabled: true,
	});
	assertEquals(ready.pending.length, 1);
});

Deno.test('a file waiting for OCR is not downloaded again until a key exists', () => {
	const page = pageOf('p1', 'Page', [`![](${FIREBASE})`]);
	const id = attachmentDocId('p1', FIREBASE);
	const state = stateWith({
		[id]: {
			pageUid: 'p1',
			url: FIREBASE,
			docId: id,
			fingerprint: 'f',
			deferred: true,
		},
	}, [id]);

	// Still no key: the record is reused, so nothing is fetched again.
	const waiting = planAttachments(refsOf(page), state, {
		enabled: true,
		validators: new Map(),
		now: 1000,
		ocrEnabled: false,
	});
	assertEquals(waiting.pending.length, 0);

	// A key appeared: the file is queued immediately, with no cooldown to wait.
	const ready = planAttachments(refsOf(page), state, {
		enabled: true,
		validators: new Map(),
		now: 1000,
		ocrEnabled: true,
	});
	assertEquals(ready.pending.length, 1);
});

function refsOf(page: RoamPage) {
	return collectAttachments(page);
}

Deno.test('an attachment whose reference disappeared is removed', () => {
	const id = attachmentDocId('p1', FIREBASE);
	const state = stateWith({
		[id]: {
			pageUid: 'p1',
			url: FIREBASE,
			docId: id,
			fingerprint: 'x',
		},
	}, [id]);

	// The page still exists but no longer embeds the file.
	const plan = planAttachments(
		refsOf(pageOf('p1', 'Page', ['text only'])),
		state,
		{
			enabled: true,
			validators: new Map(),
			now: 1000,
			ocrEnabled: true,
			authoritative: true,
		},
	);

	assertEquals(plan.removedIds, [id]);
	assertEquals(plan.liveIds, []);
});

Deno.test('disabling attachments retires existing documents via official deletes', async () => {
	const id = attachmentDocId('p1', FIREBASE);
	const state = stateWith({
		[id]: {
			pageUid: 'p1',
			url: FIREBASE,
			docId: id,
			fingerprint: 'x',
			kind: 'image',
			emitted: true,
		},
	}, [id]);
	const inputs = syncInputs({
		graph: 'g',
		api_token: 't',
		extract_attachments: false,
	});
	const orphanId = 'db-orphan-disabled-1';
	const frames: { updates: { kind: string; id?: string }[] }[] = [];
	for await (
		const frame of pollAttachments(state, inputs, [], {
			graph: 'g',
			signal: new AbortController().signal,
			pageTitles: new Map(),
			pageUpdatedAt: new Map(),
			openTarget: 'desktop',
			cleanupDatabase: {
				findConnectorIds: () => Promise.resolve(['roam_test']),
				listAttachmentDocIds: (_id: string, scope: string) => {
					assertEquals(scope, 'all');
					return Promise.resolve([orphanId]);
				},
			},
		}, false)
	) frames.push(frame as never);

	assertEquals(frames.length, 1);
	const deleted = frames.flatMap((frame) =>
		frame.updates.filter((u) => u.kind === 'delete').map((u) => u.id)
	);
	assertEquals(new Set(deleted), new Set([id, orphanId]));
	assertEquals(state.attachment_docs, []);
	assertEquals(state.attachments[id], undefined);
});

/* -------------------------------------------------------------------------- */
/* Document shape                                                             */
/* -------------------------------------------------------------------------- */

Deno.test('buildAttachmentDoc opens the Roam block that holds the file', () => {
	const ref = collectAttachments(
		pageOf('page-1', 'Page', [`{{[[pdf]]: ${FIREBASE_PDF}}}`]),
	)[0];
	const doc = buildAttachmentDoc({
		ref,
		text: 'transcribed text',
		method: 'engine',
		pageTitle: 'My Page',
		graph: 'demo',
		fileSize: 4424,
	});

	assertEquals(doc.id, attachmentDocId('page-1', FIREBASE_PDF));
	assertEquals(doc.parent_id, 'page-1');
	assertEquals(doc.doc_type, ATTACHMENT_DOC_TYPE);
	// The body opens with where it came from: a chunk retrieved on its own
	// cannot otherwise be traced back to the page and block it belongs to.
	assertEquals(doc.content_format, 'markdown');
	assertEquals(
		doc.content,
		'> Roam page: [[My Page]]\n> Block: ((page-1-b0))\n\ntranscribed text',
	);
	assertEquals(doc.title, 'scan.pdf — My Page');
	const metadata = doc.metadata as Record<string, unknown>;
	// Roam is where the file's context is; the exact block, not the page top.
	assertEquals(metadata.url, 'roam://#/app/demo/page/page-1-b0');
	assertEquals(metadata.file_url, FIREBASE_PDF);
	assertEquals(
		metadata.page_url,
		'roam://#/app/demo/page/page-1',
	);
	assertEquals(metadata.attachment_kind, 'pdf');
	assertEquals(metadata.extraction, 'engine');
	// The size reported is the file's, not the transcription's length.
	assertEquals(doc.original_file_size, 4424);
});

Deno.test('without a block uid the link falls back to the page', () => {
	// A caller that only has strings (older fixtures, a block with no uid) must
	// still produce a working link rather than an empty one.
	const ref = collectAttachments({
		uid: 'p9',
		blocks: [{ string: `![](${FIREBASE})` }],
	})[0];
	const doc = buildAttachmentDoc({
		ref,
		text: 'x',
		method: 'engine',
		pageTitle: 'P',
		graph: 'g',
		fileSize: 1,
	});
	const metadata = doc.metadata as Record<string, unknown>;
	assertEquals(metadata.url, 'roam://#/app/g/page/p9');
	assertEquals(metadata.file_url, FIREBASE);
});

Deno.test('buildAttachmentDoc falls back to the file name alone', () => {
	const ref = collectAttachments(pageOf('p1', 'T', [`![](${FIREBASE})`]))[0];
	const doc = buildAttachmentDoc({
		ref,
		text: 'x',
		method: 'engine',
		pageTitle: '',
		graph: 'g',
		fileSize: 1,
	});
	assertEquals(doc.title, 'abc.jpg');
});

/* -------------------------------------------------------------------------- */
/* Office routing                                                             */
/* -------------------------------------------------------------------------- */

/* -------------------------------------------------------------------------- */
/* Settings                                                                   */
/* -------------------------------------------------------------------------- */

Deno.test('extraction follows ocr_mode and nothing else', () => {
	const base = {
		namespace: '',
		page_mode: 'full' as const,
		include_daily_notes: true,
		enable_deletes: true,
		rescan_interval_polls: 24,
		extract_attachments: true,
		staging_path: '~/.gety-roam-staging',
		max_staging_files: 10,
		max_file_size_mb: 50,
		native_wait_seconds: 10,
		attachment_poll_cap: 100,
		attachment_concurrency: 12,
		open_target: 'desktop' as const,
	};

	// The engine needs no key and no model name, so the mode is the only
	// switch that can turn extraction off.
	assertEquals(
		engineSettingsFrom({ ...base, ocr_mode: 'off' }).enabled,
		false,
	);
	const images = engineSettingsFrom({ ...base, ocr_mode: 'images' });
	assertEquals(images.enabled, true);
	assertEquals(images.images, true);
	// 'pdf' leaves images alone but still reads documents.
	const documents = engineSettingsFrom({ ...base, ocr_mode: 'pdf' });
	assertEquals(documents.enabled, true);
	assertEquals(documents.images, false);
});

Deno.test('normalizeOcrMode defaults to off and accepts only known modes', () => {
	assertEquals(normalizeOcrMode('images'), 'images');
	assertEquals(normalizeOcrMode('pdf'), 'pdf');
	assertEquals(normalizeOcrMode('off'), 'off');
	// The manifest defaults to off, so an unset or unrecognised value must stay
	// metadata-only rather than start attachment downloads.
	assertEquals(normalizeOcrMode('IMAGES'), 'off');
	assertEquals(normalizeOcrMode(undefined), 'off');
	assertEquals(normalizeOcrMode(3), 'off');
});

/* -------------------------------------------------------------------------- */
/* File-level behaviour                                                       */
/* -------------------------------------------------------------------------- */

/** Swap the global fetch for one answer, and always put it back. */
async function withFetch<T>(
	handler: (url: string, init: RequestInit) => Response | Promise<Response>,
	body: () => Promise<T>,
): Promise<T> {
	const real = globalThis.fetch;
	globalThis.fetch =
		((url: string, init: RequestInit) =>
			Promise.resolve(handler(String(url), init))) as typeof fetch;
	try {
		return await body();
	} finally {
		globalThis.fetch = real;
	}
}

Deno.test('a file that is gone for good is not retried', async () => {
	// 404 means the file was deleted, not that a signed link expired (that is a
	// 403). Retrying it forever is how an attachment queue never drains.
	const result = await withFetch(
		() => new Response('not found', { status: 404 }),
		() => downloadAttachment(FIREBASE, new AbortController().signal),
	);

	assertEquals('permanent' in result, true);
	assertEquals((result as { permanent: boolean }).permanent, true);
});

Deno.test('an expired signed link stays retryable', async () => {
	const result = await withFetch(
		() => new Response('forbidden', { status: 403 }),
		() => downloadAttachment(FIREBASE, new AbortController().signal),
	);

	assertEquals((result as { permanent: boolean }).permanent, false);
});

Deno.test('a file the engine finds empty is answered, not failed', async () => {
	// The engine looked at the file and found no writing. That is a result:
	// nothing will change on a retry, so the file must stop consuming downloads.
	const image = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
	const ref = collectAttachments(pageOf('p1', 'T', [`![](${FIREBASE})`]))[0];

	const result = await extractAttachment(
		ref,
		{ bytes: image, fingerprint: 'etag|1', mimeType: 'image/jpeg' },
		{
			enabled: true,
			images: true,
			native: {
				extract: () =>
					Promise.resolve({ status: 'no_text' as const, text: '' }),
				extractStaged: () => Promise.resolve(null),
			},
		},
		new AbortController().signal,
	);

	assertEquals(result.ok, false);
	if (!result.ok) {
		assertEquals(result.reason, 'engine: the file holds no text');
		assertEquals(result.permanent, true);
	}
});

Deno.test('one block cannot exceed the per-page attachment cap', () => {
	// The cap used to be checked between blocks only, so a single block holding
	// a thousand images turned one poll into a thousand-file batch.
	const links = Array.from(
		{ length: 1000 },
		(_, index) => `![](${FIREBASE}&i=${index})`,
	).join('\n');

	const refs = collectAttachments({ uid: 'p1', blocks: [{ string: links }] });
	assertEquals(refs.length, 200);
});

Deno.test('the local engine supplies the document text', async () => {
	const downloaded = {
		bytes: new Uint8Array([0xff, 0xd8, 0xff]),
		mimeType: 'image/jpeg',
		permanent: false,
		fingerprint: 'etag|9',
	};
	const ref = collectAttachments(pageOf('p1', 'T', [`![](${FIREBASE})`]))[0];
	const asked: { name: string; size: number }[] = [];
	const settings = {
		enabled: true,
		images: true,
		native: {
			extract: (file: { name: string; bytes: Uint8Array }) => {
				asked.push({ name: file.name, size: file.bytes.length });
				return Promise.resolve({
					status: 'completed' as const,
					text: 'NOTICE - Illegal and/or unauthorized use of this device is ' +
						'prohibited and will be prosecuted. Serial MTN-0069-25.',
				});
			},
			extractStaged: () => Promise.resolve(null),
		},
	};

	const result = await extractAttachment(
		ref,
		downloaded,
		settings,
		new AbortController().signal,
	);

	assertEquals(result.ok, true);
	if (result.ok) {
		assertEquals(result.method, 'engine');
		assertEquals(
			result.text,
			'NOTICE - Illegal and/or unauthorized use of this device is ' +
				'prohibited and will be prosecuted. Serial MTN-0069-25.',
		);
	}
	assertEquals(asked, [{ name: ref.name, size: 3 }]);
});

Deno.test('a file that never produced a document is retried after its cooldown', () => {
	// The trap: the bytes did not change, so the validator matches — but the OCR
	// never finished. Treating that as "unchanged" retires the file for good.
	const page = pageOf('p1', 'Page', [`![](${FIREBASE})`]);
	const id = attachmentDocId('p1', FIREBASE);
	const state = stateWith({
		[id]: {
			pageUid: 'p1',
			url: FIREBASE,
			docId: id,
			fingerprint: 'etag-1|len-100',
			// No `emitted`: the extraction was pending when the cooldown started.
			retryAfter: 500,
			linkVersion: LINK_VERSION,
		},
	}, []);

	const plan = planAttachments(refsOf(page), state, {
		enabled: true,
		validators: new Map([[FIREBASE, 'etag-1|len-100']]),
		now: 1000,
		ocrEnabled: true,
	});

	assertEquals(plan.pending.length, 1);
	assertEquals(plan.unchanged.length, 0);
});

Deno.test('a short poll never deletes a document it did not see', () => {
	const id = attachmentDocId('p1', FIREBASE);
	const state = stateWith({
		[id]: {
			pageUid: 'p1',
			url: FIREBASE,
			docId: id,
			fingerprint: 'x',
			emitted: true,
		},
	}, [id]);

	// A short poll reads two pages out of thousands; everything else looks
	// absent, and deleting on that evidence would empty the index every 5 min.
	const plan = planAttachments(
		refsOf(pageOf('p1', 'Page', ['text only'])),
		state,
		{
			enabled: true,
			validators: new Map(),
			now: 1000,
			ocrEnabled: true,
			authoritative: false,
		},
	);

	assertEquals(plan.removedIds, []);
});

Deno.test('dueRetryRefs rebuilds work for records that owe a document', () => {
	const state = createInitialState();
	state.attachments = {
		'a': {
			pageUid: 'p1',
			url: 'https://x.test/a.png',
			docId: 'a',
			fingerprint: '',
			retryAfter: 1,
		},
		'b': {
			pageUid: 'p1',
			url: 'https://x.test/b.pdf',
			docId: 'b',
			fingerprint: 'v',
			emitted: true,
		},
		'c': {
			pageUid: 'p2',
			url: 'https://x.test/c.png',
			docId: 'c',
			fingerprint: 'v',
			permanent: true,
		},
	};

	const refs = dueRetryRefs(state);
	assertEquals(refs.map((ref) => ref.url), ['https://x.test/a.png']);
	assertEquals(refs[0].name, 'a.png');
	assertEquals(refs[0].kind, 'image');
});

Deno.test('a repeated failure backs off further each time', () => {
	assertEquals(cooldownFor(0).retryAfterMs, 15 * 60 * 1000);
	assertEquals(cooldownFor(1).retryAfterMs, 30 * 60 * 1000);
	assertEquals(cooldownFor(2).retryAfterMs, 60 * 60 * 1000);
	// Never past the six hour ceiling, however many attempts pile up.
	assertEquals(cooldownFor(20).retryAfterMs, 6 * 60 * 60 * 1000);
	assertEquals(cooldownFor(0).failures, 1);
	assertEquals(cooldownFor(3).failures, 4);
});

Deno.test('a pending result keeps its own short wait', () => {
	// The engine asked for two minutes; the ladder must not stretch that.
	assertEquals(cooldownFor(5, 2 * 60 * 1000).retryAfterMs, 2 * 60 * 1000);
	assertEquals(cooldownFor(0, 2 * 60 * 1000).retryAfterMs, 2 * 60 * 1000);
});

Deno.test('a file retired for thin text gets another look when the floor drops', () => {
	const page = pageOf('p1', 'Page', [`![](${FIREBASE})`]);
	const id = attachmentDocId('p1', FIREBASE);
	const retired = (error: string) =>
		stateWith({
			[id]: {
				pageUid: 'p1',
				url: FIREBASE,
				docId: id,
				fingerprint: '',
				permanent: true,
				error,
			},
		});
	const plan = (state: RoamState) =>
		planAttachments(refsOf(page), state, {
			enabled: true,
			validators: new Map(),
			now: 1000,
			ocrEnabled: true,
		});

	// 42 characters: under the old floor of 50, over the current one of 24.
	assertEquals(
		plan(retired('engine: only 42 non-space characters')).pending.length,
		1,
	);
	// Still below the floor: nothing to gain from downloading it again.
	assertEquals(
		plan(retired('engine: only 12 non-space characters')).pending.length,
		0,
	);
	// Retired for another reason entirely.
	assertEquals(
		plan(retired('engine: the file holds no text')).pending.length,
		0,
	);
});

Deno.test('a file on an unchanged page is not probed', async () => {
	// The probe exists to notice a file whose bytes changed. A page Gety did not
	// rewrite cannot have gained a file, and Roam gives every re-upload a new
	// URL, so the answer for its old URL is "same fingerprint" every time. With
	// three thousand attachments that was three thousand HEAD requests per poll.
	const url = `${FIREBASE}&unchanged`;
	const page = pageOf('p1', 'Notes', [`![](${url})`]);
	const refs = collectAttachments(page);
	const docId = attachmentDocId('p1', url);
	const state = createInitialState();
	state.attachments[docId] = {
		pageUid: 'p1',
		url,
		docId,
		fingerprint: 'etag|1',
		emitted: true,
		linkVersion: LINK_VERSION,
	};

	const inputs = syncInputs({
		graph: 'g',
		api_token: 't',
		extract_attachments: true,
		ocr_mode: 'images',
	});
	const context = {
		graph: 'g',
		signal: new AbortController().signal,
		pageTitles: new Map([['p1', 'Notes']]),
		pageUpdatedAt: new Map([['p1', null]]),
		openTarget: 'desktop' as const,
	};
	let heads = 0;

	await withFetch((_url, init) => {
		if (init.method === 'HEAD') heads += 1;
		return new Response('not found', { status: 404 });
	}, async () => {
		// Nothing this poll rewrote: no probe, and the stored fingerprint keeps
		// the document exactly as it is.
		for await (
			const frame of pollAttachments(state, inputs, refs, {
				...context,
				changedPages: new Set(['other']),
			}, false)
		) void frame;
		assertEquals(heads, 0);

		// The page did change, so its files are checked once.
		for await (
			const frame of pollAttachments(state, inputs, refs, {
				...context,
				changedPages: new Set(['p1']),
			}, false)
		) void frame;
		assertEquals(heads, 1);
	});
});

Deno.test('a dropped handshake is retried once, immediately', async () => {
	// Firebase Storage answers a burst of connections with the odd `tls
	// handshake eof`. It says nothing about the file, and the next connection
	// usually succeeds — unlike a 404, which is an answer and must not be retried.
	let calls = 0;
	const result = await withFetch(() => {
		calls += 1;
		if (calls === 1) {
			throw new TypeError(
				'error sending request for url (https://x): client error (Connect): tls handshake eof',
			);
		}
		return new Response(new Uint8Array([0xff, 0xd8, 0xff]), {
			status: 200,
			headers: { 'content-type': 'image/jpeg', 'etag': 'e1' },
		});
	}, () => downloadAttachment(FIREBASE, new AbortController().signal));

	assertEquals(calls, 2);
	assertEquals('bytes' in result, true);
});

/* -------------------------------------------------------------------------- */
/* The name a file is staged under                                            */
/* -------------------------------------------------------------------------- */

Deno.test('a media link with no extension is staged as the type it declares', () => {
	// Roam uploads arrive as `…/o/imgs%2Fapp%2Fdemo%2FL0yHqsEqx?alt=media`.
	// The folder indexer types a file by its extension, so a bare hash name is a
	// file no reader claims — and the row the poll waits for never appears.
	const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
	const type = stagedType('L0yHqsEqx', 'image/jpeg', bytes, 'image');

	assertEquals(type.extension, '.jpg');
	assertEquals(type.readable, true);
	assertEquals(
		withStagingExtension('L0yHqsEqx', type.extension),
		'L0yHqsEqx.jpg',
	);
});

Deno.test('the bytes decide the type when the server declares nothing', () => {
	const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
	const pdf = new TextEncoder().encode('%PDF-1.7\n');

	assertEquals(stagedType('download', '', png, 'file').extension, '.png');
	assertEquals(stagedType('download', '', pdf, 'file').extension, '.pdf');
	assertEquals(
		stagedType('download', 'application/octet-stream', png, 'file').extension,
		'.png',
	);
});

Deno.test('a zip is typed by the office directory it carries', () => {
	const docx = new Uint8Array([
		0x50,
		0x4b,
		0x03,
		0x04,
		...new TextEncoder().encode('word/document.xml'),
	]);
	assertEquals(sniffExtension(docx), '.docx');

	const plain = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0]);
	assertEquals(sniffExtension(plain), '.zip');
});

Deno.test('an extension the reader knows is respelled, not kept', () => {
	// `.jpe` is a JPEG with a spelling the indexer does not list.
	assertEquals(
		withStagingExtension('scan.jpe', '.jpg'),
		'scan.jpg',
	);
	assertEquals(
		stagedType('scan.jpe', 'image/jpeg', new Uint8Array(), 'image'),
		{
			extension: '.jpg',
			readable: true,
		},
	);
});

Deno.test('a type no reader claims is retired instead of queued', async () => {
	const movie = new TextEncoder().encode('\0\0\0\x18ftypmp42\0\0\0\0');
	const ref = collectAttachments(
		pageOf('p1', 'T', [`[clip](${FIREBASE})`]),
	)[0];

	const result = await extractAttachment(
		ref,
		{ bytes: movie, fingerprint: 'etag', mimeType: 'video/mp4' },
		{
			enabled: true,
			images: true,
			native: {
				extract: () => Promise.reject(new Error('must not be asked')),
				extractStaged: () => Promise.resolve(null),
			},
		},
		new AbortController().signal,
	);

	assertEquals(result.ok, false);
	if (!result.ok) {
		assertEquals(result.reason, 'engine: no reader for .mp4 files');
		assertEquals(result.permanent, true);
	}
});

Deno.test('a file waiting in staging is asked about, not downloaded again', async () => {
	const url = `${FIREBASE}&retry=1`;
	const id = attachmentDocId('p1', url);
	const state = stateWith({
		[id]: {
			pageUid: 'p1',
			url,
			docId: id,
			fingerprint: 'etag|1',
			retryAfter: 0,
			stagedName: 'aaaa.jpg',
			stagedSize: 12,
		},
	});
	const page = pageOf('p1', 'Page', [`![](${url})`]);
	const refs = refsOf(page);
	const inputs = syncInputs({
		graph: 'g',
		api_token: 't',
		extract_attachments: true,
		ocr_mode: 'images',
		native_wait_seconds: 1,
	});
	let gets = 0;
	const asked: string[] = [];

	await withFetch(() => {
		gets += 1;
		return new Response('should not be fetched', { status: 500 });
	}, async () => {
		const context = {
			graph: 'g',
			signal: new AbortController().signal,
			pageTitles: new Map([['p1', 'Page']]),
			pageUpdatedAt: new Map([['p1', null]]),
			openTarget: 'desktop' as const,
			changedPages: new Set(['other']),
			native: {
				extract: () => Promise.reject(new Error('must not re-download')),
				extractStaged: (name: string) => {
					asked.push(name);
					return Promise.resolve({
						status: 'completed' as const,
						text: 'Receipt total 42.00 EUR paid in full',
					});
				},
			},
		};
		for await (
			const frame of pollAttachments(state, inputs, refs, context, false)
		) void frame;
	});

	assertEquals(asked, ['aaaa.jpg']);
	assertEquals(gets, 0);
	// Written from the copy that was already there: no second download, and the
	// document reports the size the copy has.
	assertEquals(state.attachments[id].emitted, true);
	assertEquals(state.attachments[id].stagedName, undefined);
});

Deno.test('a staged copy that vanished is downloaded again', async () => {
	const url = `${FIREBASE}&retry=2`;
	const id = attachmentDocId('p1', url);
	const state = stateWith({
		[id]: {
			pageUid: 'p1',
			url,
			docId: id,
			fingerprint: 'etag|1',
			retryAfter: 0,
			stagedName: 'gone.jpg',
			stagedSize: 12,
		},
	});
	const page = pageOf('p1', 'Page', [`![](${url})`]);
	const refs = refsOf(page);
	const inputs = syncInputs({
		graph: 'g',
		api_token: 't',
		extract_attachments: true,
		ocr_mode: 'images',
	});
	let gets = 0;

	await withFetch(() => {
		gets += 1;
		return new Response(new Uint8Array([0xff, 0xd8, 0xff, 1]), {
			status: 200,
			headers: { 'content-type': 'image/jpeg', 'etag': 'e2' },
		});
	}, async () => {
		const context = {
			graph: 'g',
			signal: new AbortController().signal,
			pageTitles: new Map([['p1', 'Page']]),
			pageUpdatedAt: new Map([['p1', null]]),
			openTarget: 'desktop' as const,
			changedPages: new Set(['other']),
			native: {
				extract: () =>
					Promise.resolve({
						status: 'completed' as const,
						text: 'Invoice 7 total 12.50 EUR paid by card',
					}),
				extractStaged: () => Promise.resolve(null),
			},
		};
		for await (
			const frame of pollAttachments(state, inputs, refs, context, false)
		) void frame;
	});

	assertEquals(gets, 1);
	assertEquals(state.attachments[id].emitted, true);
});

Deno.test('ocr_mode pdf skips image attachments with zero network requests', async () => {
	const newUrl = `${FIREBASE}&pdf-new-image`;
	const deferredUrl = `${FIREBASE}&pdf-deferred-image`;
	const page = pageOf('p1', 'Page', [
		`![](${newUrl})`,
		`![](${deferredUrl})`,
	]);
	const deferredId = attachmentDocId('p1', deferredUrl);
	const state = stateWith({
		[deferredId]: {
			pageUid: 'p1',
			url: deferredUrl,
			docId: deferredId,
			fingerprint: 'etag|deferred',
			deferred: true,
		},
	});
	const inputs = syncInputs({
		graph: 'g',
		api_token: 't',
		extract_attachments: true,
		ocr_mode: 'pdf',
	});
	let requests = 0;
	let extracted = 0;

	await withFetch(() => {
		requests += 1;
		return new Response(new Uint8Array([0xff, 0xd8, 0xff]), {
			status: 200,
			headers: { 'content-type': 'image/jpeg', 'etag': 'e-img' },
		});
	}, async () => {
		const context = {
			graph: 'g',
			signal: new AbortController().signal,
			pageTitles: new Map([['p1', 'Page']]),
			pageUpdatedAt: new Map([['p1', null]]),
			openTarget: 'desktop' as const,
			changedPages: new Set(['p1']),
			native: {
				extract: () => {
					extracted += 1;
					return Promise.resolve({
						status: 'completed' as const,
						text: 'unexpected image OCR text long enough to index.',
					});
				},
				extractStaged: () => Promise.resolve(null),
			},
		};
		for await (
			const frame of pollAttachments(
				state,
				inputs,
				refsOf(page),
				context,
				false,
			)
		) void frame;
	});

	assertEquals(requests, 0);
	assertEquals(extracted, 0);
	assertEquals(state.attachments[attachmentDocId('p1', newUrl)], undefined);
	// Legacy non-emitted image retry items are retired by the pdf cleanup.
	assertEquals(state.attachments[deferredId], undefined);
});

Deno.test('ocr_mode pdf still downloads and extracts PDF attachments', async () => {
	const pdfUrl = `${FIREBASE_PDF}&pdf-mode-ok`;
	const page = pageOf('p1', 'Page', [`{{[[pdf]]: ${pdfUrl}}}`]);
	const state = createInitialState();
	const inputs = syncInputs({
		graph: 'g',
		api_token: 't',
		extract_attachments: true,
		ocr_mode: 'pdf',
	});
	const pdfBytes = new TextEncoder().encode('%PDF-1.4\npdf body\n');
	const fetched: string[] = [];
	const extracted: { name: string; size: number }[] = [];
	let frames = 0;

	await withFetch((url, init) => {
		fetched.push(`${init.method ?? 'GET'} ${url}`);
		return new Response(pdfBytes, {
			status: 200,
			headers: { 'content-type': 'application/pdf', 'etag': 'etag-pdf' },
		});
	}, async () => {
		const context = {
			graph: 'g',
			signal: new AbortController().signal,
			pageTitles: new Map([['p1', 'Page']]),
			pageUpdatedAt: new Map([['p1', null]]),
			openTarget: 'desktop' as const,
			changedPages: new Set(['p1']),
			native: {
				extract: (file: { name: string; bytes: Uint8Array }) => {
					extracted.push({ name: file.name, size: file.bytes.length });
					return Promise.resolve({
						status: 'completed' as const,
						text: 'PDF attachment extracted text long enough to index.',
					});
				},
				extractStaged: () => Promise.resolve(null),
			},
		};
		for await (
			const frame of pollAttachments(
				state,
				inputs,
				refsOf(page),
				context,
				false,
			)
		) {
			void frame;
			frames += 1;
		}
	});

	assertEquals(fetched, [`GET ${pdfUrl}`]);
	assertEquals(extracted, [{ name: 'scan.pdf', size: pdfBytes.length }]);
	const id = attachmentDocId('p1', pdfUrl);
	assertEquals(state.attachments[id].emitted, true);
	assertEquals(state.attachment_docs, [id]);
	assertEquals(frames, 1);
});

const NOEXT_IMG =
	'https://firebasestorage.googleapis.com/v0/b/firescript-577a2.appspot.com/o/imgs%2Fapp%2Fdemo%2Fnoextimg?alt=media';
const NOEXT_PDF =
	'https://firebasestorage.googleapis.com/v0/b/firescript-577a2.appspot.com/o/imgs%2Fapp%2Fdemo%2Fnoextpdf?alt=media';

function dummyNative(calls?: string[]) {
	return {
		extract: (file: { name: string }) => {
			calls?.push('extract:' + file.name);
			return Promise.reject(new Error('must not extract'));
		},
		extractStaged: (name: string) => {
			calls?.push('staged:' + name);
			return Promise.reject(new Error('must not extract'));
		},
	};
}

Deno.test('pdf cleanup deletes image docs in resumable 200-id frames', async () => {
	const state = createInitialState();
	for (let i = 0; i < 405; i += 1) {
		const url =
			`https://firebasestorage.googleapis.com/v0/b/x/o/imgs%2Fapp%2Fdemo%2Fpic${i}.png`;
		const id = attachmentDocId('p1', url);
		state.attachments[id] = {
			pageUid: 'p1',
			url,
			docId: id,
			fingerprint: `e${i}`,
			kind: 'image',
			emitted: true,
			linkVersion: LINK_VERSION,
		};
		state.attachment_docs.push(id);
	}
	const inputs = syncInputs({
		graph: 'g',
		api_token: 't',
		extract_attachments: true,
		ocr_mode: 'pdf',
	});
	const frames: {
		updates: { kind: string; id?: string }[];
		state?: RoamState;
	}[] = [];
	for await (
		const frame of pollAttachments(state, inputs, [], {
			graph: 'g',
			signal: new AbortController().signal,
			pageTitles: new Map(),
			pageUpdatedAt: new Map(),
			openTarget: 'desktop',
			native: dummyNative(),
		}, false)
	) frames.push(frame as never);

	assertEquals(
		frames.map((f) => f.updates.length),
		[200, 200, 5],
	);
	assertEquals(
		frames.every((f) => f.updates.every((u) => u.kind === 'delete')),
		true,
	);
	assertEquals(
		frames.map((f) => (f.state as RoamState).attachment_docs.length),
		[205, 5, 0],
	);
	assertEquals(state.attachment_docs, []);
	assertEquals(Object.keys(state.attachments), []);
});

Deno.test('pdf cleanup keeps PDFs and resolves suffix-less kinds from page syntax', async () => {
	const state = createInitialState();
	const add = (
		url: string,
		pageUid: string,
		emitted: boolean,
		kind?: 'image' | 'pdf' | 'document' | 'spreadsheet' | 'file',
	) => {
		const id = attachmentDocId(pageUid, url);
		state.attachments[id] = {
			pageUid,
			url,
			docId: id,
			fingerprint: 'f',
			emitted,
			...(kind == null ? {} : { kind }),
		};
		if (emitted) state.attachment_docs.push(id);
		return id;
	};
	const imgExt = add(FIREBASE, 'p1', true);
	const imgNoExt = add(NOEXT_IMG, 'p1', true);
	const pdfExt = add(FIREBASE_PDF, 'p1', true);
	const pdfNoExt = add(NOEXT_PDF, 'p1', true);
	const orphan = add(
		'https://firebasestorage.googleapis.com/v0/b/x/o/imgs%2Fapp%2Fdemo%2Fgone',
		'gone-page',
		true,
	);
	const retryImg = add(`${FIREBASE}&retry`, 'p1', false);
	const blocked = add(`${NOEXT_IMG}&blocked`, 'p1', false);
	state.attachments[blocked].kind = 'image';
	state.attachments[blocked].blockedByOcrMode = true;

	const page = pageOf('p1', 'Page', [
		`![](${FIREBASE})`,
		`![](${NOEXT_IMG})`,
		`{{[[pdf]]: ${FIREBASE_PDF}}}`,
		`{{[[pdf]]: ${NOEXT_PDF}}}`,
		`![](${FIREBASE}&retry)`,
	]);
	const asked: string[][] = [];
	const fakeClient = {
		listPages: (options: { uids?: readonly string[] }) => {
			asked.push([...(options.uids ?? [])]);
			return Promise.resolve(
				(options.uids ?? []).includes('p1') ? [page] : [],
			);
		},
	};
	const inputs = syncInputs({
		graph: 'g',
		api_token: 't',
		extract_attachments: true,
		ocr_mode: 'pdf',
	});
	const deleted: string[] = [];
	for await (
		const frame of pollAttachments(state, inputs, [], {
			graph: 'g',
			signal: new AbortController().signal,
			pageTitles: new Map(),
			pageUpdatedAt: new Map(),
			openTarget: 'desktop',
			native: dummyNative(),
			client: fakeClient as never,
		}, false)
	) {
		for (const update of frame.updates) {
			if (update.kind === 'delete') deleted.push(update.id);
		}
	}
	assertEquals(new Set(deleted), new Set([imgExt, imgNoExt, orphan]));
	assertEquals(
		state.attachment_docs,
		[pdfExt, pdfNoExt].sort(),
	);
	assertEquals(state.attachments[pdfExt].kind, 'pdf');
	assertEquals(state.attachments[pdfNoExt].kind, 'pdf');
	assertEquals(state.attachments[imgExt], undefined);
	assertEquals(state.attachments[retryImg], undefined);
	// A blocked v0.3 marker stays as a skip cache and never downloads again.
	assertEquals(state.attachments[blocked].blockedByOcrMode, true);
	assertEquals(asked.length, 1);
});

Deno.test('off mode deletes all attachment docs and respects enable_deletes', async () => {
	const state = createInitialState();
	const urls = [FIREBASE, FIREBASE_PDF];
	for (const url of urls) {
		const id = attachmentDocId('p1', url);
		state.attachments[id] = {
			pageUid: 'p1',
			url,
			docId: id,
			fingerprint: 'f',
			emitted: true,
		};
		state.attachment_docs.push(id);
	}
	const off = syncInputs({
		graph: 'g',
		api_token: 't',
		extract_attachments: true,
		ocr_mode: 'off',
	});
	// enable_deletes=false leaves everything alone.
	const blockedState = structuredClone(state);
	const quiet = syncInputs({
		graph: 'g',
		api_token: 't',
		extract_attachments: true,
		ocr_mode: 'off',
		enable_deletes: false,
	});
	let quietFrames = 0;
	for await (
		const frame of pollAttachments(blockedState, quiet, [], {
			graph: 'g',
			signal: new AbortController().signal,
			pageTitles: new Map(),
			pageUpdatedAt: new Map(),
			openTarget: 'desktop',
			native: dummyNative(),
		}, false)
	) {
		if (frame.updates.length > 0) quietFrames += 1;
	}
	assertEquals(quietFrames, 0);
	assertEquals(blockedState.attachment_docs.length, 2);

	const deleted: string[] = [];
	for await (
		const frame of pollAttachments(state, off, [], {
			graph: 'g',
			signal: new AbortController().signal,
			pageTitles: new Map(),
			pageUpdatedAt: new Map(),
			openTarget: 'desktop',
			native: dummyNative(),
		}, false)
	) {
		for (const update of frame.updates) {
			if (update.kind === 'delete') deleted.push(update.id);
		}
	}
	assertEquals(deleted.length, 2);
	assertEquals(state.attachment_docs, []);
});

Deno.test('pdf + suffix-less image is sniffed once and never downloaded again', async () => {
	const url = `${NOEXT_IMG}&once`;
	const page = pageOf('p1', 'Page', [`[file](${url})`]);
	const refs = refsOf(page);
	assertEquals(refs[0].kind, 'file');
	const state = createInitialState();
	const inputs = syncInputs({
		graph: 'g',
		api_token: 't',
		extract_attachments: true,
		ocr_mode: 'pdf',
	});
	let gets = 0;
	let engineCalls = 0;

	await withFetch(() => {
		gets += 1;
		return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), {
			status: 200,
			headers: { 'content-type': 'image/jpeg', 'etag': 'e1' },
		});
	}, async () => {
		const context = {
			graph: 'g',
			signal: new AbortController().signal,
			pageTitles: new Map([['p1', 'Page']]),
			pageUpdatedAt: new Map([['p1', null]]),
			openTarget: 'desktop' as const,
			changedPages: new Set(['p1']),
			native: {
				extract: () => {
					engineCalls += 1;
					return Promise.resolve({
						status: 'completed' as const,
						text: 'x'.repeat(30),
					});
				},
				extractStaged: () => Promise.resolve(null),
			},
		};
		for await (
			const frame of pollAttachments(state, inputs, refs, context, false)
		) void frame;
		const id = attachmentDocId('p1', url);
		assertEquals(state.attachments[id].kind, 'image');
		assertEquals(state.attachments[id].blockedByOcrMode, true);
		// A second poll (short poll with due retry refs) must stay silent.
		for await (
			const frame of pollAttachments(state, inputs, refs, context, false)
		) void frame;
	});
	assertEquals(gets, 1);
	assertEquals(engineCalls, 0);
});

Deno.test('extractAttachment blocks sniffed image under pdf and marks kind image', async () => {
	const ref =
		collectAttachments(pageOf('p1', 'Page', [`[file](${NOEXT_IMG})`]))[0];
	assertEquals(ref.kind, 'file');
	let called = 0;
	const result = await extractAttachment(
		ref,
		{
			bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]),
			fingerprint: 'e1',
			mimeType: 'image/jpeg',
		},
		{
			enabled: true,
			images: false,
			native: {
				extract: () => {
					called += 1;
					return Promise.resolve({ status: 'completed' as const, text: 'x' });
				},
				extractStaged: () => Promise.resolve(null),
			},
		},
		new AbortController().signal,
	);
	assertEquals(called, 0);
	assertEquals(result.ok, false);
	if (!result.ok) {
		assertEquals(result.deferred, true);
		assertEquals(result.kind, 'image');
		assertEquals(result.blockedByOcrMode, true);
	}
});

Deno.test('plan wakes deferred images only by ocrImages; dueRetryRefs prefers kind', () => {
	const page = pageOf('p1', 'Page', [`![](${NOEXT_IMG})`]);
	const id = attachmentDocId('p1', NOEXT_IMG);
	const state = stateWith({
		[id]: {
			pageUid: 'p1',
			url: NOEXT_IMG,
			docId: id,
			fingerprint: 'f',
			deferred: true,
			kind: 'image',
		},
	}, []);
	const refs = refsOf(page);
	assertEquals(dueRetryRefs(state)[0].kind, 'image');
	const wait = planAttachments(refs, state, {
		enabled: true,
		validators: new Map(),
		now: 1000,
		ocrEnabled: true,
		ocrImages: false,
	});
	assertEquals(wait.pending.length, 0);
	assertEquals(wait.unchanged.length, 1);
	const wake = planAttachments(refs, state, {
		enabled: true,
		validators: new Map(),
		now: 1000,
		ocrEnabled: true,
		ocrImages: true,
	});
	assertEquals(wake.pending.length, 1);
});

Deno.test('pdf cleanup reads legacy suffix-less pages in bounded listPages batches', async () => {
	const state = createInitialState();
	const total = 41;
	for (let i = 0; i < total; i += 1) {
		const pageUid = `p-${i}`;
		const url = `${NOEXT_IMG}&batch=${i}`;
		const id = attachmentDocId(pageUid, url);
		state.attachments[id] = {
			pageUid,
			url,
			docId: id,
			fingerprint: 'f',
			emitted: true,
		};
		state.attachment_docs.push(id);
	}
	const batches: number[] = [];
	const fakeClient = {
		listPages: (options: { uids?: readonly string[] }) => {
			const uids = options.uids ?? [];
			batches.push(uids.length);
			return Promise.resolve(
				uids.map((uid) =>
					pageOf(uid, uid, [`![](${NOEXT_IMG}&batch=${uid.slice(2)})`])
				),
			);
		},
	};
	const inputs = syncInputs({
		graph: 'g',
		api_token: 't',
		extract_attachments: true,
		ocr_mode: 'pdf',
	});
	let deleted = 0;
	for await (
		const frame of pollAttachments(state, inputs, [], {
			graph: 'g',
			signal: new AbortController().signal,
			pageTitles: new Map(),
			pageUpdatedAt: new Map(),
			openTarget: 'desktop',
			native: dummyNative(),
			client: fakeClient as never,
		}, false)
	) {
		deleted += frame.updates.filter((u) => u.kind === 'delete').length;
	}
	assertEquals(batches, [40, 1]);
	assertEquals(deleted, total);
	assertEquals(state.attachment_docs, []);
});

Deno.test('sniffed suffix-less image is blocked with kind image under off too', async () => {
	const ref =
		collectAttachments(pageOf('p1', 'Page', [`[file](${NOEXT_IMG})`]))[0];
	assertEquals(ref.kind, 'file');
	const result = await extractAttachment(
		ref,
		{
			bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]),
			fingerprint: 'e1',
			mimeType: 'image/jpeg',
		},
		{
			enabled: false,
			images: false,
			native: {
				extract: () => Promise.reject(new Error('must not run')),
				extractStaged: () => Promise.resolve(null),
			},
		},
		new AbortController().signal,
	);
	assertEquals(result.ok, false);
	if (!result.ok) {
		assertEquals(result.deferred, true);
		assertEquals(result.kind, 'image');
		assertEquals(result.blockedByOcrMode, true);
	}
});

Deno.test('SchemaDriftError from the engine is rethrown, not retried as a file failure', async () => {
	const ref = collectAttachments(
		pageOf('p1', 'Page', [`{{[[pdf]]: ${FIREBASE_PDF}}}`]),
	)[0];
	await assertRejects(
		() =>
			extractAttachment(
				ref,
				{
					bytes: new TextEncoder().encode('%PDF-1.4'),
					fingerprint: 'e1',
					mimeType: 'application/pdf',
				},
				{
					enabled: true,
					images: true,
					native: {
						extract: () =>
							Promise.reject(new SchemaDriftError('missing column')),
						extractStaged: () => Promise.resolve(null),
					},
				},
				new AbortController().signal,
			),
		SchemaDriftError,
	);
});

Deno.test('staged suffix-less image is blocked from its staging extension', async () => {
	const ref =
		collectAttachments(pageOf('p1', 'Page', [`[file](${NOEXT_IMG})`]))[0];
	const result = await extractStagedAttachment(
		ref,
		'abc.jpg',
		{
			enabled: true,
			images: false,
			native: {
				extract: () => Promise.reject(new Error('must not run')),
				extractStaged: () => Promise.reject(new Error('must not run')),
			},
		},
		new AbortController().signal,
	);
	assertEquals(result?.ok, false);
	if (result != null && !result.ok) {
		assertEquals(result.deferred, true);
		assertEquals(result.kind, 'image');
		assertEquals(result.blockedByOcrMode, true);
	}
});

Deno.test('pdf cleanup merges read-only DB image orphans with state docs', async () => {
	const stateId = attachmentDocId('p1', FIREBASE);
	const state = stateWith({
		[stateId]: {
			pageUid: 'p1',
			url: FIREBASE,
			docId: stateId,
			fingerprint: 'f',
			kind: 'image',
			emitted: true,
		},
	}, [stateId]);
	const orphanId = 'db-orphan-image-1';
	const calls: { graph?: string; connectorId?: string; scope?: string }[] = [];
	const db = {
		findConnectorIds: (graph: string) => {
			calls.push({ graph });
			return Promise.resolve(['roam_test']);
		},
		listAttachmentDocIds: (connectorId: string, scope: string) => {
			calls.push({ connectorId, scope });
			return Promise.resolve([orphanId]);
		},
	};
	const inputs = syncInputs({
		graph: 'g',
		api_token: 't',
		extract_attachments: true,
		ocr_mode: 'pdf',
	});
	const deleted: string[] = [];
	for await (
		const frame of pollAttachments(state, inputs, [], {
			graph: 'g',
			signal: new AbortController().signal,
			pageTitles: new Map(),
			pageUpdatedAt: new Map(),
			openTarget: 'desktop',
			native: dummyNative(),
			cleanupDatabase: db,
		}, false)
	) {
		for (const update of frame.updates) {
			if (update.kind === 'delete') deleted.push(update.id);
		}
	}
	assertEquals(new Set(deleted), new Set([stateId, orphanId]));
	assertEquals(calls, [
		{ graph: 'g' },
		{ connectorId: 'roam_test', scope: 'image' },
	]);
	assertEquals(state.attachment_docs, []);
	assertEquals(state.attachments[stateId], undefined);
});

Deno.test('cleanup skips DB fallback when multiple Roam connectors match the graph', async () => {
	const stateId = attachmentDocId('p1', FIREBASE);
	const state = stateWith({
		[stateId]: {
			pageUid: 'p1',
			url: FIREBASE,
			docId: stateId,
			fingerprint: 'f',
			kind: 'image',
			emitted: true,
		},
	}, [stateId]);
	let listed = 0;
	const db = {
		findConnectorIds: () => Promise.resolve(['roam_a', 'roam_b']),
		listAttachmentDocIds: () => {
			listed += 1;
			return Promise.resolve(['orphan-image-2']);
		},
	};
	const inputs = syncInputs({
		graph: 'g',
		api_token: 't',
		extract_attachments: true,
		ocr_mode: 'pdf',
	});
	const deleted: string[] = [];
	for await (
		const frame of pollAttachments(state, inputs, [], {
			graph: 'g',
			signal: new AbortController().signal,
			pageTitles: new Map(),
			pageUpdatedAt: new Map(),
			openTarget: 'desktop',
			native: dummyNative(),
			cleanupDatabase: db,
		}, false)
	) {
		for (const update of frame.updates) {
			if (update.kind === 'delete') deleted.push(update.id);
		}
	}
	assertEquals(listed, 0);
	assertEquals(deleted, [stateId]);
});

Deno.test('off cleanup DB fallback deletes all orphans and respects enable_deletes', async () => {
	let finds = 0;
	let scopeSeen = '';
	const db = {
		findConnectorIds: () => {
			finds += 1;
			return Promise.resolve(['roam_test']);
		},
		listAttachmentDocIds: (connectorId: string, scope: string) => {
			scopeSeen = `${connectorId}:${scope}`;
			return Promise.resolve(['orphan-pdf-1']);
		},
	};
	const inputs = syncInputs({
		graph: 'g',
		api_token: 't',
		extract_attachments: true,
		ocr_mode: 'off',
	});
	const state = createInitialState();
	const deleted: string[] = [];
	for await (
		const frame of pollAttachments(state, inputs, [], {
			graph: 'g',
			signal: new AbortController().signal,
			pageTitles: new Map(),
			pageUpdatedAt: new Map(),
			openTarget: 'desktop',
			native: dummyNative(),
			cleanupDatabase: db,
		}, false)
	) {
		for (const update of frame.updates) {
			if (update.kind === 'delete') deleted.push(update.id);
		}
	}
	assertEquals(deleted, ['orphan-pdf-1']);
	assertEquals(scopeSeen, 'roam_test:all');

	const quiet = syncInputs({
		graph: 'g',
		api_token: 't',
		extract_attachments: true,
		ocr_mode: 'off',
		enable_deletes: false,
	});
	let quietFrames = 0;
	for await (
		const frame of pollAttachments(createInitialState(), quiet, [], {
			graph: 'g',
			signal: new AbortController().signal,
			pageTitles: new Map(),
			pageUpdatedAt: new Map(),
			openTarget: 'desktop',
			native: dummyNative(),
			cleanupDatabase: db,
		}, false)
	) {
		if (frame.updates.length > 0) quietFrames += 1;
	}
	assertEquals(quietFrames, 0);
	assertEquals(finds, 1);
});

Deno.test('DB cleanup fallback failure is non-fatal and state cleanup still runs', async () => {
	const stateId = attachmentDocId('p1', FIREBASE);
	const state = stateWith({
		[stateId]: {
			pageUid: 'p1',
			url: FIREBASE,
			docId: stateId,
			fingerprint: 'f',
			kind: 'image',
			emitted: true,
		},
	}, [stateId]);
	const inputs = syncInputs({
		graph: 'g',
		api_token: 't',
		extract_attachments: true,
		ocr_mode: 'pdf',
	});
	const deleted: string[] = [];
	for await (
		const frame of pollAttachments(state, inputs, [], {
			graph: 'g',
			signal: new AbortController().signal,
			pageTitles: new Map(),
			pageUpdatedAt: new Map(),
			openTarget: 'desktop',
			native: dummyNative(),
			cleanupDatabase: {
				findConnectorIds: () => Promise.reject(new Error('db unavailable')),
				listAttachmentDocIds: () => Promise.resolve([]),
			},
		}, false)
	) {
		for (const update of frame.updates) {
			if (update.kind === 'delete') deleted.push(update.id);
		}
	}
	assertEquals(deleted, [stateId]);
	assertEquals(state.attachment_docs, []);
});

async function pathExists(path: string): Promise<boolean> {
	return await Deno.stat(path).then(() => true, () => false);
}

Deno.test('poll entry sweeps stale staging even when attachments are disabled', async () => {
	const dir = await Deno.makeTempDir({ prefix: 'roam-staging-' });
	try {
		const stale = `${dir}/old-image.jpg`;
		const fresh = `${dir}/fresh-image.jpg`;
		await Deno.writeTextFile(stale, 'old');
		await Deno.writeTextFile(fresh, 'fresh');
		const oldTime = new Date(Date.now() - 120_000);
		await Deno.utime(stale, oldTime, oldTime);
		const calls: string[][] = [];
		const fakeGety = (args: string[]) => {
			calls.push(args);
			if (args[0] === 'connector' && args[1] === 'list') {
				return Promise.resolve([{ id: 'folder_3', root_path: dir }]);
			}
			return Promise.resolve(null);
		};
		const inputs = syncInputs({
			graph: 'g',
			api_token: 't',
			staging_path: dir,
			extract_attachments: false,
		});
		for await (
			const frame of pollAttachments(createInitialState(), inputs, [], {
				graph: 'g',
				signal: new AbortController().signal,
				pageTitles: new Map(),
				pageUpdatedAt: new Map(),
				openTarget: 'desktop',
				stagingSweep: { gety: fakeGety },
			}, false)
		) void frame;
		assertEquals(await pathExists(stale), false);
		assertEquals(await pathExists(fresh), true);
		assertEquals(
			calls.some((call) =>
				call[0] === 'connector' && call[1] === 'poll' &&
				call[2] === 'folder_3'
			),
			true,
		);
		assertEquals(calls.some((call) => call[1] === 'add'), false);
	} finally {
		await Deno.remove(dir, { recursive: true }).catch(() => {});
	}
});

Deno.test('poll entry sweeps stale staging with a zero attachment batch', async () => {
	const dir = await Deno.makeTempDir({ prefix: 'roam-staging-batch0-' });
	try {
		const stale = `${dir}/old-image.png`;
		await Deno.writeTextFile(stale, 'old');
		const oldTime = new Date(Date.now() - 120_000);
		await Deno.utime(stale, oldTime, oldTime);
		const calls: string[][] = [];
		const fakeGety = (args: string[]) => {
			calls.push(args);
			if (args[0] === 'connector' && args[1] === 'list') {
				return Promise.resolve([{ id: 'folder_9', root_path: dir }]);
			}
			return Promise.resolve(null);
		};
		const inputs = syncInputs({
			graph: 'g',
			api_token: 't',
			staging_path: dir,
			extract_attachments: true,
			ocr_mode: 'pdf',
		});
		let frames = 0;
		for await (
			const frame of pollAttachments(createInitialState(), inputs, [], {
				graph: 'g',
				signal: new AbortController().signal,
				pageTitles: new Map(),
				pageUpdatedAt: new Map(),
				openTarget: 'desktop',
				native: dummyNative(),
				stagingSweep: { gety: fakeGety },
			}, false)
		) {
			void frame;
			frames += 1;
		}
		assertEquals(frames, 0);
		assertEquals(await pathExists(stale), false);
		assertEquals(
			calls.some((call) =>
				call[0] === 'connector' && call[1] === 'poll' &&
				call[2] === 'folder_9'
			),
			true,
		);
	} finally {
		await Deno.remove(dir, { recursive: true }).catch(() => {});
	}
});

Deno.test('poll entry staging sweep never creates a missing directory or calls gety', async () => {
	const base = await Deno.makeTempDir({ prefix: 'roam-staging-missing-' });
	const missing = `${base}/not-created`;
	try {
		const calls: string[][] = [];
		const inputs = syncInputs({
			graph: 'g',
			api_token: 't',
			staging_path: missing,
			extract_attachments: false,
		});
		for await (
			const frame of pollAttachments(createInitialState(), inputs, [], {
				graph: 'g',
				signal: new AbortController().signal,
				pageTitles: new Map(),
				pageUpdatedAt: new Map(),
				openTarget: 'desktop',
				stagingSweep: {
					gety: (args: string[]) => {
						calls.push(args);
						return Promise.resolve([]);
					},
				},
			}, false)
		) void frame;
		assertEquals(calls, []);
		assertEquals(
			await Deno.stat(missing).then(() => true, () => false),
			false,
		);
	} finally {
		await Deno.remove(base, { recursive: true }).catch(() => {});
	}
});

Deno.test('chunked responses without content-length are capped while streaming', async () => {
	let cancelled = false;
	let pulls = 0;
	const stream = new ReadableStream<Uint8Array>({
		pull(controller) {
			pulls += 1;
			if (pulls > 1000) {
				controller.close();
				return;
			}
			controller.enqueue(new Uint8Array([1, 2, 3, 4]));
		},
		cancel() {
			cancelled = true;
		},
	});
	const result = await withFetch(
		() =>
			new Response(stream, {
				status: 200,
				headers: { 'content-type': 'application/octet-stream' },
			}),
		() => downloadAttachment(FIREBASE, new AbortController().signal, 10),
	);
	assertEquals('permanent' in result, true);
	assertEquals((result as { permanent: boolean }).permanent, true);
	assertEquals(
		(result as { reason: string }).reason.includes('exceeds the fetch limit'),
		true,
	);
	assertEquals(cancelled, true);
});

Deno.test('downloadAttachment rejects with AbortError when the caller cancels', async () => {
	const controller = new AbortController();
	controller.abort();
	let abortError: unknown = null;
	try {
		await downloadAttachment(FIREBASE, controller.signal);
	} catch (error) {
		abortError = error;
	}
	assertEquals((abortError as { name?: string } | null)?.name, 'AbortError');
});

Deno.test('aborting downloads does not pollute failures or retryAfter', async () => {
	const controller = new AbortController();
	const page = pageOf('p1', 'Page', [`![](${FIREBASE})`]);
	const refs = refsOf(page);
	const state = createInitialState();
	const inputs = syncInputs({
		graph: 'g',
		api_token: 't',
		extract_attachments: true,
		ocr_mode: 'images',
	});
	const frames: unknown[] = [];
	await withFetch(
		() => {
			controller.abort();
			return Promise.reject(new DOMException('Aborted', 'AbortError'));
		},
		async () => {
			for await (
				const frame of pollAttachments(state, inputs, refs, {
					graph: 'g',
					signal: controller.signal,
					pageTitles: new Map(),
					pageUpdatedAt: new Map(),
					openTarget: 'desktop',
					native: dummyNative(),
				}, false)
			) {
				frames.push(frame);
			}
		},
	);
	assertEquals(frames.length, 0);
	assertEquals(Object.keys(state.attachments), []);
	assertEquals(state.attachment_docs, []);
});

Deno.test('authoritative attachment removal respects enable_deletes=false', async () => {
	const id = attachmentDocId('p1', FIREBASE);
	const state = stateWith({
		[id]: {
			pageUid: 'p1',
			url: FIREBASE,
			docId: id,
			fingerprint: 'x',
			emitted: true,
			kind: 'image',
			linkVersion: LINK_VERSION,
		},
	}, [id]);
	const inputs = syncInputs({
		graph: 'g',
		api_token: 't',
		extract_attachments: true,
		ocr_mode: 'off',
		enable_deletes: false,
	});
	let framesWithUpdates = 0;
	for await (
		const frame of pollAttachments(state, inputs, [], {
			graph: 'g',
			signal: new AbortController().signal,
			pageTitles: new Map(),
			pageUpdatedAt: new Map(),
			openTarget: 'desktop',
			native: dummyNative(),
		}, true)
	) {
		if (frame.updates.length > 0) framesWithUpdates += 1;
	}
	assertEquals(framesWithUpdates, 0);
	assertEquals(state.attachments[id]?.emitted, true);
	assertEquals(state.attachment_docs, [id]);
});
