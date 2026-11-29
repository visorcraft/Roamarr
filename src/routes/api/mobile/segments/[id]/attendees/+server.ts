import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requirePositiveId } from '$lib/server/params';
import { requireUser } from '$lib/server/auth';
import { getSegmentById } from '$lib/server/repositories/segmentsRepo';
import { deleteAttendee, listAttendeesForSegment, upsertAttendee } from '$lib/server/segmentAttendees';
import { SEGMENT_ATTENDEE_STATUSES, type SegmentAttendeeStatus } from '$lib/server/db/mongrelSchema';
import { requireViewableTrip } from '$lib/server/ownership';
import { canEdit, canViewDetails } from '$lib/server/sharing';

const segment = (raw: string | undefined) => { const value = getSegmentById(requirePositiveId(raw, 404, 'Segment not found')); if (!value) throw error(404, 'Segment not found'); return value; };
export const GET: RequestHandler = ({ params, locals }) => {
	const user = requireUser(locals), item = segment(params.id);
	const trip = requireViewableTrip(user.id, item.tripId);
	const allowed = canEdit(user.id, trip) || canViewDetails(user.id, trip);
	return json({ rows: allowed ? listAttendeesForSegment(item.id) : [] });
};
export const POST: RequestHandler = async ({ params, locals, request }) => {
	const user = requireUser(locals), item = segment(params.id), body = await request.json().catch(() => { throw error(400, 'Invalid JSON'); }) as Record<string, unknown>;
	if (!body || typeof body !== 'object' || Array.isArray(body)) throw error(400, 'Invalid JSON');
	const companionId = Number(body.companionId), status = String(body.status ?? 'going');
	if (!Number.isSafeInteger(companionId) || companionId < 1 || !SEGMENT_ATTENDEE_STATUSES.includes(status as SegmentAttendeeStatus)) throw error(400, 'Invalid attendee');
	upsertAttendee(user.id, item.tripId, item.id, companionId, status as SegmentAttendeeStatus);
	return json({ ok: true });
};
export const DELETE: RequestHandler = async ({ params, locals, request }) => {
	const user = requireUser(locals), item = segment(params.id), body = await request.json().catch(() => { throw error(400, 'Invalid JSON'); }) as Record<string, unknown>;
	if (!body || typeof body !== 'object' || Array.isArray(body)) throw error(400, 'Invalid JSON');
	const companionId = Number(body.companionId);
	if (!Number.isSafeInteger(companionId) || companionId < 1) throw error(400, 'Invalid attendee');
	deleteAttendee(user.id, item.tripId, item.id, companionId);
	return new Response(null, { status: 204 });
};
