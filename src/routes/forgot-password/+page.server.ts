import { fail, type Actions } from '@sveltejs/kit';
import * as usersRepo from '$lib/server/repositories/usersRepo';
import { createPasswordResetToken } from '$lib/server/passwordReset';
import { sendMail } from '$lib/server/notify';
import { resolveOrigin } from '$lib/server/oidc';
import { checkRateLimit } from '$lib/server/rateLimit';
import { normalizeEmail } from '$lib/server/users';

export async function _requestReset(email: string, origin: string) {
	const u = usersRepo.getUserByEmail(normalizeEmail(email));
	if (!u || u.disabled) return;
	const token = createPasswordResetToken(Number(u.id));
	const link = `${resolveOrigin(origin)}/reset-password/${token}`;
	try {
		await sendMail(u.email, {
			title: 'Reset your Roamarr password',
			body: 'Click the link below to reset your password. This link expires in 1 hour.',
			link,
			linkLabel: 'Reset password'
		});
	} catch {
		// SMTP failure must not reveal whether the account exists.
	}
}

export const actions: Actions = {
	default: async ({ request, url, getClientAddress }) => {
		const limit = checkRateLimit(getClientAddress(), 'forgot-password');
		if (!limit.allowed)
			return fail(429, {
				error: 'Too many attempts. Try again later.',
				retryAfter: limit.retryAfter
			});
		const f = await request.formData();
		const email = String(f.get('email') ?? '');
		if (!email) return fail(400, { error: 'Email is required.' });
		await _requestReset(email, url.origin);
		return { success: true };
	}
};
