import { error, fail, redirect, type Actions } from '@sveltejs/kit';
import { requireUser } from '$lib/server/auth';
import { checkRateLimit } from '$lib/server/rateLimit';
import { logAudit } from '$lib/server/audit';
import { Validator, currency as parseCurrency } from '$lib/server/validation';
import * as tripsRepo from '$lib/server/repositories/tripsRepo';
import { getInsurancePolicyById } from '$lib/server/repositories/profileRepo';
import { updatePolicy } from '$lib/server/insurancePolicies';
import { m } from '$lib/paraglide/messages';
import type { PageServerLoad } from './$types';
import { requirePositiveId } from '$lib/server/params';

function parseCoverageAmount(raw: FormDataEntryValue | null, v: Validator): number | null {
	const str = String(raw ?? '').trim();
	if (!str) return null;
	if (Number(str) < 0) {
		v.addError('coverageAmount', m.insurance_error_coverage_negative());
		return null;
	}
	if (!/^\d+(\.\d{1,2})?$/.test(str)) {
		v.addError('coverageAmount', m.insurance_error_coverage_format());
		return null;
	}
	const [whole, fraction = ''] = str.split('.');
	const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
	if (!Number.isSafeInteger(cents) || cents < 0) {
		v.addError('coverageAmount', m.insurance_error_coverage_too_large());
		return null;
	}
	return cents;
}

export const load: PageServerLoad = ({ params, locals }) => {
	const u = requireUser(locals);
	const id = requirePositiveId(params.id);
	const policy = getInsurancePolicyById(id, u.id);
	if (!policy) throw error(404, 'Not found');
	return {
		policy,
		trips: tripsRepo.listTripsForUser(u.id).map((t) => ({ id: t.id, name: t.name }))
	};
};

export const actions: Actions = {
	update: async ({ params, request, locals, getClientAddress }) => {
		const u = requireUser(locals);
		const id = requirePositiveId(params.id);
		const limit = checkRateLimit(getClientAddress(), 'insurance:update');
		if (!limit.allowed) {
			return fail(429, { error: m.common_error_rate_limited(), retryAfter: limit.retryAfter });
		}

		const f = await request.formData();
		const v = new Validator();
		const provider = v.requiredString(f.get('provider'), 'provider', { max: 200 });
		const policyNumber = v.optionalString(f.get('policyNumber'), 'policyNumber', { max: 200 });
		const coverageSummary = v.optionalString(f.get('coverageSummary'), 'coverageSummary', { max: 2000 });
		const startDate = v.date(f.get('startDate'), 'startDate');
		const endDate = v.date(f.get('endDate'), 'endDate');
		v.dateRange(startDate, endDate);
		const notes = v.optionalString(f.get('notes'), 'notes', { max: 2000 });

		const coverageRaw = f.get('coverageAmount');
		const coverageAmount = parseCoverageAmount(coverageRaw, v);

		const currencyResult = parseCurrency(f.get('currency'), 'currency');
		let currencyValue: string | undefined;
		if (!currencyResult.ok) {
			v.addError('currency', currencyResult.error);
		} else {
			currencyValue = currencyResult.value;
		}

		let tripId: number | null | undefined;
		const tripIdRaw = f.get('tripId');
		if (tripIdRaw == null || tripIdRaw === '') {
			tripId = null;
		} else {
			const parsed = v.positiveId(tripIdRaw, 'tripId');
			tripId = parsed ?? undefined;
		}

		if (!v.ok()) {
			return fail(400, {
				error: v.formMessage(),
				errors: v.formErrors(),
				values: {
					provider: String(f.get('provider') || '').trim(),
					policyNumber: String(f.get('policyNumber') || '').trim(),
					coverageSummary: String(f.get('coverageSummary') || '').trim(),
					coverageAmount: String(coverageRaw ?? ''),
					currency: String(f.get('currency') || ''),
					startDate: String(f.get('startDate') || ''),
					endDate: String(f.get('endDate') || ''),
					tripId: String(f.get('tripId') || ''),
					notes: String(f.get('notes') || '').trim()
				}
			});
		}

		updatePolicy(u.id, id, {
			provider: provider!,
			policyNumber,
			coverageSummary,
			coverageAmount,
			currency: currencyValue,
			startDate,
			endDate,
			tripId,
			notes
		});
		logAudit(u.id, 'insurance_policy_update', 'insurance_policy', id);
		throw redirect(303, '/insurance');
	}
};
