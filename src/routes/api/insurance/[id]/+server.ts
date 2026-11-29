import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requirePositiveId } from '$lib/server/params';
import { requireUser } from '$lib/server/auth';
import { checkRateLimit } from '$lib/server/rateLimit';
import { getInsurancePolicyById, deleteInsurancePolicy } from '$lib/server/repositories/profileRepo';
import { logAudit } from '$lib/server/audit';
import { Validator, currency as parseCurrency } from '$lib/server/validation';
import { updatePolicy } from '$lib/server/insurancePolicies';

export const GET: RequestHandler = ({ params, locals }) => { const user = requireUser(locals), policy = getInsurancePolicyById(requirePositiveId(params.id), user.id); if (!policy) throw error(404, 'Not found'); return json({ policy }); };
export const PATCH: RequestHandler = async ({ params, locals, request, getClientAddress }) => {
	const user = requireUser(locals);
	const id = requirePositiveId(params.id);
	const limit = checkRateLimit(clientIp(getClientAddress), 'api:insurance:update');
	if (!limit.allowed) throw error(429, 'Too many requests');
	const old = getInsurancePolicyById(id, user.id);
	if (!old) throw error(404, 'Not found');
	const body = await parseJsonObject(request);
	const validator = new Validator();
	const provider = validator.requiredString(Object.hasOwn(body, 'provider') ? body.provider : old.provider, 'provider', { max: 200 });
	const policyNumber = validator.optionalString(Object.hasOwn(body, 'policyNumber') ? body.policyNumber : old.policyNumber, 'policyNumber', { max: 200 });
	const coverageSummary = validator.optionalString(Object.hasOwn(body, 'coverageSummary') ? body.coverageSummary : old.coverageSummary, 'coverageSummary', { max: 2000 });
	const notes = validator.optionalString(Object.hasOwn(body, 'notes') ? body.notes : old.notes, 'notes', { max: 2000 });
	const startDate = validator.date(Object.hasOwn(body, 'startDate') ? body.startDate : old.startDate, 'startDate');
	const endDate = validator.date(Object.hasOwn(body, 'endDate') ? body.endDate : old.endDate, 'endDate');
	validator.dateRange(startDate, endDate);
	const amountRaw = Object.hasOwn(body, 'coverageAmount') ? body.coverageAmount : old.coverageAmount;
	const amount =
		amountRaw == null || (typeof amountRaw === 'string' && amountRaw.trim() === '')
			? null
			: typeof amountRaw === 'boolean'
				? NaN
				: Number(amountRaw);
	if (amount != null && (!Number.isSafeInteger(amount) || amount < 0)) {
		validator.addError('coverageAmount', 'Coverage amount must be a non-negative integer');
	}
	const currencyRaw = Object.hasOwn(body, 'currency') ? body.currency : old.currency;
	const currency = parseCurrency(typeof currencyRaw === 'string' ? currencyRaw : '', 'currency');
	if (!currency.ok) validator.addError('currency', currency.error);
	const tripId = !Object.hasOwn(body, 'tripId')
		? old.tripId
		: body.tripId == null || body.tripId === ''
			? null
			: validator.positiveId(body.tripId, 'tripId');
	if (!validator.ok()) return json({ error: validator.failMessage(), errors: validator.errors }, { status: 400 });
	const policy = updatePolicy(user.id, id, {
		provider: provider!,
		policyNumber,
		coverageSummary,
		coverageAmount: amount,
		currency: currency.ok ? currency.value : 'USD',
		startDate,
		endDate,
		tripId,
		notes
	});
	logAudit(user.id, 'insurance_policy_update', 'insurance_policy', id);
	return json({ policy });
};

function clientIp(getClientAddress?: () => string): string {
	try {
		return getClientAddress?.() ?? 'unknown';
	} catch {
		return 'unknown';
	}
}

async function parseJsonObject(request: Request): Promise<Record<string, unknown>> {
	const parsed = await request.json().catch(() => {
		throw error(400, 'Invalid JSON');
	});
	if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw error(400, 'Invalid JSON');
	}
	return parsed as Record<string, unknown>;
}

export const DELETE: RequestHandler = async ({ params, locals, getClientAddress }) => {
	const u = requireUser(locals);
	const id = requirePositiveId(params.id);

	const limit = checkRateLimit(getClientAddress(), 'api:insurance:delete');
	if (!limit.allowed) throw error(429, 'Too many requests');

	const policy = getInsurancePolicyById(id, u.id);
	if (!policy) throw error(404, 'Not found');

	deleteInsurancePolicy(id, u.id);
	logAudit(u.id, 'insurance_policy_delete', 'insurance_policy', id);
	return new Response(null, { status: 204 });
};
