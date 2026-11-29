import { fail, redirect, type Actions } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { requireAdmin } from '$lib/server/auth';
import { logAudit } from '$lib/server/audit';
import { seedDemoData } from '$lib/server/seed';
import { setFlash } from '$lib/server/flash';
import { checkRateLimit } from '$lib/server/rateLimit';

export const load: PageServerLoad = ({ locals }) => {
	if (!locals.user) throw redirect(302, '/login');
	requireAdmin(locals);
	return {};
};

export const actions: Actions = {
	default: async ({ locals, cookies, request, getClientAddress }) => {
		const u = requireAdmin(locals);
		let ip = 'unknown';
		try {
			ip = getClientAddress?.() ?? 'unknown';
		} catch {
			/* ignore */
		}
		const limit = checkRateLimit(ip, 'admin:seed');
		if (!limit.allowed) {
			return fail(429, { error: 'Too many attempts. Try again later.', retryAfter: limit.retryAfter });
		}
		const f = await request.formData();
		if (String(f.get('confirmSeed') ?? '') !== 'seed') {
			return fail(400, { error: 'Confirm demo data seeding before continuing.' });
		}
		seedDemoData(u.id);
		logAudit(u.id, 'demo_seed', 'settings', 1);
		setFlash(cookies, 'Demo data seeded.');
		throw redirect(303, '/trips');
	}
};
