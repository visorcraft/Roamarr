import {
	existsSync,
	readdirSync,
	readFileSync,
	writeFileSync,
	renameSync,
	cpSync,
	rmSync,
	lstatSync,
	statSync
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import mongreldb from '@visorcraft/mongreldb';
import type { Database as NativeDatabase } from '@visorcraft/mongreldb/native.js';
import { getDatabasePath } from './db/paths';
import { getAttachmentsPath } from './paths';
// Namespace import: a named import of databaseCredentialsFromEnv fails in
// suites that mock `$lib/server/db` without that export.
import * as dbIndex from './db/index';

export { getAttachmentsPath };

function readDatabaseCredentials(): { username: string; password: string } | undefined {
	if (typeof dbIndex.databaseCredentialsFromEnv === 'function') {
		return dbIndex.databaseCredentialsFromEnv();
	}
	const username = process.env.DATABASE_USER;
	const password = process.env.DATABASE_PASS;
	if (!username && !password) return undefined;
	if (!username || !password) throw new Error('DATABASE_USER and DATABASE_PASS must both be set.');
	return { username, password };
}

function nativeErrorCode(err: unknown): string {
	if (typeof err === 'object' && err !== null && 'code' in err) {
		const code = (err as { code: unknown }).code;
		if (typeof code === 'string') return code;
	}
	return '';
}

function rethrowRestoreOpenError(err: unknown): never {
	const code = nativeErrorCode(err);
	const msg = err instanceof Error ? err.message : String(err);
	if (code === 'MONGRELDB_AUTH_REQUIRED' || /authentication required/i.test(msg)) {
		throw new Error(
			'This backup requires database credentials (DATABASE_USER and DATABASE_PASS).'
		);
	}
	if (/invalid credentials/i.test(msg)) {
		throw new Error('DATABASE_USER / DATABASE_PASS credentials do not match the backup.');
	}
	if (/authentication not required/i.test(msg)) {
		throw new Error(
			'This backup does not use database credentials while DATABASE_USER and DATABASE_PASS are configured.'
		);
	}
	// Unencrypted directories also report MONGRELDB_NOT_FOUND. Match the salt
	// file message before the generic decrypt failure.
	if (/encryption salt file/i.test(msg)) {
		throw new Error('This backup is not encrypted and cannot be opened with ROAMARR_SECRET.');
	}
	if (code === 'MONGRELDB_NOT_FOUND' || /no catalog found/i.test(msg)) {
		throw new Error('The backup could not be decrypted with the current ROAMARR_SECRET.');
	}
	throw err;
}

const NativeDatabaseClass = (mongreldb as unknown as { Database: typeof NativeDatabase }).Database;

export type RestoreMarker = {
	databasePath: string;
	attachmentsPath?: string;
};

export const RESTORE_WRAPPER_PREFIX = '.roamarr-restore-';

export function getRestoreMarkerPath(dbPath: string = getDatabasePath()): string {
	return join(resolve(dirname(dbPath)), 'restore-pending.json');
}

export function readRestoreMarker(dbPath: string = getDatabasePath()): RestoreMarker | null {
	const path = getRestoreMarkerPath(dbPath);
	if (!existsSync(path)) return null;
	try {
		return JSON.parse(readFileSync(path, 'utf8')) as RestoreMarker;
	} catch {
		return null;
	}
}

export function writeRestoreMarker(
	extractedDbPath: string,
	extractedAttachmentsPath?: string,
	dbPath: string = getDatabasePath()
): void {
	const marker: RestoreMarker = { databasePath: resolve(extractedDbPath) };
	if (extractedAttachmentsPath) {
		marker.attachmentsPath = resolve(extractedAttachmentsPath);
	}
	writeFileSync(getRestoreMarkerPath(dbPath), JSON.stringify(marker));
}

export function removeRestoreMarker(dbPath: string = getDatabasePath()): void {
	try {
		rmSync(getRestoreMarkerPath(dbPath), { force: true });
	} catch {
		// ignore best-effort cleanup failures
	}
}

export function resolveSafeRestoreWrapperDirs(
	marker: RestoreMarker,
	dbPath: string = getDatabasePath()
): string[] {
	const liveDb = resolve(dbPath);
	const dbParent = dirname(liveDb);
	const liveAttachments = resolve(getAttachmentsPath(dbPath));
	const wrappers = new Set<string>();
	for (const path of [marker.databasePath, marker.attachmentsPath]) {
		if (typeof path !== 'string' || !path) continue;
		const rel = relative(dbParent, resolve(path));
		if (!rel || rel === '.' || rel.startsWith('..') || isAbsolute(rel)) continue;
		const topSegment = rel.split(sep)[0];
		if (!topSegment.startsWith(RESTORE_WRAPPER_PREFIX) || topSegment === RESTORE_WRAPPER_PREFIX) continue;
		const wrapper = join(dbParent, topSegment);
		if (dirname(wrapper) !== dbParent || wrapper === liveDb || wrapper === liveAttachments) continue;
		if (liveAttachments.startsWith(wrapper + sep)) continue;
		try {
			if (lstatSync(wrapper).isDirectory()) wrappers.add(wrapper);
		} catch {
			// Skip wrappers that cannot be verified.
		}
	}
	return [...wrappers];
}

export function cleanupStagedRestoreWrapper(
	marker: RestoreMarker | null,
	dbPath: string = getDatabasePath(),
	opts?: { exclude?: string }
): string[] {
	if (!marker) return [];
	const excluded = opts?.exclude ? resolve(opts.exclude) : undefined;
	const removed: string[] = [];
	for (const wrapper of resolveSafeRestoreWrapperDirs(marker, dbPath)) {
		if (wrapper === excluded) continue;
		try {
			rmSync(wrapper, { recursive: true, force: true });
			removed.push(wrapper);
		} catch {
			// Continue cleaning up other verified wrappers.
		}
	}
	return removed;
}

export function cancelPendingRestore(dbPath: string = getDatabasePath()): {
	cancelled: boolean;
	removedDirs: string[];
} {
	const marker = readRestoreMarker(dbPath);
	if (!marker) return { cancelled: false, removedDirs: [] };
	removeRestoreMarker(dbPath);
	if (lstatSync(getRestoreMarkerPath(dbPath), { throwIfNoEntry: false })) {
		throw new Error('Could not remove the pending restore marker');
	}
	return { cancelled: true, removedDirs: cleanupStagedRestoreWrapper(marker, dbPath) };
}

export type PendingRestoreInfo = { stagedAt: string | null; hasAttachments: boolean };

export function getPendingRestoreInfo(dbPath: string = getDatabasePath()): PendingRestoreInfo | null {
	const marker = readRestoreMarker(dbPath);
	if (!marker) return null;
	let stagedAt: string | null = null;
	try {
		stagedAt = statSync(getRestoreMarkerPath(dbPath)).mtime.toISOString();
	} catch {
		// The marker may have disappeared since it was read.
	}
	return { stagedAt, hasAttachments: Boolean(marker.attachmentsPath) };
}

function isMongrelDbDirectory(dir: string): boolean {
	return (
		existsSync(dir) &&
		statSync(dir).isDirectory() &&
		existsSync(join(dir, 'CATALOG')) &&
		existsSync(join(dir, 'tables'))
	);
}

export function findMongrelDbDirectory(root: string): string | null {
	for (const entry of readdirSync(root)) {
		const candidate = join(root, entry);
		if (isMongrelDbDirectory(candidate)) return candidate;
	}
	return null;
}

export function findAttachmentsDirectory(root: string): string | null {
	const defaultName = join(root, 'attachments');
	if (existsSync(defaultName) && statSync(defaultName).isDirectory()) return defaultName;
	return null;
}

export function validateRestoredDirectory(dir: string): void {
	if (!isMongrelDbDirectory(dir)) {
		throw new Error('Extracted directory is not a valid MongrelDB database');
	}

	const passphrase = process.env.ROAMARR_SECRET;
	if (!passphrase) {
		throw new Error('ROAMARR_SECRET is required to validate encrypted backups');
	}

	const credentials = readDatabaseCredentials();
	let db: NativeDatabase;
	try {
		db = credentials
			? NativeDatabaseClass.openEncryptedWithCredentials(
					dir,
					passphrase,
					credentials.username,
					credentials.password
				)
			: NativeDatabaseClass.openEncrypted(dir, passphrase);
	} catch (err) {
		rethrowRestoreOpenError(err);
	}

	try {
		const doctorReport = JSON.parse(db.doctor()) as { ok: boolean; quarantined?: unknown[] };
		if (!doctorReport.ok) {
			throw new Error(`Integrity check failed: ${JSON.stringify(doctorReport)}`);
		}

		const names = new Set(db.tableNames());
		if (!names.has('__kit_schema_migrations') || !names.has('settings')) {
			throw new Error('Backup is missing required tables');
		}
	} finally {
		db.close();
	}
}

/**
 * Reverses a completed swapDirectory(target, source): restores the live
 * directory's pre-swap contents and moves the restored contents back where the
 * marker expects them. Never deletes <target>.old.
 */
function undoSwap(target: string, source: string): void {
	const targetPath = resolve(target);
	const sourcePath = resolve(source);
	const oldPath = `${targetPath}.old`;
	if (!existsSync(oldPath)) return;
	if (existsSync(targetPath)) {
		if (existsSync(sourcePath)) {
			// Installed through the cross-device copy fallback; the source is intact.
			rmSync(targetPath, { recursive: true, force: true });
		} else {
			// Installed by rename; move it back to where the marker expects it.
			renameSync(targetPath, sourcePath);
		}
	}
	renameSync(oldPath, targetPath);
}

function swapDirectory(target: string, source: string): void {
	const targetPath = resolve(target);
	const sourcePath = resolve(source);
	const oldPath = `${targetPath}.old`;

	if (!existsSync(sourcePath)) {
		throw new Error(`Restored directory not found: ${sourcePath}`);
	}

	// Remove any stale .old directory from a previous attempt.
	rmSync(oldPath, { recursive: true, force: true });

	if (existsSync(targetPath)) {
		renameSync(targetPath, oldPath);
	}

	try {
		renameSync(sourcePath, targetPath);
	} catch (err) {
		// Cross-device or unexpected rename failure: copy instead.
		cpSync(sourcePath, targetPath, { recursive: true, force: true });
		rmSync(sourcePath, { recursive: true, force: true });
	}
}

export function cleanupRestoreOldDirectories(dbPath: string = getDatabasePath()): void {
	rmSync(`${resolve(dbPath)}.old`, { recursive: true, force: true });
	rmSync(`${resolve(getAttachmentsPath(dbPath))}.old`, { recursive: true, force: true });
}

export function applyPendingRestore(dbPath: string = getDatabasePath()): void {
	const marker = readRestoreMarker(dbPath);
	if (!marker) return;

	// Preflight every restored path before any mutation so a bad marker never
	// touches the live directories.
	for (const p of [marker.databasePath, marker.attachmentsPath]) {
		if (!p) continue;
		if (!existsSync(p)) {
			throw new Error(`Restored directory not found: ${resolve(p)}`);
		}
		if (!statSync(p).isDirectory()) {
			throw new Error(`Restored path is not a directory: ${resolve(p)}`);
		}
	}

	swapDirectory(dbPath, marker.databasePath);

	if (marker.attachmentsPath) {
		try {
			swapDirectory(getAttachmentsPath(dbPath), marker.attachmentsPath);
		} catch (err) {
			try {
				undoSwap(dbPath, marker.databasePath);
			} catch {
				// Swallow undo failures; the original error is the one to rethrow.
			}
			throw err;
		}
	}

	removeRestoreMarker(dbPath);
	cleanupStagedRestoreWrapper(marker, dbPath);
}
