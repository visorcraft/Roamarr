import { requireUser } from '$lib/server/auth';
import { readAttachment } from '$lib/server/tripExpenseAttachments';
import { requirePositiveId } from '$lib/server/params';
import { buildContentDisposition, canServeInline, sanitizeDownloadFilename } from '$lib/server/httpDownload';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals, params, url }) => {
	const u = requireUser(locals);
	const tripId = requirePositiveId(params.id, 400, 'Invalid request');
	const expenseId = requirePositiveId(params.expenseId, 400, 'Invalid request');
	const attachmentId = requirePositiveId(params.attachmentId, 400, 'Invalid request');
	const { stream, record } = await readAttachment(u.id, attachmentId, { tripId, expenseId });
	const safeFilename = sanitizeDownloadFilename(record.filename);
	const forceDownload = url.searchParams.get('download') === '1';
	const inline = !forceDownload && canServeInline(record.contentType);
	return new Response(stream, {
		headers: {
			'Content-Type': record.contentType,
			'Content-Length': String(record.sizeBytes),
			'Content-Disposition': buildContentDisposition(safeFilename, inline),
			'Cache-Control': 'private, no-store'
		}
	});
};
