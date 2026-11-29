import { error, fail, redirect, type RequestEvent } from '@sveltejs/kit';
import type { SegmentStatus } from './db/mongrelSchema';
import * as tripsRepo from './repositories/tripsRepo';
import { requireOwnedTrip, requireEditableTrip } from './ownership';
import { getSegmentById } from './repositories/segmentsRepo';
import { duplicateTrip } from '../../routes/trips/shared';
import { upsertCustomReminder } from './reminders';
import { duplicateSegment, moveSegmentToDate, setSegmentStatus } from './segments';
import { optimizeTripDay } from './tripDayOptimize';
import {
	attachInsurancePolicyToTrip,
	detachInsurancePolicyFromTrip
} from './repositories/profileRepo';
import { addComment, updateComment, deleteComment } from './tripComments';
import { shareItineraryWithContact } from './emergencyContacts';
import { addAttachment, deleteAttachment } from './tripExpenseAttachments';
import * as expensesRepo from './repositories/expensesRepo';
import { removeTripPoster, uploadTripPoster } from './tripPoster';
import { saveTripTemplate } from './tripTemplates';
import { autoMarkFromTrip } from './visitedPlaces';
import { createPlace } from './places';
import { findCity } from './cities';
import { setFlash } from './flash';
import { positiveIdFromForm, Validator } from './validation';
import { withTripAction } from './actions';

const DEFAULT_OFFSET_MINUTES = 60;

function parseOffsetMinutes(formData: FormData): number {
	const raw = formData.get('offsetMinutes');
	if (raw == null) return DEFAULT_OFFSET_MINUTES;
	const text = String(raw).trim();
	if (text === '') return DEFAULT_OFFSET_MINUTES;
	if (!/^\d{1,9}$/.test(text)) throw error(400, 'Invalid offset');
	return Number(text);
}

export async function duplicate(event: RequestEvent) {
	const { user, tripId } = await withTripAction(event);
	requireOwnedTrip(user.id, tripId);
	const copy = duplicateTrip(user.id, tripId);
	throw redirect(303, `/trips/${copy.id}`);
}

export async function toggleArchive(event: RequestEvent) {
	const { user, tripId } = await withTripAction(event);
	const t = requireOwnedTrip(user.id, tripId);
	tripsRepo.updateTrip(tripId, { archived: !t.archived });
	throw redirect(303, `/trips/${tripId}`);
}

export async function toggleFavorite(event: RequestEvent) {
	const { user, tripId } = await withTripAction(event);
	const t = requireOwnedTrip(user.id, tripId);
	tripsRepo.updateTrip(tripId, { favorite: !t.favorite });
	throw redirect(303, `/trips/${tripId}`);
}

export async function customReminder(event: RequestEvent) {
	const { user, tripId, formData } = await withTripAction(event);
	const t = requireOwnedTrip(user.id, tripId);
	const offset = parseOffsetMinutes(formData);
	if (!t.startDate) throw error(400, 'Trip has no start date');
	const startAt = `${t.startDate}T09:00:00Z`;
	upsertCustomReminder(user.id, 'trip', tripId, startAt, offset);
	throw redirect(303, `/trips/${tripId}`);
}

export async function segmentReminder(event: RequestEvent) {
	const { user, tripId, formData } = await withTripAction(event);
	requireEditableTrip(user.id, tripId);
	const segmentIdResult = positiveIdFromForm(formData.get('segmentId'), 'segmentId');
	if (!segmentIdResult.ok) throw error(400, segmentIdResult.error);
	const offset = parseOffsetMinutes(formData);
	const seg = getSegmentById(segmentIdResult.value);
	if (!seg || seg.tripId !== tripId) throw error(404, 'Segment not found');
	upsertCustomReminder(user.id, 'segment', segmentIdResult.value, seg.startAt, offset);
	throw redirect(303, `/trips/${tripId}`);
}

export async function saveSegmentToPlaceAction(event: RequestEvent) {
	const { user, tripId, formData } = await withTripAction(event);
	requireEditableTrip(user.id, tripId);
	const segmentIdResult = positiveIdFromForm(formData.get('segmentId'), 'segmentId');
	if (!segmentIdResult.ok) throw error(400, segmentIdResult.error);
	const seg = getSegmentById(segmentIdResult.value);
	if (!seg || seg.tripId !== tripId) throw error(404, 'Segment not found');
	if (seg.type !== 'poi') throw error(400, 'Only point-of-interest segments can be saved to places');
	const city =
		seg.countryCode && seg.cityName ? findCity(seg.countryCode, seg.cityName, seg.admin1Code) : null;
	const hasCoords = seg.cityLat != null && seg.cityLng != null;
	createPlace(user.id, {
		name: seg.title,
		address: seg.location ?? null,
		cityId: city?.geonameId ?? null,
		lat: hasCoords ? seg.cityLat! : (city?.lat ?? null),
		lng: hasCoords ? seg.cityLng! : (city?.lng ?? null),
		description: seg.venue ? `Venue: ${seg.venue}` : null
	});
	setFlash(event.cookies, 'Saved to your places.');
	throw redirect(303, `/trips/${tripId}`);
}

export async function duplicateSegmentAction(event: RequestEvent) {
	const { user, tripId, formData } = await withTripAction(event);
	const segmentIdResult = positiveIdFromForm(formData.get('segmentId'), 'segmentId');
	if (!segmentIdResult.ok) throw error(400, segmentIdResult.error);
	duplicateSegment(user.id, tripId, segmentIdResult.value);
	throw redirect(303, `/trips/${tripId}`);
}

export async function setSegmentStatusAction(event: RequestEvent) {
	const { user, tripId, formData } = await withTripAction(event);
	const segmentIdResult = positiveIdFromForm(formData.get('segmentId'), 'segmentId');
	if (!segmentIdResult.ok) throw error(400, segmentIdResult.error);
	const status = String(formData.get('status') || '');
	if (!status) throw error(400, 'Invalid status');
	setSegmentStatus(user.id, tripId, segmentIdResult.value, status as SegmentStatus);
	throw redirect(303, `/trips/${tripId}`);
}

export async function moveSegmentDateAction(event: RequestEvent) {
	const { user, tripId, formData } = await withTripAction(event);
	const v = new Validator();
	const segmentId = v.positiveId(formData.get('segmentId'), 'segmentId');
	const targetDate = v.requiredDate(formData.get('targetDate'), 'targetDate');
	if (!v.ok()) throw error(400, v.failMessage());
	moveSegmentToDate(user.id, tripId, segmentId!, targetDate!);
	throw redirect(303, `/trips/${tripId}`);
}

export async function optimizeTripDayAction(event: RequestEvent) {
	const { user, tripId, formData } = await withTripAction(event);
	const v = new Validator();
	const date = v.requiredDate(formData.get('date'), 'date');
	if (!v.ok()) throw error(400, v.failMessage());
	const result = optimizeTripDay(user.id, tripId, date!);
	setFlash(
		event.cookies,
		result.applied
			? `Optimized ${result.orderedSegmentIds.length} stop${result.orderedSegmentIds.length === 1 ? '' : 's'} (${(result.totalDistanceMeters / 1000).toFixed(1)} km).`
			: 'Nothing to optimize for this day.'
	);
	throw redirect(303, `/trips/${tripId}`);
}

export async function attachPolicy(event: RequestEvent) {
	const { user, tripId, formData } = await withTripAction(event);
	requireOwnedTrip(user.id, tripId);
	const policyIdResult = positiveIdFromForm(formData.get('policyId'), 'policyId');
	if (!policyIdResult.ok) throw error(400, policyIdResult.error);
	attachInsurancePolicyToTrip(user.id, policyIdResult.value, tripId);
	throw redirect(303, `/trips/${tripId}`);
}

export async function detachPolicy(event: RequestEvent) {
	const { user, tripId, formData } = await withTripAction(event);
	requireOwnedTrip(user.id, tripId);
	const policyIdResult = positiveIdFromForm(formData.get('policyId'), 'policyId');
	if (!policyIdResult.ok) throw error(400, policyIdResult.error);
	detachInsurancePolicyFromTrip(user.id, policyIdResult.value);
	throw redirect(303, `/trips/${tripId}`);
}

export async function addCommentAction(event: RequestEvent) {
	const { user, tripId, formData } = await withTripAction(event);
	requireEditableTrip(user.id, tripId);
	const body = String(formData.get('body') || '').trim();
	if (!body) return fail(400, { error: 'Comment is required', errors: { body: 'Comment is required' } });
	addComment(user.id, tripId, body);
	throw redirect(303, `/trips/${tripId}?tab=notes#notes`);
}

export async function updateCommentAction(event: RequestEvent) {
	const { user, tripId, formData } = await withTripAction(event);
	requireEditableTrip(user.id, tripId);
	const commentIdResult = positiveIdFromForm(formData.get('commentId'), 'commentId');
	if (!commentIdResult.ok) {
		return fail(400, { error: commentIdResult.error, errors: { commentId: commentIdResult.error } });
	}
	const body = String(formData.get('body') || '').trim();
	if (!body) return fail(400, { error: 'Comment is required', errors: { body: 'Comment is required' } });
	updateComment(user.id, tripId, commentIdResult.value, body);
	throw redirect(303, `/trips/${tripId}?tab=notes#notes`);
}

export async function deleteCommentAction(event: RequestEvent) {
	const { user, tripId, formData } = await withTripAction(event);
	requireEditableTrip(user.id, tripId);
	const commentIdResult = positiveIdFromForm(formData.get('commentId'), 'commentId');
	if (!commentIdResult.ok) {
		return fail(400, { error: commentIdResult.error, errors: { commentId: commentIdResult.error } });
	}
	deleteComment(user.id, tripId, commentIdResult.value);
	throw redirect(303, `/trips/${tripId}?tab=notes#notes`);
}

export async function shareItineraryWithContactAction(event: RequestEvent) {
	const { user, tripId, formData } = await withTripAction(event);
	const contactIdResult = positiveIdFromForm(formData.get('contactId'), 'contactId');
	if (!contactIdResult.ok) throw error(400, contactIdResult.error);
	const result = await shareItineraryWithContact(user.id, tripId, contactIdResult.value, event.url.origin);
	setFlash(
		event.cookies,
		result.sent
			? `Itinerary emailed to ${result.contact.name}.`
			: 'Email could not be sent because SMTP is not configured.'
	);
	throw redirect(303, `/trips/${tripId}`);
}

export async function addAttachmentAction(event: RequestEvent) {
	const { user, tripId, formData } = await withTripAction(event);
	requireEditableTrip(user.id, tripId);
	const expenseIdResult = positiveIdFromForm(formData.get('expenseId'), 'expenseId');
	if (!expenseIdResult.ok) {
		return fail(400, { error: expenseIdResult.error, errors: { expenseId: expenseIdResult.error } });
	}
	const expense = expensesRepo.getExpenseById(expenseIdResult.value);
	if (!expense || expense.tripId !== tripId) throw error(404, 'Expense not found');
	const file = formData.get('file');
	if (!(file instanceof File) || file.size === 0) {
		return fail(400, { error: 'File is required', errors: { file: 'File is required' } });
	}
	await addAttachment(user.id, expenseIdResult.value, file);
	throw redirect(303, `/trips/${tripId}?tab=money#money`);
}

export async function deleteAttachmentAction(event: RequestEvent) {
	const { user, tripId, formData } = await withTripAction(event);
	requireEditableTrip(user.id, tripId);
	const attachmentIdResult = positiveIdFromForm(formData.get('attachmentId'), 'attachmentId');
	if (!attachmentIdResult.ok) {
		return fail(400, { error: attachmentIdResult.error, errors: { attachmentId: attachmentIdResult.error } });
	}
	await deleteAttachment(user.id, attachmentIdResult.value, { tripId });
	throw redirect(303, `/trips/${tripId}?tab=money#money`);
}

export async function uploadTripPosterAction(event: RequestEvent) {
	const { user, tripId, formData } = await withTripAction(event);
	const file = formData.get('file');
	if (!(file instanceof File) || file.size === 0) throw error(400, 'Image is required');
	await uploadTripPoster(user.id, tripId, file);
	throw redirect(303, `/trips/${tripId}`);
}

export async function removeTripPosterAction(event: RequestEvent) {
	const { user, tripId } = await withTripAction(event);
	await removeTripPoster(user.id, tripId);
	throw redirect(303, `/trips/${tripId}`);
}

export async function saveTripTemplateAction(event: RequestEvent) {
	const { user, tripId, formData } = await withTripAction(event);
	requireOwnedTrip(user.id, tripId);
	const name = String(formData.get('name') || '').trim();
	if (!name) throw error(400, 'Template name is required');
	saveTripTemplate(user.id, tripId, name);
	throw redirect(303, `/trips/${tripId}`);
}

export async function markVisitedPlacesAction(event: RequestEvent) {
	const { user, tripId } = await withTripAction(event);
	const added = autoMarkFromTrip(user.id, tripId);
	const parts: string[] = [];
	if (added.countries.length > 0) {
		parts.push(`${added.countries.length} countr${added.countries.length === 1 ? 'y' : 'ies'}`);
	}
	if (added.states.length > 0) {
		parts.push(`${added.states.length} U.S. state${added.states.length === 1 ? '' : 's'}`);
	}
	setFlash(
		event.cookies,
		parts.length > 0
			? `Marked ${parts.join(' and ')} visited from this trip.`
			: 'No new places to mark from this trip.'
	);
	throw redirect(303, `/trips/${tripId}`);
}
