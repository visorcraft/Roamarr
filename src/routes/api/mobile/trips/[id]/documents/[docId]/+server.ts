import type { RequestHandler } from './$types';
import { requirePositiveId } from '$lib/server/params';
import { requireUser } from '$lib/server/auth';
import { allowedDocumentExtension, deleteTripDocument, readTripDocument } from '$lib/server/tripDocuments';
import { buildContentDisposition, canServeInline, sanitizeDownloadFilename } from '$lib/server/httpDownload';

export const GET: RequestHandler = async ({ params, locals, url }) => {
	const user = requireUser(locals);
	const tripId = requirePositiveId(params.id, 400, 'Invalid trip id');
	const docId = requirePositiveId(params.docId, 400, 'Invalid document id');
	const { stream, record, label } = await readTripDocument(user.id, docId, tripId);

	const displayName = label?.trim() || record.filename;
	const safeFilename = sanitizeDownloadFilename(displayName, {
		requiredExtension: allowedDocumentExtension(record.filename)
	});
	// Only images and PDFs may open inline; GPX and anything else downloads.
	const inline = canServeInline(record.contentType) && url.searchParams.get('inline') === '1';
	return new Response(stream, {
		headers: {
			'Content-Type': record.contentType,
			'Content-Length': String(record.sizeBytes),
			'Content-Disposition': buildContentDisposition(safeFilename, inline),
			'Cache-Control': 'private, no-store'
		}
	});
};

export const DELETE: RequestHandler = async ({ params, locals }) => {
	const user = requireUser(locals);
	const tripId = requirePositiveId(params.id, 400, 'Invalid trip id');
	const docId = requirePositiveId(params.docId, 400, 'Invalid document id');
	await deleteTripDocument(user.id, docId, tripId);
	return new Response(null, { status: 204 });
};
