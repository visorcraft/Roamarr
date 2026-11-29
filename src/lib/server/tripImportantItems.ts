import { error, fail, isHttpError, redirect, type RequestEvent } from '@sveltejs/kit';
import {
	listImportantItemsForTrip,
	createImportantItem as repoCreateImportantItem,
	deleteImportantItem as repoDeleteImportantItem,
	getImportantItemById
} from './repositories/tripMiscRepo';
import { requireCompanionOnTrip, requireEditableTrip } from './ownership';
import { Validator, positiveIdFromForm } from './validation';
import { withTripAction } from './actions';
import { logAudit } from './audit';

export function listImportantItems(tripId: number) {
	return listImportantItemsForTrip(tripId);
}

export function addImportantItem(
	userId: number,
	tripId: number,
	input: {
		name: string;
		companionId?: number | null;
		serialNumber?: string | null;
		trackerId?: string | null;
		notes?: string | null;
	}
) {
	requireEditableTrip(userId, tripId);
	const v = new Validator();
	v.requiredString(input.name, 'name', { max: 200 });
	v.optionalString(input.serialNumber, 'serialNumber', { max: 200 });
	v.optionalString(input.trackerId, 'trackerId', { max: 200 });
	v.optionalString(input.notes, 'notes', { max: 2000 });
	if (!v.ok()) throw error(400, v.failMessage());

	const companionId = requireCompanionOnTrip(input.companionId, tripId);
	const item = repoCreateImportantItem({
		tripId,
		companionId,
		name: input.name.trim(),
		serialNumber: input.serialNumber?.trim() || null,
		trackerId: input.trackerId?.trim() || null,
		notes: input.notes?.trim() || null
	});
	logAudit(userId, 'create', 'trip_important_item', item.id, { tripId });
	return item;
}

export function deleteImportantItem(userId: number, tripId: number, itemId: number) {
	requireEditableTrip(userId, tripId);
	const existing = getImportantItemById(itemId);
	if (!existing || existing.tripId !== tripId) throw error(404, 'Not found');
	repoDeleteImportantItem(itemId);
	logAudit(userId, 'delete', 'trip_important_item', itemId, { tripId });
}

const PREP_TAB = (tripId: number) => `/trips/${tripId}?tab=prep#prep`;

function companionIdFromForm(raw: FormDataEntryValue | null): { ok: true; value: number | null } | { ok: false; error: string } {
	if (raw == null || String(raw).trim() === '') return { ok: true, value: null };
	const parsed = positiveIdFromForm(raw, 'companionId');
	if (!parsed.ok) return parsed;
	return { ok: true, value: parsed.value };
}

export async function addImportantItemAction(event: RequestEvent) {
	const { user, tripId, formData } = await withTripAction(event);
	requireEditableTrip(user.id, tripId);
	const name = String(formData.get('name') || '');
	const serialNumber = String(formData.get('serialNumber') || '');
	const trackerId = String(formData.get('trackerId') || '');
	const notes = String(formData.get('notes') || '');
	const v = new Validator();
	v.requiredString(name, 'name', { max: 200 });
	v.optionalString(serialNumber, 'serialNumber', { max: 200 });
	v.optionalString(trackerId, 'trackerId', { max: 200 });
	v.optionalString(notes, 'notes', { max: 2000 });
	if (!v.ok()) return fail(400, { error: v.failMessage(), errors: v.errors });
	const companion = companionIdFromForm(formData.get('companionId'));
	if (!companion.ok) return fail(400, { error: companion.error, errors: { companionId: companion.error } });
	try {
		requireCompanionOnTrip(companion.value, tripId);
	} catch (err) {
		if (isHttpError(err) && err.status === 400) {
			const message = 'Companion is not on this trip';
			return fail(400, { error: message, errors: { companionId: message } });
		}
		throw err;
	}
	addImportantItem(user.id, tripId, {
		name,
		companionId: companion.value,
		serialNumber,
		trackerId,
		notes
	});
	throw redirect(303, PREP_TAB(tripId));
}

export async function deleteImportantItemAction(event: RequestEvent) {
	const { user, tripId, formData } = await withTripAction(event);
	requireEditableTrip(user.id, tripId);
	const itemIdResult = positiveIdFromForm(formData.get('itemId'), 'itemId');
	if (!itemIdResult.ok) return fail(400, { error: itemIdResult.error });
	deleteImportantItem(user.id, tripId, itemIdResult.value);
	throw redirect(303, PREP_TAB(tripId));
}
