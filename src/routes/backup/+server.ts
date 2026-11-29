import { createReadStream, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { error, type RequestHandler } from '@sveltejs/kit';
import { requireAdmin } from '$lib/server/auth';
import { checkRateLimit } from '$lib/server/rateLimit';
import { createBackupArchive } from '$lib/server/backupArchive';
import { logAudit } from '$lib/server/audit';

const BACKUP_DOWNLOAD_RATE_LIMIT = { maxAttempts: 3, windowMs: 60_000 };

function backupFilename() {
	const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
	return `roamarr-backup-${stamp}.mongreldb.tar.gz`;
}

function cleanupTemp(path: string) {
	try {
		unlinkSync(path);
	} catch {
		// ignore best-effort cleanup failures
	}
}

export const GET: RequestHandler = async ({ locals, getClientAddress }) => {
	const u = requireAdmin(locals);
	const limit = checkRateLimit(getClientAddress(), 'backup:download', BACKUP_DOWNLOAD_RATE_LIMIT);
	if (!limit.allowed) throw error(429, `Rate limited. Try again in ${limit.retryAfter ?? 1} seconds.`);

	const tmpPath = join(
		tmpdir(),
		`roamarr-backup-${process.hrtime.bigint().toString(36)}-${Date.now()}.tar.gz`
	);

	let sha256: string;
	try {
		({ sha256 } = await createBackupArchive(tmpPath));
		logAudit(u.id, 'db_backup_download', 'settings', 1, { sha256 });
	} catch (err) {
		cleanupTemp(tmpPath);
		throw err;
	}

	const file = createReadStream(tmpPath);
	let finished = false;
	const { promise: closed, resolve: markClosed } = Promise.withResolvers<void>();
	const stream = new ReadableStream({
		start(controller) {
			file.on('data', (chunk) => {
				if (finished) return;
				controller.enqueue(chunk);
				if ((controller.desiredSize ?? 0) <= 0) file.pause();
			});
			file.once('end', () => {
				cleanupTemp(tmpPath);
				if (finished) return;
				finished = true;
				controller.close();
			});
			file.on('error', (err) => {
				cleanupTemp(tmpPath);
				if (finished) return;
				finished = true;
				controller.error(err);
			});
			file.once('close', () => {
				cleanupTemp(tmpPath);
				if (!finished) controller.error(new Error('Backup file closed before the download finished'));
				markClosed();
			});
		},
		pull() {
			file.resume();
		},
		cancel() {
			finished = true;
			file.destroy();
			return closed;
		}
	});

	return new Response(stream, {
		headers: {
			'Content-Type': 'application/gzip',
			'Content-Disposition': `attachment; filename="${backupFilename()}"`,
			'Cache-Control': 'private, no-store',
			'X-Backup-SHA256': sha256
		}
	});
};
