import { test, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { cpSync, createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { createGunzip, createGzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import tar from 'tar-fs';
import { pack, type Header } from 'tar-stream';
import { KitDatabase } from '@visorcraft/mongreldb-kit';
import { schema as kitSchema } from '$lib/server/db/mongrelSchema';
import { migrations as kitMigrations } from '$lib/server/db/mongrelMigrations/0001_initial';
import { freshDbDir } from '../../../tests/helpers';

const ctx = vi.hoisted(() => ({ kit: null as never }));
vi.mock(import('node:fs'), async (importOriginal) => {
	const fs = await importOriginal();
	return { ...fs, createReadStream: vi.fn(fs.createReadStream) };
});
vi.mock('$lib/server/db', async (importOriginal) => {
	const { freshDb } = await import('../../../tests/helpers');
	const actual = await importOriginal<typeof import('$lib/server/db')>();
	Object.assign(ctx, freshDb());
	return { ...actual, ...ctx };
});

import { GET } from './+server';
import { GET as getStored } from './stored/+server';
import { actions, load } from './+page.server';
import * as usersRepo from '$lib/server/repositories/usersRepo';
import { applyPendingRestore, cancelPendingRestore, getRestoreMarkerPath, writeRestoreMarker } from '$lib/server/restore';
import { getAutoBackupDir, runAutoBackupNow } from '$lib/server/autoBackup';
import { listAuditLogs } from '$lib/server/audit';
import { getSettings, updateSettings } from '$lib/server/settings';
import { checkRateLimit, resetRateLimit } from '$lib/server/rateLimit';

const CRED_USER = 'backup-user';
const CRED_PASS = 'backup-pass';
const templatePassphrase = process.env.ROAMARR_SECRET;
let credentialedTemplateDir: string | null = null;

let testRoot: string;
let originalDatabasePath: string | undefined;
let originalSecret: string | undefined;
let originalDatabaseUser: string | undefined;
let originalDatabasePass: string | undefined;

function removeOnExit(dir: string) {
	process.once('exit', () => {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// best-effort cleanup
		}
	});
}

function credentialedDbDir(): string {
	if (!credentialedTemplateDir) {
		if (!templatePassphrase) throw new Error('ROAMARR_SECRET must be set');
		const dir = mkdtempSync(join(tmpdir(), 'roamarr-backup-cred-template-'));
		removeOnExit(dir);
		const kit = KitDatabase.createEncryptedWithCredentialsSync(
			dir,
			kitSchema,
			templatePassphrase,
			CRED_USER,
			CRED_PASS
		);
		kit.migrateSync(kitSchema, kitMigrations);
		kit.close();
		credentialedTemplateDir = dir;
	}
	const copy = join(testRoot, `cred-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	cpSync(credentialedTemplateDir, copy, { recursive: true });
	return copy;
}

function makeDbDir(): string {
	const dir = join(testRoot, `roamarr-${Date.now()}-${Math.random().toString(36).slice(2)}-db`);
	return freshDbDir(dir);
}

function adminLocals() {
	const u = usersRepo.createUser({
		email: `admin-${Date.now()}-${Math.random().toString(36).slice(2)}@x.c`,
		password_hash: 'x',
		display_name: 'Admin',
		calendar_token: null,
		calendar_token_expires_at: null,
		role: 'admin'
	} as any);
	return { user: { id: Number(u.id), role: 'admin' as const } };
}

function fileFrom(path: string, name: string): File {
	const buf = new Uint8Array(readFileSync(path));
	return new File([buf], name, { type: 'application/gzip' });
}

async function createBackupArchive(dbDir: string, attachmentsDir?: string): Promise<string> {
	const archivePath = join(
		testRoot,
		`roamarr-backup-test-${Date.now()}-${Math.random().toString(36).slice(2)}.mongreldb.tar.gz`
	);
	const parent = join(dbDir, '..');
	const entries: string[] = [];

	const dbRel = relative(parent, dbDir);
	entries.push(dbRel);

	if (attachmentsDir) {
		const attachmentsRel = relative(parent, attachmentsDir);
		if (!attachmentsRel.startsWith(dbRel + sep)) {
			entries.push(attachmentsRel);
		}
	}

	await pipeline(tar.pack(parent, { entries }), createGzip(), createWriteStream(archivePath));
	return archivePath;
}

async function extractArchive(archivePath: string, extractDir: string): Promise<void> {
	mkdirSync(extractDir, { recursive: true });
	await pipeline(createReadStream(archivePath), createGunzip(), tar.extract(extractDir));
}

beforeEach(() => {
	resetRateLimit();
	testRoot = join(tmpdir(), `roamarr-backup-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	mkdirSync(testRoot, { recursive: true });
	originalDatabasePath = process.env.DATABASE_PATH;
	originalSecret = process.env.ROAMARR_SECRET;
	originalDatabaseUser = process.env.DATABASE_USER;
	originalDatabasePass = process.env.DATABASE_PASS;
	delete process.env.DATABASE_USER;
	delete process.env.DATABASE_PASS;
});

afterEach(() => {
	rmSync(testRoot, { recursive: true, force: true });
	if (originalDatabasePath === undefined) delete process.env.DATABASE_PATH;
	else process.env.DATABASE_PATH = originalDatabasePath;
	if (originalSecret === undefined) delete process.env.ROAMARR_SECRET;
	else process.env.ROAMARR_SECRET = originalSecret;
	if (originalDatabaseUser === undefined) delete process.env.DATABASE_USER;
	else process.env.DATABASE_USER = originalDatabaseUser;
	if (originalDatabasePass === undefined) delete process.env.DATABASE_PASS;
	else process.env.DATABASE_PASS = originalDatabasePass;
	delete process.env.ROAMARR_MAX_RESTORE_BYTES;
});

test('backup downloads a tar.gz archive of the database directory and attachments', async () => {
	const dbDir = makeDbDir();
	process.env.DATABASE_PATH = dbDir;

	const attachmentsDir = join(dbDir, 'attachments');
	mkdirSync(attachmentsDir, { recursive: true });
	const attachment = randomBytes(256 * 1024);
	writeFileSync(join(attachmentsDir, 'sample.bin'), attachment);

	const locals = adminLocals();
	const res = await GET({ locals, getClientAddress: () => '127.0.0.1' } as any);
	const file = vi.mocked(createReadStream).mock.results.at(-1)!.value as ReturnType<typeof createReadStream>;
	const tempPath = String(file.path);
	expect(res.status).toBe(200);
	expect(res.headers.get('Content-Disposition')).toContain('.mongreldb.tar.gz');
	expect(res.headers.get('Cache-Control')).toBe('private, no-store');
	expect(tempPath).toMatch(/roamarr-backup-.*\.tar\.gz$/);
	expect(existsSync(tempPath)).toBe(true);

	const reader = res.body!.getReader();
	const chunks: Uint8Array[] = [];
	for (let result = await reader.read(); !result.done; result = await reader.read()) {
		chunks.push(result.value);
	}
	const archiveBody = Buffer.concat(chunks);
	const shaHeader = res.headers.get('X-Backup-SHA256');
	expect(shaHeader).toMatch(/^[0-9a-f]{64}$/);
	expect(shaHeader).toBe(createHash('sha256').update(archiveBody).digest('hex'));
	expect(listAuditLogs({ userId: locals.user.id, action: 'db_backup_download' }).logs).toMatchObject([
		{ entityType: 'settings', entityId: 1, meta: { sha256: shaHeader } }
	]);
	expect(existsSync(tempPath)).toBe(false);

	const archivePath = join(testRoot, 'downloaded.tar.gz');
	writeFileSync(archivePath, archiveBody);

	const extractDir = join(testRoot, 'extracted');
	await extractArchive(archivePath, extractDir);

	const extractedDb = join(extractDir, dbDir.split('/').pop()!);
	expect(existsSync(join(extractedDb, 'CATALOG'))).toBe(true);
	expect(existsSync(join(extractedDb, 'tables'))).toBe(true);
	expect(readFileSync(join(extractedDb, 'attachments', 'sample.bin')).equals(attachment)).toBe(true);
});

test('backup pauses for a slow reader and cleans up when cancelled', async () => {
	const dbDir = makeDbDir();
	process.env.DATABASE_PATH = dbDir;
	const payloadSize = 512 * 1024;
	writeFileSync(join(dbDir, 'payload.bin'), randomBytes(payloadSize));

	const res = await GET({ locals: adminLocals(), getClientAddress: () => '127.0.0.1' } as any);
	const file = vi.mocked(createReadStream).mock.results.at(-1)!.value as ReturnType<typeof createReadStream>;
	const tempPath = String(file.path);
	await vi.waitFor(() => {
		expect(file.bytesRead).toBeGreaterThan(0);
		expect(file.isPaused()).toBe(true);
	});
	expect(file.bytesRead).toBeLessThan(payloadSize);
	expect(file.destroyed).toBe(false);
	expect(existsSync(tempPath)).toBe(true);

	await res.body!.cancel();

	expect(file.destroyed).toBe(true);
	expect(file.closed).toBe(true);
	expect(existsSync(tempPath)).toBe(false);
});

test('backup omits GeoNames city bulk data while keeping the table shell', async () => {
	const dbDir = makeDbDir();
	process.env.DATABASE_PATH = dbDir;

	// Plant a fake geonames table dir with bulk payload (as on-disk MongrelDB does).
	const geoDir = join(dbDir, 'tables', '99');
	mkdirSync(join(geoDir, '_runs'), { recursive: true });
	mkdirSync(join(geoDir, '_idx'), { recursive: true });
	writeFileSync(
		join(geoDir, 'schema.json'),
		JSON.stringify({
			schema_id: 99,
			columns: [
				{ id: 1, name: 'geoname_id' },
				{ id: 2, name: 'name' }
			]
		})
	);
	writeFileSync(join(geoDir, '_mf'), 'manifest');
	writeFileSync(join(geoDir, '_runs', 'r-1.sr'), 'x'.repeat(1024));
	writeFileSync(join(geoDir, '_idx', 'global.idx'), 'y'.repeat(1024));

	const res = await GET({ locals: adminLocals(), getClientAddress: () => '127.0.0.2' } as any);
	expect(res.status).toBe(200);
	const archivePath = join(testRoot, 'downloaded-no-geo.tar.gz');
	writeFileSync(archivePath, Buffer.from(await res.arrayBuffer()));

	const extractDir = join(testRoot, 'extracted-no-geo');
	await extractArchive(archivePath, extractDir);
	const extractedDb = join(extractDir, dbDir.split('/').pop()!);
	const extractedGeo = join(extractedDb, 'tables', '99');
	expect(existsSync(join(extractedGeo, 'schema.json'))).toBe(true);
	expect(existsSync(join(extractedGeo, '_mf'))).toBe(true);
	expect(existsSync(join(extractedGeo, '_runs', 'r-1.sr'))).toBe(false);
	expect(existsSync(join(extractedGeo, '_idx', 'global.idx'))).toBe(false);
});

test('restore rejects an invalid archive', async () => {
	const dbDir = makeDbDir();
	process.env.DATABASE_PATH = dbDir;

	const invalid = new File([Buffer.from('not a valid tar.gz')], 'bad.mongreldb.tar.gz', {
		type: 'application/gzip'
	});
	const form = new FormData();
	form.append('file', invalid);
	const request = new Request('http://localhost/backup', { method: 'POST', body: form });
	const result = await actions.restore({
		locals: adminLocals(),
		request,
		cookies: { set: vi.fn() },
		getClientAddress: () => '127.0.0.1'
	} as any);
	expect(result?.status).toBe(400);
});

test.each<{ label: string; entry: Partial<Header> & Pick<Header, 'name'> }>([
	{ label: 'a symlink', entry: { name: 'symbolic', type: 'symlink', linkname: 'regular.txt' } },
	{ label: 'a hardlink', entry: { name: 'hard', type: 'link', linkname: 'regular.txt' } },
	{ label: 'a FIFO', entry: { name: 'pipe', type: 'fifo' } },
	{ label: 'a character device', entry: { name: 'char', type: 'character-device' } },
	{ label: 'a block device', entry: { name: 'block', type: 'block-device' } },
	{ label: 'a contiguous file', entry: { name: 'contiguous', type: 'contiguous-file' } },
	{ label: 'parent traversal', entry: { name: '../escape.txt' } },
	{ label: 'backslash traversal', entry: { name: '..\\escape.txt' } },
	{ label: 'an absolute path', entry: { name: '/escape.txt' } },
	{ label: 'a leading backslash', entry: { name: '\\escape.txt' } },
	{ label: 'a drive letter', entry: { name: 'C:escape.txt' } },
	{ label: 'a NUL byte in a PAX path', entry: { name: 'invalid\0name', pax: {} } },
	{ label: 'the extraction root', entry: { name: '.', type: 'directory' } }
])('restore rejects $label and cleans up the extraction tree', async ({ entry }) => {
	const dbDir = join(testRoot, 'roamarr-db');
	process.env.DATABASE_PATH = dbDir;
	const archivePath = join(testRoot, 'invalid-entry.tar.gz');
	const archive = pack();
	archive.entry({ name: 'regular.txt' }, 'regular file');
	const name = entry.name.startsWith('/') ? join(testRoot, entry.name) : entry.name;
	if (!entry.type || entry.type === 'contiguous-file') archive.entry({ ...entry, name }, 'file data');
	else archive.entry({ ...entry, name });
	archive.finalize();
	await pipeline(archive, createGzip(), createWriteStream(archivePath));

	const form = new FormData();
	form.append('file', fileFrom(archivePath, 'invalid-entry.mongreldb.tar.gz'));
	const result = await actions.restore({
		locals: adminLocals(),
		request: new Request('http://localhost/backup', { method: 'POST', body: form }),
		cookies: { set: vi.fn() },
		getClientAddress: () => '127.0.0.1'
	} as any);

	expect(result).toMatchObject({ status: 400, data: { error: 'Restore failed' } });
	expect(existsSync(getRestoreMarkerPath(dbDir))).toBe(false);
	expect(readdirSync(testRoot).filter((name) => name.startsWith('.roamarr-restore-'))).toEqual([]);
	expect(existsSync(join(testRoot, 'escape.txt'))).toBe(false);
});

test('restore explains a missing upload, a wrong file type and an archive without a database', async () => {
	const dbDir = join(testRoot, 'roamarr-db');
	process.env.DATABASE_PATH = dbDir;
	const restoreWith = (form: FormData) =>
		actions.restore({
			locals: adminLocals(),
			request: new Request('http://localhost/backup', { method: 'POST', body: form }),
			cookies: { set: vi.fn() },
			getClientAddress: () => '127.0.0.1'
		} as any);

	await expect(restoreWith(new FormData())).resolves.toMatchObject({
		status: 400,
		data: { error: 'Upload a file' }
	});

	const zip = new FormData();
	zip.append('file', new File([Buffer.from('zip')], 'backup.zip', { type: 'application/zip' }));
	await expect(restoreWith(zip)).resolves.toMatchObject({
		status: 400,
		data: { error: 'Upload a Roamarr MongrelDB backup (.mongreldb.tar.gz)' }
	});

	const archivePath = join(testRoot, 'no-db.tar.gz');
	const archive = pack();
	archive.entry({ name: 'notes.txt' }, 'no database here');
	archive.finalize();
	await pipeline(archive, createGzip(), createWriteStream(archivePath));
	const noDb = new FormData();
	noDb.append('file', fileFrom(archivePath, 'no-db.mongreldb.tar.gz'));
	await expect(restoreWith(noDb)).resolves.toMatchObject({
		status: 400,
		data: { error: 'Backup does not contain a MongrelDB database directory' }
	});
	expect(existsSync(getRestoreMarkerPath(dbDir))).toBe(false);
});

test('restore rejects oversized archives before extracting when a cap is set', async () => {
	const dbDir = makeDbDir();
	process.env.DATABASE_PATH = dbDir;
	process.env.ROAMARR_MAX_RESTORE_BYTES = String(1024);

	const large = new File([Buffer.from('x')], 'large.mongreldb.tar.gz', {
		type: 'application/gzip'
	});
	Object.defineProperty(large, 'size', { value: 1025 });
	const form = new FormData();
	form.append('file', large);
	const result = await actions.restore({
		locals: adminLocals(),
		request: { formData: async () => form },
		cookies: { set: vi.fn() },
		getClientAddress: () => '127.0.0.1'
	} as any);
	expect(result?.status).toBe(400);
	expect(result?.data.error).toBe('Backup file must be 1024 bytes or smaller');
	delete process.env.ROAMARR_MAX_RESTORE_BYTES;
});

test('restore does not apply an application size cap by default', async () => {
	const dbDir = makeDbDir();
	process.env.DATABASE_PATH = dbDir;
	delete process.env.ROAMARR_MAX_RESTORE_BYTES;

	const large = new File([Buffer.from('x')], 'large.mongreldb.tar.gz', {
		type: 'application/gzip'
	});
	Object.defineProperty(large, 'size', { value: 512 * 1024 * 1024 + 1 });
	const form = new FormData();
	form.append('file', large);
	const result = await actions.restore({
		locals: adminLocals(),
		request: { formData: async () => form },
		cookies: { set: vi.fn() },
		getClientAddress: () => '127.0.0.1'
	} as any);
	// Size check passes; extract of the stub bytes fails later.
	expect(result?.status).toBe(400);
	expect(result?.data.error).not.toContain('bytes or smaller');
});

test('restore is rate limited before parsing the archive', async () => {
	const dbDir = makeDbDir();
	process.env.DATABASE_PATH = dbDir;
	const ip = '7.7.7.7';
	for (let i = 0; i < 3; i++) {
		checkRateLimit(ip, 'backup:restore', { maxAttempts: 3, windowMs: 60_000 });
	}

	const invalid = new File([Buffer.from('not a valid tar.gz')], 'bad.mongreldb.tar.gz', {
		type: 'application/gzip'
	});
	const form = new FormData();
	form.append('file', invalid);
	const request = new Request('http://localhost/backup', { method: 'POST', body: form });
	const result = await actions.restore({
		locals: adminLocals(),
		request,
		cookies: { set: vi.fn() },
		getClientAddress: () => ip
	} as any);
	expect(result?.status).toBe(429);
	expect(result?.data.error).toBe('Too many attempts. Try again later.');
	expect(result?.data.retryAfter).toBeGreaterThan(0);
});

test('backup downloads are rate limited', async () => {
	const dbDir = makeDbDir();
	process.env.DATABASE_PATH = dbDir;
	const ip = '6.6.6.6';
	for (let i = 0; i < 3; i++) {
		checkRateLimit(ip, 'backup:download', { maxAttempts: 3, windowMs: 60_000 });
	}

	await expect(GET({ locals: adminLocals(), getClientAddress: () => ip } as any)).rejects.toMatchObject({
		status: 429
	});
});

test('restore accepts a valid backup and writes a pending restore marker', async () => {
	const sourceDbDir = makeDbDir();
	const attachmentsDir = join(sourceDbDir, 'attachments');
	mkdirSync(attachmentsDir, { recursive: true });
	writeFileSync(join(attachmentsDir, 'sample.txt'), 'hello');

	const targetRoot = join(testRoot, 'target');
	mkdirSync(targetRoot, { recursive: true });
	const targetDbDir = join(targetRoot, 'roamarr-db');
	process.env.DATABASE_PATH = targetDbDir;

	const archivePath = await createBackupArchive(sourceDbDir);
	const restoreCookies = { set: vi.fn() };

	function stageRestore() {
		const form = new FormData();
		form.append('file', fileFrom(archivePath, 'backup.mongreldb.tar.gz'));
		return actions.restore({
			locals: adminLocals(),
			request: new Request('http://localhost/backup', { method: 'POST', body: form }),
			cookies: restoreCookies,
			getClientAddress: () => '127.0.0.1'
		} as any);
	}
	await expect(stageRestore()).rejects.toMatchObject({ status: 303, location: '/backup' });
	expect(restoreCookies.set).toHaveBeenLastCalledWith(
		expect.any(String),
		'Restore pending. Restart the app to complete.',
		expect.any(Object)
	);

	const markerPath = getRestoreMarkerPath(targetDbDir);
	expect(existsSync(markerPath)).toBe(true);

	// The restore action must leave the extraction tree in place while a marker
	// is pending: applyPendingRestore consumes it on the next boot.
	const targetParent = dirname(targetDbDir);
	const pendingWrappers = readdirSync(targetParent).filter((name) =>
		name.startsWith('.roamarr-restore-')
	);
	expect(pendingWrappers.length).toBe(1);

	await expect(stageRestore()).rejects.toMatchObject({ status: 303, location: '/backup' });
	expect(existsSync(join(targetParent, pendingWrappers[0]))).toBe(false);
	expect(readdirSync(targetParent).filter((name) => name.startsWith('.roamarr-restore-'))).toHaveLength(1);

	applyPendingRestore(targetDbDir);

	expect(existsSync(join(targetDbDir, 'CATALOG'))).toBe(true);
	expect(existsSync(join(targetDbDir, 'tables'))).toBe(true);
	expect(existsSync(join(targetDbDir, 'attachments', 'sample.txt'))).toBe(true);
	expect(existsSync(markerPath)).toBe(false);

	// applyPendingRestore must clean up the now-empty extraction wrapper left
	// behind by the restore action.
	const leftoverWrappers = readdirSync(targetParent).filter((name) =>
		name.startsWith('.roamarr-restore-')
	);
	expect(leftoverWrappers.length).toBe(0);
});

test('restore rejects an encrypted backup when ROAMARR_SECRET does not match', async () => {
	const sourceDbDir = makeDbDir();
	const targetRoot = join(testRoot, 'target-wrong-secret');
	mkdirSync(targetRoot, { recursive: true });
	const targetDbDir = join(targetRoot, 'roamarr-db');
	process.env.DATABASE_PATH = targetDbDir;
	process.env.ROAMARR_SECRET = 'wrong-secret-value';

	const archivePath = await createBackupArchive(sourceDbDir);
	const form = new FormData();
	form.append('file', fileFrom(archivePath, 'backup.mongreldb.tar.gz'));
	const result = await actions.restore({
		locals: adminLocals(),
		request: new Request('http://localhost/backup', { method: 'POST', body: form }),
		cookies: { set: vi.fn() },
		getClientAddress: () => '127.0.0.1'
	} as any);

	expect(result).toMatchObject({ status: 400, data: { error: 'Backup integrity check failed' } });
	expect(existsSync(getRestoreMarkerPath(targetDbDir))).toBe(false);
	expect(readdirSync(targetRoot).filter((name) => name.startsWith('.roamarr-restore-'))).toEqual([]);
});

test('restore accepts a credentialed encrypted backup when the secret and credentials match', async () => {
	const sourceDbDir = credentialedDbDir();
	const attachmentsDir = join(sourceDbDir, 'attachments');
	mkdirSync(attachmentsDir, { recursive: true });
	writeFileSync(join(attachmentsDir, 'sample.txt'), 'hello');

	const targetRoot = join(testRoot, 'target-cred');
	mkdirSync(targetRoot, { recursive: true });
	const targetDbDir = join(targetRoot, 'roamarr-db');
	process.env.DATABASE_PATH = targetDbDir;
	process.env.ROAMARR_SECRET = templatePassphrase;
	process.env.DATABASE_USER = CRED_USER;
	process.env.DATABASE_PASS = CRED_PASS;

	const archivePath = await createBackupArchive(sourceDbDir);
	const form = new FormData();
	form.append('file', fileFrom(archivePath, 'backup.mongreldb.tar.gz'));
	await expect(
		actions.restore({
			locals: adminLocals(),
			request: new Request('http://localhost/backup', { method: 'POST', body: form }),
			cookies: { set: vi.fn() },
			getClientAddress: () => '127.0.0.1'
		} as any)
	).rejects.toMatchObject({ status: 303, location: '/backup' });

	const markerPath = getRestoreMarkerPath(targetDbDir);
	expect(existsSync(markerPath)).toBe(true);
	const targetParent = dirname(targetDbDir);
	expect(readdirSync(targetParent).filter((name) => name.startsWith('.roamarr-restore-')).length).toBe(1);

	applyPendingRestore(targetDbDir);

	expect(existsSync(join(targetDbDir, 'CATALOG'))).toBe(true);
	expect(existsSync(join(targetDbDir, 'tables'))).toBe(true);
	expect(existsSync(join(targetDbDir, '_meta', 'keys'))).toBe(true);
	expect(existsSync(join(targetDbDir, 'attachments', 'sample.txt'))).toBe(true);
	expect(existsSync(markerPath)).toBe(false);
	expect(readdirSync(targetParent).filter((name) => name.startsWith('.roamarr-restore-')).length).toBe(0);
});

test('restore rejects a credentialed encrypted backup when credentials are missing or wrong', async () => {
	const targetRoot = join(testRoot, 'target-cred-reject');
	mkdirSync(targetRoot, { recursive: true });
	const targetDbDir = join(targetRoot, 'roamarr-db');
	process.env.DATABASE_PATH = targetDbDir;
	process.env.ROAMARR_SECRET = templatePassphrase;

	async function restoreCredentialed(user?: string, pass?: string) {
		if (user === undefined) delete process.env.DATABASE_USER;
		else process.env.DATABASE_USER = user;
		if (pass === undefined) delete process.env.DATABASE_PASS;
		else process.env.DATABASE_PASS = pass;
		const archivePath = await createBackupArchive(credentialedDbDir());
		const form = new FormData();
		form.append('file', fileFrom(archivePath, 'backup.mongreldb.tar.gz'));
		return actions.restore({
			locals: adminLocals(),
			request: new Request('http://localhost/backup', { method: 'POST', body: form }),
			cookies: { set: vi.fn() },
			getClientAddress: () => '127.0.0.21'
		} as any);
	}

	const missing = await restoreCredentialed();
	expect(missing).toMatchObject({ status: 400, data: { error: 'Backup integrity check failed' } });
	expect(existsSync(getRestoreMarkerPath(targetDbDir))).toBe(false);
	expect(readdirSync(targetRoot).filter((name) => name.startsWith('.roamarr-restore-'))).toEqual([]);

	const wrong = await restoreCredentialed(CRED_USER, 'wrong-pass');
	expect(wrong).toMatchObject({ status: 400, data: { error: 'Backup integrity check failed' } });
	expect(existsSync(getRestoreMarkerPath(targetDbDir))).toBe(false);
	expect(readdirSync(targetRoot).filter((name) => name.startsWith('.roamarr-restore-'))).toEqual([]);
});

test('saveAutoBackup validates interval and retention bounds', async () => {
	const badInterval = new Request('http://localhost/backup', {
		method: 'POST',
		body: new URLSearchParams({ backupAutoEnabled: 'on', backupIntervalHours: '0', backupRetentionCount: '7' })
	});
	const r1 = await actions.saveAutoBackup({
		locals: adminLocals(),
		request: badInterval,
		cookies: { set: vi.fn() }
	} as any);
	expect(r1?.status).toBe(400);
	expect(r1?.data.error).toBe('Backup interval must be an integer between 1 and 720 hours');

	const badRetention = new Request('http://localhost/backup', {
		method: 'POST',
		body: new URLSearchParams({ backupAutoEnabled: 'on', backupIntervalHours: '24', backupRetentionCount: '0' })
	});
	const r2 = await actions.saveAutoBackup({
		locals: adminLocals(),
		request: badRetention,
		cookies: { set: vi.fn() }
	} as any);
	expect(r2?.status).toBe(400);
	expect(r2?.data.error).toBe('Retention must be an integer between 1 and 100 backups');
});

test('saveAutoBackup persists valid settings and redirects', async () => {
	const cookies = { set: vi.fn() };
	const request = new Request('http://localhost/backup', {
		method: 'POST',
		body: new URLSearchParams({ backupAutoEnabled: 'on', backupIntervalHours: '12', backupRetentionCount: '3' })
	});
	await expect(
		actions.saveAutoBackup({ locals: adminLocals(), request, cookies } as any)
	).rejects.toMatchObject({ status: 303, location: '/backup' });
	expect(cookies.set).toHaveBeenLastCalledWith(expect.any(String), 'Auto-backup settings saved.', expect.any(Object));

	const s = getSettings();
	expect(s.backupAutoEnabled).toBe(true);
	expect(s.backupIntervalHours).toBe(12);
	expect(s.backupRetentionCount).toBe(3);
	// Reset so no other suite in this process sees auto-backups enabled.
	updateSettings({ backupAutoEnabled: false, backupIntervalHours: 24, backupRetentionCount: 7 });
});

const storedName = 'auto-roamarr-backup-2026-11-29T12-00-00.mongreldb.tar.gz';

function storeBackup(name = storedName, contents = Buffer.from('backup archive')) {
	const dir = getAutoBackupDir();
	mkdirSync(dir, { recursive: true });
	const path = join(dir, name);
	const sha256 = createHash('sha256').update(contents).digest('hex');
	writeFileSync(path, contents);
	writeFileSync(`${path}.sha256`, `${sha256}  ${name}\n`);
	return { path, sha256, contents };
}

test('backup load exposes pending restore status and details for stored automatic backups', async () => {
	const dbPath = join(testRoot, 'db');
	process.env.DATABASE_PATH = dbPath;
	const event = { locals: adminLocals() } as any;
	expect(await load(event)).toMatchObject({ pendingRestore: null, storedBackups: [] });

	const wrapper = join(testRoot, '.roamarr-restore-staged');
	writeRestoreMarker(join(wrapper, 'db'), join(wrapper, 'attachments'), dbPath);
	const { path, sha256, contents } = storeBackup();
	const olderName = 'auto-roamarr-backup-2026-11-28T12-00-00.mongreldb.tar.gz';
	writeFileSync(join(getAutoBackupDir(), olderName), 'older');
	storeBackup('auto-other.mongreldb.tar.gz');
	symlinkSync(path, join(getAutoBackupDir(), 'auto-roamarr-backup-link.mongreldb.tar.gz'));

	const data = await load(event);
	expect(data?.pendingRestore).toEqual({
		stagedAt: statSync(getRestoreMarkerPath(dbPath)).mtime.toISOString(),
		hasAttachments: true
	});
	expect(data?.storedBackups).toEqual([
		{ name: storedName, sizeBytes: contents.length, createdAt: statSync(path).mtime.toISOString(), hasSha256: true, sha256 },
		expect.objectContaining({ name: olderName, hasSha256: false, sha256: null })
	]);
});

test('cancelling a restore removes the marker and its wrapper and audits one removal', async () => {
	const dbPath = join(testRoot, 'db');
	process.env.DATABASE_PATH = dbPath;
	const wrapper = join(testRoot, '.roamarr-restore-staged');
	mkdirSync(join(wrapper, 'db'), { recursive: true });
	mkdirSync(join(wrapper, 'attachments'));
	writeRestoreMarker(join(wrapper, 'db'), join(wrapper, 'attachments'), dbPath);
	const locals = adminLocals();
	const cookies = { set: vi.fn() };
	const cancel = async () => actions.cancelRestore({ locals, cookies } as any);

	await expect(cancel()).rejects.toMatchObject({ status: 303, location: '/backup' });
	expect(existsSync(getRestoreMarkerPath(dbPath))).toBe(false);
	expect(existsSync(wrapper)).toBe(false);
	expect(cookies.set).toHaveBeenLastCalledWith(expect.any(String), 'Pending restore cancelled.', expect.any(Object));
	await expect(cancel()).rejects.toMatchObject({ status: 303, location: '/backup' });
	expect(cookies.set).toHaveBeenLastCalledWith(expect.any(String), 'No pending restore to cancel.', expect.any(Object));
	expect(listAuditLogs({ userId: locals.user.id, action: 'db_restore_cancel' }).logs).toMatchObject([
		{ entityType: 'settings', entityId: 1, meta: { removedDirs: 1 } }
	]);
});

test('cancelling restores preserves ordinary directories, outside wrappers, and symlink targets', () => {
	const dbParent = join(testRoot, 'live');
	const dbPath = join(dbParent, '.roamarr-restore-live-db');
	const unrelated = join(dbParent, 'unrelated');
	const outside = join(testRoot, '.roamarr-restore-outside');
	const link = join(dbParent, '.roamarr-restore-link');
	const regular = join(dbParent, '.roamarr-restore-file');
	for (const dir of [dbPath, unrelated, outside]) mkdirSync(dir, { recursive: true });
	symlinkSync(outside, link, 'dir');
	writeFileSync(regular, 'keep');

	for (const target of [unrelated, outside, link, regular, dbPath]) {
		writeRestoreMarker(target, undefined, dbPath);
		expect(cancelPendingRestore(dbPath)).toEqual({ cancelled: true, removedDirs: [] });
		expect(existsSync(getRestoreMarkerPath(dbPath))).toBe(false);
		expect(existsSync(target)).toBe(true);
		expect(existsSync(outside)).toBe(true);
	}
});

test('run backup now packs while scheduling is disabled and rejects an overlapping run', async () => {
	process.env.DATABASE_PATH = makeDbDir();
	const { backupAutoEnabled, backupLastAutoAt } = getSettings();
	updateSettings({ backupAutoEnabled: false, backupLastAutoAt: new Date().toISOString() });
	const locals = adminLocals();
	const event = { locals, cookies: { set: vi.fn() }, getClientAddress: () => '127.0.0.1' } as any;
	try {
		const first = expect(actions.runAutoBackupNow(event)).rejects.toMatchObject({ status: 303, location: '/backup' });
		await expect(actions.runAutoBackupNow(event)).resolves.toMatchObject({
			status: 409,
			data: { error: 'An automatic backup is already in progress.' }
		});
		await first;
		const dir = getAutoBackupDir();
		const names = readdirSync(dir).sort();
		const [name] = names;
		expect(event.cookies.set).toHaveBeenLastCalledWith(
			expect.any(String),
			`Automatic backup created (${name}).`,
			expect.any(Object)
		);
		expect(name).toMatch(/^auto-roamarr-backup-.+\.mongreldb\.tar\.gz$/);
		expect(names).toEqual([name, `${name}.sha256`]);
		const sha256 = createHash('sha256').update(readFileSync(join(dir, name))).digest('hex');
		expect(readFileSync(join(dir, `${name}.sha256`), 'utf8')).toBe(`${sha256}  ${name}\n`);
		expect(getSettings().backupAutoEnabled).toBe(false);
		expect(listAuditLogs({ userId: locals.user.id, action: 'db_auto_backup_run' }).logs).toMatchObject([
			{ entityType: 'settings', entityId: 1, meta: { file: name, sha256, pruned: 0 } }
		]);
		const second = await runAutoBackupNow(new Date(getSettings().backupLastAutoAt!));
		expect(second.ran).toBe(true);
		expect(readFileSync(join(dir, `${name}.sha256`), 'utf8')).toBe(`${sha256}  ${name}\n`);
		expect(readdirSync(dir)).toHaveLength(4);
	} finally {
		updateSettings({ backupAutoEnabled, backupLastAutoAt });
	}
});

function storedDownloadEvent(name: string, locals = adminLocals()) {
	const url = new URL('http://localhost/backup/stored');
	url.searchParams.set('file', name);
	return { url, locals, getClientAddress: () => '127.0.0.1' } as Parameters<typeof getStored>[0];
}

test('stored backup download streams and audits the file and cancellation preserves it', async () => {
	process.env.DATABASE_PATH = join(testRoot, 'db');
	const { path, sha256, contents } = storeBackup(storedName, randomBytes(512 * 1024));
	const locals = adminLocals();
	const res = await getStored(storedDownloadEvent(storedName, locals));
	expect(res.status).toBe(200);
	expect(Object.fromEntries(res.headers)).toMatchObject({
		'content-type': 'application/gzip',
		'content-disposition': `attachment; filename="${storedName}"`,
		'content-length': String(contents.length),
		'cache-control': 'private, no-store',
		'x-backup-sha256': sha256
	});
	expect(Buffer.from(await res.arrayBuffer())).toEqual(contents);
	expect(listAuditLogs({ userId: locals.user.id, action: 'db_backup_download' }).logs).toMatchObject([
		{ entityType: 'settings', entityId: 1, meta: { file: storedName, stored: true, sha256 } }
	]);
	const second = await getStored(storedDownloadEvent(storedName, locals));
	const stream = vi.mocked(createReadStream).mock.results.at(-1)!.value as ReturnType<typeof createReadStream>;
	await vi.waitFor(() => {
		expect(stream.bytesRead).toBeGreaterThan(0);
		expect(stream.isPaused()).toBe(true);
	});
	expect(stream.bytesRead).toBeLessThan(contents.length);
	await second.body!.cancel();
	expect(stream.destroyed).toBe(true);
	expect(existsSync(path)).toBe(true);
	expect(existsSync(`${path}.sha256`)).toBe(true);
});

test('stored backup downloads require admin access and reject invalid and missing files', async () => {
	process.env.DATABASE_PATH = join(testRoot, 'db');
	const { path } = storeBackup();
	const locals = adminLocals();
	const get = async (name: string) => getStored(storedDownloadEvent(name, locals));
	const nonAdmin = storedDownloadEvent(storedName);
	nonAdmin.locals.user = { ...nonAdmin.locals.user!, role: 'user' };
	await expect(async () => getStored(nonAdmin)).rejects.toMatchObject({ status: 403 });
	for (const name of [`../${storedName}`, 'auto-other.mongreldb.tar.gz', `${storedName}.sha256`, `${storedName}.tmp`]) {
		await expect(get(name)).rejects.toMatchObject({ status: 400 });
	}
	const symlink = 'auto-roamarr-backup-link.mongreldb.tar.gz';
	symlinkSync(path, join(getAutoBackupDir(), symlink));
	for (const name of [symlink, 'auto-roamarr-backup-missing.mongreldb.tar.gz']) {
		await expect(get(name)).rejects.toMatchObject({ status: 404 });
	}
});

test('deleting a stored backup removes its archive and sidecar while preserving manual files', async () => {
	process.env.DATABASE_PATH = join(testRoot, 'db');
	const { path } = storeBackup();
	const manualNames = ['roamarr-backup-manual.mongreldb.tar.gz', 'auto-other.mongreldb.tar.gz'];
	const manualPaths = manualNames.map((name) => storeBackup(name).path);
	const locals = adminLocals();
	const cookies = { set: vi.fn() };
	function remove(name: string) {
		return actions.deleteAutoBackup({
			locals,
			cookies,
			request: new Request('http://localhost/backup', { method: 'POST', body: new URLSearchParams({ file: name }) })
		} as any);
	}
	for (const name of [...manualNames, `../${storedName}`]) {
		await expect(remove(name)).resolves.toMatchObject({ status: 400, data: { error: 'Invalid backup filename.' } });
	}
	await expect(remove(storedName)).rejects.toMatchObject({ status: 303, location: '/backup' });
	expect(cookies.set).toHaveBeenLastCalledWith(
		expect.any(String),
		`Deleted automatic backup ${storedName}.`,
		expect.any(Object)
	);
	expect(existsSync(path)).toBe(false);
	expect(existsSync(`${path}.sha256`)).toBe(false);
	await expect(remove(storedName)).resolves.toMatchObject({ status: 404, data: { error: 'Backup file not found.' } });
	for (const manualPath of manualPaths) {
		expect(existsSync(manualPath)).toBe(true);
		expect(existsSync(`${manualPath}.sha256`)).toBe(true);
	}
	expect(listAuditLogs({ userId: locals.user.id, action: 'db_auto_backup_delete' }).logs).toMatchObject([
		{ entityType: 'settings', entityId: 1, meta: { file: storedName } }
	]);
});
