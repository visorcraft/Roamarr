import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireUser } from '$lib/server/auth';
import { resolveOrigin } from '$lib/server/oidc';
import {
	_regenerateUserCalendarToken,
	_revokeUserCalendarToken,
	CalendarExpiryError
} from '$lib/server/profileActions';
import { getUserById } from '$lib/server/repositories/usersRepo';

const result = (user: ReturnType<typeof requireUser>, origin: string) => ({
	feedUrl: user.calendarToken ? `${origin}/calendar/feed?token=${encodeURIComponent(user.calendarToken)}` : null,
	expiresAt: user.calendarTokenExpiresAt
});

export const GET: RequestHandler = ({ locals, url }) =>
	json(result(requireUser(locals), resolveOrigin(url.origin)));

export const POST: RequestHandler = async ({ locals, request, url }) => {
	const user = requireUser(locals);
	const body = await request.json().catch(() => ({})) as { expiresAt?: unknown };
	try {
		_regenerateUserCalendarToken(user.id, body.expiresAt);
	} catch (err) {
		if (err instanceof CalendarExpiryError) {
			return json({ error: err.message }, { status: 400 });
		}
		throw err;
	}
	const updated = getUserById(user.id)!;
	const origin = resolveOrigin(url.origin);
	return json({
		feedUrl: updated.calendar_token ? `${origin}/calendar/feed?token=${encodeURIComponent(updated.calendar_token)}` : null,
		expiresAt: updated.calendar_token_expires_at
	});
};

export const DELETE: RequestHandler = ({ locals }) => {
	const user = requireUser(locals);
	_revokeUserCalendarToken(user.id);
	return json({ feedUrl: null, expiresAt: null });
};
