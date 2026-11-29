import { fail, redirect, type Actions } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import * as usersRepo from '$lib/server/repositories/usersRepo';
import { verifyPassword, createSession, sessionCookieOptions, DUMMY_PASSWORD_HASH } from '$lib/server/auth';
import { logAudit } from '$lib/server/audit';
import { checkRateLimit } from '$lib/server/rateLimit';
import { normalizeEmail } from '$lib/server/users';
import { isTwoFactorEnabled, createPendingCookie } from '$lib/server/twoFactor';
import { isPasskeyAvailable } from '$lib/server/passkeys';
import { getOidcPublicInfo } from '$lib/server/oidc';
import { safeNextPath } from '$lib/server/params';

export async function _authenticate(email: string, password: string) {
	const u = usersRepo.getUserByEmail(normalizeEmail(email));
	if (!u) {
		await verifyPassword(DUMMY_PASSWORD_HASH, password);
		return null;
	}
	const hashToVerify = u.password_hash.startsWith('$argon2') ? u.password_hash : DUMMY_PASSWORD_HASH;
	const ok = await verifyPassword(hashToVerify, password);
	if (u.disabled || !u.password_hash.startsWith('$argon2') || !ok) return null;
	return {
		id: Number(u.id),
		email: u.email,
		displayName: u.display_name ?? '',
		role: u.role,
		disabled: u.disabled,
		mustResetPassword: u.must_reset_password,
		timezone: u.timezone,
		emailNotifications: u.email_notifications,
		webhookNotifications: u.webhook_notifications
	};
}

export const load: PageServerLoad = () => {
	// Only enabled + button label are exposed — never URLs or secrets.
	return { passkeyAvailable: isPasskeyAvailable(), oidc: getOidcPublicInfo() };
};

function safeNext(url: URL | undefined): string | null {
	return url ? safeNextPath(url.searchParams.get('next')) : null;
}

export const actions: Actions = {
	default: async ({ request, cookies, getClientAddress, url }) => {
		const limit = checkRateLimit(getClientAddress(), 'login');
		if (!limit.allowed)
			return fail(429, {
				error: 'Too many attempts. Try again later.',
				retryAfter: limit.retryAfter
			});
		const f = await request.formData();
		const u = await _authenticate(String(f.get('email') ?? ''), String(f.get('password') ?? ''));
		if (!u) return fail(401, { error: 'Invalid email or password.' });

		const ip = getClientAddress();
		const ua = request.headers.get('user-agent') ?? undefined;
		const next = safeNext(url);

		if (isTwoFactorEnabled(u.id)) {
			const pending = createPendingCookie(u.id, ip, ua);
			cookies.set('tfa_pending', pending.value, {
				...sessionCookieOptions(),
				maxAge: pending.maxAge
			});
			throw redirect(303, next ? `/login/verify?next=${encodeURIComponent(next)}` : '/login/verify');
		}

		cookies.set('session', createSession(u.id, ip, ua), sessionCookieOptions());
		logAudit(u.id, 'login_success', 'user', u.id, { method: 'password' });
		throw redirect(303, next ?? '/');
	}
};
