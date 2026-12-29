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
import { m } from '$lib/paraglide/messages';
import type { PageServerLoad } from './$types';

/** Logs `logMessage` (English, for the server log) and returns the catalog `message` for the form. */
function userFacingError(e: unknown, logMessage: string, message: string): string {
	console.error(logMessage, e);
	return message;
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
			return fail(400, { error: m.backup_error_interval() });
		}
		if (!Number.isInteger(backupRetentionCount) || backupRetentionCount < 1 || backupRetentionCount > 100) {
			return fail(400, { error: m.backup_error_retention() });
		}
		updateSettings({ backupAutoEnabled, backupIntervalHours, backupRetentionCount });
		logAudit(u.id, 'settings_update', 'settings', 1, {
			changed: ['backupAutoEnabled', 'backupIntervalHours', 'backupRetentionCount']
		});
		setFlash(cookies, m.backup_flash_auto_saved());
		throw redirect(303, '/backup');
	},

	cancelRestore: ({ locals, cookies }) => {
		const u = requireAdmin(locals);
		const { cancelled, removedDirs } = cancelPendingRestore();
		if (cancelled) {
			logAudit(u.id, 'db_restore_cancel', 'settings', 1, { removedDirs: removedDirs.length });
			setFlash(cookies, m.backup_flash_restore_cancelled());
		} else {
			setFlash(cookies, m.backup_flash_no_pending_restore());
		}
		throw redirect(303, '/backup');
	},

	runAutoBackupNow: async ({ locals, cookies, getClientAddress }) => {
		const u = requireAdmin(locals);
		const limit = checkRateLimit(getClientAddress(), 'backup:run-now', { maxAttempts: 3, windowMs: 60_000 });
		if (!limit.allowed) {
			return fail(429, { error: m.common_error_rate_limited(), retryAfter: limit.retryAfter });
		}
		try {
			const res = await runAutoBackupNow();
			if (!res.ran) return fail(409, { error: m.backup_error_run_in_progress() });
			const file = basename(res.file);
			logAudit(u.id, 'db_auto_backup_run', 'settings', 1, { file, sha256: res.sha256, pruned: res.pruned.length });
			setFlash(cookies, m.backup_flash_auto_created({ file }));
			throw redirect(303, '/backup');
		} catch (e) {
			if (isRedirect(e) || isHttpError(e)) throw e;
			return fail(400, { error: userFacingError(e, 'Failed to run automatic backup', m.backup_error_run_failed()) });
		}
	},

	deleteAutoBackup: async ({ locals, request, cookies }) => {
		const u = requireAdmin(locals);
		const name = String((await request.formData()).get('file') ?? '').trim();
		if (!isValidAutoBackupFilename(name)) return fail(400, { error: m.backup_error_invalid_filename() });
		if (!deleteAutoBackup(name)) return fail(404, { error: m.backup_error_not_found() });
		logAudit(u.id, 'db_auto_backup_delete', 'settings', 1, { file: name });
		setFlash(cookies, m.backup_flash_auto_deleted({ name }));
		throw redirect(303, '/backup');
	},

	restore: async ({ locals, request, cookies, getClientAddress }) => {
		const u = requireAdmin(locals);
		const limit = checkRateLimit(getClientAddress(), 'backup:restore', RESTORE_RATE_LIMIT);
		if (!limit.allowed) {
			return fail(429, { error: m.common_error_rate_limited(), retryAfter: limit.retryAfter });
		}
		const f = await request.formData();
		const file = f.get('file');
		if (!(file instanceof File)) return fail(400, { error: m.backup_error_upload_required() });
		if (!isBackupFilename(file.name.toLowerCase())) {
			return fail(400, { error: m.backup_error_wrong_type() });
		}
		const restoreLimit = maxRestoreBytes();
		if (restoreLimit !== null && file.size > restoreLimit) {
			return fail(400, {
				error: m.backup_error_too_large({ limit: restoreLimit })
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
				return fail(400, { error: m.backup_error_no_database() });
			}

			try {
				validateRestoredDirectory(restoredDbPath);
			} catch (e) {
				const original = e instanceof Error ? e.message : String(e);
				console.error('Backup integrity check failed:', original);
				return fail(400, {
					error: userFacingError(e, 'Backup integrity check failed', m.backup_error_integrity())
				});
			}

			const restoredAttachmentsPath = findAttachmentsDirectory(extractRoot);
			const previousMarker = readRestoreMarker(dbPath);
			writeRestoreMarker(restoredDbPath, restoredAttachmentsPath ?? undefined, dbPath);
			markerWritten = true;
			cleanupStagedRestoreWrapper(previousMarker, dbPath, { exclude: extractRoot });

			logAudit(u.id, 'db_restore', 'settings', 1);
			setFlash(cookies, m.backup_flash_restore_pending());
			throw redirect(303, '/backup');
		} catch (e) {
			if (e && typeof e === 'object' && 'status' in e) throw e;
			const original = e instanceof Error ? e.message : String(e);
			console.error('Restore failed:', original);
			return fail(400, { error: userFacingError(e, 'Restore failed', m.backup_error_restore_failed()) });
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
