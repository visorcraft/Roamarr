import { requireUser } from '$lib/server/auth';
import { parseTripId } from '$lib/server/params';
import { authorizeTripPoster, matchesIfNoneMatch, readTripPoster } from '$lib/server/tripPoster';
import type { RequestHandler } from './$types';

const IMAGE_CACHE = 'private, max-age=0, must-revalidate';

export const GET: RequestHandler = async ({ locals, params, request }) => {
	const user = requireUser(locals);
	const tripId = parseTripId(params);
	const { etag } = authorizeTripPoster(user.id, tripId);
	if (matchesIfNoneMatch(request.headers.get('if-none-match'), etag)) {
		return new Response(null, {
			status: 304,
			headers: { ETag: etag, 'Cache-Control': IMAGE_CACHE }
		});
	}
	const { stream, record } = await readTripPoster(user.id, tripId);
	return new Response(stream, {
		headers: {
			'Content-Type': record.contentType,
			ETag: etag,
			'Cache-Control': IMAGE_CACHE
		}
	});
};
