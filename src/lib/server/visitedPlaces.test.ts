import { describe, test, expect, beforeEach, vi } from 'vitest';
import { eq, type KitDatabase } from '@visorcraft/mongreldb-kit';

const ctx = vi.hoisted(() => ({ kit: null as unknown as KitDatabase }));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

import { visitedCountries, visitedUsStates, trips, segments } from './db/mongrelSchema';
import {
	listVisited,
	markCountryVisited,
	markStateVisited,
	unmarkCountryVisited,
	unmarkStateVisited,
	clearVisited,
	autoMarkFromTrip,
	autoMarkFromAllTrips,
	countryVisitSummaries
} from './visitedPlaces';
import { makeUser, makeTrip, makeSegment } from '../../../tests/helpers';

describe('visitedPlaces', () => {
	let userId: number;

	beforeEach(() => {
		ctx.kit.deleteFrom(visitedCountries).executeSync();
		ctx.kit.deleteFrom(visitedUsStates).executeSync();
		ctx.kit.deleteFrom(segments).executeSync();
		ctx.kit.deleteFrom(trips).executeSync();
		const u = makeUser(ctx.kit);
		userId = u.id;
	});

	test('mark and list countries; idempotent; source recorded', () => {
		const r1 = markCountryVisited(userId, 'jp', { visitedOn: '2024-05-01' });
		expect(r1.created).toBe(true);
		const r2 = markCountryVisited(userId, 'JP');
		expect(r2.created).toBe(false);
		const { countries } = listVisited(userId);
		expect(countries.map((c) => c.code)).toEqual(['JP']);
		expect(countries[0].visitedOn).toBe('2024-05-01');
		expect(countries[0].firstVisitedOn).toBe('2024-05-01');
		expect(countries[0].lastVisitedOn).toBe('2024-05-01');
		expect(countries[0].source).toBe('manual');
	});

	test('mark stores distinct first and last dates when both are provided', () => {
		markCountryVisited(userId, 'jp', {
			visitedOn: '2020-01-01',
			firstVisitedOn: '2019-05-01',
			lastVisitedOn: '2021-08-01'
		});
		markStateVisited(userId, 'ny', { firstVisitedOn: '2024-03-10', lastVisitedOn: '2024-03-15', source: 'trip' });
		const { countries, usStates } = listVisited(userId);
		expect(countries[0]).toMatchObject({
			code: 'JP',
			visitedOn: '2020-01-01',
			firstVisitedOn: '2019-05-01',
			lastVisitedOn: '2021-08-01',
			source: 'manual'
		});
		expect(usStates[0]).toMatchObject({
			code: 'US-NY',
			visitedOn: '2024-03-10',
			firstVisitedOn: '2024-03-10',
			lastVisitedOn: '2024-03-15',
			source: 'trip'
		});
	});

	test('mark and list US states', () => {
		expect(markStateVisited(userId, 'ca').created).toBe(true);
		expect(markStateVisited(userId, 'ny').created).toBe(true);
		const { usStates } = listVisited(userId);
		expect(usStates.map((s) => s.code).sort()).toEqual(['US-CA', 'US-NY']);
	});

	test('rejects unknown country / state codes', () => {
		expect(() => markCountryVisited(userId, 'ZZ')).toThrow();
		expect(() => markStateVisited(userId, 'ZZ')).toThrow();
	});

	test('unmark removes only the requested entry', () => {
		markCountryVisited(userId, 'fr');
		markCountryVisited(userId, 'de');
		expect(unmarkCountryVisited(userId, 'fr').removed).toBe(true);
		expect(unmarkCountryVisited(userId, 'fr').removed).toBe(false);
		expect(listVisited(userId).countries.map((c) => c.code)).toEqual(['DE']);
		expect(unmarkStateVisited(userId, 'tx').removed).toBe(false);
	});

	test('clear removes all of a kind but not the other', () => {
		markCountryVisited(userId, 'fr');
		markCountryVisited(userId, 'de');
		markStateVisited(userId, 'tx');
		expect(clearVisited(userId, 'country')).toBe(2);
		expect(listVisited(userId).countries).toHaveLength(0);
		expect(listVisited(userId).usStates.map((s) => s.code)).toEqual(['US-TX']);
	});

	test('autoMarkFromTrip marks past segment countries once (idempotent)', () => {
		const t = makeTrip(ctx.kit, userId, { destinationCountryCode: 'FR', status: 'active' });
		makeSegment(ctx.kit, t.id, {
			countryCode: 'DE',
			startAt: '2020-01-01T00:00:00.000Z'
		});
		const added = autoMarkFromTrip(userId, t.id);
		expect(added.countries.sort()).toEqual(['DE', 'FR']);
		expect(added.states).toEqual([]);
		const again = autoMarkFromTrip(userId, t.id);
		expect(again.countries).toEqual([]);
		expect(again.states).toEqual([]);
		expect(listVisited(userId).countries.map((c) => c.code).sort()).toEqual(['DE', 'FR']);
	});

	test('autoMarkFromTrip skips future-only trips', () => {
		const future = '2999-01-01T00:00:00.000Z';
		const t = makeTrip(ctx.kit, userId, {
			destinationCountryCode: 'ES',
			startDate: '2999-01-01',
			status: 'booked'
		});
		makeSegment(ctx.kit, t.id, { countryCode: 'IT', startAt: future });
		expect(autoMarkFromTrip(userId, t.id)).toEqual({ countries: [], states: [] });
	});

	test('autoMarkFromTrip requires trip ownership', () => {
		const owner = makeUser(ctx.kit);
		const t = makeTrip(ctx.kit, owner.id, { destinationCountryCode: 'FR' });
		expect(() => autoMarkFromTrip(userId, t.id)).toThrow();
	});

	test('autoMarkFromTrip derives US states from destination and segment lat/lng', () => {
		const t = makeTrip(ctx.kit, userId, {
			destinationCountryCode: 'US',
			destinationCityLat: 38.5816,
			destinationCityLng: -121.4944,
			status: 'completed'
		});
		makeSegment(ctx.kit, t.id, {
			countryCode: 'US',
			cityLat: 30.2672,
			cityLng: -97.7431,
			startAt: '2020-01-01T00:00:00.000Z'
		});
		const added = autoMarkFromTrip(userId, t.id);
		expect(added.countries).toEqual(['US']);
		expect(added.states.sort()).toEqual(['US-CA', 'US-TX']);
		expect(listVisited(userId).usStates.map((s) => s.code).sort()).toEqual(['US-CA', 'US-TX']);
	});

	test('autoMarkFromTrip skips US state when lat/lng are missing', () => {
		const t = makeTrip(ctx.kit, userId, {
			destinationCountryCode: 'US',
			status: 'completed'
		});
		makeSegment(ctx.kit, t.id, {
			countryCode: 'US',
			startAt: '2020-01-01T00:00:00.000Z'
		});
		const added = autoMarkFromTrip(userId, t.id);
		expect(added.countries).toEqual(['US']);
		expect(added.states).toEqual([]);
	});

	function setTripAdmin1(tripId: number, admin1: string) {
		ctx.kit
			.updateTable(trips)
			.set({ destination_admin1_code: admin1 })
			.where(eq(trips.id, BigInt(tripId)))
			.executeSync();
	}

	function setSegmentAdmin1(segmentId: number, admin1: string, lat: number | null = null, lng: number | null = null) {
		ctx.kit
			.updateTable(segments)
			.set({ admin1_code: admin1, city_lat: lat, city_lng: lng })
			.where(eq(segments.id, BigInt(segmentId)))
			.executeSync();
	}

	test('autoMarkFromTrip marks a US trip from admin1 when maps are disabled', () => {
		const t = makeTrip(ctx.kit, userId, {
			destinationCountryCode: 'US',
			destinationCityLat: null,
			destinationCityLng: null,
			startDate: '2024-06-01',
			endDate: '2024-06-10',
			status: 'completed'
		});
		setTripAdmin1(t.id, 'HI');
		const added = autoMarkFromTrip(userId, t.id);
		expect(added.countries).toEqual(['US']);
		expect(added.states).toEqual(['US-HI']);
		const { countries, usStates } = listVisited(userId);
		expect(countries[0]).toMatchObject({
			code: 'US',
			visitedOn: '2024-06-01',
			firstVisitedOn: '2024-06-01',
			lastVisitedOn: '2024-06-10',
			source: 'trip'
		});
		expect(usStates[0]).toMatchObject({
			code: 'US-HI',
			visitedOn: '2024-06-01',
			firstVisitedOn: '2024-06-01',
			lastVisitedOn: '2024-06-10',
			source: 'trip'
		});
		expect(autoMarkFromTrip(userId, t.id)).toEqual({ countries: [], states: [] });
	});

	test.each(['ny', 'NY', 'US-NY'])(
		'autoMarkFromTrip marks US-NY from segment admin1 %s when lat/lng are missing',
		(admin1) => {
			const t = makeTrip(ctx.kit, userId, { status: 'completed' });
			const segment = makeSegment(ctx.kit, t.id, {
				countryCode: 'US',
				startAt: '2024-03-10T10:00:00Z',
				endAt: '2024-03-15T18:00:00Z'
			});
			setSegmentAdmin1(segment.id, admin1);
			const added = autoMarkFromTrip(userId, t.id);
			expect(added.countries).toEqual(['US']);
			expect(added.states).toEqual(['US-NY']);
			const { countries, usStates } = listVisited(userId);
			expect(countries[0]).toMatchObject({
				code: 'US',
				firstVisitedOn: '2024-03-10',
				lastVisitedOn: '2024-03-15',
				source: 'trip'
			});
			expect(usStates[0]).toMatchObject({
				code: 'US-NY',
				firstVisitedOn: '2024-03-10',
				lastVisitedOn: '2024-03-15',
				source: 'trip'
			});
		}
	);

	test('autoMarkFromTrip prefers admin1 over coordinates and records the full date span', () => {
		const t = makeTrip(ctx.kit, userId, {
			destinationCountryCode: 'US',
			destinationCityLat: 38.5816,
			destinationCityLng: -121.4944,
			startDate: '2024-06-01',
			endDate: '2024-06-10',
			status: 'completed'
		});
		setTripAdmin1(t.id, 'HI');
		const segment = makeSegment(ctx.kit, t.id, {
			countryCode: 'US',
			cityLat: 30.2672,
			cityLng: -97.7431,
			startAt: '2024-03-10T10:00:00Z',
			endAt: '2024-07-01T00:00:00Z'
		});
		setSegmentAdmin1(segment.id, 'ny', 30.2672, -97.7431);
		const added = autoMarkFromTrip(userId, t.id);
		expect(added.states.sort()).toEqual(['US-HI', 'US-NY']);
		const { countries, usStates } = listVisited(userId);
		expect(countries[0]).toMatchObject({ firstVisitedOn: '2024-03-10', lastVisitedOn: '2024-07-01' });
		expect(usStates.find((s) => s.code === 'US-HI')).toMatchObject({
			firstVisitedOn: '2024-06-01',
			lastVisitedOn: '2024-06-10'
		});
		expect(usStates.find((s) => s.code === 'US-NY')).toMatchObject({
			firstVisitedOn: '2024-03-10',
			lastVisitedOn: '2024-07-01'
		});
	});

	test('autoMarkFromTrip falls back to lat/lng when admin1 is not a US state', () => {
		const t = makeTrip(ctx.kit, userId, {
			destinationCountryCode: 'US',
			destinationCityLat: 38.5816,
			destinationCityLng: -121.4944,
			status: 'completed'
		});
		setTripAdmin1(t.id, 'ON');
		const segment = makeSegment(ctx.kit, t.id, {
			countryCode: 'US',
			cityLat: 30.2672,
			cityLng: -97.7431,
			startAt: '2020-01-01T00:00:00.000Z'
		});
		setSegmentAdmin1(segment.id, 'ZZ', 30.2672, -97.7431);
		const added = autoMarkFromTrip(userId, t.id);
		expect(added.countries).toEqual(['US']);
		expect(added.states.sort()).toEqual(['US-CA', 'US-TX']);
	});

	test('autoMarkFromTrip does not overwrite existing manual visit dates', () => {
		markCountryVisited(userId, 'US', { visitedOn: '2010-01-01' });
		markStateVisited(userId, 'HI', { visitedOn: '2010-02-02' });
		const t = makeTrip(ctx.kit, userId, {
			destinationCountryCode: 'US',
			destinationCityLat: null,
			destinationCityLng: null,
			startDate: '2024-06-01',
			endDate: '2024-06-10',
			status: 'completed'
		});
		setTripAdmin1(t.id, 'HI');
		expect(autoMarkFromTrip(userId, t.id)).toEqual({ countries: [], states: [] });
		const { countries, usStates } = listVisited(userId);
		expect(countries[0]).toMatchObject({
			code: 'US',
			visitedOn: '2010-01-01',
			firstVisitedOn: '2010-01-01',
			lastVisitedOn: '2010-01-01',
			source: 'manual'
		});
		expect(usStates[0]).toMatchObject({
			code: 'US-HI',
			visitedOn: '2010-02-02',
			firstVisitedOn: '2010-02-02',
			lastVisitedOn: '2010-02-02',
			source: 'manual'
		});
	});

	test('autoMarkFromAllTrips aggregates across owned trips', () => {
		const t1 = makeTrip(ctx.kit, userId, { destinationCountryCode: 'FR', status: 'completed' });
		makeTrip(ctx.kit, userId, { destinationCountryCode: 'PT', status: 'completed' });
		makeSegment(ctx.kit, t1.id, { countryCode: 'DE', startAt: '2020-01-01T00:00:00.000Z' });
		const added = autoMarkFromAllTrips(userId);
		expect(added.countries.sort()).toEqual(['DE', 'FR', 'PT']);
		expect(added.states).toEqual([]);
	});

	test('source check rejects invalid values', () => {
		expect(() =>
			ctx.kit.insertInto(visitedCountries).values({
				user_id: BigInt(userId),
				country_code: 'JP',
				visited_on: null,
				source: 'invalid'
			}).executeSync()
		).toThrow();
		expect(() =>
			ctx.kit.insertInto(visitedCountries).values({
				user_id: BigInt(userId),
				country_code: 'JP',
				visited_on: null,
				source: 'import'
			}).executeSync()
		).toThrow();
	});

	test('ai source is accepted for countries and states', () => {
		markCountryVisited(userId, 'fr', { source: 'ai' });
		markStateVisited(userId, 'us-tx', { source: 'ai' });
		const { countries, usStates } = listVisited(userId);
		expect(countries[0].source).toBe('ai');
		expect(usStates[0].source).toBe('ai');
		expect(usStates[0].code).toBe('US-TX');
	});

	test('countryVisitSummaries returns first/max dates and trip counts', () => {
		markCountryVisited(userId, 'JP', { visitedOn: '2019-04-10' });
		markCountryVisited(userId, 'FR');
		const t1 = makeTrip(ctx.kit, userId, {
			destinationCountryCode: 'JP',
			startDate: '2023-05-01',
			endDate: '2023-05-10',
			status: 'completed'
		});

		makeSegment(ctx.kit, t1.id, { countryCode: 'JP', startAt: '2023-05-02T00:00:00.000Z' });
		makeTrip(ctx.kit, userId, {
			destinationCountryCode: 'FR',
			startDate: '2024-01-01',
			endDate: '2024-01-05',
			status: 'completed'
		});
		const summaries = countryVisitSummaries(userId);
		const jp = summaries.find((s) => s.code === 'JP');
		const fr = summaries.find((s) => s.code === 'FR');
		expect(jp).toEqual({ code: 'JP', firstAt: '2019-04-10', lastAt: '2023-05-10', tripCount: 1 });
		expect(fr).toEqual({ code: 'FR', firstAt: '2024-01-01', lastAt: '2024-01-05', tripCount: 1 });
	});
});
