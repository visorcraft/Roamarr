import { test, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import {
	createReadStream,
	createWriteStream,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { createGunzip, createGzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import tar from 'tar-fs';
import { extract as tarExtract } from 'tar-stream';
import { freshPlainDbDir } from '../../../tests/helpers';
import { createBackupArchive, verifyBackupArchive } from './backupArchive';
import { shouldExcludeFromBackup } from './backupFilter';
import * as dbIndex from './db/index';
import {
	applyPendingRestore,
	findAttachmentsDirectory,
	findMongrelDbDirectory,
	writeRestoreMarker
} from './restore';

let testRoot: string;

beforeEach(() => {
	testRoot = join(
		tmpdir(),
		`roamarr-backup-archive-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
	);
	mkdirSync(testRoot, { recursive: true });
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	rmSync(testRoot, { recursive: true, force: true });
});

function makeDbDir(): string {
	// Clone the per-process migrated template: creating a full-schema database
	// from scratch per test is slow enough to time out under parallel workers.
	return freshPlainDbDir(join(testRoot, 'roamarr-db'));
}

async function makeSyntheticArchive(sourceDir: string, destPath: string): Promise<void> {
	await pipeline(tar.pack(sourceDir), createGzip(), createWriteStream(destPath));
}

async function archiveEntryNames(archivePath: string): Promise<string[]> {
	const names: string[] = [];
	const extract = tarExtract();
	extract.on('entry', (header, stream, next) => {
		names.push(header.name);
		stream.on('end', next);
		stream.resume();
	});
	await pipeline(createReadStream(archivePath), createGunzip(), extract);
	return names;
}

test('verifyBackupArchive accepts a valid archive and returns its SHA-256', async () => {
	const dbDir = makeDbDir();
	const archivePath = join(testRoot, 'backup.mongreldb.tar.gz');
	const created = await createBackupArchive(archivePath, dbDir);

	const result = await verifyBackupArchive(archivePath);

	const expected = createHash('sha256').update(readFileSync(archivePath)).digest('hex');
	expect(result.sha256).toBe(expected);
	expect(result.sha256).toBe(created.sha256);
	expect(result.hasCatalog).toBe(true);
	expect(result.entryCount).toBeGreaterThan(0);
});

test('verifyBackupArchive rejects a truncated archive', async () => {
	const dbDir = makeDbDir();
	const archivePath = join(testRoot, 'backup.mongreldb.tar.gz');
	await createBackupArchive(archivePath, dbDir);
	const buf = readFileSync(archivePath);
	const truncatedPath = join(testRoot, 'truncated.mongreldb.tar.gz');
	writeFileSync(truncatedPath, buf.subarray(0, Math.floor(buf.length / 2)));

	await expect(verifyBackupArchive(truncatedPath)).rejects.toThrow();
});

test('verifyBackupArchive rejects a valid archive missing CATALOG', async () => {
	const sourceDir = join(testRoot, 'source');
	mkdirSync(sourceDir, { recursive: true });
	writeFileSync(join(sourceDir, 'foo.txt'), 'hello');
	const archivePath = join(testRoot, 'no-catalog.tar.gz');
	await makeSyntheticArchive(sourceDir, archivePath);

	await expect(verifyBackupArchive(archivePath)).rejects.toThrow(
		'Backup archive verification failed: missing database CATALOG'
	);
});

test('createBackupArchive succeeds when ATTACHMENTS_PATH does not exist yet', async () => {
	const prev = process.env.ATTACHMENTS_PATH;
	const dbDir = makeDbDir();
	const missingAttachments = join(testRoot, 'attachments-not-created-yet');
	process.env.ATTACHMENTS_PATH = missingAttachments;
	try {
		const archivePath = join(testRoot, 'no-attachments.mongreldb.tar.gz');
		const created = await createBackupArchive(archivePath, dbDir);
		expect(created.hasCatalog).toBe(true);
		expect(created.entryCount).toBeGreaterThan(0);
	} finally {
		if (prev === undefined) delete process.env.ATTACHMENTS_PATH;
		else process.env.ATTACHMENTS_PATH = prev;
	}
});

test('non-sibling attachments are archived under attachments/ and restored byte-for-byte', async () => {
	const dbDir = makeDbDir();
	const uploads = join(testRoot, 'separate-mount', 'custom-uploads');
	const contents = Buffer.from([0x00, 0x42, 0x80, 0xff]);
	mkdirSync(join(uploads, 'nested'), { recursive: true });
	writeFileSync(join(uploads, 'nested', 'good.bin'), contents);
	writeFileSync(join(uploads, 'nested', 'empty.bin'), Buffer.alloc(0));
	vi.stubEnv('ATTACHMENTS_PATH', uploads);

	const archivePath = join(testRoot, 'backup.mongreldb.tar.gz');
	await createBackupArchive(archivePath, dbDir);
	const names = await archiveEntryNames(archivePath);
	expect(names).toContain('attachments/');
	expect(names).toContain('attachments/nested/good.bin');
	expect(names.some((name) => name.startsWith('custom-uploads/'))).toBe(false);

	const extractRoot = join(testRoot, '.roamarr-restore-extracted');
	await pipeline(createReadStream(archivePath), createGunzip(), tar.extract(extractRoot));
	const restoredDb = findMongrelDbDirectory(extractRoot);
	const restoredAttachments = findAttachmentsDirectory(extractRoot);
	expect(restoredDb).toBe(join(extractRoot, 'roamarr-db'));
	expect(restoredAttachments).toBe(join(extractRoot, 'attachments'));
	if (!restoredDb || !restoredAttachments) throw new Error('Missing extracted backup directories');

	const targetDb = join(testRoot, 'target-db');
	const targetAttachments = join(testRoot, 'target-attachments');
	writeRestoreMarker(restoredDb, restoredAttachments, targetDb);
	vi.stubEnv('ATTACHMENTS_PATH', targetAttachments);
	applyPendingRestore(targetDb);

	expect(readFileSync(join(targetDb, 'CATALOG'))).toEqual(readFileSync(join(dbDir, 'CATALOG')));
	expect(readFileSync(join(targetAttachments, 'nested', 'good.bin'))).toEqual(contents);
	expect(readFileSync(join(targetAttachments, 'nested', 'empty.bin'))).toHaveLength(0);
});

test.each(['in-tree', 'out-of-tree'])('excludes %s staged uploads without GeoNames', async (location) => {
	const dbDir = join(testRoot, 'roamarr-db');
	const inTree = location === 'in-tree';
	const uploads = inTree ? join(dbDir, 'attachments') : join(testRoot, 'separate-mount', 'custom-uploads');
	vi.stubEnv('ATTACHMENTS_PATH', inTree ? undefined : uploads);
	mkdirSync(dbDir);
	writeFileSync(join(dbDir, 'CATALOG'), 'catalog');
	mkdirSync(uploads, { recursive: true });
	for (const file of ['good.bin', 'upload.staging', 'upload.staging.tmp']) {
		writeFileSync(join(uploads, file), file);
	}

	const archivePath = join(testRoot, 'backup.mongreldb.tar.gz');
	await createBackupArchive(archivePath, dbDir);
	const names = await archiveEntryNames(archivePath);
	expect(names).toContain(inTree ? 'roamarr-db/attachments/good.bin' : 'attachments/good.bin');
	expect(names.some((name) => /\.staging(\.tmp)?$/.test(name))).toBe(false);
});

test('backup filter checks the staging suffix even with no GeoNames tables', () => {
	const noGeonames = new Set<string>();
	expect(shouldExcludeFromBackup('attachments/upload.staging', noGeonames)).toBe(true);
	expect(shouldExcludeFromBackup('attachments\\upload.staging.tmp', noGeonames)).toBe(true);
	expect(shouldExcludeFromBackup('attachments/good.bin', noGeonames)).toBe(false);
});

test('normalizes a relative database directory with a trailing separator', async () => {
	const dbDir = makeDbDir();
	const archivePath = join(testRoot, 'backup.mongreldb.tar.gz');
	const created = await createBackupArchive(archivePath, relative(process.cwd(), dbDir) + sep);
	expect(created.hasCatalog).toBe(true);
	expect(await archiveEntryNames(archivePath)).toContain('roamarr-db/CATALOG');
});

test.each([true, false])('flushes an open database only when its path matches (%s)', async (matches) => {
	const dbDir = makeDbDir();
	const flushAsync = vi.fn(async () => {
		await new Promise<void>((resolve) => setImmediate(resolve));
		writeFileSync(join(dbDir, 'flushed.bin'), 'flushed');
	});
	vi.spyOn(dbIndex, 'getExistingDb').mockReturnValue({
		nativeDb: { directory: () => (matches ? dbDir + sep : join(testRoot, 'other-db')) },
		flushAsync
	} as unknown as NonNullable<ReturnType<typeof dbIndex.getExistingDb>>);

	const archivePath = join(testRoot, 'backup.mongreldb.tar.gz');
	await createBackupArchive(archivePath, dbDir);
	expect(flushAsync).toHaveBeenCalledTimes(matches ? 1 : 0);
	const names = await archiveEntryNames(archivePath);
	expect(names.includes('roamarr-db/flushed.bin')).toBe(matches);
});
