import { error } from '@sveltejs/kit';
import { randomBytes } from 'node:crypto';
import * as tripsRepo from '$lib/server/repositories/tripsRepo';
import type { Trip } from '$lib/server/repositories/tripsRepo';
import { listSegmentsForTrip, createSegment } from '$lib/server/repositories/segmentsRepo';
import { canView, canEdit, canViewDetails, viewerProjection } from '$lib/server/sharing';
import { ownedCardId, requireOwnedTrip } from '$lib/server/ownership';
import { upsertRemindersForSegment } from '$lib/server/reminders';
import { logAudit } from '$lib/server/audit';
import { serializeTags } from '$lib/tags';

type Segment = ReturnType<typeof listSegmentsForTrip>[number];
type Projection = ReturnType<typeof viewerProjection>;

type TripView =
	| { owner: true; editor: true; trip: Trip; segments: Segment[] }
	| { owner: false; editor: true; trip: Trip; segments: Segment[] }
	| { owner: false; editor: false; trip: Projection };

export function createTrip(
	userId: number,
	i: {
		name: string;
		destinationCountryCode?: string;
		destinationAdmin1Code?: string | null;
		destinationCityName?: string;
		destinationCityLat?: number;
		destinationCityLng?: number;
		startDate?: string;
		endDate?: string;
		notes?: string;
		tags?: string;
		defaultVisibility?: string;
	}
) {
	const calendarToken = randomBytes(24).toString('base64url');
	return tripsRepo.createTrip(userId, {
		name: i.name,
		destinationCountryCode: i.destinationCountryCode,
		destinationAdmin1Code: i.destinationAdmin1Code,
		destinationCityName: i.destinationCityName,
		destinationCityLat: i.destinationCityLat,
		destinationCityLng: i.destinationCityLng,
		startDate: i.startDate,
		endDate: i.endDate,
		notes: i.notes,
		tags: serializeTags(i.tags),
		defaultVisibility: (i.defaultVisibility as 'private' | 'groups' | 'public') ?? 'private',
		calendarToken
	});
}

export function regenerateCalendarToken(ownerId: number, tripId: number, expiresAt?: string | null) {
	requireOwnedTrip(ownerId, tripId);
	const token = randomBytes(24).toString('base64url');
	tripsRepo.updateTrip(tripId, { calendarToken: token, calendarTokenExpiresAt: expiresAt ?? null });
	return token;
}

export function revokeCalendarToken(ownerId: number, tripId: number) {
	requireOwnedTrip(ownerId, tripId);
	tripsRepo.updateTrip(tripId, { calendarToken: null, calendarTokenExpiresAt: null });
}

const BOOKING_IDENTIFIER_KEYS = [
	'confirmationNumber',
	'confirmation_number',
	'bookingRef',
	'booking_ref',
	'bookingReference',
	'booking_reference',
	'recordLocator',
	'record_locator',
	'pnr',
	'ticketNumber',
	'ticket_number',
	'reservationNumber',
	'reservation_number'
] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return value != null && typeof value === 'object' && !Array.isArray(value);
}

function stripBookingIdentifiersFromDetailsJson(raw: string | null): string | null {
	if (!raw) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return raw;
	}
	if (!isPlainObject(parsed)) return raw;
	for (const key of BOOKING_IDENTIFIER_KEYS) delete parsed[key];
	if (isPlainObject(parsed.bookingInfo)) {
		delete parsed.bookingInfo.reference;
		if (Object.keys(parsed.bookingInfo).length === 0) delete parsed.bookingInfo;
	}
	if (Object.keys(parsed).length === 0) return null;
	return JSON.stringify(parsed);
}

export function duplicateTrip(ownerId: number, tripId: number) {
	const t = requireOwnedTrip(ownerId, tripId);
	const segs = listSegmentsForTrip(tripId);
	const copy = tripsRepo.createTrip(ownerId, {
		name: `Copy of ${t.name}`,
		destinationCountryCode: t.destinationCountryCode,
		destinationAdmin1Code: t.destinationAdmin1Code,
		destinationCityName: t.destinationCityName,
		destinationCityLat: t.destinationCityLat,
		destinationCityLng: t.destinationCityLng,
		startDate: t.startDate,
		endDate: t.endDate,
		notes: t.notes,
		tags: t.tags,
		defaultVisibility: t.defaultVisibility,
		baseCurrency: t.baseCurrency,
		calendarToken: randomBytes(24).toString('base64url')
	});
	for (const s of segs) {
		const cardId = s.cardId != null ? ownedCardId(ownerId, s.cardId) : null;
		const clonedSeg = createSegment({
			trip_id: BigInt(copy.id),
			type: s.type,
			title: s.title,
			start_at: s.startAt,
			start_tz: s.startTz,
			end_at: s.endAt,
			end_tz: s.endTz ?? s.startTz,
			location: s.location,
			country_code: s.countryCode,
			admin1_code: s.admin1Code,
			city_name: s.cityName,
			city_lat: s.cityLat,
			city_lng: s.cityLng,
			venue: s.venue,
			meeting_point: s.meetingPoint,
			meeting_at: s.meetingAt,
			day_sort_order: s.daySortOrder != null ? BigInt(s.daySortOrder) : null,
			status: 'planned',
			// A copy is a new plan, not a received quote.
			payment_status: null,
			confirmation_number: null,
			details_json: stripBookingIdentifiersFromDetailsJson(s.detailsJson),
			card_id: cardId != null ? BigInt(cardId) : null
		});
		upsertRemindersForSegment(clonedSeg);
	}
	logAudit(ownerId, 'trip_duplicate', 'trip', copy.id, { sourceTripId: tripId, segmentCount: segs.length });
	return copy;
}

/** Owners see the stored row. Other editors never see share or calendar tokens. */
export function redactEditableTripFor(
	userId: number,
	trip: Trip,
	includeDetails = canViewDetails(userId, trip)
): Trip {
	if (trip.ownerId === userId) return trip;
	return {
		...trip,
		publicToken: null,
		publicTokenExpiresAt: null,
		calendarToken: null,
		calendarTokenExpiresAt: null,
		notes: includeDetails ? trip.notes : null
	};
}

export function loadTripFor(userId: number, tripId: number): TripView {
	const t = tripsRepo.getTripById(tripId);
	if (!t || !canView(userId, t)) throw error(404, 'Not found');
	const segs = listSegmentsForTrip(t.id);
	const editable = canEdit(userId, t);
	if (editable) {
		// Non-owner editors never see owner-only secrets. Notes and segment
		// details are withheld unless the share grants details.
		const includeDetails = canViewDetails(userId, t);
		const trip = redactEditableTripFor(userId, t, includeDetails);
		if (t.ownerId === userId) return { owner: true, editor: true, trip, segments: segs };
		if (!includeDetails) {
			return {
				owner: false,
				editor: true,
				trip,
				segments: segs.map((s) => ({ ...s, confirmationNumber: null, detailsJson: null }))
			};
		}
		return { owner: false, editor: true, trip, segments: segs };
	}
	return { owner: false, editor: false, trip: viewerProjection(t, segs, canViewDetails(userId, t)) };
}
