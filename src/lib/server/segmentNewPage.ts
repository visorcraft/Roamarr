import { error, type Actions, type RequestEvent } from '@sveltejs/kit';
import { DateTime, Info } from 'luxon';
import { ADD_SEGMENT_WIZARD_TYPES, SEG, type SegmentType } from '$lib/segmentLabels';
import { requireUser } from '$lib/server/auth';
import { requireEditableTrip } from '$lib/server/ownership';
import { submitAddSegment } from '$lib/server/segmentAdd';
import * as profileRepo from '$lib/server/repositories/profileRepo';
import { listPlaces, getPlaceById } from '$lib/server/places';
import { findCityByCountryAndName, getCityByGeoNameId } from '$lib/server/repositories/travelDataRepo';

const WIZARD_TYPES = new Set<SegmentType>(ADD_SEGMENT_WIZARD_TYPES.map((entry) => entry.type));

function isWizardSegmentType(type: string): type is SegmentType {
	return WIZARD_TYPES.has(type as SegmentType);
}

export type SegmentFormTrip = {
	id: number;
	name: string;
	/** Prefill city fields on new-segment forms from the trip destination. */
	destinationCountryCode: string | null;
	destinationAdmin1Code: string | null;
	destinationCityName: string | null;
	destinationCityLat: number | null;
	destinationCityLng: number | null;
	/** Validated ?date=YYYY-MM-DD from the URL when present (preserved on picker/Back links). */
	selectedDate?: string | null;
	/** Prefill startDate (selectedDate ?? valid trip.startDate ?? null). */
	defaultDate?: string | null;
	/** Smart default timezone (destination city TZ -> user profile TZ -> UTC). */
	defaultTimezone?: string;
};

function parseValidIsoDate(raw: string | null | undefined): string | null {
	if (typeof raw !== 'string') return null;
	const trimmed = raw.trim();
	if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return null;
	if (!DateTime.fromISO(trimmed, { zone: 'utc' }).isValid) return null;
	return trimmed;
}

function validIanaZone(zone: string | null | undefined): string | null {
	if (typeof zone !== 'string') return null;
	const trimmed = zone.trim();
	if (!Info.isValidIANAZone(trimmed)) return null;
	return trimmed;
}

function resolveDefaultTimezone(
	trip: {
		destinationCountryCode?: string | null;
		destinationCityName?: string | null;
		destinationAdmin1Code?: string | null;
	},
	userTimezone: string | null | undefined
): string {
	const country = trip.destinationCountryCode?.trim();
	const cityName = trip.destinationCityName?.trim();
	if (country && cityName) {
		try {
			const city = findCityByCountryAndName(country, cityName, trip.destinationAdmin1Code ?? null);
			const tz = validIanaZone(city?.timezone);
			if (tz) return tz;
		} catch {
			// Empty or absent city data (for example when maps are off) must not fail the page.
		}
	}
	return validIanaZone(userTimezone) ?? 'UTC';
}

export function loadNewSegmentPicker(event: RequestEvent) {
	const u = requireUser(event.locals);
	const tripId = Number(event.params.id);
	if (!Number.isFinite(tripId)) throw error(404, 'Not found');
	const trip = requireEditableTrip(u.id, tripId);
	const selectedDate = parseValidIsoDate(event.url?.searchParams.get('date'));
	const defaultDate = selectedDate ?? parseValidIsoDate(trip.startDate);
	const defaultTimezone = resolveDefaultTimezone(trip, u.timezone);
	const formTrip: SegmentFormTrip = {
		id: trip.id,
		name: trip.name,
		destinationCountryCode: trip.destinationCountryCode ?? null,
		destinationAdmin1Code: trip.destinationAdmin1Code ?? null,
		destinationCityName: trip.destinationCityName ?? null,
		destinationCityLat: trip.destinationCityLat ?? null,
		destinationCityLng: trip.destinationCityLng ?? null,
		selectedDate,
		defaultDate,
		defaultTimezone
	};
	return { trip: formTrip, selectedDate, defaultDate, defaultTimezone };
}

export interface PlacePrefill {
	placeId: number;
	title: string;
	venue: string;
	countryCode: string;
	admin1Code: string;
	cityName: string;
	cityLat: number | null;
	cityLng: number | null;
}

function poiExtras(event: RequestEvent, userId: number) {
	const places = listPlaces(userId).map((p) => ({ id: p.id, name: p.name }));
	const placeIdRaw = event.url?.searchParams.get('placeId');
	const placeId = placeIdRaw && Number.isFinite(Number(placeIdRaw)) ? Number(placeIdRaw) : null;
	let placePrefill: PlacePrefill | null = null;
	if (placeId != null) {
		const place = getPlaceById(placeId, userId);
		if (place) {
			const city = place.cityId != null ? getCityByGeoNameId(place.cityId) : null;
			placePrefill = {
				placeId: place.id,
				title: place.name,
				venue: place.address ?? '',
				countryCode: city?.countryCode ?? '',
				admin1Code: city?.admin1Code ?? '',
				cityName: city?.name ?? '',
				cityLat: place.lat ?? city?.lat ?? null,
				cityLng: place.lng ?? city?.lng ?? null
			};
		}
	}
	return { places, placePrefill };
}

function loadNewSegmentForm(event: RequestEvent, type: SegmentType) {
	const { trip, selectedDate, defaultDate, defaultTimezone } = loadNewSegmentPicker(event);
	if (!isWizardSegmentType(type)) throw error(404, 'Not found');
	const u = requireUser(event.locals);
	const userCards = profileRepo.listCards(u.id);
	// Uniform shape so per-type pages can rely on the poi picker fields.
	const extras = type === 'poi' ? poiExtras(event, u.id) : { places: [], placePrefill: null };
	return { trip, type, label: SEG[type].label, cards: userCards, selectedDate, defaultDate, defaultTimezone, ...extras };
}

export function newSegmentPage(type: SegmentType) {
	return {
		load: (event: RequestEvent) => loadNewSegmentForm(event, type),
		actions: {
			default: (event: RequestEvent) => submitAddSegment(event, type)
		} satisfies Actions
	};
}
