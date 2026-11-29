import { error } from '@sveltejs/kit';
import { requireUser } from '$lib/server/auth';
import { authorizeGalleryImage, readGalleryImage } from '$lib/server/gallery';
import { matchesIfNoneMatch } from '$lib/server/tripPoster';
import type { RequestHandler } from './$types';

const IMAGE_CACHE = 'private, max-age=0, must-revalidate';

export const GET: RequestHandler = async ({ locals, params, request }) => {
	const u = requireUser(locals);
	const tripId = Number(params.id);
	const imageId = Number(params.imageId);
	if (!Number.isSafeInteger(tripId) || tripId < 1 || !Number.isSafeInteger(imageId) || imageId < 1) {
		throw error(400, 'Invalid request');
	}
	const { etag } = authorizeGalleryImage(u.id, imageId, { ownerType: 'trip', ownerId: tripId });
	if (matchesIfNoneMatch(request.headers.get('if-none-match'), etag)) {
		return new Response(null, {
			status: 304,
			headers: { ETag: etag, 'Cache-Control': IMAGE_CACHE }
		});
	}
	const { stream, record } = await readGalleryImage(u.id, imageId);
	return new Response(stream, {
		headers: {
			'Content-Type': record.contentType,
			'Content-Disposition': 'inline',
			ETag: etag,
			'Cache-Control': IMAGE_CACHE
		}
	});
};
