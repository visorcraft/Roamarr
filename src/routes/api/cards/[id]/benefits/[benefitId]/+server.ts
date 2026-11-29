import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requirePositiveId } from '$lib/server/params';
import { requireUser } from '$lib/server/auth';
import { checkRateLimit } from '$lib/server/rateLimit';
import { deleteCardBenefit, getCardBenefitById, getCardById, updateCardBenefit } from '$lib/server/repositories/profileRepo';
import { logAudit } from '$lib/server/audit';
import { parseCardBenefit } from '$lib/server/mobileCardBenefits';

export const PATCH: RequestHandler = async ({ params, locals, request, getClientAddress }) => {
	const user = requireUser(locals);
	const cardId = requirePositiveId(params.id);
	const benefitId = requirePositiveId(params.benefitId);
	const limit = checkRateLimit(clientIp(getClientAddress), 'api:card-benefits:update');
	if (!limit.allowed) throw error(429, 'Too many requests');
	const existing = getCardById(cardId, user.id) ? getCardBenefitById(benefitId, cardId) : null;
	if (!existing) throw error(404, 'Not found');
	const body = await parseJsonObject(request);
	const merged: Record<string, unknown> = {
		benefitType: Object.hasOwn(body, 'benefitType') ? body.benefitType : existing.benefitType,
		coverageAmount: Object.hasOwn(body, 'coverageAmount') ? body.coverageAmount : existing.coverageAmount,
		currency: Object.hasOwn(body, 'currency') ? (body.currency ?? '') : existing.currency,
		notes: Object.hasOwn(body, 'notes') ? body.notes : existing.notes
	};
	if (typeof merged.coverageAmount === 'string' && merged.coverageAmount.trim() === '') {
		merged.coverageAmount = null;
	} else if (typeof merged.coverageAmount === 'boolean') {
		throw error(400, 'Coverage amount must be a non-negative integer');
	}
	const benefit = updateCardBenefit(benefitId, cardId, parseCardBenefit(merged));
	logAudit(user.id, 'card_benefit_update', 'card_benefit', benefitId, { cardId });
	return json({ benefit });
};

export const DELETE: RequestHandler = async ({ params, locals, getClientAddress }) => {
	const user = requireUser(locals);
	const cardId = requirePositiveId(params.id);
	const benefitId = requirePositiveId(params.benefitId);
	const limit = checkRateLimit(clientIp(getClientAddress), 'api:card-benefits:delete');
	if (!limit.allowed) throw error(429, 'Too many requests');
	if (!getCardById(cardId, user.id) || !getCardBenefitById(benefitId, cardId)) throw error(404, 'Not found');
	deleteCardBenefit(benefitId, cardId);
	logAudit(user.id, 'card_benefit_delete', 'card_benefit', benefitId, { cardId });
	return new Response(null, { status: 204 });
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
