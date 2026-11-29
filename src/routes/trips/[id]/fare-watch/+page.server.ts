import { error, fail, isHttpError, redirect, type Actions } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { requireUser } from '$lib/server/auth';
import { parseTripId } from '$lib/server/params';
import { pauseWatch, resumeWatch, deleteWatch, toggleWatch, checkWatch } from '$lib/server/fareproviders';
import { getFareWatchById } from '$lib/server/repositories/travelDataRepo';
import { positiveIdFromForm } from '$lib/server/validation';
import { checkRateLimit } from '$lib/server/rateLimit';

export const load: PageServerLoad = ({ params }) => {
	throw redirect(308, `/trips/${params.id}`);
};

function moneyTab(tripId: number) {
	return `/trips/${tripId}?tab=money#money`;
}

function assertWatchOnTrip(watchId: number, tripId: number) {
	const watch = getFareWatchById(watchId);
	if (watch && watch.tripId !== tripId) throw error(404, 'Not found');
}

export const actions: Actions = {
	enable: async ({ request, locals, params }) => {
		const u = requireUser(locals);
		const tripId = parseTripId(params);
		const f = await request.formData();
		const providerResult = positiveIdFromForm(f.get('providerId'), 'providerId');
		if (!providerResult.ok) return fail(400, { error: providerResult.error });
		let segmentId: number | undefined;
		const segmentIdRaw = f.get('segmentId');
		if (segmentIdRaw) {
			const segmentResult = positiveIdFromForm(segmentIdRaw, 'segmentId');
			if (!segmentResult.ok) return fail(400, { error: segmentResult.error });
			segmentId = segmentResult.value;
		}
		toggleWatch(u.id, tripId, providerResult.value, segmentId);
		throw redirect(303, moneyTab(tripId));
	},
	pause: async ({ request, locals, params }) => {
		const u = requireUser(locals);
		const tripId = parseTripId(params);
		const f = await request.formData();
		const watchResult = positiveIdFromForm(f.get('watchId'), 'watchId');
		if (!watchResult.ok) return fail(400, { error: watchResult.error });
		assertWatchOnTrip(watchResult.value, tripId);
		pauseWatch(u.id, watchResult.value);
		throw redirect(303, moneyTab(tripId));
	},
	resume: async ({ request, locals, params }) => {
		const u = requireUser(locals);
		const tripId = parseTripId(params);
		const f = await request.formData();
		const watchResult = positiveIdFromForm(f.get('watchId'), 'watchId');
		if (!watchResult.ok) return fail(400, { error: watchResult.error });
		assertWatchOnTrip(watchResult.value, tripId);
		resumeWatch(u.id, watchResult.value);
		throw redirect(303, moneyTab(tripId));
	},
	delete: async ({ request, locals, params }) => {
		const u = requireUser(locals);
		const tripId = parseTripId(params);
		const f = await request.formData();
		const watchResult = positiveIdFromForm(f.get('watchId'), 'watchId');
		if (!watchResult.ok) return fail(400, { error: watchResult.error });
		assertWatchOnTrip(watchResult.value, tripId);
		deleteWatch(u.id, watchResult.value);
		throw redirect(303, moneyTab(tripId));
	},
	check: async ({ request, locals, params, getClientAddress }) => {
		const u = requireUser(locals);
		const tripId = parseTripId(params);
		const f = await request.formData();
		const watchResult = positiveIdFromForm(f.get('watchId'), 'watchId');
		if (!watchResult.ok) return fail(400, { error: watchResult.error });
		assertWatchOnTrip(watchResult.value, tripId);
		const limit = checkRateLimit(getClientAddress(), 'fare:check');
		if (!limit.allowed) {
			return fail(429, { error: 'Too many attempts. Try again later.', retryAfter: limit.retryAfter });
		}
		try {
			await checkWatch(u.id, watchResult.value);
		} catch (e) {
			if (isHttpError(e)) throw e;
			return fail(400, { error: e instanceof Error ? e.message : 'Check failed' });
		}
		throw redirect(303, moneyTab(tripId));
	}
};
