import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { eq } from '@visorcraft/mongreldb-kit';
import type { KitDatabase } from '@visorcraft/mongreldb-kit';

const context = vi.hoisted(() => ({ kit: null as never }));
vi.mock('../db', async () => {
	const { freshDb } = await import('../../../../tests/helpers');
	Object.assign(context, freshDb());
	return context;
});

// Spy on listViewableTrips (wrapping the real implementation) so the semantic
// path can be proven not to call it.
vi.mock('../sharing', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../sharing')>();
	return {
		...actual,
		listViewableTrips: vi.fn(actual.listViewableTrips)
	};
});

import { places, searchDocuments, segments, trips } from '../db/mongrelSchema';
import { makeUser, makeTrip, makeSegment } from '../../../../tests/helpers';
import { createPlace, deletePlace } from '../places';
import * as segmentsRepo from '../repositories/segmentsRepo';
import * as tripsRepo from '../repositories/tripsRepo';
import { listViewableTrips } from '../sharing';
import {
	disableEmbeddings,
	enableEmbeddings,
	embeddingsReady,
	getEmbeddingsConfig,
	indexPlace,
	indexTrip,
	reindexAll,
	removeTripSearchDocuments,
	semanticSearch,
	setEmbeddingsConfig,
	DEFAULT_EMBEDDINGS_CONFIG
} from './index';
import { hashEmbed, setTestEmbedFn } from './model';
import { globalSearch } from './search';

const db = () => (context as { kit: KitDatabase }).kit;

beforeEach(() => {
	setTestEmbedFn(async (text) => hashEmbed(text));
	setEmbeddingsConfig({ ...DEFAULT_EMBEDDINGS_CONFIG });
	vi.mocked(listViewableTrips).mockClear();
	for (const row of db().selectFrom(searchDocuments).executeSync()) {
		db().deleteFrom(searchDocuments).where(eq(searchDocuments.id, row.id)).executeSync();
	}
});

afterEach(() => {
	setTestEmbedFn(null);
	setEmbeddingsConfig({ ...DEFAULT_EMBEDDINGS_CONFIG });
});

test('embeddings default to disabled', () => {
	expect(getEmbeddingsConfig().enabled).toBe(false);
	expect(embeddingsReady()).toBe(false);
});

test('enableEmbeddings indexes trips and powers semantic search', async () => {
	const user = makeUser(db(), { email: 'emb-a@x.c' });
	const trip = makeTrip(db(), user.id, {
		name: 'Kyoto Cherry Blossom Week',
		destinationCityName: 'Kyoto'
	});
	makeSegment(db(), trip.id, {
		title: 'Train to Gion',
		type: 'train',
		location: 'Gion'
	});

	const cfg = await enableEmbeddings();
	expect(cfg.status).toBe('ready');
	expect(embeddingsReady()).toBe(true);

	const hits = await semanticSearch(user.id, 'japan spring flowers temple district', 10);
	expect(hits.length).toBeGreaterThan(0);
	const types = new Set(hits.map((h) => h.entityType));
	expect(types.has('trip') || types.has('segment')).toBe(true);

	const global = await globalSearch(user.id, 'cherry blossom japan');
	expect(global.semantic).toBe(true);
	expect(global.trips.some((t) => t.id === trip.id)).toBe(true);
});

test('disableEmbeddings turns off semantic ranking', async () => {
	const user = makeUser(db(), { email: 'emb-b@x.c' });
	makeTrip(db(), user.id, { name: 'Paris Weekend' });
	await enableEmbeddings();
	expect(embeddingsReady()).toBe(true);
	await disableEmbeddings();
	expect(embeddingsReady()).toBe(false);
	const global = await globalSearch(user.id, 'Paris');
	expect(global.semantic).toBe(false);
	expect(global.trips.some((t) => t.name.includes('Paris'))).toBe(true);
});


test('disable during enable leaves semantic search disabled', async () => {
	const enabling = enableEmbeddings();
	await disableEmbeddings();
	await expect(enabling).resolves.toMatchObject({ enabled: false, status: 'disabled' });
	expect(embeddingsReady()).toBe(false);
});

test('indexTrip removes orphaned segment docs after a segment is deleted', async () => {
	const user = makeUser(db(), { email: 'emb-orphan@x.c' });
	const trip = makeTrip(db(), user.id, { name: 'Orphan Cleanup Trip' });
	const s1 = makeSegment(db(), trip.id, { title: 'Doomed Train' });
	const s2 = makeSegment(db(), trip.id, { title: 'Surviving Train' });

	await enableEmbeddings();

	const segDocs = () =>
		db()
			.selectFrom(searchDocuments)
			.where(eq(searchDocuments.entity_type, 'segment'))
			.executeSync()
			.filter((r) => r.href === `/trips/${trip.id}`);

	expect(segDocs().map((r) => Number(r.entity_id))).toEqual(
		[s1.id, s2.id].sort((a, b) => a - b)
	);

	// Delete the segment row directly so its search document is orphaned.
	db().deleteFrom(segments).where(eq(segments.id, BigInt(s1.id))).executeSync();

	await indexTrip(trip.id);

	const remaining = segDocs().map((r) => Number(r.entity_id));
	expect(remaining).toContain(s2.id);
	expect(remaining).not.toContain(s1.id);

	const tripDocs = db()
		.selectFrom(searchDocuments)
		.where(eq(searchDocuments.entity_type, 'trip'))
		.executeSync()
		.filter((r) => r.href === `/trips/${trip.id}`);
	expect(tripDocs.map((r) => Number(r.entity_id))).toContain(trip.id);
});

test('removeTripSearchDocuments removes trip and its segment docs only', async () => {
	const user = makeUser(db(), { email: 'emb-rm@x.c' });
	const tripA = makeTrip(db(), user.id, { name: 'Removal A' });
	makeSegment(db(), tripA.id, { title: 'A1' });
	makeSegment(db(), tripA.id, { title: 'A2' });
	const tripB = makeTrip(db(), user.id, { name: 'Removal B' });
	const segB1 = makeSegment(db(), tripB.id, { title: 'B1' });

	await enableEmbeddings();

	removeTripSearchDocuments(tripA.id);

	const docs = db().selectFrom(searchDocuments).executeSync();
	const aDocs = docs.filter((r) => r.href === `/trips/${tripA.id}`);
	expect(aDocs).toHaveLength(0);

	const bDocs = docs.filter((r) => r.href === `/trips/${tripB.id}`);
	expect(bDocs.some((r) => r.entity_type === 'trip' && Number(r.entity_id) === tripB.id)).toBe(true);
	expect(
		bDocs.some((r) => r.entity_type === 'segment' && Number(r.entity_id) === segB1.id)
	).toBe(true);
});

test('semanticSearch returns tripId on trip and segment hits, not on place hits', async () => {
	const user = makeUser(db(), { email: 'emb-hits@x.c' });
	const trip = makeTrip(db(), user.id, {
		name: 'Kyoto Cherry Blossom Week',
		destinationCityName: 'Kyoto'
	});
	const seg = makeSegment(db(), trip.id, {
		title: 'Train to Gion',
		type: 'train',
		location: 'Gion'
	});
	const place = createPlace(user.id, {
		name: 'Gion Temple Garden',
		description: 'temple district garden'
	});

	await enableEmbeddings();
	await indexPlace(place.id);

	const hits = await semanticSearch(user.id, 'kyoto train temple', 20);

	const tripHits = hits.filter((h) => h.entityType === 'trip' && h.entityId === trip.id);
	expect(tripHits.length).toBeGreaterThan(0);
	expect(tripHits[0].tripId).toBe(trip.id);

	const segHits = hits.filter((h) => h.entityType === 'segment' && h.entityId === seg.id);
	expect(segHits.length).toBeGreaterThan(0);
	expect(segHits[0].tripId).toBe(trip.id);

	const placeHits = hits.filter((h) => h.entityType === 'place' && h.entityId === place.id);
	expect(placeHits.length).toBeGreaterThan(0);
	expect(placeHits[0].tripId).toBeUndefined();

	await deletePlace(place.id, user.id);
});

test('globalSearch hydrates active owned & shared trips in ANN order without listViewableTrips', async () => {
	const viewer = makeUser(db(), { email: 'emb-gs-viewer@x.c' });
	const sharedOwner = makeUser(db(), { email: 'emb-gs-owner@x.c' });

	const ownedTrip = makeTrip(db(), viewer.id, {
		name: 'Alpha Kyoto Trip',
		destinationCityName: 'Kyoto'
	});
	makeSegment(db(), ownedTrip.id, { title: 'Alpha Kyoto Segment', location: 'Kyoto' });
	const archivedTrip = makeTrip(db(), viewer.id, {
		name: 'Alpha Kyoto Archive',
		destinationCityName: 'Kyoto',
		archived: true
	});
	const sharedTrip = makeTrip(db(), sharedOwner.id, {
		name: 'Alpha Kyoto Shared',
		destinationCityName: 'Kyoto',
		notes: 'private owner notes'
	});
	tripsRepo.createShare({ tripId: sharedTrip.id, sharedWithUserId: viewer.id, permission: 'read' });

	await enableEmbeddings();

	const result = await globalSearch(viewer.id, 'alpha kyoto');
	expect(result.semantic).toBe(true);
	expect(vi.mocked(listViewableTrips)).not.toHaveBeenCalled();

	const ids = result.trips.map((t) => t.id);
	expect(ids).toContain(ownedTrip.id);
	expect(ids).toContain(sharedTrip.id);
	expect(ids).not.toContain(archivedTrip.id);

	const owned = result.trips.find((t) => t.id === ownedTrip.id);
	const shared = result.trips.find((t) => t.id === sharedTrip.id);
	expect(owned?.isShared).toBe(false);
	expect(shared?.isShared).toBe(true);
	expect('notes' in shared!).toBe(false);

	// ANN order: first-seen trip order in the hits, minus the archived trip.
	const hitTripIds: number[] = [];
	for (const h of result.hits) {
		let tripId: number | undefined = h.tripId;
		if (tripId === undefined) {
			const m = h.href.match(/\/trips\/(\d+)/);
			tripId = m ? Number(m[1]) : undefined;
		}
		if (tripId !== undefined && !hitTripIds.includes(tripId)) hitTripIds.push(tripId);
	}
	const expected = hitTripIds.filter((id) => id !== archivedTrip.id);
	expect(ids).toEqual(expected);
});

test('semanticSearch redacts private trip notes and segment confirmation numbers for view-only shared users', async () => {
	const owner = makeUser(db(), { email: 'emb-redact-owner@x.c' });
	const viewer = makeUser(db(), { email: 'emb-redact-viewer@x.c' });

	const trip = makeTrip(db(), owner.id, {
		name: 'Lisbon Shared',
		destinationCityName: 'Lisbon',
		notes: 'SECRET-TRIP-NOTE-777'
	});
	const seg = makeSegment(db(), trip.id, {
		title: 'TAP Flight',
		location: 'LIS',
		confirmationNumber: 'CONF-SECRET-999'
	});

	tripsRepo.createShare({
		tripId: trip.id,
		sharedWithUserId: viewer.id,
		permission: 'read',
		showDetails: false
	});

	await enableEmbeddings();

	const viewerHits = await semanticSearch(viewer.id, 'lisbon tap flight', 20);
	expect(viewerHits.some((h) => h.entityType === 'trip' && h.entityId === trip.id)).toBe(true);
	expect(viewerHits.some((h) => h.entityType === 'segment' && h.entityId === seg.id)).toBe(true);
	for (const hit of viewerHits) {
		expect(JSON.stringify(hit)).not.toContain('SECRET-TRIP-NOTE-777');
		expect(JSON.stringify(hit)).not.toContain('CONF-SECRET-999');
	}

	const ownerHits = await semanticSearch(owner.id, 'lisbon tap flight', 20);
	expect(ownerHits.some((h) => h.entityType === 'trip' && h.entityId === trip.id)).toBe(true);
	expect(ownerHits.some((h) => h.entityType === 'segment' && h.entityId === seg.id)).toBe(true);
	const ownerBody = JSON.stringify(ownerHits);
	expect(ownerBody).toContain('SECRET-TRIP-NOTE-777');
	expect(ownerBody).toContain('CONF-SECRET-999');
});

function corpusCounts() {
	return {
		trips: db().selectFrom(trips).executeSync().length,
		segments: db().selectFrom(segments).executeSync().length,
		places: db().selectFrom(places).executeSync().length
	};
}

/** Every live trip, segment, and place has one search row, and nothing else does. */
function expectExactCorpus(counts: { trips: number; segments: number; places: number }) {
	const docs = db().selectFrom(searchDocuments).executeSync();
	const keys = docs.map((r) => `${r.entity_type}:${Number(r.entity_id)}`);
	expect(new Set(keys).size).toBe(keys.length);
	expect(docs.filter((r) => r.entity_type === 'trip')).toHaveLength(counts.trips);
	expect(docs.filter((r) => r.entity_type === 'segment')).toHaveLength(counts.segments);
	expect(docs.filter((r) => r.entity_type === 'place')).toHaveLength(counts.places);
	const tripIds = new Set(db().selectFrom(trips).executeSync().map((r) => Number(r.id)));
	const segIds = new Set(db().selectFrom(segments).executeSync().map((r) => Number(r.id)));
	const placeIds = new Set(db().selectFrom(places).executeSync().map((r) => Number(r.id)));
	for (const row of docs) {
		const id = Number(row.entity_id);
		if (row.entity_type === 'trip') expect(tripIds.has(id)).toBe(true);
		else if (row.entity_type === 'segment') expect(segIds.has(id)).toBe(true);
		else expect(placeIds.has(id)).toBe(true);
	}
}

test('restricted shared viewers cannot probe private notes or confirmation numbers', async () => {
	const owner = makeUser(db(), { email: 'emb-oracle-owner@x.c' });
	const viewer = makeUser(db(), { email: 'emb-oracle-viewer@x.c' });
	const detailed = makeUser(db(), { email: 'emb-oracle-detailed@x.c' });

	const trip = makeTrip(db(), owner.id, {
		name: 'Lisbon Trip',
		destinationCityName: 'Lisbon',
		notes: 'SECRET-TRIP-NOTE-777',
		tags: JSON.stringify(['seafood'])
	});
	const seg = makeSegment(db(), trip.id, {
		title: 'TAP Flight',
		type: 'flight',
		location: 'LIS',
		confirmationNumber: 'CONF-SECRET-999'
	});

	tripsRepo.createShare({
		tripId: trip.id,
		sharedWithUserId: viewer.id,
		permission: 'read',
		showDetails: false
	});
	tripsRepo.createShare({
		tripId: trip.id,
		sharedWithUserId: detailed.id,
		permission: 'read',
		showDetails: true
	});

	await enableEmbeddings();

	// Compound probes share a public token ('lisbon' / 'trip') but must still miss.
	// 'l' is a prefix of Lisbon, not a whole public token. 'A-123' is the same shape.
	// Punctuation-only words split to [], and [].every() is true — they must still miss.
	const probes = [
		'SECRET-TRIP-NOTE-777',
		'CONF-SECRET-999',
		'SECRET-LISBON-777',
		'A-123',
		'l',
		'---',
		'! SECRET-TRIP-NOTE-777',
		'! CONF-SECRET-999'
	];
	for (const q of probes) {
		const hits = await semanticSearch(viewer.id, q, 20);
		expect(hits.some((h) => h.entityId === trip.id && h.entityType === 'trip')).toBe(false);
		expect(hits.some((h) => h.entityId === seg.id && h.entityType === 'segment')).toBe(false);
	}
	for (const q of ['SECRET-TRIP-NOTE-777', 'CONF-SECRET-999', 'SECRET-LISBON-777']) {
		const global = await globalSearch(viewer.id, q);
		expect(global.trips.some((t) => t.id === trip.id)).toBe(false);
		expect(global.hits.some((h) => h.entityId === trip.id || h.entityId === seg.id)).toBe(false);
	}

	const tagged = await semanticSearch(viewer.id, 'seafood', 20);
	const taggedTrip = tagged.find((h) => h.entityType === 'trip' && h.entityId === trip.id);
	expect(taggedTrip).toBeTruthy();
	expect(taggedTrip?.title).toBe('Lisbon Trip');
	expect(taggedTrip?.body).toContain('seafood');
	expect(JSON.stringify(taggedTrip)).not.toContain('SECRET-TRIP-NOTE-777');
	expect(JSON.stringify(taggedTrip)).not.toContain('CONF-SECRET-999');

	for (const who of [owner, detailed]) {
		const noteHits = await semanticSearch(who.id, 'SECRET-TRIP-NOTE-777', 20);
		expect(noteHits.some((h) => h.entityType === 'trip' && h.entityId === trip.id)).toBe(true);
		expect(noteHits.some((h) => h.entityType === 'segment' && h.entityId === seg.id)).toBe(true);
		expect(JSON.stringify(noteHits)).toContain('SECRET-TRIP-NOTE-777');

		const confHits = await semanticSearch(who.id, 'CONF-SECRET-999', 20);
		expect(confHits.some((h) => h.entityType === 'trip' && h.entityId === trip.id)).toBe(true);
		expect(confHits.some((h) => h.entityType === 'segment' && h.entityId === seg.id)).toBe(true);
		expect(JSON.stringify(confHits)).toContain('CONF-SECRET-999');
	}
});

test('concurrent reindexAll calls coalesce into one pass', async () => {
	const user = makeUser(db(), { email: 'emb-reindex-lock@x.c' });
	const trip = makeTrip(db(), user.id, { name: 'Reindex Lock Trip' });
	makeSegment(db(), trip.id, { title: 'Reindex Lock Segment' });
	await enableEmbeddings();

	const expected = corpusCounts();
	let embeds = 0;
	let entered = false;
	let release: () => void = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	setTestEmbedFn(async (text) => {
		embeds++;
		if (!entered) {
			entered = true;
			await gate;
		}
		return hashEmbed(text);
	});

	const first = reindexAll();
	expect(entered).toBe(true);
	const second = reindexAll();
	release();
	const [a, b] = await Promise.all([first, second]);

	expect(a).toEqual(expected);
	expect(b).toEqual(expected);
	expect(a).toBe(b);
	expect(embeds).toBe(expected.trips + expected.segments + expected.places);
	expectExactCorpus(expected);
});

test('concurrent enableEmbeddings calls for the same model coalesce', async () => {
	const user = makeUser(db(), { email: 'emb-enable-lock@x.c' });
	makeTrip(db(), user.id, { name: 'Enable Lock Trip' });

	let embeds = 0;
	setTestEmbedFn(async (text) => {
		embeds++;
		await new Promise((resolve) => setTimeout(resolve, 5));
		return hashEmbed(text);
	});

	const [a, b] = await Promise.all([enableEmbeddings(), enableEmbeddings()]);
	expect(a.status).toBe('ready');
	expect(b.status).toBe('ready');
	expect(a).toBe(b);
	expect(embeddingsReady()).toBe(true);

	const expected = corpusCounts();
	expect(embeds).toBe(expected.trips + expected.segments + expected.places);
	expectExactCorpus(expected);
});

test('a failed reindexAll clears the lock so the next reindex succeeds', async () => {
	const user = makeUser(db(), { email: 'emb-reindex-retry@x.c' });
	makeTrip(db(), user.id, { name: 'Reindex Retry Trip' });
	await enableEmbeddings();

	setTestEmbedFn(async () => {
		throw new Error('reindex boom');
	});
	await expect(reindexAll()).rejects.toThrow('reindex boom');

	setTestEmbedFn(async (text) => hashEmbed(text));
	const again = await reindexAll();
	const expected = corpusCounts();
	expect(again).toEqual(expected);
	expectExactCorpus(expected);
});

test('indexTrip removes this trip orphan segment docs without loading other segments', async () => {
	const user = makeUser(db(), { email: 'emb-nplus1@x.c' });
	const tripA = makeTrip(db(), user.id, { name: 'Scoped Cleanup A' });
	const tripB = makeTrip(db(), user.id, { name: 'Scoped Cleanup B' });
	const keepA = makeSegment(db(), tripA.id, { title: 'Keep A' });
	const orphan = makeSegment(db(), tripA.id, { title: 'Orphan A' });
	const keepB1 = makeSegment(db(), tripB.id, { title: 'Keep B1' });
	const keepB2 = makeSegment(db(), tripB.id, { title: 'Keep B2' });

	await enableEmbeddings();
	db().deleteFrom(segments).where(eq(segments.id, BigInt(orphan.id))).executeSync();

	const segIds = (tripId: number) =>
		db()
			.selectFrom(searchDocuments)
			.where(eq(searchDocuments.entity_type, 'segment'))
			.executeSync()
			.filter((r) => r.href === `/trips/${tripId}`)
			.map((r) => Number(r.entity_id))
			.sort((a, b) => a - b);

	expect(segIds(tripA.id)).toEqual([keepA.id, orphan.id].sort((a, b) => a - b));
	expect(segIds(tripB.id)).toEqual([keepB1.id, keepB2.id].sort((a, b) => a - b));

	const spy = vi.spyOn(segmentsRepo, 'getSegmentById');
	try {
		await indexTrip(tripA.id);
		expect(spy).not.toHaveBeenCalled();
	} finally {
		spy.mockRestore();
	}

	expect(segIds(tripA.id)).toEqual([keepA.id]);
	expect(segIds(tripB.id)).toEqual([keepB1.id, keepB2.id].sort((a, b) => a - b));
});

test('globalSearch falls back to lexical search when semanticSearch throws', async () => {
	const user = makeUser(db(), { email: 'emb-lex-fallback@x.c' });
	const trip = makeTrip(db(), user.id, { name: 'Lexical Fallback Paris' });
	await enableEmbeddings();
	setTestEmbedFn(async () => {
		throw new Error('ONNX runtime unavailable');
	});
	const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
	try {
		const result = await globalSearch(user.id, 'Paris');
		expect(result.semantic).toBe(false);
		expect(result.hits).toEqual([]);
		expect(result.q).toBe('Paris');
		expect(result.trips.some((t) => t.id === trip.id)).toBe(true);
		expect(logged).toHaveBeenCalledWith(
			'[embeddings] semanticSearch failed; falling back to lexical search',
			expect.any(Error)
		);
	} finally {
		logged.mockRestore();
	}
});
