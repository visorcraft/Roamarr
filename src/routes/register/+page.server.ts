import { error, fail, redirect, type Actions } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { getSettings } from '$lib/server/settings';
import { createSession, sessionCookieOptions } from '$lib/server/auth';
import { checkRateLimit } from '$lib/server/rateLimit';
import { registerUser } from '$lib/server/users';

function gate() {
	const s = getSettings();
	if (!s.setupComplete || !s.allowRegistration) throw error(404, 'Not found');
}

export const load: PageServerLoad = () => {
	gate();
	return {};
};

export async function _registerUser(email: string, password: string, displayName: string) {
	return registerUser(email, password, displayName);
}

export const actions: Actions = {
	default: async ({ request, cookies, getClientAddress }) => {
		const ip = getClientAddress();
		const limit = checkRateLimit(ip, 'register');
		if (!limit.allowed)
			return fail(429, {
				error: 'Too many attempts. Try again later.',
				retryAfter: limit.retryAfter
			});
		gate();
		const f = await request.formData();
		const email = String(f.get('email') ?? ''),
			password = String(f.get('password') ?? ''),
			displayName = String(f.get('displayName') ?? '');
		if (!email || password.length < 8 || !displayName)
			return fail(400, { error: 'All fields required; password ≥ 8 chars.' });
		if (Buffer.byteLength(password, 'utf8') > 1024)
			return fail(400, { error: 'Password must be 1024 bytes or fewer.' });
		let u;
		try {
			u = await _registerUser(email, password, displayName);
		} catch (e) {
			if (e instanceof Error) {
				if (e.message.includes('already registered')) {
					return fail(409, { error: 'Email already registered.' });
				}
				switch (e.message) {
					case 'A valid email is required.':
					case 'Display name is required and must be 200 characters or fewer.':
					case 'password must be 8–1024 bytes':
						return fail(400, { error: e.message });
				}
			}
			throw e;
		}
		const userAgent = request.headers?.get?.('user-agent') ?? undefined;
		cookies.set('session', createSession(u.id, ip, userAgent), sessionCookieOptions());
		throw redirect(303, '/');
	}
};
