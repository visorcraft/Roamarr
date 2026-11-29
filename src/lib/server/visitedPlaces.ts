import { error } from '@sveltejs/kit';
import { eq as kitEq, and as kitAnd, asc as kitAsc, inList as kitInList } from '@visorcraft/mongreldb-kit';
import { kit } from '$lib/server/db';
import { visitedCountries, visitedUsStates, trips, segments } from '$lib/server/db/mongrelSchema';
import type { Row } from '@visorcraft/mongreldb-kit';
import { COUNTRIES } from '$lib/countries';
import { isUsStateCode, normalizeUsStateCode } from '$lib/usStates';
import { logAudit } from '$lib/server/audit';
import { requireOwnedTrip } from '$lib/server/ownership';
import { todayForUser } from '$lib/server/tripLifecycle';
import { lookupUsStateFromLatLng } from './usStateLookup';
import type { Trip } from './repositories/tripsRepo';

export type KitVisitedCountry = Row<typeof visitedCountries>;
export type KitVisitedUsState = Row<typeof visitedUsStates>;

export interface VisitedPlace {
	code: string;
	visitedOn: string | null;
	firstVisitedOn: string | null;
	lastVisitedOn: string | null;
	source: string;
	createdAt: string;
}

export type PlaceKind = 'country' | 'state';

interface VisitMarkOpts {
	visitedOn?: string | null;
	firstVisitedOn?: string | null;
	lastVisitedOn?: string | null;
	source?: string;
}

function visitInsert(opts: VisitMarkOpts) {
	const first = opts.firstVisitedOn ?? opts.visitedOn ?? null;
	const last = opts.lastVisitedOn ?? opts.visitedOn ?? first;
	const visitedOn = opts.visitedOn ?? first ?? last;
	return {
		visited_on: visitedOn,
		first_visited_on: first,
		last_visited_on: last,
		source: opts.source ?? 'manual'
	};
}

const COUNTRY_CODES = new Set<string>(COUNTRIES.map((c) => c.code));
const uid = (id: number): bigint => BigInt(id);

function toPlaceCountry(row: KitVisitedCountry): VisitedPlace {
	return {
		code: row.country_code,
		visitedOn: row.visited_on,
		firstVisitedOn: row.first_visited_on ?? row.visited_on,
		lastVisitedOn: row.last_visited_on ?? row.visited_on,
		source: row.source,
		createdAt: row.created_at
	};
}

function toPlaceState(row: KitVisitedUsState): VisitedPlace {
	return {
		code: row.state_code,
		visitedOn: row.visited_on,
		firstVisitedOn: row.first_visited_on ?? row.visited_on,
		lastVisitedOn: row.last_visited_on ?? row.visited_on,
		source: row.source,
		createdAt: row.created_at
	};
}

export function listVisitedCountries(userId: number): VisitedPlace[] {
	const rows = kit
		.selectFrom(visitedCountries)
		.where(kitEq(visitedCountries.user_id, uid(userId)))
		.orderBy(kitAsc(visitedCountries.country_code))
		.executeSync();
	return rows.map(toPlaceCountry);
}

export function listVisitedUsStates(userId: number): VisitedPlace[] {
	const rows = kit
		.selectFrom(visitedUsStates)
		.where(kitEq(visitedUsStates.user_id, uid(userId)))
		.orderBy(kitAsc(visitedUsStates.state_code))
		.executeSync();
	return rows.map(toPlaceState);
}

export function listVisited(userId: number): { countries: VisitedPlace[]; usStates: VisitedPlace[] } {
	return { countries: listVisitedCountries(userId), usStates: listVisitedUsStates(userId) };
}

export interface CountryVisitSummary {
	code: string;
	firstAt: string | null;
	lastAt: string | null;
	tripCount: number;
}

export function countryVisitSummaries(userId: number): CountryVisitSummary[] {
	const visited = listVisitedCountries(userId);
	if (visited.length === 0) return [];

	const stats = new Map<string, { first: string | null; last: string | null; trips: Set<number> }>();
	for (const v of visited) {
		stats.set(v.code, { first: v.firstVisitedOn, last: v.lastVisitedOn, trips: new Set<number>() });
	}

	function touch(code: string, first: string | null, last: string | null, tripId?: number) {
		const upper = code.toUpperCase();
		const s = stats.get(upper);
		if (!s) return;
		if (first && (!s.first || first < s.first)) s.first = first;
		if (last && (!s.last || last > s.last)) s.last = last;
		if (tripId != null) s.trips.add(tripId);
	}

	// Fullscan + filter: owner_id secondary/RangeInt can miss owned trips that
	// still exist after index desync (same class of bug as trip list / segments).
	const ownedTrips = kit
		.selectFrom(trips)
		.executeSync()
		.filter((t) => Number(t.owner_id) === userId);
	const tripMap = new Map<number, Row<typeof trips>>();
	const tripIds: bigint[] = [];
	for (const t of ownedTrips) {
		tripMap.set(Number(t.id), t);
		tripIds.push(t.id);
	}

	for (const t of ownedTrips) {
		if (t.destination_country_code) {
			touch(t.destination_country_code, t.start_date, t.end_date, Number(t.id));
		}
	}

	if (tripIds.length > 0) {
		const segRows = kit.selectFrom(segments).where(kitInList(segments.trip_id, tripIds)).executeSync();
		for (const s of segRows) {
			if (!s.country_code) continue;
			const trip = tripMap.get(Number(s.trip_id));
			const segStart = s.start_at ? s.start_at.slice(0, 10) : null;
			const segEnd = s.end_at ? s.end_at.slice(0, 10) : trip?.end_date ?? null;
			touch(s.country_code, segStart, segEnd, Number(s.trip_id));
		}
	}

	return Array.from(stats.entries())
		.map(([code, s]) => ({
			code,
			firstAt: s.first,
			lastAt: s.last,
			tripCount: s.trips.size
		}))
		.sort((a, b) => a.code.localeCompare(b.code));
}

function validateCountry(code: string): string {
	const upper = code.trim().toUpperCase();
	if (!COUNTRY_CODES.has(upper)) throw error(400, `Unknown country code: ${upper}`);
	return upper;
}

function validateState(code: string): string {
	const normalized = normalizeUsStateCode(code);
	if (!isUsStateCode(normalized)) throw error(400, `Unknown U.S. state code: ${normalized}`);
	return normalized;
}

export function markCountryVisited(
	userId: number,
	code: string,
	opts: VisitMarkOpts = {}
): { created: boolean } {
	const normalized = validateCountry(code);
	const exists = kit
		.selectFrom(visitedCountries)
		.where(kitAnd(kitEq(visitedCountries.user_id, uid(userId)), kitEq(visitedCountries.country_code, normalized)))
		.executeSync();
	if (exists.length > 0) return { created: false };
	const inserted = kit
		.insertInto(visitedCountries)
		.values({
			user_id: uid(userId),
			country_code: normalized,
			...visitInsert(opts)
		})
		.executeSync();
	logAudit(userId, 'places_visit_add', 'visited_country', Number(inserted.id), {
		kind: 'country',
		code: normalized,
		source: opts.source ?? 'manual'
	});
	return { created: true };
}

export function markStateVisited(
	userId: number,
	code: string,
	opts: VisitMarkOpts = {}
): { created: boolean } {
	const normalized = validateState(code);
	const exists = kit
		.selectFrom(visitedUsStates)
		.where(kitAnd(kitEq(visitedUsStates.user_id, uid(userId)), kitEq(visitedUsStates.state_code, normalized)))
		.executeSync();
	if (exists.length > 0) return { created: false };
	const inserted = kit
		.insertInto(visitedUsStates)
		.values({
			user_id: uid(userId),
			state_code: normalized,
			...visitInsert(opts)
		})
		.executeSync();
	logAudit(userId, 'places_visit_add', 'visited_state', Number(inserted.id), {
		kind: 'state',
		code: normalized,
		source: opts.source ?? 'manual'
	});
	return { created: true };
}

export function updateVisitedDates(
	userId: number,
	kind: PlaceKind,
	code: string,
	dates: { firstVisitedOn: string | null; lastVisitedOn: string | null }
): { updated: boolean } {
	if (kind === 'country') {
		const normalized = validateCountry(code);
		const updated = kit
			.updateTable(visitedCountries)
			.set({
				first_visited_on: dates.firstVisitedOn,
				last_visited_on: dates.lastVisitedOn,
				visited_on: dates.firstVisitedOn
			})
			.where(kitAnd(kitEq(visitedCountries.user_id, uid(userId)), kitEq(visitedCountries.country_code, normalized)))
			.executeSync();
		if (updated.length === 0) return { updated: false };
		logAudit(userId, 'places_visit_update', 'visited_country', Number(updated[0].id), {
			kind,
			code: normalized
		});
		return { updated: true };
	}

	const normalized = validateState(code);
	const updated = kit
		.updateTable(visitedUsStates)
		.set({
			first_visited_on: dates.firstVisitedOn,
			last_visited_on: dates.lastVisitedOn,
			visited_on: dates.firstVisitedOn
		})
		.where(kitAnd(kitEq(visitedUsStates.user_id, uid(userId)), kitEq(visitedUsStates.state_code, normalized)))
		.executeSync();
	if (updated.length === 0) return { updated: false };
	logAudit(userId, 'places_visit_update', 'visited_state', Number(updated[0].id), {
		kind,
		code: normalized
	});
	return { updated: true };
}

export function markVisited(
	userId: number,
	kind: PlaceKind,
	code: string,
	opts: VisitMarkOpts = {}
): { created: boolean } {
	return kind === 'country'
		? markCountryVisited(userId, code, opts)
		: markStateVisited(userId, code, opts);
}

export function unmarkCountryVisited(userId: number, code: string): { removed: boolean } {
	const normalized = validateCountry(code);
	const exists = kit
		.selectFrom(visitedCountries)
		.where(kitAnd(kitEq(visitedCountries.user_id, uid(userId)), kitEq(visitedCountries.country_code, normalized)))
		.executeSync();
	if (exists.length === 0) return { removed: false };
	kit.deleteFrom(visitedCountries)
		.where(kitAnd(kitEq(visitedCountries.user_id, uid(userId)), kitEq(visitedCountries.country_code, normalized)))
		.executeSync();
	logAudit(userId, 'places_visit_remove', 'visited_country', Number(exists[0].id), {
		kind: 'country',
		code: normalized
	});
	return { removed: true };
}

export function unmarkStateVisited(userId: number, code: string): { removed: boolean } {
	const normalized = validateState(code);
	const exists = kit
		.selectFrom(visitedUsStates)
		.where(kitAnd(kitEq(visitedUsStates.user_id, uid(userId)), kitEq(visitedUsStates.state_code, normalized)))
		.executeSync();
	if (exists.length === 0) return { removed: false };
	kit.deleteFrom(visitedUsStates)
		.where(kitAnd(kitEq(visitedUsStates.user_id, uid(userId)), kitEq(visitedUsStates.state_code, normalized)))
		.executeSync();
	logAudit(userId, 'places_visit_remove', 'visited_state', Number(exists[0].id), {
		kind: 'state',
		code: normalized
	});
	return { removed: true };
}

export function unmarkVisited(userId: number, kind: PlaceKind, code: string): { removed: boolean } {
	return kind === 'country'
		? unmarkCountryVisited(userId, code)
		: unmarkStateVisited(userId, code);
}

export function clearVisited(userId: number, kind: PlaceKind): number {
	if (kind === 'country') {
		const n = Number(kit.deleteFrom(visitedCountries).where(kitEq(visitedCountries.user_id, uid(userId))).executeSync());
		if (n > 0) logAudit(userId, 'places_visit_clear', 'visited_country', userId, { kind: 'country', count: n });
		return n;
	}
	const n = Number(kit.deleteFrom(visitedUsStates).where(kitEq(visitedUsStates.user_id, uid(userId))).executeSync());
	if (n > 0) logAudit(userId, 'places_visit_clear', 'visited_state', userId, { kind: 'state', count: n });
	return n;
}

function tripQualifies(trip: Trip, today: string): boolean {
	return (
		trip.status === 'active' ||
		trip.status === 'completed' ||
		(trip.startDate != null && trip.startDate <= today) ||
		(trip.endDate != null && trip.endDate < today)
	);
}

function dateFromTimestamp(ts: string | null): string | null {
	if (!ts) return null;
	return ts.slice(0, 10);
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function asIsoDate(value: string | null | undefined): string | null {
	if (!value) return null;
	const date = value.slice(0, 10);
	return ISO_DATE.test(date) ? date : null;
}

type DateSpan = { first: string | null; last: string | null };

function remember(spans: Map<string, DateSpan>, code: string, dates: (string | null | undefined)[]) {
	let span = spans.get(code);
	if (!span) {
		span = { first: null, last: null };
		spans.set(code, span);
	}
	for (const value of dates) {
		const date = asIsoDate(value);
		if (!date) continue;
		if (span.first == null || date < span.first) span.first = date;
		if (span.last == null || date > span.last) span.last = date;
	}
}

function resolveUsState(
	admin1Code: string | null | undefined,
	lat: number | null | undefined,
	lng: number | null | undefined
): string | null {
	const trimmed = admin1Code?.trim();
	if (trimmed) {
		const normalized = normalizeUsStateCode(trimmed);
		if (isUsStateCode(normalized)) return normalized;
	}
	if (lat != null && lng != null) return lookupUsStateFromLatLng(lat, lng);
	return null;
}

function tripMarkOpts(span: DateSpan) {
	const first = span.first;
	const last = span.last;
	return {
		visitedOn: first ?? last,
		firstVisitedOn: first ?? last,
		lastVisitedOn: last ?? first,
		source: 'trip' as const
	};
}

export interface AutoMarkResult {
	countries: string[];
	states: string[];
}

/**
 * Derive distinct country codes and U.S. state codes from a trip's destination
 * and segments. U.S. states prefer `admin1_code` before falling back to lat/lng
 * lookup. Earliest and latest qualifying trip and segment dates are recorded on
 * creation. Idempotent; never overwrites an existing row. Only considers trips
 * that are completed or already started/past.
 */
export function autoMarkFromTrip(userId: number, tripId: number, today: string = todayForUser(userId)): AutoMarkResult {
	const trip = requireOwnedTrip(userId, tripId);
	const considerTrip = tripQualifies(trip, today);

	const countrySpans = new Map<string, DateSpan>();
	const stateSpans = new Map<string, DateSpan>();

	if (considerTrip && trip.destinationCountryCode) {
		const cc = trip.destinationCountryCode.toUpperCase();
		const tripDates = [trip.startDate, trip.endDate];
		remember(countrySpans, cc, tripDates);
		if (cc === 'US') {
			const state = resolveUsState(trip.destinationAdmin1Code, trip.destinationCityLat, trip.destinationCityLng);
			if (state) remember(stateSpans, state, tripDates);
		}
	}

	const segRows = kit.selectFrom(segments).where(kitEq(segments.trip_id, uid(tripId))).executeSync();
	for (const s of segRows) {
		const cc = s.country_code?.toUpperCase();
		if (!cc) continue;
		const startAt = s.start_at || null;
		const inPast = startAt != null && dateFromTimestamp(startAt)! <= today;
		if (!considerTrip && !inPast) continue;

		const start = dateFromTimestamp(startAt);
		const end = dateFromTimestamp(s.end_at || null);
		const dates = !start && !end && considerTrip ? [trip.startDate, trip.endDate] : [start, end];
		remember(countrySpans, cc, dates);
		if (cc === 'US') {
			const state = resolveUsState(s.admin1_code, s.city_lat, s.city_lng);
			if (state) remember(stateSpans, state, dates);
		}
	}

	const markedCountries: string[] = [];
	for (const [code, span] of countrySpans) {
		if (!COUNTRY_CODES.has(code)) continue;
		if (markCountryVisited(userId, code, tripMarkOpts(span)).created) markedCountries.push(code);
	}

	const markedStates: string[] = [];
	for (const [code, span] of stateSpans) {
		if (markStateVisited(userId, code, tripMarkOpts(span)).created) markedStates.push(code);
	}

	return { countries: markedCountries, states: markedStates };
}

export function autoMarkFromAllTrips(userId: number, today: string = todayForUser(userId)): AutoMarkResult {
	// Fullscan + filter (do not trust owner_id index alone).
	const owned = kit
		.selectFrom(trips)
		.executeSync()
		.filter((t) => Number(t.owner_id) === userId);
	const countries = new Set<string>();
	const states = new Set<string>();
	for (const t of owned) {
		const added = autoMarkFromTrip(userId, Number(t.id), today);
		for (const c of added.countries) countries.add(c);
		for (const s of added.states) states.add(s);
	}
	return { countries: Array.from(countries), states: Array.from(states) };
}
