import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requirePositiveId } from '$lib/server/params';
import { requireUser } from '$lib/server/auth';
import { checkRateLimit } from '$lib/server/rateLimit';
import { getLoyaltyProgramById, deleteLoyaltyProgram, updateLoyaltyProgram } from '$lib/server/repositories/profileRepo';
import { logAudit } from '$lib/server/audit';
import { Validator } from '$lib/server/validation';

export const GET: RequestHandler = ({ params, locals }) => { const user = requireUser(locals), program = getLoyaltyProgramById(requirePositiveId(params.id), user.id); if (!program) throw error(404, 'Not found'); return json({ program }); };
export const PATCH: RequestHandler = async ({ params, locals, request, getClientAddress }) => {
	const user = requireUser(locals);
	const id = requirePositiveId(params.id);
	const limit = checkRateLimit(clientIp(getClientAddress), 'api:loyalty:update');
	if (!limit.allowed) throw error(429, 'Too many requests');
	const existing = getLoyaltyProgramById(id, user.id);
	if (!existing) throw error(404, 'Not found');
	const body = await parseJsonObject(request);
	const validator = new Validator();
	const programName = validator.requiredString(Object.hasOwn(body, 'programName') ? body.programName : existing.programName, 'programName', { max: 200 });
	const membershipNumber = validator.optionalString(Object.hasOwn(body, 'membershipNumber') ? body.membershipNumber : existing.membershipNumber, 'membershipNumber', { max: 200 });
	const notes = validator.optionalString(Object.hasOwn(body, 'notes') ? body.notes : existing.notes, 'notes', { max: 2000 });
	const balance = !Object.hasOwn(body, 'balance')
		? existing.balance
		: body.balance == null || (typeof body.balance === 'string' && body.balance.trim() === '')
			? null
			: typeof body.balance === 'number' || typeof body.balance === 'string'
				? Number(body.balance)
				: NaN;
	if (balance != null && (!Number.isSafeInteger(balance) || balance < 0)) {
		validator.addError('balance', 'Balance must be a non-negative integer');
	}
	if (!validator.ok()) return json({ error: validator.failMessage(), errors: validator.errors }, { status: 400 });
	const program = updateLoyaltyProgram(id, user.id, { programName: programName!, membershipNumber, balance, notes });
	logAudit(user.id, 'loyalty_program_update', 'loyalty_program', id);
	return json({ program });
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

	const limit = checkRateLimit(getClientAddress(), 'api:loyalty:delete');
	if (!limit.allowed) throw error(429, 'Too many requests');

	const program = getLoyaltyProgramById(id, u.id);
	if (!program) throw error(404, 'Not found');

	deleteLoyaltyProgram(id, u.id);
	logAudit(u.id, 'loyalty_program_delete', 'loyalty_program', id);
	return new Response(null, { status: 204 });
};
