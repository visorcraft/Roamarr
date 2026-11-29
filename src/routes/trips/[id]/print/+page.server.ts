import { requireUser } from '$lib/server/auth';
import { parseTripId } from '$lib/server/params';
import { companionViewerProjection } from '$lib/server/sharing';
import { listDayNotesForTrip } from '$lib/server/tripDayNotes';
import { listTripCompanions } from '$lib/server/tripCompanions';
import { loadTripFor } from '../../shared';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals, params }) => {
	const u = requireUser(locals);
	const tripId = parseTripId(params);
	const view = loadTripFor(u.id, tripId);
	const dayNotes = listDayNotesForTrip(view.trip.id);
	const companions = listTripCompanions(view.trip.id).map((c) =>
		view.editor ? c : companionViewerProjection(c)
	);
	const segments = 'segments' in view ? view.segments : view.trip.segments;
	return {
		trip: view.trip,
		segments,
		companions,
		dayNotes,
		editor: view.editor,
		owner: view.owner
	};
};
