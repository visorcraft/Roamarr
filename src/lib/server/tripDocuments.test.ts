import { test, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ctx = vi.hoisted(() => ({ kit: null as never }));
vi.mock('./db', async () => {
	const { freshDb } = await import('../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

import {
	addTripDocument,
	allowedDocumentExtension,
	deleteTripDocument,
	listTripDocuments,
	listSegmentDocuments,
	readTripDocument,
	updateTripDocument,
	updateTripDocumentAction
} from './tripDocuments';
import { GET as getWebDocument } from '../../routes/trips/[id]/documents/[docId]/+server';
import { GET as getMobileDocument, DELETE as deleteMobileDocument } from '../../routes/api/mobile/trips/[id]/documents/[docId]/+server';
import * as attachmentService from './attachments/attachmentService';
import { tripDocuments, trips, users, segments, auditLogs } from './db/mongrelSchema';
import { makeFormEvent } from '../../../tests/eventHelpers';
import { eq, type KitDatabase } from '@visorcraft/mongreldb-kit';
import { makeSyncedUser, makeSyncedTrip, makeShare, streamToBuffer } from '../../../tests/helpers';
import { addSegment } from './segments';
import * as docsRepo from './repositories/tripDocumentsRepo';
import { currentTripRev, subscribeUser, type LiveEvent } from './eventBus';

function fileFromString(s: string, name: string, type: 'image/png' | 'application/pdf' = 'image/png') {
	const prefixes: Record<string, Uint8Array> = {
		'image/png': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		'application/pdf': new Uint8Array([0x25, 0x50, 0x44, 0x46])
	};
	const prefix = prefixes[type]!;
	return new File([Buffer.concat([prefix, Buffer.from(s)])], name, { type });
}

function getKit(): KitDatabase {
	return (ctx as { kit: KitDatabase }).kit;
}

let baseDir: string;
let originalAttachmentsPath: string | undefined;

beforeEach(() => {
	const kit = getKit();
	originalAttachmentsPath = process.env.ATTACHMENTS_PATH;
	baseDir = mkdtempSync(path.join(tmpdir(), 'roamarr-trip-doc-'));
	process.env.ATTACHMENTS_PATH = baseDir;
	kit.deleteFrom(tripDocuments).executeSync();
	kit.deleteFrom(segments).executeSync();
	kit.deleteFrom(trips).executeSync();
	kit.deleteFrom(users).executeSync();
});

afterEach(() => {
	if (existsSync(baseDir)) rmSync(baseDir, { recursive: true, force: true });
	if (originalAttachmentsPath === undefined) {
		delete process.env.ATTACHMENTS_PATH;
	} else {
		process.env.ATTACHMENTS_PATH = originalAttachmentsPath;
	}
});

function seed() {
	const kit = getKit();
	const u = makeSyncedUser(kit, { email: 'docs@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeSyncedTrip(kit, { ownerId: u.id, name: 'T' });
	return { kit, u, t };
}

test('addTripDocument stores trip-level file', async () => {
	const { kit, u, t } = seed();
	const { link, attachment } = await addTripDocument(u.id, t.id, {
		file: fileFromString('qr-code', 'shuttle-qr.png'),
		label: 'Shuttle QR'
	});

	expect(attachment.filename).toBe('shuttle-qr.png');
	expect(link.tripId).toBe(t.id);
	expect(link.segmentId).toBeNull();
	expect(link.label).toBe('Shuttle QR');

	const rows = kit
		.selectFrom(tripDocuments)
		.where(eq(tripDocuments.trip_id, BigInt(t.id)))
		.executeSync();
	expect(rows).toHaveLength(1);

	const listed = listTripDocuments(t.id);
	expect(listed).toHaveLength(1);
	expect(listed[0]!.label).toBe('Shuttle QR');
	expect(listed[0]!.filename).toBe('shuttle-qr.png');
});

test('addTripDocument attaches to a segment', async () => {
	const { u, t } = seed();
	const seg = addSegment(u.id, t.id, {
		type: 'event',
		title: 'Massage',
		localStart: '2026-09-01T09:00',
		startTz: 'Asia/Bangkok'
	});

	const { link } = await addTripDocument(u.id, t.id, {
		file: fileFromString('ticket', 'voucher.pdf', 'application/pdf'),
		segmentId: Number(seg.id),
		label: 'Voucher'
	});

	expect(link.segmentId).toBe(Number(seg.id));
	expect(listSegmentDocuments(Number(seg.id))).toHaveLength(1);
	expect(listTripDocuments(t.id)[0]!.segmentId).toBe(Number(seg.id));
});

test('addTripDocument accepts a GPX track file', async () => {
	const { u, t } = seed();
	const seg = addSegment(u.id, t.id, {
		type: 'event',
		title: 'Hike',
		localStart: '2026-09-01T09:00',
		startTz: 'Asia/Bangkok'
	});
	const gpx = '<gpx version="1.1" creator="t"><trk><trkseg><trkpt lat="1" lon="2" /></trkseg></trk></gpx>';
	const file = new File([gpx], 'trail.gpx', { type: 'text/xml' });
	const { link, attachment } = await addTripDocument(u.id, t.id, {
		file,
		segmentId: Number(seg.id)
	});

	expect(attachment.contentType).toBe('application/gpx+xml');
	expect(link.segmentId).toBe(Number(seg.id));
	const listed = listSegmentDocuments(Number(seg.id));
	expect(listed).toHaveLength(1);
	expect(listed[0]!.contentType).toBe('application/gpx+xml');
});

test('addTripDocument rejects segment from another trip', async () => {
	const { kit, u, t } = seed();
	const other = makeSyncedTrip(kit, { ownerId: u.id, name: 'Other' });
	const seg = addSegment(u.id, other.id, {
		type: 'note',
		title: 'N',
		localStart: '2026-09-01T09:00',
		startTz: 'UTC'
	});

	await expect(
		addTripDocument(u.id, t.id, {
			file: fileFromString('x', 'x.png'),
			segmentId: Number(seg.id)
		})
	).rejects.toMatchObject({ status: 400 });
});

test('readTripDocument decrypts payload', async () => {
	const { u, t } = seed();
	const { link } = await addTripDocument(u.id, t.id, {
		file: fileFromString('secret voucher', 'v.png')
	});
	const { stream, record } = await readTripDocument(u.id, link.id);
	const out = await streamToBuffer(stream);
	expect(record.filename).toBe('v.png');
	expect(out.toString('utf8')).toContain('secret voucher');
});

test('deleteTripDocument removes link', async () => {
	const { kit, u, t } = seed();
	const { link } = await addTripDocument(u.id, t.id, {
		file: fileFromString('gone', 'g.png')
	});
	await deleteTripDocument(u.id, link.id);
	expect(
		kit.selectFrom(tripDocuments).where(eq(tripDocuments.id, BigInt(link.id))).executeSync()[0]
	).toBeUndefined();
	await expect(readTripDocument(u.id, link.id)).rejects.toMatchObject({ status: 404 });
});

test('non-editor cannot upload', async () => {
	const { kit, u, t } = seed();
	const other = makeSyncedUser(kit, { email: 'other@x.c', passwordHash: 'x', displayName: 'O' });
	await expect(
		addTripDocument(other.id, t.id, { file: fileFromString('x', 'x.png') })
	).rejects.toMatchObject({ status: 404 });
});

test('read share can download but not upload', async () => {
	const { kit, u, t } = seed();
	const viewer = makeSyncedUser(kit, { email: 'v@x.c', passwordHash: 'x', displayName: 'V' });
	makeShare(kit, { tripId: t.id, sharedWithUserId: viewer.id, permission: 'read' });
	const { link } = await addTripDocument(u.id, t.id, {
		file: fileFromString('shared', 's.png')
	});
	const { stream } = await readTripDocument(viewer.id, link.id);
	expect((await streamToBuffer(stream)).toString('utf8')).toContain('shared');
	await expect(
		addTripDocument(viewer.id, t.id, { file: fileFromString('no', 'n.png') })
	).rejects.toMatchObject({ status: 404 });
});

test('addTripDocument publishes exactly one trip change', async () => {
	const { u, t } = seed();
	const before = currentTripRev(t.id);
	const events: LiveEvent[] = [];
	const unsubscribe = subscribeUser(u.id, (e) => events.push(e));
	expect(unsubscribe).not.toBeNull();
	try {
		await addTripDocument(u.id, t.id, { file: fileFromString('qr', 'boarding.png') });
	} finally {
		unsubscribe!();
	}
	expect(currentTripRev(t.id)).toBe(before + 1);
	expect(events).toEqual([{ type: 'trip', id: t.id, rev: before + 1, origin: null }]);
});

test('deleteTripDocument publishes exactly one trip change', async () => {
	const { u, t } = seed();
	const { link } = await addTripDocument(u.id, t.id, {
		file: fileFromString('gone', 'g.png')
	});
	const before = currentTripRev(t.id);
	const events: LiveEvent[] = [];
	const unsubscribe = subscribeUser(u.id, (e) => events.push(e));
	expect(unsubscribe).not.toBeNull();
	try {
		await deleteTripDocument(u.id, link.id);
	} finally {
		unsubscribe!();
	}
	expect(currentTripRev(t.id)).toBe(before + 1);
	expect(events).toEqual([{ type: 'trip', id: t.id, rev: before + 1, origin: null }]);
});

test('rejected document uploads publish nothing', async () => {
	const { u, t } = seed();
	const before = currentTripRev(t.id);
	await expect(
		addTripDocument(u.id, t.id, {
			file: fileFromString('x', 'x.png'),
			segmentId: 999999
		})
	).rejects.toMatchObject({ status: 400 });
	expect(currentTripRev(t.id)).toBe(before);
});

test('deleteTripDocumentLink publishes nothing when the link does not exist', () => {
	const { t } = seed();
	const before = currentTripRev(t.id);
	expect(docsRepo.deleteTripDocumentLink(999999)).toBe(false);
	expect(currentTripRev(t.id)).toBe(before);
});

test('allowedDocumentExtension keeps receipt and track suffixes and drops the rest', () => {
	expect(allowedDocumentExtension('boarding.PDF')).toBe('.pdf');
	expect(allowedDocumentExtension('photo.jpg')).toBe('.jpg');
	expect(allowedDocumentExtension('photo.JPEG')).toBe('.jpeg');
	expect(allowedDocumentExtension('scan.png')).toBe('.png');
	expect(allowedDocumentExtension('shot.webp')).toBe('.webp');
	expect(allowedDocumentExtension('trail.gpx')).toBe('.gpx');
	expect(allowedDocumentExtension('setup.exe')).toBeUndefined();
	expect(allowedDocumentExtension('page.html')).toBeUndefined();
	expect(allowedDocumentExtension('noext')).toBeUndefined();
});

test('updateTripDocument updates label, notes, and segment, audits, and publishes', async () => {
	const { kit, u, t } = seed();
	const seg = addSegment(u.id, t.id, {
		type: 'event',
		title: 'Museum',
		localStart: '2026-09-01T09:00',
		startTz: 'UTC'
	});
	const { link } = await addTripDocument(u.id, t.id, {
		file: fileFromString('voucher', 'voucher.pdf', 'application/pdf'),
		label: 'Old',
		notes: 'Before'
	});
	const before = currentTripRev(t.id);
	const updated = await updateTripDocument(u.id, link.id, {
		label: '  New label  ',
		notes: '  After  ',
		segmentId: Number(seg.id)
	});
	expect(updated.label).toBe('New label');
	expect(updated.notes).toBe('After');
	expect(updated.segmentId).toBe(Number(seg.id));
	expect(currentTripRev(t.id)).toBe(before + 1);
	const logs = kit.selectFrom(auditLogs).where(eq(auditLogs.user_id, BigInt(u.id))).executeSync();
	expect(logs.some((row) => row.action === 'update' && row.entity_type === 'trip_document')).toBe(true);
});

test('updateTripDocument rejects a segment from another trip and an overlong label', async () => {
	const { kit, u, t } = seed();
	const other = makeSyncedTrip(kit, { ownerId: u.id, name: 'Other' });
	const seg = addSegment(u.id, other.id, {
		type: 'note',
		title: 'N',
		localStart: '2026-09-01T09:00',
		startTz: 'UTC'
	});
	const { link } = await addTripDocument(u.id, t.id, { file: fileFromString('x', 'x.png'), label: 'Keep' });
	await expect(updateTripDocument(u.id, link.id, { segmentId: Number(seg.id) })).rejects.toMatchObject({
		status: 400
	});
	await expect(updateTripDocument(u.id, link.id, { label: 'y'.repeat(201) })).rejects.toMatchObject({
		status: 400
	});
	expect(docsRepo.getTripDocumentLinkById(link.id)?.label).toBe('Keep');
	expect(docsRepo.getTripDocumentLinkById(link.id)?.segmentId).toBeNull();
});

test('updateTripDocumentAction saves metadata and redirects to the documents tab', async () => {
	const { u, t } = seed();
	const seg = addSegment(u.id, t.id, {
		type: 'event',
		title: 'Dinner',
		localStart: '2026-09-02T19:00',
		startTz: 'UTC'
	});
	const { link } = await addTripDocument(u.id, t.id, {
		file: fileFromString('note', 'note.png'),
		label: 'Draft'
	});
	const event = makeFormEvent(u, { id: String(t.id) }, {
		documentId: String(link.id),
		label: 'Final',
		notes: 'Window seat',
		segmentId: String(seg.id)
	});
	await expect(updateTripDocumentAction(event)).rejects.toMatchObject({
		status: 303,
		location: `/trips/${t.id}?tab=documents#documents`
	});
	const stored = docsRepo.getTripDocumentLinkById(link.id);
	expect(stored?.label).toBe('Final');
	expect(stored?.notes).toBe('Window seat');
	expect(stored?.segmentId).toBe(Number(seg.id));

	const invalid = makeFormEvent(u, { id: String(t.id) }, {
		documentId: String(link.id),
		label: 'z'.repeat(201),
		notes: 'ok'
	});
	const failed = (await updateTripDocumentAction(invalid)) as { status: number; data: { errors?: Record<string, string> } };
	expect(failed.status).toBe(400);
	expect(failed.data.errors?.label).toBeDefined();
});

test('readTripDocument rejects a mismatched trip before opening a stream', async () => {
	const { kit, u, t } = seed();
	const other = makeSyncedTrip(kit, { ownerId: u.id, name: 'Other' });
	const { link } = await addTripDocument(u.id, t.id, { file: fileFromString('secret', 'secret.png') });
	const spy = vi.spyOn(attachmentService, 'readAttachmentStream');
	await expect(readTripDocument(u.id, link.id, other.id)).rejects.toMatchObject({ status: 404 });
	expect(spy).not.toHaveBeenCalled();
	spy.mockRestore();
});

function documentEvent(user: { id: number }, tripId: number, docId: number, search = '') {
	const url = new URL(`http://localhost/trips/${tripId}/documents/${docId}${search}`);
	return {
		locals: { user },
		params: { id: String(tripId), docId: String(docId) },
		url,
		request: new Request(url, { method: 'GET' })
	} as any;
}

test('document downloads keep the stored extension and mobile delete does not open a stream', async () => {
	const { kit, u, t } = seed();
	const other = makeSyncedTrip(kit, { ownerId: u.id, name: 'Other' });
	const pdf = fileFromString('pdf', 'pass.pdf', 'application/pdf');
	const { link } = await addTripDocument(u.id, t.id, { file: pdf, label: 'Boarding pass' });
	const gpxBody = '<gpx version="1.1"><trk></trk></gpx>';
	const gpx = new File([gpxBody], 'hike.gpx', { type: 'text/xml' });
	const { link: gpxLink, attachment: gpxAttachment } = await addTripDocument(u.id, t.id, {
		file: gpx,
		label: 'Trail'
	});

	const webPdf = await getWebDocument(documentEvent(u, t.id, link.id));
	expect(webPdf.status).toBe(200);
	expect(webPdf.headers.get('content-length')).toBe(String(pdf.size));
	expect(webPdf.headers.get('cache-control')).toBe('private, no-store');
	expect(webPdf.headers.get('content-disposition')).toContain('inline;');
	expect(webPdf.headers.get('content-disposition')).toContain('Boarding pass.pdf');
	await webPdf.arrayBuffer();

	const webDownload = await getWebDocument(documentEvent(u, t.id, link.id, '?download=1'));
	expect(webDownload.headers.get('content-disposition')).toContain('attachment;');
	expect(webDownload.headers.get('content-disposition')).toContain('.pdf');
	await webDownload.arrayBuffer();

	const webGpx = await getWebDocument(documentEvent(u, t.id, gpxLink.id));
	expect(webGpx.headers.get('content-disposition')).toContain('attachment;');
	expect(webGpx.headers.get('content-disposition')).toContain('Trail.gpx');
	expect(webGpx.headers.get('content-length')).toBe(String(gpxAttachment.sizeBytes));
	expect(webGpx.headers.get('cache-control')).toBe('private, no-store');
	await webGpx.arrayBuffer();

	const mobilePdf = await getMobileDocument(documentEvent(u, t.id, link.id));
	expect(mobilePdf.headers.get('content-disposition')).toContain('Boarding pass.pdf');
	expect(mobilePdf.headers.get('content-length')).toBe(String(pdf.size));
	expect(mobilePdf.headers.get('cache-control')).toBe('private, no-store');
	await mobilePdf.arrayBuffer();

	const mobileGpx = await getMobileDocument(documentEvent(u, t.id, gpxLink.id));
	expect(mobileGpx.headers.get('content-disposition')).toContain('Trail.gpx');
	await mobileGpx.arrayBuffer();

	const spy = vi.spyOn(attachmentService, 'readAttachmentStream');
	await expect(getWebDocument(documentEvent(u, other.id, link.id))).rejects.toMatchObject({ status: 404 });
	expect(spy).not.toHaveBeenCalled();

	const removed = await deleteMobileDocument({
		...documentEvent(u, t.id, gpxLink.id),
		request: new Request(`http://localhost/api/mobile/trips/${t.id}/documents/${gpxLink.id}`, { method: 'DELETE' })
	});
	expect(removed.status).toBe(204);
	expect(spy).not.toHaveBeenCalled();
	expect(docsRepo.getTripDocumentLinkById(gpxLink.id)).toBeNull();
	spy.mockRestore();
});
