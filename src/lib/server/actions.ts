import type { RequestEvent } from '@sveltejs/kit';
import { requireUser } from './auth';
import { parseTripId } from './params';

export async function withTripAction(event: RequestEvent) {
	const user = requireUser(event.locals);
	const tripId = parseTripId(event.params as Record<string, string>);
	const formData = await event.request.formData();
	return { user, tripId, formData };
}
