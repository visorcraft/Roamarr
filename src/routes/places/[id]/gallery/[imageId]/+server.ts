import { error } from '@sveltejs/kit';
import { requireUser } from '$lib/server/auth';
import { authorizeGalleryImage, readGalleryImage } from '$lib/server/gallery';
import { getPlaceById } from '$lib/server/places';
import { matchesIfNoneMatch } from '$lib/server/tripPoster';
import type { RequestHandler } from './$types';

const IMAGE_CACHE = 'private, max-age=0, must-revalidate';

export const GET: RequestHandler = async ({ locals, params, request }) => {
	const u = requireUser(locals);
	const placeId = Number(params.id);
	const imageId = Number(params.imageId);
	if (!Number.isSafeInteger(placeId) || placeId < 1 || !Number.isSafeInteger(imageId) || imageId < 1) {
		throw error(400, 'Invalid request');
	}
	// getPlaceById scopes to the owner, so foreign places are invisible.
	if (!getPlaceById(placeId, u.id)) throw error(404, 'Not found');
	const { etag } = authorizeGalleryImage(u.id, imageId, { ownerType: 'place', ownerId: placeId });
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
