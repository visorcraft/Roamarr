import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requirePositiveId } from '$lib/server/params';
import { requireUser } from '$lib/server/auth';
import { checkRateLimit } from '$lib/server/rateLimit';
import { getCardById, deleteCard, listBenefitsForCard, updateCard } from '$lib/server/repositories/profileRepo';
import { logAudit } from '$lib/server/audit';
import { Validator, sanitizeLast4 } from '$lib/server/validation';

export const GET: RequestHandler = ({ params, locals }) => {
	const user = requireUser(locals), card = getCardById(requirePositiveId(params.id), user.id);
	if (!card) throw error(404, 'Not found');
	return json({ card, benefits: listBenefitsForCard(card.id) });
};

export const PATCH: RequestHandler = async ({ params, locals, request, getClientAddress }) => {
	const user = requireUser(locals);
	const cardId = requirePositiveId(params.id);
	const limit = checkRateLimit(clientIp(getClientAddress), 'api:cards:update');
	if (!limit.allowed) throw error(429, 'Too many requests');
	const existing = getCardById(cardId, user.id);
	if (!existing) throw error(404, 'Not found');
	const body = await parseJsonObject(request);
	const validator = new Validator();
	const nickname = validator.requiredString(Object.hasOwn(body, 'nickname') ? body.nickname : existing.nickname, 'nickname', { max: 200 });
	const network = validator.enumValue(Object.hasOwn(body, 'network') ? body.network : existing.network, ['visa', 'mc', 'amex', 'disc', 'other'] as const, 'network');
	const last4 = validator.optionalString(Object.hasOwn(body, 'last4') ? body.last4 : existing.last4, 'last4', { max: 4 });
	const notes = validator.optionalString(Object.hasOwn(body, 'notes') ? body.notes : existing.notes, 'notes', { max: 2000 });
	if (last4 && !/^\d{4}$/.test(last4)) validator.addError('last4', 'last4 must be exactly 4 digits');
	if (!validator.ok()) return json({ error: validator.failMessage(), errors: validator.errors }, { status: 400 });
	const card = updateCard(cardId, user.id, { nickname: nickname!, network: network!, last4: sanitizeLast4(last4), notes });
	logAudit(user.id, 'card_update', 'card', cardId);
	return json({ card });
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

	const limit = checkRateLimit(getClientAddress(), 'api:cards:delete');
	if (!limit.allowed) throw error(429, 'Too many requests');

	const card = getCardById(id, u.id);
	if (!card) throw error(404, 'Not found');

	deleteCard(id, u.id);
	logAudit(u.id, 'card_delete', 'card', id);
	return new Response(null, { status: 204 });
};
