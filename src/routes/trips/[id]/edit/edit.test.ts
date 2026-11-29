import { test, expect, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ctx = vi.hoisted(() => ({ kit: null as never }));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});
import { kit } from '$lib/server/db';

import { makeUser, makeShare, makeGroup, makeGroupMember, makeExpense } from '../../../../../tests/helpers';


import { _deleteTrip, actions, load } from './+page.server';
import { createTrip, loadTripFor } from '../../shared';
import { mergeTrips } from '$lib/server/tripMerge';
import { attachmentPath } from '$lib/server/attachments/attachmentStorage';
import * as tripsRepo from '$lib/server/repositories/tripsRepo';
import { addSegment } from '$lib/server/segments';
import { updateSettings } from '$lib/server/settings';
import {
	users,
	trips,
	segments,
	tripShares,
	reminders,
	fareWatches,
	fareProviders,
	auditLogs,
	attachments,
	galleryImages,
	tripDocuments,
	tripExpenseAttachments
} from '$lib/server/db/mongrelSchema';
import { eq } from '@visorcraft/mongreldb-kit';
import { beforeEach } from 'vitest';
import { makeLocals, makeFormData } from '../../../../../tests/eventHelpers';

beforeEach(() => {
	kit.deleteFrom(auditLogs).executeSync();
	kit.deleteFrom(fareWatches).executeSync();
	kit.deleteFrom(fareProviders).executeSync();
	kit.deleteFrom(reminders).executeSync();
	kit.deleteFrom(tripShares).executeSync();
	kit.deleteFrom(segments).executeSync();
	kit.deleteFrom(trips).executeSync();
	kit.deleteFrom(users).executeSync();
});

function makeEvent(form: FormData, params: Record<string, string>, userId: number) {
	return {
		request: new Request('http://localhost/trips/1/edit', { method: 'POST', body: form }),
		params,
		locals: makeLocals({ id: userId }),
		cookies: { set: vi.fn() },
		url: new URL(`http://localhost/trips/${params.id}/edit`)
	} as any;
}

test('owner can delete a trip and its segments, shares, watches, and reminders', async () => {
	const a = makeUser(kit, { email: 'del-owner@x.c', passwordHash: 'x', displayName: 'A' });
	const b = makeUser(kit, { email: 'del-shared@x.c', passwordHash: 'x', displayName: 'B' });
	const t = createTrip(a.id, { name: 'Trip', defaultVisibility: 'public' });

	addSegment(a.id, t.id, {
		type: 'flight',
		title: 'UA1',
		localStart: '2026-07-01T15:00:00',
		startTz: 'America/New_York'
	});
	expect(kit.selectFrom(reminders).executeSync()).toHaveLength(1);

	makeShare(kit, { tripId: t.id, sharedWithUserId: b.id });
	const provider = kit
		.insertInto(fareProviders)
		.values({ user_id: BigInt(a.id), provider_key: 'stub' })
		.executeSync();
	kit
		.insertInto(fareWatches)
		.values({ trip_id: BigInt(t.id), provider_id: provider.id })
		.executeSync();

	await _deleteTrip(a.id, t.id);

	expect(kit.selectFrom(trips).where(eq(trips.id, BigInt(t.id))).executeSync()[0]).toBeUndefined();
	expect(kit.selectFrom(segments).where(eq(segments.trip_id, BigInt(t.id))).executeSync()).toHaveLength(0);
	expect(kit.selectFrom(tripShares).where(eq(tripShares.trip_id, BigInt(t.id))).executeSync()).toHaveLength(0);
	expect(kit.selectFrom(fareWatches).where(eq(fareWatches.trip_id, BigInt(t.id))).executeSync()).toHaveLength(0);
	expect(kit.selectFrom(reminders).executeSync()).toHaveLength(0);

	const logs = kit.selectFrom(auditLogs).where(eq(auditLogs.user_id, BigInt(a.id))).executeSync();
	expect(logs).toHaveLength(1);
	expect(logs[0].action).toBe('trip_delete');
	expect(logs[0].entity_type).toBe('trip');
	expect(Number(logs[0].entity_id)).toBe(t.id);
});

test('non-owner cannot delete a trip', async () => {
	const a = makeUser(kit, { email: 'del-owner2@x.c', passwordHash: 'x', displayName: 'A' });
	const b = makeUser(kit, { email: 'del-intruder@x.c', passwordHash: 'x', displayName: 'B' });
	const t = createTrip(a.id, { name: 'Trip' });

	await expect(_deleteTrip(b.id, t.id)).rejects.toThrow();
	expect(kit.selectFrom(trips).where(eq(trips.id, BigInt(t.id))).executeSync()[0]).toBeDefined();
	expect(kit.selectFrom(auditLogs).executeSync()).toHaveLength(0);
});

test('edit action updates a trip with valid data', async () => {
	const a = makeUser(kit, { email: 'edit-a@x.c', passwordHash: 'x', displayName: 'A' });
	const t = createTrip(a.id, { name: 'Old' });
	const form = makeFormData({
		name: 'Updated',
		startDate: '2026-08-01',
		endDate: '2026-08-10',
		notes: 'new notes'
	});
	const event = makeEvent(form, { id: String(t.id) }, a.id);
	await expect(actions.save(event)).rejects.toMatchObject({
		status: 303,
		location: `/trips/${t.id}`
	});
	expect(event.cookies.set).toHaveBeenCalledWith('flash', 'Trip updated.', expect.any(Object));
	const updated = kit.selectFrom(trips).where(eq(trips.id, BigInt(t.id))).executeSync()[0]!;
	expect(updated.name).toBe('Updated');
	expect(updated.destination).toBeNull();
	expect(updated.destination_country_code).toBeNull();
	expect(updated.destination_city_name).toBeNull();
});

test('edit action accepts a free-text city when maps are disabled', async () => {
	updateSettings({ mapsEnabled: false });
	const a = makeUser(kit, { email: 'edit-city@x.c', passwordHash: 'x', displayName: 'A' });
	const t = createTrip(a.id, {
		name: 'Old',
		destinationCountryCode: 'IS',
		destinationCityName: 'Reykjavik',
		destinationCityLat: 64.1466,
		destinationCityLng: -21.9426
	});
	const form = makeFormData({
		name: 'Updated',
		destinationCountryCode: 'FR',
		destinationCityName: 'Paris'
	});

	await expect(actions.save(makeEvent(form, { id: String(t.id) }, a.id))).rejects.toMatchObject({
		status: 303,
		location: `/trips/${t.id}`
	});
	const updated = kit.selectFrom(trips).where(eq(trips.id, BigInt(t.id))).executeSync()[0]!;
	expect(updated.destination_country_code).toBe('FR');
	expect(updated.destination_city_name).toBe('Paris');
	expect(updated.destination_city_lat).toBeNull();
	expect(updated.destination_city_lng).toBeNull();
});

test('edit action auto-resolves city coordinates from GeoNames when maps are enabled', async () => {
	updateSettings({ mapsEnabled: true });
	const { geonamesCities } = await import('$lib/server/db/mongrelSchema');
	const { importCitiesBatch } = await import('$lib/server/repositories/travelDataRepo');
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

	const a = makeUser(kit, { email: 'edit-city-resolve@x.c', passwordHash: 'x', displayName: 'A' });
	const t = createTrip(a.id, {
		name: 'Bangkok trip',
		destinationCountryCode: 'TH',
		destinationCityName: 'Bangkok',
		notes: 'old notes'
	});
	// Typed exact name, no lat/lng — should resolve and persist notes
	const form = makeFormData({
		name: 'Bangkok, Thailand, August 2026',
		destinationCountryCode: 'TH',
		destinationCityName: 'bangkok',
		notes: 'Fun!',
		status: 'booked',
		baseCurrency: 'USD'
	});

	await expect(actions.save(makeEvent(form, { id: String(t.id) }, a.id))).rejects.toMatchObject({
		status: 303,
		location: `/trips/${t.id}`
	});
	const updated = kit.selectFrom(trips).where(eq(trips.id, BigInt(t.id))).executeSync()[0]!;
	expect(updated.destination_city_name).toBe('Bangkok');
	expect(updated.destination_city_lat).toBe(13.75);
	expect(updated.destination_city_lng).toBe(100.5);
	expect(updated.notes).toBe('Fun!');
});

test('edit action allows shared editors but not read-only viewers', async () => {
	const owner = makeUser(kit, { email: 'edit-owner3@x.c', passwordHash: 'x', displayName: 'A' });
	const editor = makeUser(kit, { email: 'edit-editor@x.c', passwordHash: 'x', displayName: 'E' });
	const reader = makeUser(kit, { email: 'edit-reader@x.c', passwordHash: 'x', displayName: 'R' });
	const t = createTrip(owner.id, { name: 'Trip' });
	makeShare(kit, { tripId: t.id, sharedWithUserId: editor.id, permission: 'edit' });
	makeShare(kit, { tripId: t.id, sharedWithUserId: reader.id, permission: 'read' });

	const form = makeFormData({
		name: 'Editor Updated',
		startDate: '2026-08-01',
		endDate: '2026-08-10',
		notes: 'editor notes'
	});
	await expect(actions.save(makeEvent(form, { id: String(t.id) }, editor.id))).rejects.toMatchObject({
		status: 303,
		location: `/trips/${t.id}`
	});
	const updated = kit.selectFrom(trips).where(eq(trips.id, BigInt(t.id))).executeSync()[0]!;
	expect(updated.name).toBe('Editor Updated');

	await expect(actions.save(makeEvent(form, { id: String(t.id) }, reader.id))).rejects.toMatchObject({
		status: 404
	});
});

test('edit action updates trip status', async () => {
	const a = makeUser(kit, { email: 'edit-status@x.c', passwordHash: 'x', displayName: 'A' });
	const t = createTrip(a.id, { name: 'Trip' });

	const form = makeFormData({
		name: 'Trip',
		status: 'active'
	});
	await expect(actions.save(makeEvent(form, { id: String(t.id) }, a.id))).rejects.toMatchObject({
		status: 303,
		location: `/trips/${t.id}`
	});
	const updated = kit.selectFrom(trips).where(eq(trips.id, BigInt(t.id))).executeSync()[0]!;
	expect(updated.status).toBe('active');

	const logs = kit.selectFrom(auditLogs).where(eq(auditLogs.user_id, BigInt(a.id))).executeSync();
	expect(logs).toHaveLength(1);
	expect(logs[0].action).toBe('trip_update');
	expect(logs[0].entity_type).toBe('trip');
	expect(Number(logs[0].entity_id)).toBe(t.id);
});

test('edit action rejects invalid status values', async () => {
	const a = makeUser(kit, { email: 'edit-status-bad@x.c', passwordHash: 'x', displayName: 'A' });
	const t = createTrip(a.id, { name: 'Trip' });

	const form = makeFormData({
		name: 'Trip',
		status: 'foo'
	});
	const result = (await actions.save(makeEvent(form, { id: String(t.id) }, a.id))) as {
		status: number;
		data: { errors: Record<string, string> };
	};
	expect(result.status).toBe(400);
	expect(result.data.errors.status).toBe('status must be one of: planning, booked, active, completed');
	expect(kit.selectFrom(auditLogs).executeSync()).toHaveLength(0);
});

test('edit action rejects invalid data and enforces ownership', async () => {
	const a = makeUser(kit, { email: 'edit-b@x.c', passwordHash: 'x', displayName: 'A' });
	const b = makeUser(kit, { email: 'edit-c@x.c', passwordHash: 'x', displayName: 'B' });
	const t = createTrip(a.id, { name: 'Trip' });

	const form = makeFormData({
		name: '',
		startDate: '2026-08-10',
		endDate: '2026-08-01'
	});
	const result = (await actions.save(makeEvent(form, { id: String(t.id) }, a.id))) as {
		status: number;
		data: { errors: Record<string, string> };
	};
	expect(result.status).toBe(400);
	expect(result.data.errors.name).toBe('name is required');
	expect(result.data.errors.startDate).toBe('startDate must be on or before endDate');

	await expect(actions.save(makeEvent(form, { id: String(t.id) }, b.id))).rejects.toMatchObject({
		status: 404
	});
});

import { render } from 'svelte/server';
import EditTripPage from './+page.svelte';

test('edit trip form highlights invalid fields and shows per-field errors', () => {
	const trip = {
		id: 1,
		name: 'Trip',
		destinationCountryCode: '',
		destinationCityName: '',
		destinationCityLat: null,
		destinationCityLng: null,
		startDate: '',
		endDate: '',
		notes: null,
		tags: '[]',
		status: 'booked' as const,
		baseCurrency: 'USD',
		defaultVisibility: 'private' as const
		};
	const { body } = render(EditTripPage, {
		props: { data: { trip, owner: true }, form: { errors: { name: 'name is required' } } }
	});
	expect(body).toContain('input-error');
	expect(body).toContain('name is required');
	expect(body).toContain('destinationCountryCode');
	expect(body).toContain('destinationCityName');
});

const SECRET = {
	notes: 'PRIVATE NOTES',
	publicToken: 'pub-secret',
	publicTokenExpiresAt: '2027-06-01T00:00:00.000Z',
	calendarToken: 'cal-secret',
	calendarTokenExpiresAt: '2027-07-01T00:00:00.000Z'
};

function secretTrip(ownerId: number) {
	return tripsRepo.createTrip(ownerId, {
		name: 'Secret trip',
		...SECRET,
		destinationCountryCode: 'US',
		destinationAdmin1Code: 'TX',
		destinationCityName: 'Dallas',
		destinationCityLat: 32.78,
		destinationCityLng: -96.8,
		startDate: '2026-08-01',
		endDate: '2026-08-10',
		tags: '["work","summer"]',
		baseCurrency: 'EUR'
	});
}

function loadEvent(userId: number, tripId: number) {
	return { locals: makeLocals({ id: userId }), params: { id: String(tripId) } } as any;
}

function tripRow(id: number) {
	return kit.selectFrom(trips).where(eq(trips.id, BigInt(id))).executeSync()[0]!;
}

async function savedPatch(userId: number, tripId: number, fields: Record<string, string>) {
	const spy = vi.spyOn(tripsRepo, 'updateTrip');
	try {
		await expect(actions.save(makeEvent(makeFormData(fields), { id: String(tripId) }, userId))).rejects.toMatchObject({
			status: 303,
			location: `/trips/${tripId}`
		});
		return spy.mock.calls.at(-1)?.[1] ?? {};
	} finally {
		spy.mockRestore();
	}
}

test('load gives the owner tokens, notes, and canEditNotes', () => {
	const owner = makeUser(kit, { email: 'redact-owner@x.c', passwordHash: 'x', displayName: 'A' });
	const t = secretTrip(owner.id);
	const result = load(loadEvent(owner.id, t.id)) as {
		owner: boolean;
		canEditNotes: boolean;
		displayStatus: string;
		trip: Record<string, unknown>;
	};
	expect(result.owner).toBe(true);
	expect(result.canEditNotes).toBe(true);
	expect(['planning', 'booked', 'active', 'completed']).toContain(result.displayStatus);
	expect(result.trip.publicToken).toBe(SECRET.publicToken);
	expect(result.trip.publicTokenExpiresAt).toBe(t.publicTokenExpiresAt);
	expect(result.trip.calendarToken).toBe(SECRET.calendarToken);
	expect(result.trip.calendarTokenExpiresAt).toBe(t.calendarTokenExpiresAt);
	expect(result.trip.notes).toBe(SECRET.notes);

	const view = loadTripFor(owner.id, t.id);
	expect(view.owner).toBe(true);
	if (!view.editor) throw new Error('unreachable');
	expect(view.trip.publicTokenExpiresAt).toBe(t.publicTokenExpiresAt);
	expect(view.trip.notes).toBe(SECRET.notes);
});

test('load redacts tokens and notes for an editor without details', () => {
	const owner = makeUser(kit, { email: 'redact-o@x.c', passwordHash: 'x', displayName: 'A' });
	const editor = makeUser(kit, { email: 'redact-e@x.c', passwordHash: 'x', displayName: 'E' });
	const t = secretTrip(owner.id);
	makeShare(kit, { tripId: t.id, sharedWithUserId: editor.id, permission: 'edit', showDetails: false });

	const result = load(loadEvent(editor.id, t.id)) as {
		owner: boolean;
		canEditNotes: boolean;
		trip: Record<string, unknown>;
	};
	expect(result.owner).toBe(false);
	expect(result.canEditNotes).toBe(false);
	expect(result.trip.publicToken).toBeNull();
	expect(result.trip.publicTokenExpiresAt).toBeNull();
	expect(result.trip.calendarToken).toBeNull();
	expect(result.trip.calendarTokenExpiresAt).toBeNull();
	expect(result.trip.notes).toBeNull();

	const stored = tripsRepo.getTripById(t.id)!;
	expect(stored.notes).toBe(SECRET.notes);
	expect(stored.publicToken).toBe(SECRET.publicToken);
	expect(stored.publicTokenExpiresAt).toBe(t.publicTokenExpiresAt);
	expect(stored.calendarToken).toBe(SECRET.calendarToken);
	expect(stored.calendarTokenExpiresAt).toBe(t.calendarTokenExpiresAt);

	const view = loadTripFor(editor.id, t.id);
	expect(view.editor).toBe(true);
	if (!view.editor) throw new Error('unreachable');
	expect(view.trip.publicTokenExpiresAt).toBeNull();
	expect(view.trip.publicToken).toBeNull();
	expect(view.trip.notes).toBeNull();
});

test('load keeps notes for an editor with details but still redacts tokens', () => {
	const owner = makeUser(kit, { email: 'redact-do@x.c', passwordHash: 'x', displayName: 'A' });
	const editor = makeUser(kit, { email: 'redact-de@x.c', passwordHash: 'x', displayName: 'E' });
	const t = secretTrip(owner.id);
	makeShare(kit, { tripId: t.id, sharedWithUserId: editor.id, permission: 'edit', showDetails: true });

	const result = load(loadEvent(editor.id, t.id)) as {
		owner: boolean;
		canEditNotes: boolean;
		trip: Record<string, unknown>;
	};
	expect(result.owner).toBe(false);
	expect(result.canEditNotes).toBe(true);
	expect(result.trip.notes).toBe(SECRET.notes);
	expect(result.trip.publicToken).toBeNull();
	expect(result.trip.publicTokenExpiresAt).toBeNull();
	expect(result.trip.calendarToken).toBeNull();
	expect(result.trip.calendarTokenExpiresAt).toBeNull();

	const view = loadTripFor(editor.id, t.id);
	if (!view.editor) throw new Error('unreachable');
	expect(view.trip.notes).toBe(SECRET.notes);
	expect(view.trip.publicTokenExpiresAt).toBeNull();
	expect(view.trip.calendarTokenExpiresAt).toBeNull();
});

test('load redacts a group edit share without details', () => {
	const owner = makeUser(kit, { email: 'redact-go@x.c', passwordHash: 'x', displayName: 'A' });
	const member = makeUser(kit, { email: 'redact-gm@x.c', passwordHash: 'x', displayName: 'M' });
	const t = secretTrip(owner.id);
	const g = makeGroup(kit, owner.id, 'editors');
	makeGroupMember(kit, g.id, member.id);
	makeShare(kit, { tripId: t.id, sharedWithGroupId: g.id, permission: 'edit', showDetails: false });

	const result = load(loadEvent(member.id, t.id)) as {
		owner: boolean;
		canEditNotes: boolean;
		trip: Record<string, unknown>;
	};
	expect(result.owner).toBe(false);
	expect(result.canEditNotes).toBe(false);
	expect(result.trip.publicToken).toBeNull();
	expect(result.trip.publicTokenExpiresAt).toBeNull();
	expect(result.trip.calendarToken).toBeNull();
	expect(result.trip.calendarTokenExpiresAt).toBeNull();
	expect(result.trip.notes).toBeNull();
	expect(tripsRepo.getTripById(t.id)!.notes).toBe(SECRET.notes);
});

test('load 404s for a read-only shared viewer', () => {
	const owner = makeUser(kit, { email: 'redact-ro@x.c', passwordHash: 'x', displayName: 'A' });
	const reader = makeUser(kit, { email: 'redact-rr@x.c', passwordHash: 'x', displayName: 'R' });
	const t = secretTrip(owner.id);
	makeShare(kit, { tripId: t.id, sharedWithUserId: reader.id, permission: 'read', showDetails: true });
	expect(() => load(loadEvent(reader.id, t.id))).toThrow(expect.objectContaining({ status: 404 }));
});

function renderEdit(data: { owner: boolean; canEditNotes?: boolean; notes?: string | null }) {
	const trip = {
		id: 1,
		name: 'Trip',
		destinationCountryCode: 'US',
		destinationCityName: 'Dallas',
		destinationCityLat: null,
		destinationCityLng: null,
		startDate: '2026-08-01',
		endDate: '2026-08-10',
		notes: data.notes === undefined ? 'PRIVATE NOTES' : data.notes,
		tags: '[]',
		status: 'booked' as const,
		baseCurrency: 'USD',
		defaultVisibility: 'private' as const
	};
	const props: { trip: typeof trip; owner: boolean; canEditNotes?: boolean } = { trip, owner: data.owner };
	if (data.canEditNotes !== undefined) props.canEditNotes = data.canEditNotes;
	return render(EditTripPage, { props: { data: props } }).body;
}

test('edit page hides notes when canEditNotes is false and when owner is omitted closed', () => {
	const hidden = renderEdit({ owner: false, canEditNotes: false, notes: 'PRIVATE NOTES' });
	expect(hidden).not.toContain('name="notes"');
	expect(hidden).not.toContain('PRIVATE NOTES');
	expect(hidden).not.toContain('Danger zone');

	const failClosed = renderEdit({ owner: false, notes: 'PRIVATE NOTES' });
	expect(failClosed).not.toContain('name="notes"');
	expect(failClosed).not.toContain('PRIVATE NOTES');
});

test('edit page shows notes for a details-enabled editor and hides the danger zone', () => {
	const body = renderEdit({ owner: false, canEditNotes: true, notes: 'SHARED NOTES' });
	expect(body).toContain('name="notes"');
	expect(body).toContain('SHARED NOTES');
	expect(body).not.toContain('Danger zone');
});

test('edit page shows notes and the danger zone for the owner without an explicit canEditNotes flag', () => {
	const body = renderEdit({ owner: true, notes: 'OWNER NOTES' });
	expect(body).toContain('name="notes"');
	expect(body).toContain('OWNER NOTES');
	expect(body).toContain('Danger zone');
});

test('editor without details cannot clear or overwrite notes', async () => {
	const owner = makeUser(kit, { email: 'notes-o@x.c', passwordHash: 'x', displayName: 'A' });
	const editor = makeUser(kit, { email: 'notes-e@x.c', passwordHash: 'x', displayName: 'E' });
	const t = secretTrip(owner.id);
	makeShare(kit, { tripId: t.id, sharedWithUserId: editor.id, permission: 'edit', showDetails: false });

	for (const notes of ['', 'hacked']) {
		const patch = await savedPatch(editor.id, t.id, { name: 'Renamed by editor', notes });
		expect('notes' in patch).toBe(false);
		expect(tripsRepo.getTripById(t.id)!.notes).toBe(SECRET.notes);
	}
});

test('editor with details can update and clear notes', async () => {
	const owner = makeUser(kit, { email: 'notes-do@x.c', passwordHash: 'x', displayName: 'A' });
	const editor = makeUser(kit, { email: 'notes-de@x.c', passwordHash: 'x', displayName: 'E' });
	const t = secretTrip(owner.id);
	makeShare(kit, { tripId: t.id, sharedWithUserId: editor.id, permission: 'edit', showDetails: true });

	const updated = await savedPatch(editor.id, t.id, { name: 'Secret trip', notes: 'editor note' });
	expect(updated.notes).toBe('editor note');
	expect(tripsRepo.getTripById(t.id)!.notes).toBe('editor note');

	const cleared = await savedPatch(editor.id, t.id, { name: 'Secret trip', notes: '' });
	expect(cleared.notes).toBeNull();
	expect(tripsRepo.getTripById(t.id)!.notes).toBeNull();
});

test('owner blank fields clear dates, destination, notes, and tags including omitted admin1', async () => {
	const owner = makeUser(kit, { email: 'clear-all@x.c', passwordHash: 'x', displayName: 'A' });
	const t = secretTrip(owner.id);
	const patch = await savedPatch(owner.id, t.id, {
		name: 'Secret trip',
		destinationCountryCode: '',
		destinationCityName: '',
		destinationCityLat: '32.78',
		destinationCityLng: '-96.8',
		startDate: '',
		endDate: '',
		notes: '',
		tags: ''
	});
	expect(patch.notes).toBeNull();
	expect(patch.tags).toBe('[]');
	expect(patch.destinationAdmin1Code).toBeNull();
	expect(patch.destinationCityLat).toBeNull();
	expect(patch.destinationCityLng).toBeNull();
	const row = tripRow(t.id);
	expect(row.start_date).toBeNull();
	expect(row.end_date).toBeNull();
	expect(row.notes).toBeNull();
	expect(row.tags).toBe('[]');
	expect(row.destination_country_code).toBeNull();
	expect(row.destination_city_name).toBeNull();
	expect(row.destination_admin1_code).toBeNull();
	expect(row.destination_city_lat).toBeNull();
	expect(row.destination_city_lng).toBeNull();
	expect(row.destination).toBeNull();
});

test('owner can clear the city without clearing country or admin1', async () => {
	const owner = makeUser(kit, { email: 'clear-city@x.c', passwordHash: 'x', displayName: 'A' });
	const t = secretTrip(owner.id);
	await savedPatch(owner.id, t.id, {
		name: 'Secret trip',
		destinationCountryCode: 'US',
		destinationCityName: '',
		destinationCityLat: '32.78',
		destinationCityLng: '-96.8'
	});
	const row = tripRow(t.id);
	expect(row.destination_country_code).toBe('US');
	expect(row.destination_admin1_code).toBe('TX');
	expect(row.destination_city_name).toBeNull();
	expect(row.destination_city_lat).toBeNull();
	expect(row.destination_city_lng).toBeNull();
});

test('owner can clear the country and its stale region and coordinates', async () => {
	const owner = makeUser(kit, { email: 'clear-country@x.c', passwordHash: 'x', displayName: 'A' });
	const t = secretTrip(owner.id);
	await savedPatch(owner.id, t.id, { name: 'Secret trip', destinationCountryCode: '' });
	const row = tripRow(t.id);
	expect(row.destination_country_code).toBeNull();
	expect(row.destination_admin1_code).toBeNull();
	expect(row.destination_city_lat).toBeNull();
	expect(row.destination_city_lng).toBeNull();
	expect(row.destination_city_name).toBe('Dallas');
});

test('switching country and clearing the city drops the previous region and coordinates', async () => {
	const owner = makeUser(kit, { email: 'switch-country@x.c', passwordHash: 'x', displayName: 'A' });
	const t = secretTrip(owner.id);
	await savedPatch(owner.id, t.id, {
		name: 'Secret trip',
		destinationCountryCode: 'FR',
		destinationCityName: ''
	});
	const row = tripRow(t.id);
	expect(row.destination_country_code).toBe('FR');
	expect(row.destination_city_name).toBeNull();
	expect(row.destination_admin1_code).toBeNull();
	expect(row.destination_city_lat).toBeNull();
	expect(row.destination_city_lng).toBeNull();
});

test('a same-country city change does not look up the new city inside the old region', async () => {
	updateSettings({ mapsEnabled: true });
	const { importCitiesBatch } = await import('$lib/server/repositories/travelDataRepo');
	importCitiesBatch([
		{
			geonameId: 4684888,
			name: 'Dallas',
			asciiName: 'Dallas',
			countryCode: 'US',
			admin1Code: 'TX',
			lat: 32.78,
			lng: -96.8,
			population: 1300000,
			timezone: 'America/Chicago'
		},
		{
			geonameId: 5128581,
			name: 'New York',
			asciiName: 'New York',
			countryCode: 'US',
			admin1Code: 'NY',
			lat: 40.71,
			lng: -74.01,
			population: 8000000,
			timezone: 'America/New_York'
		}
	]);
	const owner = makeUser(kit, { email: 'city-change@x.c', passwordHash: 'x', displayName: 'A' });
	const t = secretTrip(owner.id);
	await savedPatch(owner.id, t.id, {
		name: 'Secret trip',
		destinationCountryCode: 'US',
		destinationCityName: 'New York'
	});
	const row = tripRow(t.id);
	expect(row.destination_country_code).toBe('US');
	expect(row.destination_city_name).toBe('New York');
	expect(row.destination_admin1_code).toBe('NY');
	expect(row.destination_city_lat).toBe(40.71);
	expect(row.destination_city_lng).toBe(-74.01);
});

test('a partial save preserves omitted destination, dates, notes, tags, and currency', async () => {
	const owner = makeUser(kit, { email: 'partial@x.c', passwordHash: 'x', displayName: 'A' });
	const t = secretTrip(owner.id);
	const patch = await savedPatch(owner.id, t.id, { name: 'Renamed' });
	for (const key of [
		'destinationCountryCode',
		'destinationAdmin1Code',
		'destinationCityName',
		'destinationCityLat',
		'destinationCityLng',
		'startDate',
		'endDate',
		'notes',
		'tags',
		'baseCurrency'
	]) {
		expect(key in patch).toBe(false);
	}
	expect(patch.destination).toBeNull();
	const row = tripRow(t.id);
	expect(row.name).toBe('Renamed');
	expect(row.destination_country_code).toBe('US');
	expect(row.destination_admin1_code).toBe('TX');
	expect(row.destination_city_name).toBe('Dallas');
	expect(row.destination_city_lat).toBe(32.78);
	expect(row.destination_city_lng).toBe(-96.8);
	expect(row.start_date).toBe('2026-08-01');
	expect(row.end_date).toBe('2026-08-10');
	expect(row.notes).toBe(SECRET.notes);
	expect(row.tags).toBe('["work","summer"]');
	expect(row.base_currency).toBe('EUR');
});

test('a partial date edit validates against the stored counterpart', async () => {
	const owner = makeUser(kit, { email: 'partial-date@x.c', passwordHash: 'x', displayName: 'A' });
	const t = secretTrip(owner.id);
	const inverted = (await actions.save(
		makeEvent(makeFormData({ name: 'Secret trip', startDate: '2026-09-01' }), { id: String(t.id) }, owner.id)
	)) as { status: number; data: { errors: Record<string, string> } };
	expect(inverted.status).toBe(400);
	expect(inverted.data.errors.startDate).toBe('startDate must be on or before endDate');
	expect(tripRow(t.id).start_date).toBe('2026-08-01');
	expect(tripRow(t.id).end_date).toBe('2026-08-10');

	await savedPatch(owner.id, t.id, { name: 'Secret trip', startDate: '' });
	const row = tripRow(t.id);
	expect(row.start_date).toBeNull();
	expect(row.end_date).toBe('2026-08-10');
});

test('omitted base currency is kept and blank or invalid currency follows the existing rules', async () => {
	const owner = makeUser(kit, { email: 'currency@x.c', passwordHash: 'x', displayName: 'A' });
	const t = secretTrip(owner.id);

	const blank = await savedPatch(owner.id, t.id, { name: 'Secret trip', baseCurrency: '' });
	expect(blank.baseCurrency).toBe('USD');
	expect(tripRow(t.id).base_currency).toBe('USD');

	for (const baseCurrency of ['   ', 'EURO']) {
		const result = (await actions.save(
			makeEvent(makeFormData({ name: 'Secret trip', baseCurrency }), { id: String(t.id) }, owner.id)
		)) as { status: number; data: { errors: Record<string, string> } };
		expect(result.status).toBe(400);
		expect(result.data.errors.baseCurrency).toBe('Base currency must be 1-3 letters');
		expect(tripRow(t.id).base_currency).toBe('USD');
	}
});

function seedCipherAttachment(ownerId: number, baseDir: string) {
	const storageKey = randomUUID();
	const filePath = attachmentPath(storageKey, baseDir);
	mkdirSync(path.dirname(filePath), { recursive: true });
	writeFileSync(filePath, 'cipher');
	const row = kit
		.insertInto(attachments)
		.values({
			owner_id: BigInt(ownerId),
			storage_key: storageKey,
			filename: 'file.bin',
			content_type: 'application/octet-stream',
			size_bytes: 6n,
			context: '{}'
		} as never)
		.executeSync();
	return { id: Number(row.id), filePath };
}

async function withAttachmentsDir(fn: (dir: string) => Promise<void>) {
	const previous = process.env.ATTACHMENTS_PATH;
	const dir = mkdtempSync(path.join(tmpdir(), 'roamarr-edit-delete-'));
	process.env.ATTACHMENTS_PATH = dir;
	try {
		await fn(dir);
	} finally {
		if (previous === undefined) delete process.env.ATTACHMENTS_PATH;
		else process.env.ATTACHMENTS_PATH = previous;
		rmSync(dir, { recursive: true, force: true });
	}
}

test('_deleteTrip removes document, receipt, poster, and gallery ciphertext', async () => {
	await withAttachmentsDir(async (dir) => {
		const a = makeUser(kit, { email: 'del-files@x.c', passwordHash: 'x', displayName: 'A' });
		const t = createTrip(a.id, { name: 'Files' });
		const document = seedCipherAttachment(a.id, dir);
		const receipt = seedCipherAttachment(a.id, dir);
		const poster = seedCipherAttachment(a.id, dir);
		const gallery = seedCipherAttachment(a.id, dir);
		kit.insertInto(tripDocuments)
			.values({
				trip_id: BigInt(t.id),
				segment_id: null,
				attachment_id: BigInt(document.id),
				label: 'Pass',
				notes: null
			} as never)
			.executeSync();
		const expense = makeExpense(kit, { tripId: t.id, description: 'Taxi', amount: 900 });
		kit.insertInto(tripExpenseAttachments)
			.values({ expense_id: BigInt(expense.id), attachment_id: BigInt(receipt.id) } as never)
			.executeSync();
		kit.insertInto(galleryImages)
			.values({
				owner_type: 'trip',
				owner_id: BigInt(t.id),
				attachment_id: BigInt(gallery.id),
				caption: null,
				sort_order: 0n
			} as never)
			.executeSync();
		kit.updateTable(trips)
			.set({ poster_attachment_id: BigInt(poster.id) })
			.where(eq(trips.id, BigInt(t.id)))
			.executeSync();

		await _deleteTrip(a.id, t.id);

		expect(kit.selectFrom(trips).where(eq(trips.id, BigInt(t.id))).executeSync()).toHaveLength(0);
		for (const attachmentId of [document.id, receipt.id, poster.id, gallery.id]) {
			expect(kit.selectFrom(attachments).where(eq(attachments.id, BigInt(attachmentId))).executeSync()).toHaveLength(0);
		}
		expect(existsSync(document.filePath)).toBe(false);
		expect(existsSync(receipt.filePath)).toBe(false);
		expect(existsSync(poster.filePath)).toBe(false);
		expect(existsSync(gallery.filePath)).toBe(false);
	});
});

test('mergeTrips keeps an inherited poster and removes an untransferred donor poster', async () => {
	await withAttachmentsDir(async (dir) => {
		const a = makeUser(kit, { email: 'merge-poster@x.c', passwordHash: 'x', displayName: 'A' });
		const recipient = createTrip(a.id, { name: 'Recipient' });
		const donor = createTrip(a.id, { name: 'Donor' });
		const inherited = seedCipherAttachment(a.id, dir);
		kit.updateTable(trips)
			.set({ poster_attachment_id: BigInt(inherited.id) })
			.where(eq(trips.id, BigInt(donor.id)))
			.executeSync();

		mergeTrips(a.id, donor.id, recipient.id);

		const kept = kit.selectFrom(trips).where(eq(trips.id, BigInt(recipient.id))).executeSync()[0]!;
		expect(Number(kept.poster_attachment_id)).toBe(inherited.id);
		expect(kit.selectFrom(attachments).where(eq(attachments.id, BigInt(inherited.id))).executeSync()).toHaveLength(1);
		expect(existsSync(inherited.filePath)).toBe(true);

		const otherDonor = createTrip(a.id, { name: 'Other donor' });
		const dropped = seedCipherAttachment(a.id, dir);
		kit.updateTable(trips)
			.set({ poster_attachment_id: BigInt(dropped.id) })
			.where(eq(trips.id, BigInt(otherDonor.id)))
			.executeSync();

		mergeTrips(a.id, otherDonor.id, recipient.id);

		const stillKept = kit.selectFrom(trips).where(eq(trips.id, BigInt(recipient.id))).executeSync()[0]!;
		expect(Number(stillKept.poster_attachment_id)).toBe(inherited.id);
		expect(kit.selectFrom(attachments).where(eq(attachments.id, BigInt(inherited.id))).executeSync()).toHaveLength(1);
		expect(existsSync(inherited.filePath)).toBe(true);
		expect(kit.selectFrom(attachments).where(eq(attachments.id, BigInt(dropped.id))).executeSync()).toHaveLength(0);
		await vi.waitFor(() => {
			expect(existsSync(dropped.filePath)).toBe(false);
		});
	});
});
