import { fail, redirect, type Actions } from '@sveltejs/kit';
import { requireUser } from '$lib/server/auth';
import { setFlash } from '$lib/server/flash';
import { resolveOrigin } from '$lib/server/oidc';
import {
	_regenerateUserCalendarToken,
	_revokeUserCalendarToken,
	CalendarExpiryError
} from '$lib/server/profileActions';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals, url }) => {
	const u = requireUser(locals);
	const feedUrl = u.calendarToken
		? `${resolveOrigin(url.origin)}/calendar/feed?token=${encodeURIComponent(u.calendarToken)}`
		: null;
	return {
		feedUrl,
		calendarTokenExpiresAt: u.calendarTokenExpiresAt
	};
};

export const actions: Actions = {
	regenerateCalendarToken: async ({ cookies, request, locals }) => {
		const u = requireUser(locals);
		const f = await request.formData();
		const expiresAt = String(f.get('calendarExpiresAt') || '');
		try {
			_regenerateUserCalendarToken(u.id, expiresAt || null);
		} catch (err) {
			if (err instanceof CalendarExpiryError) {
				return fail(400, { error: err.message, calendarExpiresAt: expiresAt });
			}
			throw err;
		}
		setFlash(cookies, 'Calendar feed URL regenerated.');
		throw redirect(303, '/profile/calendar');
	},
	revokeCalendarToken: async ({ cookies, locals }) => {
		const u = requireUser(locals);
		_revokeUserCalendarToken(u.id);
		setFlash(cookies, 'Calendar feed URL revoked.');
		throw redirect(303, '/profile/calendar');
	}
};
