import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireUser } from '$lib/server/auth';
import { mergeTrips } from '$lib/server/tripMerge';

export const POST: RequestHandler = async ({ locals, request }) => {
	const user = requireUser(locals);
	const body = await request.json().catch(() => { throw error(400, 'Invalid JSON'); });
	if (!body || typeof body !== 'object' || Array.isArray(body)) throw error(400, 'Invalid JSON');
	const { donorId, recipientId } = body as { donorId?: number; recipientId?: number };
	if (!Number.isSafeInteger(donorId) || !Number.isSafeInteger(recipientId) || donorId! < 1 || recipientId! < 1) {
		return json({ error: 'Choose both trips' }, { status: 400 });
	}
	mergeTrips(user.id, donorId!, recipientId!);
	return json({ ok: true, tripId: recipientId });
};
