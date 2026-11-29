import { fail, redirect, type Actions } from '@sveltejs/kit';
import { requireAdmin } from '$lib/server/auth';
import { runTick } from '$lib/server/scheduler';
import { checkRateLimit } from '$lib/server/rateLimit';
import { logAudit } from '$lib/server/audit';
import { setFlash } from '$lib/server/flash';
import type { PageServerLoad } from './$types';

export const actions: Actions = {
	runNow: async ({ locals, getClientAddress, cookies }) => {
		const admin = requireAdmin(locals);
		const limit = checkRateLimit(getClientAddress(), 'jobs:runNow');
		if (!limit.allowed) {
			return fail(429, { error: 'Too many attempts. Try again later.', retryAfter: limit.retryAfter });
		}
		const tickResult = await runTick(new Date());
		if (tickResult && typeof tickResult === 'object' && tickResult.skipped) {
			if (cookies) {
				setFlash(cookies, { message: 'A scheduler run is already in progress.', variant: 'info' });
			}
			throw redirect(303, '/job-history');
		}
		logAudit(admin.id, 'scheduler_run_manual', 'scheduler_run', 1);
		throw redirect(303, '/job-history');
	}
};

export const load: PageServerLoad = ({ locals }) => {
	requireAdmin(locals);
	return {};
};
