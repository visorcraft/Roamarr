import { closeSync, constants, createReadStream, fstatSync, openSync } from 'node:fs';
import { Readable } from 'node:stream';
import { error, type RequestHandler } from '@sveltejs/kit';
import { requireAdmin } from '$lib/server/auth';
import { logAudit } from '$lib/server/audit';
import { checkRateLimit } from '$lib/server/rateLimit';
import { isValidAutoBackupFilename, readAutoBackupChecksum, resolveAutoBackupPath } from '$lib/server/autoBackup';

export const GET: RequestHandler = ({ locals, getClientAddress, url }) => {
	const u = requireAdmin(locals);
	const limit = checkRateLimit(getClientAddress(), 'backup:stored-download', { maxAttempts: 10, windowMs: 60_000 });
	if (!limit.allowed) throw error(429, `Rate limited. Try again in ${limit.retryAfter ?? 1} seconds.`);

	const name = url.searchParams.get('file') ?? '';
	if (!isValidAutoBackupFilename(name)) throw error(400, 'Invalid backup filename');
	const filePath = resolveAutoBackupPath(name);
	if (!filePath) throw error(404, 'Backup file not found');

	// Open before stat/audit so a swap to a missing path or symlink is a 404, and no download is logged for a file we never opened.
	let fd: number;
	try {
		fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
	} catch (err) {
		const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
		if (code === 'ENOENT' || code === 'ELOOP' || code === 'ENOTDIR') throw error(404, 'Backup file not found');
		throw err;
	}

	try {
		const st = fstatSync(fd);
		if (!st.isFile()) throw error(404, 'Backup file not found');

		const { sha256 } = readAutoBackupChecksum(filePath);
		logAudit(u.id, 'db_backup_download', 'settings', 1, { file: name, stored: true, ...(sha256 ? { sha256 } : {}) });

		// createReadStream owns fd once constructed; close only if we throw before that.
		const stream = Readable.toWeb(createReadStream(filePath, { fd }), {
			strategy: { highWaterMark: 64 * 1024, size: (chunk: Buffer) => chunk.byteLength }
		}) as unknown as ReadableStream;
		return new Response(stream, {
			headers: {
				'Content-Type': 'application/gzip',
				'Content-Disposition': `attachment; filename="${name}"`,
				'Content-Length': String(st.size),
				'Cache-Control': 'private, no-store',
				...(sha256 ? { 'X-Backup-SHA256': sha256 } : {})
			}
		});
	} catch (err) {
		closeSync(fd);
		throw err;
	}
};
