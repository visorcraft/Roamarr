import { fail, redirect, type Actions } from '@sveltejs/kit';
import { createSession, sessionCookieOptions } from '$lib/server/auth';
import { logAudit } from '$lib/server/audit';
import { checkRateLimit } from '$lib/server/rateLimit';
import { verifyPendingCookie, verifyTwoFactor } from '$lib/server/twoFactor';
import { getUserById } from '$lib/server/repositories/usersRepo';
import { safeNextPath } from '$lib/server/params';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = ({ request, cookies, getClientAddress }) => {
	const pending = verifyPendingCookie(
		cookies.get('tfa_pending'),
		getClientAddress(),
		request.headers.get('user-agent') ?? undefined
	);
	if (!pending) throw redirect(303, '/login');
	return {};
};

function safeNext(url: URL | undefined): string | null {
	return url ? safeNextPath(url.searchParams.get('next')) : null;
}

export const actions: Actions = {
	default: async ({ request, cookies, getClientAddress, url }) => {
		const limit = checkRateLimit(getClientAddress(), 'tfa');
		if (!limit.allowed)
			return fail(429, { error: 'Too many attempts. Try again later.', retryAfter: limit.retryAfter });

		const pending = verifyPendingCookie(
			cookies.get('tfa_pending'),
			getClientAddress(),
			request.headers.get('user-agent') ?? undefined
		);
		if (!pending) throw redirect(303, '/login');

		const f = await request.formData();
		const code = String(f.get('code') ?? '').trim();

		if (!code) return fail(400, { error: 'Enter your 6-digit code or a backup code.' });

		const user = getUserById(pending.userId);
		if (!user || user.disabled) {
			return fail(401, { error: 'Account disabled.' });
		}

		if (!verifyTwoFactor(pending.userId, code)) {
			return fail(401, { error: 'Invalid code. Try again.' });
		}

		cookies.delete('tfa_pending', { path: '/' });
		const ip = getClientAddress();
		const ua = request.headers.get('user-agent') ?? undefined;
		cookies.set('session', createSession(pending.userId, ip, ua), sessionCookieOptions());
		logAudit(pending.userId, 'login_success', 'user', pending.userId, { method: 'password_2fa' });
		throw redirect(303, safeNext(url) ?? '/');
	}
};
