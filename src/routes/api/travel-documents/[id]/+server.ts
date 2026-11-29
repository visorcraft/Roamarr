import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requirePositiveId } from '$lib/server/params';
import { requireUser } from '$lib/server/auth';
import { checkRateLimit } from '$lib/server/rateLimit';
import { getTravelDocumentById, deleteTravelDocument } from '$lib/server/repositories/profileRepo';
import { cancelRemindersFor } from '$lib/server/reminders';
import { logAudit } from '$lib/server/audit';
import { Validator } from '$lib/server/validation';
import { TRAVEL_DOCUMENT_TYPES } from '$lib/server/db/mongrelSchema';
import { updateDocument } from '$lib/server/travelDocuments';
import { getCompanionTripId } from '$lib/server/tripCompanions';
import { requireOwnedTrip } from '$lib/server/ownership';

export const GET: RequestHandler = ({ params, locals }) => { const user = requireUser(locals), document = getTravelDocumentById(requirePositiveId(params.id), user.id); if (!document) throw error(404, 'Not found'); return json({ document }); };
export const PATCH: RequestHandler = async ({ params, locals, request, getClientAddress }) => {
	const user = requireUser(locals);
	const id = requirePositiveId(params.id);
	const limit = checkRateLimit(clientIp(getClientAddress), 'api:travel-documents:update');
	if (!limit.allowed) throw error(429, 'Too many requests');
	const old = getTravelDocumentById(id, user.id);
	if (!old) throw error(404, 'Not found');
	const body = await parseJsonObject(request);
	const validator = new Validator();
	const type = validator.enumValue(Object.hasOwn(body, 'type') ? body.type : old.type, TRAVEL_DOCUMENT_TYPES, 'type');
	const number = validator.optionalString(Object.hasOwn(body, 'number') ? body.number : old.number, 'number', { max: 200 });
	const issuingAuthority = validator.optionalString(Object.hasOwn(body, 'issuingAuthority') ? body.issuingAuthority : old.issuingAuthority, 'issuingAuthority', { max: 200 });
	const expiresOn = validator.date(Object.hasOwn(body, 'expiresOn') ? body.expiresOn : old.expiresOn, 'expiresOn');
	const notes = validator.optionalString(Object.hasOwn(body, 'notes') ? body.notes : old.notes, 'notes', { max: 2000 });
	const companionId = !Object.hasOwn(body, 'companionId')
		? old.companionId
		: body.companionId == null || body.companionId === ''
			? null
			: validator.positiveId(body.companionId, 'companionId');
	if (!validator.ok()) return json({ error: validator.failMessage(), errors: validator.errors }, { status: 400 });
	if (companionId != null) {
		const tripId = getCompanionTripId(companionId);
		if (tripId == null) throw error(404, 'Companion not found');
		requireOwnedTrip(user.id, tripId);
	}
	const document = updateDocument(user.id, id, { type: type!, number, issuingAuthority, expiresOn, notes, companionId });
	logAudit(user.id, 'document_update', 'document', id);
	return json({ document });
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

	const limit = checkRateLimit(getClientAddress(), 'api:travel-documents:delete');
	if (!limit.allowed) throw error(429, 'Too many requests');

	const doc = getTravelDocumentById(id, u.id);
	if (!doc) throw error(404, 'Not found');

	cancelRemindersFor('document', id);
	deleteTravelDocument(id, u.id);
	logAudit(u.id, 'document_delete', 'document', id);
	return new Response(null, { status: 204 });
};
