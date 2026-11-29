import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { kit } from './db';
import { getDatabasePath } from './db/paths';
import { getSettings, updateSettings } from './settings';
import { createBackupArchive, type BackupVerificationResult } from './backupArchive';

/**
 * Scheduled automatic backups (admin-configured). Auto-backups are written to
 * a `backups/` directory beside the database directory and are distinguished
 * from manual downloads by the `auto-` filename prefix; retention pruning only
 * ever deletes `auto-` files, so manually stored archives are never touched.
 *
 * A run is hard-killed mid-write (SIGKILL, OOM, power loss, container restart)
 * can leave an `auto-*.tmp` sibling behind. The next due run removes those
 * orphans before writing its own archive. A future-dated `backupLastAutoAt`
 * stamp (clock moved backwards) is treated as due so backups resume.
 */
export const AUTO_BACKUP_PREFIX = 'auto-roamarr-backup-';
export const AUTO_BACKUP_SUFFIX = '.mongreldb.tar.gz';
export const AUTO_BACKUP_TEMP_SUFFIX = `${AUTO_BACKUP_SUFFIX}.tmp`;
export const AUTO_BACKUP_SHA256_SUFFIX = `${AUTO_BACKUP_SUFFIX}.sha256`;
export const AUTO_BACKUP_SHA256_TEMP_SUFFIX = `${AUTO_BACKUP_SHA256_SUFFIX}.tmp`;

/** Consecutive auto-backup failures wait 5m, then 15m, then 60m (capped). */
export const AUTO_BACKUP_BACKOFF_MS = [5 * 60_000, 15 * 60_000, 60 * 60_000] as const;

let consecutiveFailures = 0;
let backoffUntilMs: number | null = null;
let lastAutoBackupError: string | null = null;
let lastAutoBackupErrorAt: string | null = null;
let autoBackupInFlight = false;

/** Test hook: clear backoff and the last auto-backup error. */
export function resetAutoBackupStateForTests() {
	consecutiveFailures = 0;
	backoffUntilMs = null;
	lastAutoBackupError = null;
	lastAutoBackupErrorAt = null;
	autoBackupInFlight = false;
}

export function getAutoBackupDir(dbPath: string = getDatabasePath()): string {
	return join(dirname(resolve(dbPath)), 'backups');
}

function autoBackupFilename(now: Date, sequence: number): string {
	const stamp = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
	const disambiguator = sequence ? `_${String(sequence).padStart(3, '0')}` : '';
	return `${AUTO_BACKUP_PREFIX}${stamp}${disambiguator}${AUTO_BACKUP_SUFFIX}`;
}

export function isValidAutoBackupFilename(name: string): boolean {
	if (!name || name !== basename(name) || /[/\\\0]|\.\./.test(name)) return false;
	if (!name.startsWith(AUTO_BACKUP_PREFIX) || !name.endsWith(AUTO_BACKUP_SUFFIX)) return false;
	return /^[A-Za-z0-9_-]+$/.test(name.slice(AUTO_BACKUP_PREFIX.length, -AUTO_BACKUP_SUFFIX.length));
}

export function resolveAutoBackupPath(name: string, dbPath: string = getDatabasePath()): string | null {
	if (!isValidAutoBackupFilename(name)) return null;
	const dir = resolve(getAutoBackupDir(dbPath));
	const target = resolve(dir, name);
	if (dirname(target) !== dir || !existsSync(target)) return null;
	return lstatSync(target, { throwIfNoEntry: false })?.isFile() ? target : null;
}

export function listAutoBackups(dir: string): string[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir, { withFileTypes: true })
		.filter((entry) => entry.isFile() && isValidAutoBackupFilename(entry.name))
		.map((entry) => entry.name)
		.sort();
}

export type StoredAutoBackup = {
	name: string;
	sizeBytes: number;
	createdAt: string;
	hasSha256: boolean;
	sha256: string | null;
};

export function readAutoBackupChecksum(target: string): Pick<StoredAutoBackup, 'hasSha256' | 'sha256'> {
	const sidecar = `${target}.sha256`;
	if (!lstatSync(sidecar, { throwIfNoEntry: false })?.isFile()) {
		return { hasSha256: false, sha256: null };
	}
	try {
		const sha256 = readFileSync(sidecar, 'utf8').match(/^[0-9a-f]{64}(?=\s|$)/i)?.[0] ?? null;
		return { hasSha256: true, sha256 };
	} catch {
		return { hasSha256: true, sha256: null };
	}
}

export function listAutoBackupDetails(dbPath: string = getDatabasePath()): StoredAutoBackup[] {
	const dir = getAutoBackupDir(dbPath);
	const backups: StoredAutoBackup[] = [];
	for (const name of listAutoBackups(dir).reverse()) {
		const target = join(dir, name);
		const st = lstatSync(target, { throwIfNoEntry: false });
		if (!st?.isFile()) continue;
		backups.push({ name, sizeBytes: st.size, createdAt: st.mtime.toISOString(), ...readAutoBackupChecksum(target) });
	}
	return backups;
}

function removeAutoBackupChecksum(target: string): void {
	const sidecar = `${target}.sha256`;
	try {
		if (lstatSync(sidecar, { throwIfNoEntry: false })?.isFile()) unlinkSync(sidecar);
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
			console.error('[auto-backup] failed to remove sidecar', sidecar, e);
		}
	}
}

export function deleteAutoBackup(name: string, dbPath: string = getDatabasePath()): boolean {
	const target = resolveAutoBackupPath(name, dbPath);
	if (!target) return false;
	try {
		unlinkSync(target);
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
		throw e;
	}
	removeAutoBackupChecksum(target);
	return true;
}

/**
 * Best-effort removal of orphaned `auto-*.tmp` and `auto-*.sha256.tmp` files
 * left behind by a hard-killed run. Only files matching the auto-backup temp
 * naming scheme are removed; completed `auto-` archives, completed `.sha256`
 * sidecars, non-`auto-` files, and anything else are left alone. Per-file
 * failures are logged and skipped; cleanup never throws. Returns the names
 * actually removed.
 */
export function removeStaleAutoBackupTempFiles(dir: string): string[] {
	if (!existsSync(dir)) return [];
	const removed: string[] = [];
	for (const name of readdirSync(dir)) {
		if (!name.startsWith(AUTO_BACKUP_PREFIX)) continue;
		if (!name.endsWith(AUTO_BACKUP_TEMP_SUFFIX) && !name.endsWith(AUTO_BACKUP_SHA256_TEMP_SUFFIX)) continue;
		try {
			unlinkSync(join(dir, name));
			removed.push(name);
		} catch (e) {
			console.error('[auto-backup] failed to remove stale temp file', name, e);
		}
	}
	return removed;
}

/**
 * Delete the oldest `auto-` archives beyond `retentionCount`. Sibling `.sha256`
 * sidecars are removed alongside their archives (best-effort, ENOENT ignored).
 * Files that do not match the auto-backup naming scheme (e.g. anything an
 * admin placed in the directory manually) are left alone. Returns the deleted
 * archive filenames.
 */
export function pruneAutoBackups(dir: string, retentionCount: number): string[] {
	const keep = Math.max(0, Math.floor(retentionCount));
	const files = listAutoBackups(dir);
	const excess = files.slice(0, Math.max(0, files.length - keep));
	for (const name of excess) {
		try {
			unlinkSync(join(dir, name));
		} catch (e) {
			console.error('[auto-backup] failed to prune', name, e);
		}
		removeAutoBackupChecksum(join(dir, name));
	}
	return excess;
}

export interface AutoBackupStatus {
	enabled: boolean;
	intervalHours: number;
	retentionCount: number;
	lastRunAt: string | null;
	nextDueAt: string | null;
	directory: string;
	storedCount: number;
	lastError: string | null;
	lastErrorAt: string | null;
	/** ISO time while a failure backoff window is open; otherwise null. */
	nextRetryAt: string | null;
}

export function autoBackupStatus(
	now: Date = new Date(),
	dbPath: string = getDatabasePath()
): AutoBackupStatus {
	const s = getSettings();
	const dir = getAutoBackupDir(dbPath);
	const lastRunAt = s.backupLastAutoAt;
	const last = lastRunAt == null ? NaN : new Date(lastRunAt).getTime();
	let nextDueAt: string | null = null;
	let nextRetryAt: string | null = null;
	if (s.backupAutoEnabled) {
		if (lastRunAt == null || Number.isNaN(last) || last > now.getTime()) {
			// Never ran yet, or the stamp is unparseable/future-dated: due on the next scheduler tick.
			nextDueAt = now.toISOString();
		} else {
			nextDueAt = new Date(last + s.backupIntervalHours * 3_600_000).toISOString();
		}
		if (backoffUntilMs !== null && now.getTime() < backoffUntilMs) {
			nextRetryAt = new Date(backoffUntilMs).toISOString();
			if (nextDueAt === null || nextDueAt < nextRetryAt) nextDueAt = nextRetryAt;
		}
	}
	return {
		enabled: s.backupAutoEnabled,
		intervalHours: s.backupIntervalHours,
		retentionCount: s.backupRetentionCount,
		lastRunAt,
		nextDueAt,
		directory: dir,
		storedCount: listAutoBackups(dir).length,
		lastError: lastAutoBackupError,
		lastErrorAt: lastAutoBackupErrorAt,
		nextRetryAt
	};
}

export type AutoBackupResult =
	| { ran: false; reason: 'disabled' | 'not-due' | 'in-progress' }
	| { ran: false; reason: 'backoff'; retryAfter: string; lastError: string | null }
	| { ran: true; file: string; sha256: string; pruned: string[] };

/**
 * Run one scheduled auto-backup when enabled and the configured interval has
 * elapsed since the last run. Writes to a `.tmp` sibling and renames into
 * place so an interrupted run never leaves a half-written archive behind.
 * A hard-killed run can leave a `.tmp` sibling behind; the next due run removes
 * those orphans before writing its own archive. A future-dated or unparseable
 * `backupLastAutoAt` stamp is treated as due so backups resume.
 *
 * Each archive is written together with a `sha256sum`-compatible `.sha256`
 * sidecar, both renamed into place atomically. `kit.checkpoint()` runs first
 * so rotated WAL segments are reclaimed before the directory is packed.
 * Throws on failure after arming exponential backoff; the scheduler wraps
 * this so a backup failure can never fail the tick. Disabled, not-due, and
 * in-backoff calls return without checkpointing.
 */
export async function runAutoBackupIfDue(
	now: Date = new Date(),
	dbPath: string = getDatabasePath()
): Promise<AutoBackupResult> {
	const s = getSettings();
	if (!s.backupAutoEnabled) return { ran: false, reason: 'disabled' };
	const last = s.backupLastAutoAt == null ? NaN : new Date(s.backupLastAutoAt).getTime();
	if (
		!Number.isNaN(last) &&
		last <= now.getTime() &&
		now.getTime() - last < s.backupIntervalHours * 3_600_000
	) {
		return { ran: false, reason: 'not-due' };
	}
	const maxBackoffMs = AUTO_BACKUP_BACKOFF_MS[AUTO_BACKUP_BACKOFF_MS.length - 1];
	if (
		backoffUntilMs !== null &&
		now.getTime() < backoffUntilMs &&
		backoffUntilMs - now.getTime() <= maxBackoffMs
	) {
		return {
			ran: false,
			reason: 'backoff',
			retryAfter: new Date(backoffUntilMs).toISOString(),
			lastError: lastAutoBackupError
		};
	}

	return executeAutoBackup(now, dbPath, s.backupRetentionCount);
}

export async function runAutoBackupNow(
	now: Date = new Date(),
	dbPath: string = getDatabasePath()
): Promise<AutoBackupResult> {
	return executeAutoBackup(now, dbPath, getSettings().backupRetentionCount);
}

async function executeAutoBackup(
	now: Date,
	dbPath: string,
	retentionCount: number
): Promise<AutoBackupResult> {
	if (autoBackupInFlight) return { ran: false, reason: 'in-progress' };
	autoBackupInFlight = true;
	try {
		const dir = getAutoBackupDir(dbPath);
		let dest = join(dir, autoBackupFilename(now, 0));
		for (
			let sequence = 1;
			existsSync(dest) || existsSync(`${dest}.sha256`);
			sequence++
		) {
			dest = join(dir, autoBackupFilename(now, sequence));
		}
		const tmp = `${dest}.tmp`;
		const sidecar = `${dest}.sha256`;
		const sidecarTmp = `${sidecar}.tmp`;
		let verified: BackupVerificationResult;
		try {
			mkdirSync(dir, { recursive: true });
			removeStaleAutoBackupTempFiles(dir);
			kit.checkpoint();
			verified = await createBackupArchive(tmp, dbPath);
			writeFileSync(sidecarTmp, `${verified.sha256}  ${basename(dest)}\n`);
			renameSync(tmp, dest);
			renameSync(sidecarTmp, sidecar);
		} catch (e) {
			try {
				unlinkSync(tmp);
			} catch {
				// ignore best-effort cleanup failures
			}
			try {
				unlinkSync(sidecarTmp);
			} catch {
				// ignore best-effort cleanup failures
			}
			const delayMs = AUTO_BACKUP_BACKOFF_MS[Math.min(consecutiveFailures, AUTO_BACKUP_BACKOFF_MS.length - 1)];
			consecutiveFailures += 1;
			backoffUntilMs = now.getTime() + delayMs;
			lastAutoBackupError = e instanceof Error ? e.message : String(e);
			lastAutoBackupErrorAt = now.toISOString();
			throw e;
		}
		consecutiveFailures = 0;
		backoffUntilMs = null;
		lastAutoBackupError = null;
		lastAutoBackupErrorAt = null;
		updateSettings({ backupLastAutoAt: now.toISOString() });
		const pruned = pruneAutoBackups(dir, retentionCount);
		return { ran: true, file: dest, sha256: verified.sha256, pruned };
	} finally {
		autoBackupInFlight = false;
	}
}
