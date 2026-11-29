import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, statSync, unlinkSync, type Stats } from 'node:fs';
import { lstat, open, readdir, readlink, stat } from 'node:fs/promises';
import { basename, join, resolve, sep } from 'node:path';
import { Transform } from 'node:stream';
import { createGzip, createGunzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { extract as tarExtract, pack as tarPack, type Header, type Pack } from 'tar-stream';
import * as dbIndex from './db/index';
import { getDatabasePath } from './db/paths';
import { getAttachmentsPath } from './restore';
import { findGeonamesTableIds, shouldExcludeFromBackup } from './backupFilter';

export interface BackupVerificationResult {
	sha256: string;
	entryCount: number;
	hasCatalog: boolean;
}

/**
 * Verify a `.mongreldb.tar.gz` archive: it must gunzip and parse as a tar
 * stream containing at least one entry and a database CATALOG file. Returns
 * the SHA-256 of the compressed bytes (the file as written), the number of
 * tar entries seen, and whether the CATALOG was detected. Rejects cleanly on
 * truncated/corrupt archives without leaking file descriptors.
 */
export async function verifyBackupArchive(archivePath: string): Promise<BackupVerificationResult> {
	const hash = createHash('sha256');
	let entryCount = 0;
	let hasCatalog = false;

	const hasher = new Transform({
		transform(chunk, _encoding, callback) {
			hash.update(chunk);
			callback(null, chunk);
		}
	});

	const extract = tarExtract();
	extract.on('entry', (header, stream, next) => {
		entryCount += 1;
		if (header.name === 'CATALOG' || header.name.endsWith('/CATALOG')) hasCatalog = true;
		stream.on('end', next);
		stream.resume();
	});

	await pipeline(createReadStream(archivePath), hasher, createGunzip(), extract);

	if (entryCount === 0 || !hasCatalog) {
		throw new Error('Backup archive verification failed: missing database CATALOG');
	}

	return { sha256: hash.digest('hex'), entryCount, hasCatalog };
}

async function packTree(
	pack: Pack,
	absPath: string,
	tarName: string,
	ignore: (relativePath: string) => boolean,
	rootStat?: Stats
): Promise<void> {
	try {
		const entryStat = rootStat ?? (await lstat(absPath));
		const { mode, mtime, size } = entryStat;
		const header: Partial<Header> & { name: string } = { name: tarName, mode, mtime, size: 0 };
		let children: string[] = [];
		if (entryStat.isDirectory()) {
			header.name += '/';
			header.type = 'directory';
			children = await readdir(absPath);
		} else if (entryStat.isSymbolicLink()) {
			header.type = 'symlink';
			header.linkname = await readlink(absPath);
		} else if (entryStat.isFile()) {
			header.type = 'file';
			header.size = size;
		} else {
			return;
		}

		if (header.type === 'file' && size > 0) {
			// Open the file before emitting its header so a vanished file can be skipped.
			const file = await open(absPath);
			try {
				const entry = pack.entry(header);
				await pipeline(createReadStream(absPath, { fd: file, start: 0, end: size - 1 }), entry);
			} finally {
				await file.close();
			}
			return;
		}

		await new Promise<void>((resolve, reject) => {
			pack.entry(header, Buffer.alloc(0), (err) => (err ? reject(err) : resolve()));
		});
		for (const child of children) {
			const childName = `${tarName}/${child}`;
			if (!ignore(childName)) await packTree(pack, join(absPath, child), childName, ignore);
		}
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
	}
}

/**
 * Write a full `.mongreldb.tar.gz` backup of the database (plus attachments
 * when they live outside the database directory) to `destPath`. This is the
 * same archive routine the manual `/backup` download uses; scheduled
 * auto-backups write through it too so both paths stay identical.
 *
 * The GeoNames city catalog is re-importable reference data (~30 MB): the
 * table shell is kept so CATALOG opens, but run/index payloads are omitted.
 *
 * The archive is verified immediately after writing; on any failure the
 * partial archive is removed and the error is rethrown.
 */
export async function createBackupArchive(
	destPath: string,
	dbPath: string = getDatabasePath()
): Promise<BackupVerificationResult> {
	const resolvedDbPath = resolve(dbPath);
	const attachmentsPath = getAttachmentsPath(resolvedDbPath);
	const resolvedAttachments = resolve(attachmentsPath);
	const dbName = basename(resolvedDbPath);
	const attachmentsInsideDb =
		resolvedAttachments === resolvedDbPath || resolvedAttachments.startsWith(resolvedDbPath + sep);

	// Vitest mocks can throw on reads of missing exports, even under typeof.
	const existing =
		Object.hasOwn(dbIndex, 'getExistingDb') && typeof dbIndex.getExistingDb === 'function'
			? dbIndex.getExistingDb()
			: null;
	if (existing && resolve(existing.nativeDb.directory()) === resolvedDbPath) {
		await existing.flushAsync();
	}
	const geonamesTableIds = findGeonamesTableIds(resolvedDbPath);

	try {
		const pack = tarPack();
		const pipelinePromise = pipeline(pack, createGzip(), createWriteStream(destPath));
		// The output can fail while the directory walk is still in flight.
		void pipelinePromise.catch(() => {});
		try {
			await packTree(
				pack,
				resolvedDbPath,
				dbName,
				(p) => shouldExcludeFromBackup(p, geonamesTableIds),
				await stat(resolvedDbPath)
			);
			if (!attachmentsInsideDb) {
				const attachmentsStat = statSync(resolvedAttachments, { throwIfNoEntry: false });
				if (attachmentsStat?.isDirectory()) {
					const noGeonamesTables = new Set<string>();
					await packTree(
						pack,
						resolvedAttachments,
						'attachments',
						(p) => shouldExcludeFromBackup(p, noGeonamesTables),
						attachmentsStat
					);
				}
			}
			pack.finalize();
		} catch (err) {
			pack.destroy(err instanceof Error ? err : new Error(String(err)));
		}
		await pipelinePromise;
		return await verifyBackupArchive(destPath);
	} catch (err) {
		try {
			unlinkSync(destPath);
		} catch {
			// ignore best-effort cleanup failures
		}
		throw err;
	}
}
