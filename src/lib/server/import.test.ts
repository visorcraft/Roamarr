import { test, expect, vi, beforeEach } from 'vitest';
import { eq } from '@visorcraft/mongreldb-kit';

const ctx = vi.hoisted(() => ({ kit: null as never }));
vi.mock('./db', async () => {
	const { freshDb } = await import('../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

import { parseJson, parseCsv, importTrips } from './import';
import { exportTripsCsv, exportTripsJson } from './export';
import { users, trips, segments, reminders, auditLogs, tripMailHolds } from './db/mongrelSchema';
import * as usersRepo from './repositories/usersRepo';
import * as tripsRepo from './repositories/tripsRepo';
import * as segmentsRepo from './repositories/segmentsRepo';
import { listMailHoldsForTrip } from './repositories/tripMiscRepo';

beforeEach(() => {
	const kit = (ctx as { kit: import('@visorcraft/mongreldb-kit').KitDatabase }).kit;
	kit.deleteFrom(reminders).executeSync();
	kit.deleteFrom(segments).executeSync();
	kit.deleteFrom(tripMailHolds).executeSync();
	kit.deleteFrom(trips).executeSync();
	kit.deleteFrom(auditLogs).executeSync();
	kit.deleteFrom(users).executeSync();
});

function makeUser(email = 'u@x.c') {
	return usersRepo.createUser({
		email,
		password_hash: 'x',
		display_name: 'U',
		calendar_token: null,
		calendar_token_expires_at: null
	});
}

function makeTrip(ownerId: number, name: string) {
	return tripsRepo.createTrip(ownerId, { name, startDate: '2026-08-01', endDate: '2026-08-10' });
}

function makeSegment(tripId: number, type: string, title: string, startAt: string) {
	return segmentsRepo.createSegment({
		trip_id: BigInt(tripId),
		type: type as any,
		title,
		start_at: startAt,
		start_tz: 'UTC'
	});
}

test('parseJson accepts a trips array', () => {
	const input = JSON.stringify({
		trips: [
			{
				name: 'Tokyo',
				startDate: '2026-08-01',
				segments: [{ type: 'flight', title: 'Out', localStart: '2026-08-01T10:00', startTz: 'UTC' }]
			}
		]
	});
	const parsed = parseJson(input);
	expect(parsed.trips).toHaveLength(1);
	expect(parsed.trips[0]!.name).toBe('Tokyo');
});

test('parseJson rejects malformed JSON', () => {
	expect(() => parseJson('not json')).toThrow();
	expect(() => parseJson('{"trips": "no"}')).toThrow('trips array');
});

test('parseCsv accepts a header and data rows', () => {
	const csv =
		'name,destinationCountryCode,destinationCityName,destinationCityLat,destinationCityLng,startDate,endDate,segmentType,segmentTitle,segmentLocalStart,segmentStartTz\nTokyo,JP,Tokyo,35.6762,139.6503,2026-08-01,2026-08-10,flight,Out,2026-08-01T10:00,UTC';
	const parsed = parseCsv(csv);
	expect(parsed.trips).toHaveLength(1);
	expect(parsed.trips[0]!.name).toBe('Tokyo');
	expect(parsed.trips[0]!.segments).toHaveLength(1);
	expect(parsed.trips[0]!.segments![0]!.type).toBe('flight');
});

test('parseCsv handles commas inside quoted values', () => {
	const csv = 'name,destinationCityName\n"Summer, Escape","Lisbon, Portugal"';
	const parsed = parseCsv(csv);
	expect(parsed.trips[0]!.name).toBe('Summer, Escape');
	expect(parsed.trips[0]!.destinationCityName).toBe('Lisbon, Portugal');
});

test('importTrips creates trips and segments', () => {
	const kit = (ctx as { kit: import('@visorcraft/mongreldb-kit').KitDatabase }).kit;
	const u = makeUser();
	const result = importTrips(Number(u.id), {
		trips: [
			{
				name: 'Tokyo',
				destinationCountryCode: 'JP',
				destinationCityName: 'Tokyo',
				destinationCityLat: 35.6762,
				destinationCityLng: 139.6503,
				startDate: '2026-08-01',
				endDate: '2026-08-10',
				segments: [
					{
						type: 'flight',
						title: 'Outbound',
						localStart: '2026-08-01T10:00',
						startTz: 'America/New_York',
						location: 'JFK'
					}
				]
			}
		]
	});
	expect(result.imported).toBe(1);
	expect(result.segmentCount).toBe(1);
	expect(result.errors).toHaveLength(0);
	const t = kit.selectFrom(trips).where(eq(trips.owner_id, BigInt(u.id))).executeSync()[0];
	expect(t).toBeDefined();
	expect(t!.name).toBe('Tokyo');
	const s = kit.selectFrom(segments).where(eq(segments.trip_id, t!.id)).executeSync()[0];
	expect(s).toBeDefined();
	expect(s!.type).toBe('flight');
	expect(kit.selectFrom(reminders).executeSync()).toHaveLength(1);
	expect(kit.selectFrom(auditLogs).executeSync()).toHaveLength(1);
});

test('importTrips accepts city name without lat/lng when maps are disabled', async () => {
	const kit = (ctx as { kit: import('@visorcraft/mongreldb-kit').KitDatabase }).kit;
	const { updateSettings } = await import('./settings');
	updateSettings({ mapsEnabled: false });
	const u = makeUser('import-free-city@x.c');
	const result = importTrips(Number(u.id), {
		trips: [
			{
				name: 'Paris free text',
				destinationCountryCode: 'FR',
				destinationCityName: 'Paris',
				startDate: '2026-08-01',
				endDate: '2026-08-10'
			}
		]
	});
	expect(result.errors).toHaveLength(0);
	expect(result.imported).toBe(1);
	const t = kit.selectFrom(trips).where(eq(trips.owner_id, BigInt(u.id))).executeSync()[0]!;
	expect(t.destination_city_name).toBe('Paris');
	expect(t.destination_city_lat).toBeNull();
	expect(t.destination_city_lng).toBeNull();
});

test('importTrips auto-resolves city coordinates from GeoNames when maps are enabled', async () => {
	const kit = (ctx as { kit: import('@visorcraft/mongreldb-kit').KitDatabase }).kit;
	const { updateSettings } = await import('./settings');
	const { importCitiesBatch } = await import('./repositories/travelDataRepo');
	const { geonamesCities } = await import('./db/mongrelSchema');
	updateSettings({ mapsEnabled: true });
	kit.deleteFrom(geonamesCities).executeSync();
	importCitiesBatch([
		{
			geonameId: 1609350,
			name: 'Bangkok',
			asciiName: 'Bangkok',
			countryCode: 'TH',
			lat: 13.75,
			lng: 100.5,
			population: 5000000,
			timezone: 'Asia/Bangkok'
		}
	]);
	const u = makeUser('import-resolve-city@x.c');
	const result = importTrips(Number(u.id), {
		trips: [
			{
				name: 'Bangkok import',
				destinationCountryCode: 'TH',
				destinationCityName: 'bangkok',
				startDate: '2026-08-14',
				endDate: '2026-09-07'
			}
		]
	});
	expect(result.errors).toHaveLength(0);
	expect(result.imported).toBe(1);
	const t = kit.selectFrom(trips).where(eq(trips.owner_id, BigInt(u.id))).executeSync()[0]!;
	expect(t.destination_city_name).toBe('Bangkok');
	expect(t.destination_city_lat).toBe(13.75);
	expect(t.destination_city_lng).toBe(100.5);
});

test('importTrips mints public token for public visibility', () => {
	const kit = (ctx as { kit: import('@visorcraft/mongreldb-kit').KitDatabase }).kit;
	const u = makeUser();
	importTrips(Number(u.id), {
		trips: [{ name: 'Public Trip', defaultVisibility: 'public' }]
	});
	const t = kit.selectFrom(trips).where(eq(trips.owner_id, BigInt(u.id))).executeSync()[0];
	expect(t!.public_token).toBeTruthy();
});

test('importTrips collects validation errors without creating invalid trips', () => {
	const kit = (ctx as { kit: import('@visorcraft/mongreldb-kit').KitDatabase }).kit;
	const u = makeUser();
	const result = importTrips(Number(u.id), {
		trips: [
			{ name: '', startDate: 'bad', endDate: '2026-01-01' },
			{ name: 'Good', startDate: '2026-08-01', endDate: '2026-08-10' }
		]
	});
	expect(result.imported).toBe(1);
	expect(result.errors.length).toBeGreaterThan(0);
	expect(kit.selectFrom(trips).where(eq(trips.owner_id, BigInt(u.id))).executeSync()).toHaveLength(1);
});

test('importTrips skips invalid segments but keeps the trip', () => {
	const kit = (ctx as { kit: import('@visorcraft/mongreldb-kit').KitDatabase }).kit;
	const u = makeUser();
	const result = importTrips(Number(u.id), {
		trips: [
			{
				name: 'Mixed',
				segments: [
					{ type: 'flight', title: 'Good', localStart: '2099-01-01T10:00', startTz: 'UTC' },
					{ type: 'bad' as any, title: 'Bad', localStart: 'not-a-date', startTz: 'UTC' }
				]
			}
		]
	});
	expect(result.imported).toBe(1);
	expect(result.segmentCount).toBe(1);
	expect(result.errors.length).toBeGreaterThan(0);
	const t = kit.selectFrom(trips).where(eq(trips.owner_id, BigInt(u.id))).executeSync()[0];
	expect(kit.selectFrom(segments).where(eq(segments.trip_id, t!.id)).executeSync()).toHaveLength(1);
});

test('importTrips dryRun validates and previews without writing', () => {
	const kit = (ctx as { kit: import('@visorcraft/mongreldb-kit').KitDatabase }).kit;
	const u = makeUser('dry@x.c');
	const beforeTrips = kit.selectFrom(trips).where(eq(trips.owner_id, BigInt(u.id))).executeSync().length;
	const result = importTrips(
		Number(u.id),
		{
			trips: [
				{
					name: 'Dry',
					startDate: '2026-07-01',
					segments: [{ type: 'flight', title: 'F', localStart: '2026-07-01T10:00', startTz: 'UTC' }]
				}
			]
		},
		true
	);
	expect(result.imported).toBe(1);
	expect(result.segmentCount).toBe(1);
	expect(result.preview).toHaveLength(1);
	expect(result.preview![0].name).toBe('Dry');
	expect(kit.selectFrom(trips).where(eq(trips.owner_id, BigInt(u.id))).executeSync().length).toBe(beforeTrips);
	expect(kit.selectFrom(segments).executeSync().length).toBe(0);
});

test('parseCsv groups multi-segment rows into one trip', () => {
	const csv = [
		'name,destinationCountryCode,destinationCityName,destinationCityLat,destinationCityLng,startDate,endDate,segmentType,segmentTitle,segmentLocalStart,segmentStartTz',
		'Tokyo,JP,Tokyo,35.6762,139.6503,2026-08-01,2026-08-10,flight,Out,2026-08-01T10:00,UTC',
		'Tokyo,JP,Tokyo,35.6762,139.6503,2026-08-01,2026-08-10,hotel,Stay,2026-08-05T16:00,UTC'
	].join('\n');
	const parsed = parseCsv(csv);
	expect(parsed.trips).toHaveLength(1);
	expect(parsed.trips[0].segments).toHaveLength(2);
	expect(parsed.trips[0].segments![0].type).toBe('flight');
	expect(parsed.trips[0].segments![1].type).toBe('hotel');
});

test('parseCsv keeps quoted line breaks inside a field', () => {
	const csv = [
		'name,notes,segmentType,segmentTitle',
		'"Multi',
		'line","Line one',
		'Line two",flight,Out'
	].join('\n');
	const parsed = parseCsv(csv);
	expect(parsed.trips).toHaveLength(1);
	expect(parsed.trips[0]!.name).toBe('Multi\nline');
	expect(parsed.trips[0]!.notes).toBe('Line one\nLine two');
	expect(parsed.trips[0]!.segments).toHaveLength(1);
	expect(parsed.trips[0]!.segments![0]!.type).toBe('flight');
	expect(parsed.trips[0]!.segments![0]!.title).toBe('Out');
});

test('parseCsv accepts CRLF records and preserves CRLF inside quotes', () => {
	const csv = 'name,notes,startDate\r\n"Trip","a\r\nb",2026-08-01\r\n';
	const parsed = parseCsv(csv);
	expect(parsed.trips).toHaveLength(1);
	expect(parsed.trips[0]!.notes).toBe('a\r\nb');
	expect(parsed.trips[0]!.startDate).toBe('2026-08-01');
});

test('parseCsv keeps doubled quotes and a lone carriage return intact', () => {
	const csv = 'name,notes\n"Say ""hi""","a\rb"';
	const parsed = parseCsv(csv);
	expect(parsed.trips).toHaveLength(1);
	expect(parsed.trips[0]!.name).toBe('Say "hi"');
	expect(parsed.trips[0]!.notes).toBe('a\rb');
});

test('csv round-trip preserves multi-segment trips', () => {
	const kit = (ctx as { kit: import('@visorcraft/mongreldb-kit').KitDatabase }).kit;
	const u = makeUser('round@x.c');
	const t = makeTrip(Number(u.id), 'RT');
	makeSegment(t.id, 'flight', 'Out', '2026-08-01T10:00:00Z');
	makeSegment(t.id, 'hotel', 'Stay', '2026-08-05T16:00:00Z');

	const csv = exportTripsCsv(Number(u.id));
	const result = importTrips(Number(u.id), parseCsv(csv));
	expect(result.imported).toBe(1);
	expect(result.segmentCount).toBe(2);
	expect(kit.selectFrom(trips).where(eq(trips.owner_id, BigInt(u.id))).executeSync()).toHaveLength(2);
});

test('csv round-trip preserves multi-line notes and segment fields', () => {
	const kit = (ctx as { kit: import('@visorcraft/mongreldb-kit').KitDatabase }).kit;
	const owner = makeUser('round-owner@x.c');
	const other = makeUser('round-other@x.c');
	const trip = tripsRepo.createTrip(Number(owner.id), {
		name: 'Notes',
		startDate: '2026-08-01',
		endDate: '2026-08-10',
		notes: 'Line one\nLine two'
	});
	segmentsRepo.createSegment({
		trip_id: BigInt(trip.id),
		type: 'flight',
		title: 'Out',
		start_at: '2026-08-01T10:00:00Z',
		start_tz: 'UTC',
		location: 'Gate\n4B'
	});

	const csv = exportTripsCsv(Number(owner.id));
	const result = importTrips(Number(other.id), parseCsv(csv));
	expect(result.imported).toBe(1);
	expect(result.segmentCount).toBe(1);
	expect(result.errors).toEqual([]);
	const importedTrips = kit.selectFrom(trips).where(eq(trips.owner_id, BigInt(other.id))).executeSync();
	expect(importedTrips).toHaveLength(1);
	expect(importedTrips[0]!.notes).toBe('Line one\nLine two');
	const importedSegments = kit
		.selectFrom(segments)
		.where(eq(segments.trip_id, importedTrips[0]!.id))
		.executeSync();
	expect(importedSegments).toHaveLength(1);
	expect(importedSegments[0]!.location).toBe('Gate\n4B');
});

test('importTrips keeps the trip when one mail hold is invalid', () => {
	const u = makeUser('holds@x.c');
	const result = importTrips(Number(u.id), {
		trips: [
			{
				name: 'Away',
				startDate: '2026-08-01',
				endDate: '2026-08-20',
				mailHolds: [
					{
						carrier: 'USPS',
						startDate: '2026-08-01',
						endDate: '2026-08-10',
						confirmationNumber: 'HOLDSECRET',
						addressLabel: 'HOMEADDR',
						status: 'active'
					},
					{ startDate: '2026-08-12', endDate: '2026-08-01' }
				]
			}
		]
	});
	expect(result.imported).toBe(1);
	expect(result.errors.some((error) => error.field === 'mailHold.1' && /endDate/.test(error.message))).toBe(true);
	const trip = tripsRepo.listTripsForUser(Number(u.id)).find((trip) => trip.name === 'Away');
	expect(trip).toBeTruthy();
	const holds = listMailHoldsForTrip(trip!.id);
	expect(holds).toHaveLength(1);
	expect(holds[0]).toMatchObject({
		carrier: 'USPS',
		confirmationNumber: 'HOLDSECRET',
		addressLabel: 'HOMEADDR',
		status: 'active'
	});
});

test('importTrips reports non-object trip entries and keeps importing', () => {
	const u = makeUser('nonobj-trip@x.c');
	const result = importTrips(Number(u.id), {
		trips: [
			{ name: 'A', startDate: '2026-08-01' },
			null,
			'oops',
			{ name: 'B', startDate: '2026-08-01' }
		] as any
	});
	expect(result.imported).toBe(2);
	expect(result.segmentCount).toBe(0);
	expect(result.errors).toEqual([
		{ row: 2, field: 'trip', message: 'Trip must be an object' },
		{ row: 3, field: 'trip', message: 'Trip must be an object' }
	]);
	const stored = tripsRepo.listTripsForUser(Number(u.id));
	expect(stored.map((t) => t.name).sort()).toEqual(['A', 'B']);
});

test('importTrips reports non-object segment entries and keeps valid segments', () => {
	const u = makeUser('nonobj-seg@x.c');
	const result = importTrips(Number(u.id), {
		trips: [
			{
				name: 'Mixed',
				segments: [
					{ type: 'flight', title: 'Out', localStart: '2026-08-01T10:00', startTz: 'UTC' },
					null,
					'flight'
				] as any
			}
		]
	});
	expect(result.imported).toBe(1);
	expect(result.segmentCount).toBe(1);
	expect(result.errors).toEqual([
		{ row: 1, field: 'segment.1', message: 'Segment must be an object' },
		{ row: 1, field: 'segment.2', message: 'Segment must be an object' }
	]);
	const trip = tripsRepo.listTripsForUser(Number(u.id))[0];
	const segs = segmentsRepo.listSegmentsForTrip(trip!.id);
	expect(segs).toHaveLength(1);
	expect(segs[0]!.title).toBe('Out');
});

test('importTrips reports a non-object mail hold without an internal message', () => {
	const u = makeUser('nonobj-hold@x.c');
	const result = importTrips(Number(u.id), {
		trips: [
			{
				name: 'Away',
				startDate: '2026-08-01',
				mailHolds: [null] as any
			}
		]
	});
	expect(result.imported).toBe(1);
	expect(result.errors).toEqual([{ row: 1, field: 'mailHold.0', message: 'Invalid mail hold' }]);
	expect(result.errors[0]!.message).not.toMatch(/Cannot read properties/);
	const trip = tripsRepo.listTripsForUser(Number(u.id))[0];
	expect(listMailHoldsForTrip(trip!.id)).toEqual([]);
});

test('importTrips dry run reports non-object entries without writing', () => {
	const u = makeUser('nonobj-dry@x.c');
	const result = importTrips(Number(u.id), { trips: [null] as any }, true);
	expect(result.imported).toBe(0);
	expect(result.preview).toEqual([]);
	expect(result.errors).toEqual([{ row: 1, field: 'trip', message: 'Trip must be an object' }]);
	expect(tripsRepo.listTripsForUser(Number(u.id))).toHaveLength(0);
});

test('importTrips stores normalized trip dates from JSON', () => {
	const u = makeUser('norm-dates@x.c');
	const result = importTrips(Number(u.id), {
		trips: [
			{ name: 'Padded', startDate: ' 2026-08-01 ', endDate: '2026-08-10' },
			{ name: 'Empty', startDate: '' }
		]
	});
	expect(result.imported).toBe(2);
	expect(result.errors).toEqual([]);
	const stored = tripsRepo.listTripsForUser(Number(u.id));
	const padded = stored.find((t) => t.name === 'Padded');
	const empty = stored.find((t) => t.name === 'Empty');
	expect(padded?.startDate).toBe('2026-08-01');
	expect(padded?.endDate).toBe('2026-08-10');
	expect(empty?.startDate).toBeNull();
	const dry = importTrips(
		Number(u.id),
		{ trips: [{ name: 'Padded', startDate: ' 2026-08-01 ', endDate: '2026-08-10' }] },
		true
	);
	expect(dry.preview![0]!.startDate).toBe('2026-08-01');
});

test('importTrips reports non-array segments and mailHolds as single field errors', () => {
	const u = makeUser('nonarr-fields@x.c');
	const result = importTrips(Number(u.id), {
		trips: [
			{
				name: 'Bad containers',
				startDate: '2026-08-01',
				segments: 'oops',
				mailHolds: 'oops'
			} as any
		]
	});
	expect(result.imported).toBe(1);
	expect(result.segmentCount).toBe(0);
	expect(result.errors).toEqual([
		{ row: 1, field: 'segments', message: 'Segments must be an array' },
		{ row: 1, field: 'mailHolds', message: 'Mail holds must be an array' }
	]);
});

test('importTrips rolls back a partial trip on segment creation failure and continues importing remaining trips', () => {
	const kit = (ctx as { kit: import('@visorcraft/mongreldb-kit').KitDatabase }).kit;
	const u = makeUser('rollback@x.c');
	const circular: Record<string, unknown> = {};
	circular.self = circular;
	const result = importTrips(Number(u.id), {
		trips: [
			{
				name: 'Broken Trip',
				startDate: '2026-08-01',
				endDate: '2026-08-10',
				segments: [
					{ type: 'flight', title: 'Bad', localStart: '2026-08-02T10:00', startTz: 'UTC', details: circular }
				]
			},
			{
				name: 'Good Trip',
				startDate: '2026-09-01',
				endDate: '2026-09-10',
				segments: [{ type: 'flight', title: 'Out', localStart: '2026-09-02T10:00', startTz: 'UTC' }]
			}
		]
	});
	expect(result.imported).toBe(1);
	expect(result.segmentCount).toBe(1);
	expect(result.errors.some((e) => e.row === 1 && e.field === 'segments')).toBe(true);
	const stored = kit.selectFrom(trips).where(eq(trips.owner_id, BigInt(u.id))).executeSync();
	expect(stored).toHaveLength(1);
	expect(stored[0]!.name).toBe('Good Trip');
});

test('json round-trip preserves tags and rejects tags that are not string arrays', () => {
	const owner = makeUser('tags-json-owner@x.c');
	const other = makeUser('tags-json-other@x.c');
	const tags = ['work', 'a,b', 'say "hi"', '  keep spaces inside  '];
	tripsRepo.createTrip(Number(owner.id), {
		name: 'Tagged',
		startDate: '2026-08-01',
		endDate: '2026-08-10',
		tags: JSON.stringify(tags)
	});
	const parsed = parseJson(exportTripsJson(Number(owner.id)));
	const dry = importTrips(Number(other.id), parsed, true);
	expect(dry.errors).toEqual([]);
	expect(dry.preview).toHaveLength(1);
	expect(dry.preview![0]!.tags).toEqual(['work', 'a,b', 'say "hi"', 'keep spaces inside']);
	expect(tripsRepo.listTripsForUser(Number(other.id))).toHaveLength(0);

	const result = importTrips(Number(other.id), parsed);
	expect(result.imported).toBe(1);
	expect(result.errors).toEqual([]);
	const stored = tripsRepo.listTripsForUser(Number(other.id));
	expect(stored).toHaveLength(1);
	expect(JSON.parse(stored[0]!.tags)).toEqual(['work', 'a,b', 'say "hi"', 'keep spaces inside']);

	const invalid = importTrips(Number(other.id), {
		trips: [
			{ name: 'Not array', tags: 'work, family' },
			{ name: 'Not strings', tags: ['ok', 2] },
			{ name: 'Too long', tags: ['x'.repeat(101)] },
			{ name: 'Too many', tags: Array.from({ length: 51 }, (_, i) => `t${i}`) }
		] as any
	});
	expect(invalid.imported).toBe(0);
	expect(invalid.errors).toEqual([
		{ row: 1, field: 'tags', message: 'tags must be an array of strings' },
		{ row: 2, field: 'tags', message: 'tags must be an array of strings' },
		{ row: 3, field: 'tags', message: 'each tag must be at most 100 characters' },
		{ row: 4, field: 'tags', message: 'at most 50 tags are allowed' }
	]);
	expect(tripsRepo.listTripsForUser(Number(other.id))).toHaveLength(1);
});

test('csv round-trip preserves rich tags and still accepts legacy tag cells', () => {
	const owner = makeUser('tags-csv-owner@x.c');
	const other = makeUser('tags-csv-other@x.c');
	const tags = ['work', 'a,b', '=1+1', '@cmd', 'say "hi"'];
	const trip = tripsRepo.createTrip(Number(owner.id), {
		name: 'Tagged',
		startDate: '2026-08-01',
		endDate: '2026-08-10',
		tags: JSON.stringify(tags)
	});
	makeSegment(trip.id, 'flight', 'Out', '2026-08-01T10:00:00Z');
	makeSegment(trip.id, 'hotel', 'Stay', '2026-08-02T10:00:00Z');
	const exported = parseCsv(exportTripsCsv(Number(owner.id)));
	expect(exported.trips).toHaveLength(1);
	expect(exported.trips[0]!.tags).toEqual(tags);
	expect(exported.trips[0]!.segments).toHaveLength(2);
	const result = importTrips(Number(other.id), exported);
	expect(result.imported).toBe(1);
	expect(result.errors).toEqual([]);
	expect(JSON.parse(tripsRepo.listTripsForUser(Number(other.id))[0]!.tags)).toEqual(tags);

	const legacy = parseCsv(
		[
			'name,startDate,tags,segmentType,segmentTitle,segmentLocalStart,segmentStartTz',
			'Family,2026-09-01,"work, family",,',
			'Guarded,2026-09-02,\'@cmd,,',
			'Later,2026-09-03,,flight,Out,2026-09-03T10:00,UTC',
			'Later,2026-09-03,"[""late"",""a,b""]",hotel,Stay,2026-09-04T10:00,UTC'
		].join('\n')
	);
	expect(legacy.trips.map((t) => t.tags)).toEqual([['work', 'family'], ['@cmd'], ['late', 'a,b']]);
	const legacyResult = importTrips(Number(other.id), legacy);
	expect(legacyResult.errors).toEqual([]);
	expect(legacyResult.imported).toBe(3);
	const stored = tripsRepo.listTripsForUser(Number(other.id));
	expect(JSON.parse(stored.find((t) => t.name === 'Family')!.tags)).toEqual(['work', 'family']);
	expect(JSON.parse(stored.find((t) => t.name === 'Guarded')!.tags)).toEqual(['@cmd']);
	expect(JSON.parse(stored.find((t) => t.name === 'Later')!.tags)).toEqual(['late', 'a,b']);
	expect(stored.find((t) => t.name === 'Later')).toBeTruthy();
});

test('parseCsv strips a leading UTF-8 BOM from quoted and unquoted headers', () => {
	const unquoted = parseCsv('\uFEFFname,startDate\nBombed,2026-08-01');
	expect(unquoted.trips).toHaveLength(1);
	expect(unquoted.trips[0]!.name).toBe('Bombed');
	expect(unquoted.trips[0]!.startDate).toBe('2026-08-01');

	const quoted = parseCsv('\uFEFF"name","startDate"\n"Quoted",2026-08-02');
	expect(quoted.trips).toHaveLength(1);
	expect(quoted.trips[0]!.name).toBe('Quoted');
	expect(quoted.trips[0]!.startDate).toBe('2026-08-02');
});

test('parseCsv rejects malformed quotes and still requires a data row', () => {
	expect(() => parseCsv('name\n"unterminated')).toThrow('Malformed CSV: unterminated quoted field');
	expect(() => parseCsv('name\nfoo"bar')).toThrow('Malformed CSV: unexpected quote in unquoted field');
	expect(() => parseCsv('name\n"foo"bar')).toThrow('Malformed CSV: unexpected character after closing quote');
	expect(() => parseCsv('name\n')).toThrow('CSV must have a header and at least one data row');
	expect(() => parseCsv('name')).toThrow('CSV must have a header and at least one data row');
});

test('dry-run reports the same mail-hold errors as a real import and writes nothing', () => {
	const payloads = [
		{
			name: 'Range',
			mailHolds: [{ carrier: 'USPS', startDate: '2026-08-12', endDate: '2026-08-01', status: 'requested' }]
		},
		{
			name: 'Status',
			mailHolds: [{ carrier: 'USPS', startDate: '2026-08-01', endDate: '2026-08-10', status: 'nope' }]
		},
		{
			name: 'Shape',
			mailHolds: [null, 'nope', { carrier: 'USPS', startDate: '2026-08-01', endDate: '2026-08-02' }]
		},
		{
			name: 'Container',
			mailHolds: 'oops'
		}
	];
	for (const [index, trip] of payloads.entries()) {
		const user = makeUser(`holds-dry-${index}@x.c`);
		const input = { trips: [{ ...trip, startDate: '2026-08-01' }] as any };
		const dry = importTrips(Number(user.id), input, true);
		const real = importTrips(Number(user.id), input, false);
		expect(dry.errors, trip.name).toEqual(real.errors);
		expect(dry.errors.length, trip.name).toBeGreaterThan(0);
		expect(tripsRepo.listTripsForUser(Number(user.id)), trip.name).toHaveLength(1);
		expect(listMailHoldsForTrip(tripsRepo.listTripsForUser(Number(user.id))[0]!.id), trip.name).toEqual(
			trip.name === 'Shape' ? expect.any(Array) : []
		);
	}

	const user = makeUser('holds-dry-valid@x.c');
	const before = tripsRepo.listTripsForUser(Number(user.id)).length;
	const dry = importTrips(
		Number(user.id),
		{
			trips: [
				{
					name: 'Valid hold',
					startDate: '2026-08-01',
					mailHolds: [
						{
							carrier: 'USPS',
							startDate: '2026-08-01',
							endDate: '2026-08-10',
							confirmationNumber: 'HOLDSECRET',
							status: 'active'
						}
					]
				}
			]
		},
		true
	);
	expect(dry.errors).toEqual([]);
	expect(dry.imported).toBe(1);
	expect(tripsRepo.listTripsForUser(Number(user.id))).toHaveLength(before);

	const rangeUser = makeUser('holds-dry-range@x.c');
	const range = importTrips(
		Number(rangeUser.id),
		{
			trips: [
				{
					name: 'Range',
					startDate: '2026-08-01',
					mailHolds: [{ startDate: '2026-08-12', endDate: '2026-08-01' }]
				}
			]
		},
		true
	);
	expect(range.errors).toEqual([
		{ row: 1, field: 'mailHold.0', message: 'endDate must be on or after startDate' }
	]);
	expect(tripsRepo.listTripsForUser(Number(rangeUser.id))).toHaveLength(0);

	const statusUser = makeUser('holds-dry-status@x.c');
	const status = importTrips(
		Number(statusUser.id),
		{
			trips: [
				{
					name: 'Status',
					startDate: '2026-08-01',
					mailHolds: [{ carrier: 'USPS', startDate: '2026-08-01', endDate: '2026-08-10', status: 'nope' }]
				}
			]
		},
		true
	);
	expect(status.errors[0]).toMatchObject({ row: 1, field: 'mailHold.0' });
	expect(status.errors[0]!.message).toContain('status must be one of');
	expect(tripsRepo.listTripsForUser(Number(statusUser.id))).toHaveLength(0);

	const shapeUser = makeUser('holds-dry-shape@x.c');
	const shape = importTrips(
		Number(shapeUser.id),
		{ trips: [{ name: 'Shape', startDate: '2026-08-01', mailHolds: [null, { startDate: '2026-08-01' }] }] as any },
		true
	);
	expect(shape.errors[0]).toEqual({ row: 1, field: 'mailHold.0', message: 'Invalid mail hold' });
	expect(shape.errors[1]!.field).toBe('mailHold.1');
	expect(tripsRepo.listTripsForUser(Number(shapeUser.id))).toHaveLength(0);

	const containerUser = makeUser('holds-dry-container@x.c');
	const container = importTrips(
		Number(containerUser.id),
		{ trips: [{ name: 'Container', startDate: '2026-08-01', mailHolds: 'oops' }] as any },
		true
	);
	expect(container.errors).toEqual([{ row: 1, field: 'mailHolds', message: 'Mail holds must be an array' }]);
	expect(tripsRepo.listTripsForUser(Number(containerUser.id))).toHaveLength(0);
});

test('validateSegment rejects non-object details and end instants before localStart', () => {
	const user = makeUser('segment-shape@x.c');
	const rejected = importTrips(Number(user.id), {
		trips: [
			{
				name: 'Bad details',
				startDate: '2026-08-01',
				segments: [
					{ type: 'flight', title: 'Array', localStart: '2026-08-01T10:00', startTz: 'UTC', details: ['x'] },
					{ type: 'flight', title: 'String', localStart: '2026-08-01T11:00', startTz: 'UTC', details: 'x' },
					{ type: 'flight', title: 'Number', localStart: '2026-08-01T12:00', startTz: 'UTC', details: 4 }
				]
			},
			{
				name: 'Early end',
				startDate: '2026-08-01',
				segments: [
					{
						type: 'flight',
						title: 'Too soon',
						localStart: '2026-08-01T10:00',
						startTz: 'America/New_York',
						endAt: '2026-08-01T13:00:00Z'
					}
				]
			}
		] as any
	});
	expect(rejected.imported).toBe(2);
	expect(rejected.segmentCount).toBe(0);
	expect(rejected.errors).toEqual([
		{ row: 1, field: 'segment.0.details', message: 'details must be an object' },
		{ row: 1, field: 'segment.1.details', message: 'details must be an object' },
		{ row: 1, field: 'segment.2.details', message: 'details must be an object' },
		{ row: 2, field: 'segment.0.endAt', message: 'endAt must be on or after localStart' }
	]);

	const accepted = importTrips(Number(user.id), {
		trips: [
			{
				name: 'On time',
				startDate: '2026-08-01',
				segments: [
					{
						type: 'flight',
						title: 'Zoned',
						localStart: '2026-08-01T10:00',
						startTz: 'America/New_York',
						endAt: '2026-08-01T15:00:00Z'
					},
					{
						type: 'flight',
						title: 'Same instant',
						localStart: '2026-08-01T10:00',
						startTz: 'America/New_York',
						endAt: '2026-08-01T14:00:00Z'
					},
					{
						type: 'hotel',
						title: 'Wall clock',
						localStart: '2026-08-01T10:00',
						startTz: 'America/New_York',
						endAt: '2026-08-01T15:00',
						details: { room: '4' }
					}
				]
			}
		]
	});
	expect(accepted.errors).toEqual([]);
	expect(accepted.imported).toBe(1);
	expect(accepted.segmentCount).toBe(3);
	const trip = tripsRepo.listTripsForUser(Number(user.id)).find((item) => item.name === 'On time');
	const segs = segmentsRepo.listSegmentsForTrip(trip!.id);
	const byTitle = (title: string) => segs.find((segment) => segment.title === title);
	expect(byTitle('Zoned')!.endAt).toBe('2026-08-01T15:00:00.000Z');
	expect(byTitle('Same instant')!.endAt).toBe('2026-08-01T14:00:00.000Z');
	expect(byTitle('Wall clock')!.endAt).toBe('2026-08-01T19:00:00.000Z');
	expect(byTitle('Wall clock')!.detailsJson).toBe('{"room":"4"}');
});
