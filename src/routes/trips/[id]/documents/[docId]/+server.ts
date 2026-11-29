import { requireUser } from '$lib/server/auth';
import { allowedDocumentExtension, readTripDocument } from '$lib/server/tripDocuments';
import { requirePositiveId } from '$lib/server/params';
import { buildContentDisposition, canServeInline, sanitizeDownloadFilename } from '$lib/server/httpDownload';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals, params, url }) => {
	const u = requireUser(locals);
	const tripId = requirePositiveId(params.id, 400, 'Invalid request');
	const docId = requirePositiveId(params.docId, 400, 'Invalid request');
	const { stream, record, label } = await readTripDocument(u.id, docId, tripId);

	const displayName = label?.trim() || record.filename;
	const safeFilename = sanitizeDownloadFilename(displayName, {
		requiredExtension: allowedDocumentExtension(record.filename)
	});
	const inline = url.searchParams.get('download') !== '1' && canServeInline(record.contentType);
	return new Response(stream, {
		headers: {
			'Content-Type': record.contentType,
			'Content-Length': String(record.sizeBytes),
			'Content-Disposition': buildContentDisposition(safeFilename, inline),
			'Cache-Control': 'private, no-store'
		}
	});
};
