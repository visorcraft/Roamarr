import { test, expect, describe, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ctx = vi.hoisted(() => ({ kit: null as never }));
vi.mock('../db', async () => {
	const { freshDb } = await import('../../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

import {
	createAttachment,
	readAttachmentStream,
	deleteAttachment
} from './attachmentService';
import { attachments as attachmentsTable, auditLogs } from '../db/mongrelSchema';
import { and, eq, type KitDatabase } from '@visorcraft/mongreldb-kit';
import { makeSyncedUser, streamToBuffer } from '../../../../tests/helpers';
import * as attachmentStorage from './attachmentStorage';
import * as repo from './attachmentRepo';

function getKit(): KitDatabase {
	return (ctx as { kit: KitDatabase }).kit;
}

describe('attachmentService', () => {
	let baseDir: string;
	let userId: number;
	let emailCounter = 0;
	let originalAttachmentsPath: string | undefined;

	beforeEach(() => {
		originalAttachmentsPath = process.env.ATTACHMENTS_PATH;
		baseDir = mkdtempSync(path.join(tmpdir(), 'roamarr-svc-'));
		process.env.ATTACHMENTS_PATH = baseDir;
		const kit = getKit();
		kit.deleteFrom(attachmentsTable).executeSync();
		kit.deleteFrom(auditLogs).executeSync();
		const u = makeSyncedUser(kit, {
			email: `a${emailCounter++}@b.c`,
			passwordHash: 'x',
			displayName: 'A'
		});
		userId = Number(u.id);
	});

	afterEach(() => {
		if (existsSync(baseDir)) rmSync(baseDir, { recursive: true, force: true });
		if (originalAttachmentsPath === undefined) {
			delete process.env.ATTACHMENTS_PATH;
		} else {
			process.env.ATTACHMENTS_PATH = originalAttachmentsPath;
		}
	});

	const MAGIC_PREFIX: Record<string, Uint8Array> = {
		'application/pdf': new Uint8Array([0x25, 0x50, 0x44, 0x46]),
		'image/png': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		'image/jpeg': new Uint8Array([0xff, 0xd8, 0xff]),
		'image/webp': new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x12, 0x34, 0x56, 0x78, 0x57, 0x45, 0x42, 0x50])
	};

	function fileFromString(s: string, name: string, type: string) {
		const prefix = MAGIC_PREFIX[type];
		if (!prefix) return new File([s], name, { type });
		const body = typeof s === 'string' ? Buffer.from(s) : s;
		return new File([Buffer.concat([prefix, body])], name, { type });
	}

	test('createAttachment stores metadata and ciphertext', async () => {
		const file = fileFromString('hello', 'note.pdf', 'application/pdf');
		const att = await createAttachment({ ownerId: userId, file, context: { kind: 'test' } });
		expect(att.filename).toBe('note.pdf');
		expect(att.contentType).toBe('application/pdf');
		expect(att.sizeBytes).toBe(9); // 4-byte PDF magic + 'hello'
		expect(att.storageKey).toBeTruthy();
	});

	test('readAttachmentStream decrypts the stored file', async () => {
		const file = fileFromString('round trip', 'note.pdf', 'application/pdf');
		const att = await createAttachment({ ownerId: userId, file, context: { kind: 'test' } });
		const { stream } = await readAttachmentStream(att.id);
		const out = await streamToBuffer(stream);
		expect(out.toString('utf8')).toBe('%PDFround trip');
	});

	test('deleteAttachment removes row and ciphertext', async () => {
		const file = fileFromString('x', 'x.pdf', 'application/pdf');
		const att = await createAttachment({ ownerId: userId, file, context: { kind: 'test' } });
		await deleteAttachment(att.id);
		const kit = getKit();
		const rows = kit.selectFrom(attachmentsTable).where(eq(attachmentsTable.id, BigInt(att.id))).executeSync();
		expect(rows).toHaveLength(0);
	});

	test('rejects disallowed content types', async () => {
		const file = fileFromString('x', 'x.exe', 'application/x-msdownload');
		await expect(createAttachment({ ownerId: userId, file, context: {} })).rejects.toMatchObject({ status: 400 });
	});

	test('rejects content type mismatched to file bytes', async () => {
		const file = new File(['not a real pdf'], 'fake.pdf', { type: 'application/pdf' });
		await expect(createAttachment({ ownerId: userId, file, context: {} })).rejects.toMatchObject({ status: 400 });
	});

	test('accepts a WebP header with nonzero RIFF size bytes', async () => {
		const file = fileFromString('image data', 'image.webp', 'image/webp');
		const attachment = await createAttachment({ ownerId: userId, file, context: {} });
		expect(attachment.contentType).toBe('image/webp');
	});

	test.each(['WAVE', 'AVI ', 'ACON'])('rejects RIFF type "%s" labeled as WebP', async (format) => {
		const file = new File([`RIFF\x12\x34\x56\x78${format}`], 'fake.webp', { type: 'image/webp' });
		await expect(createAttachment({ ownerId: userId, file, context: {} })).rejects.toMatchObject({ status: 400 });
	});

	test.each([4, 11])('rejects a WebP header truncated to %i bytes', async (length) => {
		const header = Buffer.from(MAGIC_PREFIX['image/webp']!.subarray(0, length));
		const file = new File([header], 'truncated.webp', { type: 'image/webp' });
		await expect(createAttachment({ ownerId: userId, file, context: {} })).rejects.toMatchObject({ status: 400 });
	});

	test('accepts files larger than the old 10 MB cap and round-trips every byte', async () => {
		const body = Buffer.alloc(25 * 1024 * 1024 + 7, 0x78);
		const file = fileFromString(body as unknown as string, 'big.pdf', 'application/pdf');
		const row = await createAttachment({ ownerId: userId, file, context: {} });
		expect(row.sizeBytes).toBe(file.size);
		const { stream } = await readAttachmentStream(row.id);
		const back = await streamToBuffer(stream);
		expect(back.length).toBe(file.size);
		expect(back.subarray(0, 4).toString('latin1')).toBe('%PDF');
		expect(back.subarray(-16).equals(body.subarray(-16))).toBe(true);
	});

	test('readAttachmentStream returns 404 for missing attachment', async () => {
		await expect(readAttachmentStream(999999)).rejects.toMatchObject({ status: 404 });
	});

	test('deleteAttachment returns 404 for missing attachment', async () => {
		await expect(deleteAttachment(999999)).rejects.toMatchObject({ status: 404 });
	});

	test('deleteAttachment removes the ciphertext file from disk', async () => {
		const file = fileFromString('disk test', 'disk.pdf', 'application/pdf');
		const att = await createAttachment({ ownerId: userId, file, context: { kind: 'test' } });
		const cipherPath = attachmentStorage.attachmentPath(att.storageKey, baseDir);
		expect(existsSync(cipherPath)).toBe(true);

		await deleteAttachment(att.id);

		expect(existsSync(cipherPath)).toBe(false);
	});

	test('accepts a valid GPX file and normalizes its content type', async () => {
		const gpx = '<?xml version="1.0" encoding="UTF-8"?><gpx version="1.1" creator="t"><trk><trkseg><trkpt lat="1" lon="2" /></trkseg></trk></gpx>';
		const file = new File([gpx], 'hike.gpx', { type: 'application/gpx+xml' });
		const att = await createAttachment({ ownerId: userId, file, context: { kind: 'test' } });
		expect(att.filename).toBe('hike.gpx');
		expect(att.contentType).toBe('application/gpx+xml');

		const { stream } = await readAttachmentStream(att.id);
		const out = await streamToBuffer(stream);
		expect(out.toString('utf8')).toBe(gpx);
	});

	test('accepts GPX sent as text/xml or octet-stream when the name ends in .gpx', async () => {
		const gpx = '<gpx version="1.1" creator="t" />';
		for (const type of ['text/xml', 'application/xml', 'application/octet-stream', '']) {
			const file = new File([gpx], 'track.gpx', { type });
			const att = await createAttachment({ ownerId: userId, file, context: { kind: 'test' } });
			expect(att.contentType).toBe('application/gpx+xml');
		}
	});

	test('accepts a BOM and XML declaration before the <gpx> root', async () => {
		const gpx = '\uFEFF<?xml version="1.0"?>\n  <gpx version="1.1" creator="t" />';
		const file = new File([gpx], 'bom.gpx', { type: 'application/gpx+xml' });
		const att = await createAttachment({ ownerId: userId, file, context: { kind: 'test' } });
		expect(att.contentType).toBe('application/gpx+xml');
	});

	test('rejects HTML renamed to .gpx', async () => {
		const file = new File(['<html><body>pwn</body></html>'], 'evil.gpx', { type: 'text/xml' });
		await expect(createAttachment({ ownerId: userId, file, context: {} })).rejects.toMatchObject({ status: 400 });
	});

	test('rejects XML without a <gpx> root', async () => {
		const file = new File(['<?xml version="1.0"?><feed><entry /></feed>'], 'feed.gpx', { type: 'application/xml' });
		await expect(createAttachment({ ownerId: userId, file, context: {} })).rejects.toMatchObject({ status: 400 });
	});

	test('rejects lookalike roots such as <gpxx>', async () => {
		const file = new File(['<gpxx />'], 'fake.gpx', { type: 'application/gpx+xml' });
		await expect(createAttachment({ ownerId: userId, file, context: {} })).rejects.toMatchObject({ status: 400 });
	});

	test('rejects GPX content types without a .gpx file name', async () => {
		const file = new File(['<gpx version="1.1" creator="t" />'], 'track.xml', { type: 'application/gpx+xml' });
		await expect(createAttachment({ ownerId: userId, file, context: {} })).rejects.toMatchObject({ status: 400 });
	});

	test('rejects GPX with DOCTYPE/ENTITY XXE payloads', async () => {
		const payloads = [
			'<?xml version="1.0"?><!DOCTYPE gpx [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]><gpx version="1.1" creator="t">&xxe;</gpx>',
			'<!DOCTYPE gpx><gpx version="1.1" creator="t" />',
			'<gpx version="1.1" creator="t"><!ENTITY xxe SYSTEM "file:///etc/passwd"></gpx>'
		];
		for (const payload of payloads) {
			const file = new File([payload], 'evil.gpx', { type: 'application/gpx+xml' });
			await expect(createAttachment({ ownerId: userId, file, context: {} })).rejects.toMatchObject({ status: 400 });
		}
	});

	test('rejects GPX files containing <script> tags', async () => {
		const payloads = [
			'<gpx version="1.1" creator="t"><script>alert(1)</script></gpx>',
			'<gpx version="1.1" creator="t" /><script>alert(1)</script>'
		];
		for (const payload of payloads) {
			const file = new File([payload], 'evil.gpx', { type: 'application/gpx+xml' });
			await expect(createAttachment({ ownerId: userId, file, context: {} })).rejects.toMatchObject({ status: 400 });
		}
	});

	test('rejects truncated GPX without a closing </gpx>', async () => {
		const payload = '<gpx version="1.1"><trk><trkseg><trkpt lat="1" lon="2" /></trkseg>';
		const file = new File([payload], 'truncated.gpx', { type: 'application/gpx+xml' });
		await expect(createAttachment({ ownerId: userId, file, context: {} })).rejects.toMatchObject({ status: 400 });
	});

	test('accepts GPX with an XML comment before the root element', async () => {
		const payloads = [
			'<?xml version="1.0" encoding="UTF-8"?>\n<!-- generated by tool -->\n<gpx version="1.1" creator="t"><trk><trkseg><trkpt lat="1" lon="2" /></trkseg></trk></gpx>',
			'<!-- generated by tool -->\n<gpx version="1.1" creator="t" />'
		];
		for (const payload of payloads) {
			const file = new File([payload], 'comment.gpx', { type: 'application/gpx+xml' });
			const att = await createAttachment({ ownerId: userId, file, context: { kind: 'test' } });
			expect(att.contentType).toBe('application/gpx+xml');
		}
	});

	test('createAttachment writes an audit log entry', async () => {
		const file = fileFromString('audit', 'audit.pdf', 'application/pdf');
		const att = await createAttachment({ ownerId: userId, file, context: { kind: 'test' } });

		const kit = getKit();
		const logs = kit
			.selectFrom(auditLogs)
			.where(
				and(
					eq(auditLogs.action, 'create'),
					eq(auditLogs.entity_type, 'attachment'),
					eq(auditLogs.entity_id, BigInt(att.id))
				)
			)
			.executeSync();
		expect(logs).toHaveLength(1);
		expect(logs[0].user_id).toBe(BigInt(userId));
	});

	test('deleteAttachment writes an audit log entry', async () => {
		const file = fileFromString('audit', 'audit.pdf', 'application/pdf');
		const att = await createAttachment({ ownerId: userId, file, context: { kind: 'test' } });
		await deleteAttachment(att.id);

		const kit = getKit();
		const logs = kit
			.selectFrom(auditLogs)
			.where(
				and(
					eq(auditLogs.action, 'delete'),
					eq(auditLogs.entity_type, 'attachment'),
					eq(auditLogs.entity_id, BigInt(att.id))
				)
			)
			.executeSync();
		expect(logs).toHaveLength(1);
		expect(logs[0].user_id).toBe(BigInt(userId));
	});

	function countFilesRecursively(dir: string): number {
		let count = 0;
		for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
			if (entry.isFile()) count++;
		}
		return count;
	}

	test('cleans up staged ciphertext file when DB insert fails', async () => {
		vi.spyOn(repo, 'createAttachment').mockImplementationOnce(() => {
			throw new Error('db boom');
		});
		const abortSpy = vi.spyOn(attachmentStorage, 'abortAttachment');

		const file = fileFromString('staging', 'staging.pdf', 'application/pdf');
		await expect(
			createAttachment({ ownerId: userId, file, context: { kind: 'test' } })
		).rejects.toThrow('db boom');

		expect(abortSpy).toHaveBeenCalledTimes(1);
		expect(countFilesRecursively(baseDir)).toBe(0);
	});

	test('cleans up temp ciphertext when encryption fails', async () => {
		const file = fileFromString('x', 'big.png', 'image/png');
		let sent = false;
		const failingStream = new ReadableStream<Uint8Array<ArrayBuffer>>({
			pull(controller) {
				if (!sent) {
					sent = true;
					controller.enqueue(new Uint8Array(Buffer.alloc(3 * 64 * 1024, 0x78)));
					return;
				}
				controller.error(new Error('upload interrupted'));
			}
		});
		file.stream = () => failingStream;

		await expect(
			createAttachment({ ownerId: userId, file, context: {} })
		).rejects.toThrow('upload interrupted');

		expect(countFilesRecursively(baseDir)).toBe(0);
	});

	test('createAttachment rolls back the DB row and staging file if commitAttachment fails', async () => {
		const original = repo.createAttachment;
		const spy = vi.spyOn(repo, 'createAttachment').mockImplementation((input) => {
			const row = original(input);
			const finalPath = attachmentStorage.attachmentPath(row.storageKey, baseDir);
			mkdirSync(finalPath, { recursive: true });
			writeFileSync(path.join(finalPath, 'block'), 'x');
			return row;
		});

		try {
			const file = fileFromString('commit fail', 'commit-fail.pdf', 'application/pdf');
			await expect(
				createAttachment({ ownerId: userId, file, context: { kind: 'test' } })
			).rejects.toThrow();

			const kit = getKit();
			const rows = kit.selectFrom(attachmentsTable).executeSync();
			expect(rows).toHaveLength(0);

			const stagingDir = path.join(baseDir, '.staging');
			if (existsSync(stagingDir)) {
				expect(countFilesRecursively(stagingDir)).toBe(0);
			}
		} finally {
			spy.mockRestore();
		}
	});
});
