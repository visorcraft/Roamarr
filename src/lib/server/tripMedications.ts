import { error, fail, isHttpError, redirect, type RequestEvent } from '@sveltejs/kit';
import { DateTime } from 'luxon';
import {
	listMedicationsForTrip,
	createMedication as repoCreateMedication,
	deleteMedication as repoDeleteMedication,
	getMedicationById
} from './repositories/tripMiscRepo';
import { requireCompanionOnTrip, requireEditableTrip } from './ownership';
import { Validator, positiveIdFromForm } from './validation';
import { withTripAction } from './actions';
import { logAudit } from './audit';

const PREP_TAB = (tripId: number) => `/trips/${tripId}?tab=prep#prep`;

function effectiveZone(timezone?: string | null): string {
	if (timezone && DateTime.now().setZone(timezone).isValid) return timezone;
	return 'UTC';
}

/** Wall-clock datetime-local values have no offset. Keep explicit Z/offset instants. */
function normalizeWallTime(raw: string, zone: string): string {
	const trimmed = raw.trim();
	if (!trimmed || /(?:Z|[+-]\d{2}(?::?\d{2})?)$/i.test(trimmed)) return trimmed;
	const dt = DateTime.fromISO(trimmed, { zone });
	if (!dt.isValid) return trimmed;
	return dt.toUTC().toISO() ?? trimmed;
}

function checkMedicationOrder(
	v: Validator,
	startsAt: string | null | undefined,
	endsAt: string | null | undefined,
	timezone?: string | null
) {
	if (v.errors.startsAt || v.errors.endsAt) return;
	const startRaw = startsAt?.trim() || '';
	const endRaw = endsAt?.trim() || '';
	if (!startRaw || !endRaw) return;
	const startDt = DateTime.fromISO(startRaw, { zone: effectiveZone(timezone) });
	const endDt = DateTime.fromISO(endRaw, { zone: effectiveZone(timezone) });
	if (!startDt.isValid || !endDt.isValid) return;
	if (endDt.toMillis() < startDt.toMillis()) v.addError('endsAt', 'endsAt must be on or after startsAt');
}

export function listMedications(tripId: number) {
	return listMedicationsForTrip(tripId);
}

export function addMedication(
	userId: number,
	tripId: number,
	input: {
		name: string;
		companionId?: number | null;
		dosage?: string | null;
		schedule?: string | null;
		startsAt?: string | null;
		endsAt?: string | null;
		notes?: string | null;
	},
	timezone: string | null = 'UTC'
) {
	requireEditableTrip(userId, tripId);
	const v = new Validator();
	v.requiredString(input.name, 'name', { max: 200 });
	v.optionalString(input.dosage, 'dosage', { max: 200 });
	v.optionalString(input.schedule, 'schedule', { max: 200 });
	v.optionalString(input.notes, 'notes', { max: 2000 });
	v.dateTime(input.startsAt, 'startsAt');
	v.dateTime(input.endsAt, 'endsAt');
	checkMedicationOrder(v, input.startsAt, input.endsAt, timezone);
	if (!v.ok()) throw error(400, v.failMessage());

	const companionId = requireCompanionOnTrip(input.companionId, tripId);
	const med = repoCreateMedication({
		tripId,
		companionId,
		name: input.name.trim(),
		dosage: input.dosage?.trim() || null,
		schedule: input.schedule?.trim() || null,
		startsAt: input.startsAt?.trim() || null,
		endsAt: input.endsAt?.trim() || null,
		notes: input.notes?.trim() || null
	});
	logAudit(userId, 'create', 'trip_medication', med.id, { tripId });
	return med;
}

export function deleteMedication(userId: number, tripId: number, medicationId: number) {
	requireEditableTrip(userId, tripId);
	const existing = getMedicationById(medicationId);
	if (!existing || existing.tripId !== tripId) throw error(404, 'Not found');
	repoDeleteMedication(medicationId);
	logAudit(userId, 'delete', 'trip_medication', medicationId, { tripId });
}

export async function addMedicationAction(event: RequestEvent) {
	const { user, tripId, formData } = await withTripAction(event);
	requireEditableTrip(user.id, tripId);
	const zone = effectiveZone(user.timezone);
	const name = String(formData.get('name') || '');
	const dosage = String(formData.get('dosage') || '');
	const schedule = String(formData.get('schedule') || '');
	const startsAt = normalizeWallTime(String(formData.get('startsAt') || ''), zone);
	const endsAt = normalizeWallTime(String(formData.get('endsAt') || ''), zone);
	const notes = String(formData.get('notes') || '');
	const v = new Validator();
	v.requiredString(name, 'name', { max: 200 });
	v.optionalString(dosage, 'dosage', { max: 200 });
	v.optionalString(schedule, 'schedule', { max: 200 });
	v.optionalString(notes, 'notes', { max: 2000 });
	v.dateTime(startsAt, 'startsAt');
	v.dateTime(endsAt, 'endsAt');
	checkMedicationOrder(v, startsAt, endsAt, zone);
	if (!v.ok()) return fail(400, { error: v.failMessage(), errors: v.errors });
	const companionRaw = formData.get('companionId');
	let companionId: number | null = null;
	if (companionRaw != null && String(companionRaw).trim() !== '') {
		const parsed = positiveIdFromForm(companionRaw, 'companionId');
		if (!parsed.ok) return fail(400, { error: parsed.error, errors: { companionId: parsed.error } });
		companionId = parsed.value;
	}
	try {
		requireCompanionOnTrip(companionId, tripId);
	} catch (err) {
		if (isHttpError(err) && err.status === 400) {
			const message = 'Companion is not on this trip';
			return fail(400, { error: message, errors: { companionId: message } });
		}
		throw err;
	}
	addMedication(user.id, tripId, { name, companionId, dosage, schedule, startsAt, endsAt, notes }, zone);
	throw redirect(303, PREP_TAB(tripId));
}

export async function deleteMedicationAction(event: RequestEvent) {
	const { user, tripId, formData } = await withTripAction(event);
	requireEditableTrip(user.id, tripId);
	const medicationIdResult = positiveIdFromForm(formData.get('medicationId'), 'medicationId');
	if (!medicationIdResult.ok) return fail(400, { error: medicationIdResult.error });
	deleteMedication(user.id, tripId, medicationIdResult.value);
	throw redirect(303, PREP_TAB(tripId));
}
