import type { RequestHandler } from './$types';
import { requireUser } from '$lib/server/auth';
import { requirePositiveId } from '$lib/server/params';
import { buildContentDisposition, canServeInline, sanitizeDownloadFilename } from '$lib/server/httpDownload';
import { deleteAttachment, readAttachment } from '$lib/server/tripExpenseAttachments';

export const GET: RequestHandler = async ({ params, locals, url }) => {
	const user = requireUser(locals);
	const expenseId = requirePositiveId(params.id, 400, 'Invalid expense id');
	const id = requirePositiveId(params.linkId, 400, 'Invalid attachment id');
	const result = await readAttachment(user.id, id, { expenseId });
	const safeFilename = sanitizeDownloadFilename(result.record.filename);
	const inline = url.searchParams.get('inline') === '1' && canServeInline(result.record.contentType);
	return new Response(result.stream, {
		headers: {
			'content-type': result.record.contentType,
			'content-length': String(result.record.sizeBytes),
			'content-disposition': buildContentDisposition(safeFilename, inline),
			'cache-control': 'private, no-store'
		}
	});
};

export const DELETE: RequestHandler = async ({ params, locals }) => {
	const user = requireUser(locals);
	const expenseId = requirePositiveId(params.id, 400, 'Invalid expense id');
	const id = requirePositiveId(params.linkId, 400, 'Invalid attachment id');
	await deleteAttachment(user.id, id, { expenseId });
	return new Response(null, { status: 204 });
};
