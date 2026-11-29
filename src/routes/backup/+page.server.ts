import { fail, isHttpError, isRedirect, redirect, type Actions } from '@sveltejs/kit';
import { createReadStream, createWriteStream, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { createGunzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { requireAdmin } from '$lib/server/auth';
import { logAudit } from '$lib/server/audit';
import { setFlash } from '$lib/server/flash';
import { checkRateLimit } from '$lib/server/rateLimit';
import { getDatabasePath } from '$lib/server/db/paths';
import {
	RESTORE_WRAPPER_PREFIX,
	cancelPendingRestore,
	cleanupStagedRestoreWrapper,
	findMongrelDbDirectory,
	findAttachmentsDirectory,
	getPendingRestoreInfo,
	readRestoreMarker,
	validateRestoredDirectory,
	writeRestoreMarker
} from '$lib/server/restore';
import { updateSettings } from '$lib/server/settings';
import { autoBackupStatus, deleteAutoBackup, isValidAutoBackupFilename, listAutoBackupDetails, runAutoBackupNow } from '$lib/server/autoBackup';
import { extract } from 'tar-stream';
import type { PageServerLoad } from './$types';

function userFacingError(e: unknown, fallback: string): string {
	console.error(fallback, e);
	return fallback;
}

const ALLOWED_BACKUP_EXTENSIONS = ['.mongreldb.tar.gz', '.tar.gz'];
const RESTORE_RATE_LIMIT = { maxAttempts: 3, windowMs: 60_000 };

/** `undefined` / `0` / `unlimited` = no application cap (adapter `BODY_SIZE_LIMIT` still applies). */
function maxRestoreBytes(): number | null {
	const raw = process.env.ROAMARR_MAX_RESTORE_BYTES?.trim();
	if (!raw || raw === '0' || raw.toLowerCase() === 'unlimited') return null;
	const parsed = Number(raw);
	if (!Number.isFinite(parsed) || parsed < 1) {
		throw new Error('ROAMARR_MAX_RESTORE_BYTES must be a positive byte count, 0, or unlimited');
	}
	return parsed;
}

function isBackupFilename(name: string): boolean {
	return ALLOWED_BACKUP_EXTENSIONS.some((ext) => name.endsWith(ext));
}

async function extractRestoreArchive(archivePath: string, extractRoot: string): Promise<void> {
	const root = resolve(extractRoot);
	const archive = extract();
	let pendingWrite: Promise<void> | undefined;
	archive.on('entry', ({ name, type, size }, stream, next) => {
		if (type !== 'file' && type !== 'directory') {
			return next(new Error('Unsupported backup archive entry type'));
		}
		const destination = resolve(root, name);
		if (
			name.includes('\0') ||
			/^[/\\]/.test(name) ||
			name.split(/[/\\]/).some((segment) => segment === '..' || /^[a-z]:/i.test(segment)) ||
			!destination.startsWith(root + sep)
		) {
			return next(new Error('Invalid backup archive entry path'));
		}

		try {
			if (type === 'directory') {
				if (size !== 0) return next(new Error('Invalid backup archive directory size'));
				mkdirSync(destination, { recursive: true, mode: 0o700 });
				stream.resume();
				return next();
			}
			mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
			pendingWrite = pipeline(stream, createWriteStream(destination, { flags: 'wx', mode: 0o600 }));
			void pendingWrite.then(() => next(), next);
		} catch (error) {
			next(error as Error);
		}
	});

	try {
		await pipeline(createReadStream(archivePath), createGunzip(), archive);
	} finally {
		// Wait for the file stream to close before the caller removes the extraction tree.
		await pendingWrite;
	}
}

export const load: PageServerLoad = ({ locals }) => {
	requireAdmin(locals);
	return {
		autoBackup: autoBackupStatus(),
		pendingRestore: getPendingRestoreInfo(),
		storedBackups: listAutoBackupDetails()
	};
};

export const actions: Actions = {
	saveAutoBackup: async ({ request, locals, cookies }) => {
		const u = requireAdmin(locals);
		const f = await request.formData();
		const backupAutoEnabled = f.get('backupAutoEnabled') === 'on';
		const backupIntervalHours = Number(f.get('backupIntervalHours') ?? 24);
		const backupRetentionCount = Number(f.get('backupRetentionCount') ?? 7);
		if (!Number.isInteger(backupIntervalHours) || backupIntervalHours < 1 || backupIntervalHours > 720) {
			return fail(400, { error: 'Backup interval must be an integer between 1 and 720 hours' });
		}
		if (!Number.isInteger(backupRetentionCount) || backupRetentionCount < 1 || backupRetentionCount > 100) {
			return fail(400, { error: 'Retention must be an integer between 1 and 100 backups' });
		}
		updateSettings({ backupAutoEnabled, backupIntervalHours, backupRetentionCount });
		logAudit(u.id, 'settings_update', 'settings', 1, {
			changed: ['backupAutoEnabled', 'backupIntervalHours', 'backupRetentionCount']
		});
		setFlash(cookies, 'Auto-backup settings saved.');
		throw redirect(303, '/backup');
	},

	cancelRestore: ({ locals, cookies }) => {
		const u = requireAdmin(locals);
		const { cancelled, removedDirs } = cancelPendingRestore();
		if (cancelled) {
			logAudit(u.id, 'db_restore_cancel', 'settings', 1, { removedDirs: removedDirs.length });
			setFlash(cookies, 'Pending restore cancelled.');
		} else {
			setFlash(cookies, 'No pending restore to cancel.');
		}
		throw redirect(303, '/backup');
	},

	runAutoBackupNow: async ({ locals, cookies, getClientAddress }) => {
		const u = requireAdmin(locals);
		const limit = checkRateLimit(getClientAddress(), 'backup:run-now', { maxAttempts: 3, windowMs: 60_000 });
		if (!limit.allowed) {
			return fail(429, { error: 'Too many attempts. Try again later.', retryAfter: limit.retryAfter });
		}
		try {
			const res = await runAutoBackupNow();
			if (!res.ran) return fail(409, { error: 'An automatic backup is already in progress.' });
			const file = basename(res.file);
			logAudit(u.id, 'db_auto_backup_run', 'settings', 1, { file, sha256: res.sha256, pruned: res.pruned.length });
			setFlash(cookies, `Automatic backup created (${file}).`);
			throw redirect(303, '/backup');
		} catch (e) {
			if (isRedirect(e) || isHttpError(e)) throw e;
			return fail(400, { error: userFacingError(e, 'Failed to run automatic backup') });
		}
	},

	deleteAutoBackup: async ({ locals, request, cookies }) => {
		const u = requireAdmin(locals);
		const name = String((await request.formData()).get('file') ?? '').trim();
		if (!isValidAutoBackupFilename(name)) return fail(400, { error: 'Invalid backup filename.' });
		if (!deleteAutoBackup(name)) return fail(404, { error: 'Backup file not found.' });
		logAudit(u.id, 'db_auto_backup_delete', 'settings', 1, { file: name });
		setFlash(cookies, `Deleted automatic backup ${name}.`);
		throw redirect(303, '/backup');
	},

	restore: async ({ locals, request, cookies, getClientAddress }) => {
		const u = requireAdmin(locals);
		const limit = checkRateLimit(getClientAddress(), 'backup:restore', RESTORE_RATE_LIMIT);
		if (!limit.allowed) {
			return fail(429, { error: 'Too many attempts. Try again later.', retryAfter: limit.retryAfter });
		}
		const f = await request.formData();
		const file = f.get('file');
		if (!(file instanceof File)) return fail(400, { error: 'Upload a file' });
		if (!isBackupFilename(file.name.toLowerCase())) {
			return fail(400, { error: 'Upload a Roamarr MongrelDB backup (.mongreldb.tar.gz)' });
		}
		const restoreLimit = maxRestoreBytes();
		if (restoreLimit !== null && file.size > restoreLimit) {
			return fail(400, {
				error: `Backup file must be ${restoreLimit} bytes or smaller`
			});
		}

		const dbPath = resolve(getDatabasePath());
		const dbParent = dirname(dbPath);
		const extractRoot = mkdtempSync(join(dbParent, RESTORE_WRAPPER_PREFIX));
		let uploadRoot: string | undefined;
		let markerWritten = false;

		try {
			uploadRoot = mkdtempSync(join(tmpdir(), 'roamarr-restore-'));
			const archivePath = join(uploadRoot, 'backup.tar.gz');
			await pipeline(Readable.fromWeb(file.stream() as any), createWriteStream(archivePath));

			await extractRestoreArchive(archivePath, extractRoot);

			const restoredDbPath = findMongrelDbDirectory(extractRoot);
			if (!restoredDbPath) {
				return fail(400, { error: 'Backup does not contain a MongrelDB database directory' });
			}

			try {
				validateRestoredDirectory(restoredDbPath);
			} catch (e) {
				const original = e instanceof Error ? e.message : String(e);
				console.error('Backup integrity check failed:', original);
				return fail(400, {
					error: userFacingError(e, 'Backup integrity check failed')
				});
			}

			const restoredAttachmentsPath = findAttachmentsDirectory(extractRoot);
			const previousMarker = readRestoreMarker(dbPath);
			writeRestoreMarker(restoredDbPath, restoredAttachmentsPath ?? undefined, dbPath);
			markerWritten = true;
			cleanupStagedRestoreWrapper(previousMarker, dbPath, { exclude: extractRoot });

			logAudit(u.id, 'db_restore', 'settings', 1);
			setFlash(cookies, 'Restore pending. Restart the app to complete.');
			throw redirect(303, '/backup');
		} catch (e) {
			if (e && typeof e === 'object' && 'status' in e) throw e;
			const original = e instanceof Error ? e.message : String(e);
			console.error('Restore failed:', original);
			return fail(400, { error: userFacingError(e, 'Restore failed') });
		} finally {
			if (uploadRoot) {
				try {
					rmSync(uploadRoot, { recursive: true, force: true });
				} catch {}
			}
			// When the marker was not written (validation failure, extract error,
			// etc.) the extraction tree is dead weight next to the live database and
			// must come down now. When the marker WAS written, applyPendingRestore
			// owns the tree on the next boot and cleans it up itself.
			if (!markerWritten) {
				try {
					rmSync(extractRoot, { recursive: true, force: true });
				} catch {}
			}
		}
	}
};
