import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requirePositiveId } from '$lib/server/params';
import { requireUser } from '$lib/server/auth';
import { checkRateLimit } from '$lib/server/rateLimit';
import { createCardBenefit, getCardById, listBenefitsForCard } from '$lib/server/repositories/profileRepo';
import { logAudit } from '$lib/server/audit';
import { parseCardBenefit } from '$lib/server/mobileCardBenefits';

export const GET: RequestHandler = ({ params, locals }) => { const user = requireUser(locals), id = requirePositiveId(params.id); if (!getCardById(id, user.id)) throw error(404, 'Not found'); return json({ rows: listBenefitsForCard(id) }); };

export const POST: RequestHandler = async ({ params, locals, request, getClientAddress }) => {
	const user = requireUser(locals);
	const id = requirePositiveId(params.id);
	const limit = checkRateLimit(clientIp(getClientAddress), 'api:card-benefits:create');
	if (!limit.allowed) throw error(429, 'Too many requests');
	const body = await parseJsonObject(request);
	const benefit = createCardBenefit(user.id, id, parseCardBenefit(body));
	logAudit(user.id, 'card_benefit_create', 'card_benefit', benefit.id, { cardId: id });
	return json({ benefit }, { status: 201 });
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
