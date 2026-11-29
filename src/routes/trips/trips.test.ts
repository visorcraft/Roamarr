import { test, expect, vi } from 'vitest';
import { DateTime } from 'luxon';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ctx = vi.hoisted(() => ({ kit: null as never }));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});
import { kit } from '$lib/server/db';

import { makeUser, makeTrip, makeSegment, makeGroup, makeGroupMember, makeShare, makeExpense, makeCard } from '../../../tests/helpers';


import { eq } from '@visorcraft/mongreldb-kit';
import { getTripById } from '$lib/server/repositories/tripsRepo';
import { getSegmentById } from '$lib/server/repositories/segmentsRepo';
import { updateSegment } from '$lib/server/segments';
import { createTrip, loadTripFor, duplicateTrip } from './shared';
import { actions as tripEditActions } from './[id]/edit/+page.server';
import { makeLocals, makeFormData } from '../../../tests/eventHelpers';
import { load, actions } from './+page.server';
import { upsertCustomReminder } from '$lib/server/reminders';
import { trips, segments, reminders, attachments, galleryImages, tripDocuments, tripExpenseAttachments, auditLogs } from '$lib/server/db/mongrelSchema';
import { attachmentPath } from '$lib/server/attachments/attachmentStorage';
import { makeGetEvent } from '../../../tests/eventHelpers';

function event(user: { id: number; email: string }, search = '') {
	return makeGetEvent(user, {}, {}, `http://localhost/trips${search}`) as any;
}

test('owner sees full trip; non-owner without share is blocked', () => {
	const a = makeUser(kit, { email: 'a@x.c', passwordHash: 'x', displayName: 'A' });
	const b = makeUser(kit, { email: 'b@x.c', passwordHash: 'x', displayName: 'B' });
	const t = createTrip(a.id, { name: 'Trip', defaultVisibility: 'public' });
	expect(t.publicToken).toBeNull();
	expect(loadTripFor(a.id, t.id).owner).toBe(true);
	expect(() => loadTripFor(b.id, t.id)).toThrow();
});

test('trip list includes shared trips and labels them shared', () => {
	const a = makeUser(kit, { email: 'list-a@x.c', passwordHash: 'x', displayName: 'A' });
	const b = makeUser(kit, { email: 'list-b@x.c', passwordHash: 'x', displayName: 'B' });
	const c = makeUser(kit, { email: 'list-c@x.c', passwordHash: 'x', displayName: 'C' });

	makeTrip(kit, a.id, { name: 'Owned Trip', destinationCountryCode: 'FR', destinationCityName: 'Paris', destinationCityLat: 48.8566, destinationCityLng: 2.3522, startDate: '2026-07-01', notes: 'OWNER NOTE' });

	const shared = makeTrip(kit, a.id, { name: 'Shared Trip', destinationCountryCode: 'JP', destinationCityName: 'Tokyo', destinationCityLat: 35.6762, destinationCityLng: 139.6503, startDate: '2026-08-01', notes: 'SECRET' });
	makeShare(kit, { tripId: shared.id, sharedWithUserId: b.id });

	const groupTrip = makeTrip(kit, a.id, { name: 'Group Trip', destinationCountryCode: 'DE', destinationCityName: 'Berlin', destinationCityLat: 52.52, destinationCityLng: 13.405, startDate: '2026-09-01' });
	const g = makeGroup(kit, a.id, 'fam');
	makeGroupMember(kit, g.id, c.id);
	makeShare(kit, { tripId: groupTrip.id, sharedWithGroupId: g.id });

	const forB = load(event(b)) as any;
	expect(forB.trips.map((t: any) => t.name)).toEqual(['Shared Trip']);
	expect(forB.trips[0].isShared).toBe(true);
	expect(JSON.stringify(forB.trips)).not.toContain('SECRET');

	const forC = load(event(c)) as any;
	expect(forC.trips.map((t: any) => t.name)).toEqual(['Group Trip']);
	expect(forC.trips[0].isShared).toBe(true);

	const forA = load(event(a)) as any;
	expect(forA.trips.map((t: any) => t.name).sort()).toEqual(['Group Trip', 'Owned Trip', 'Shared Trip']);
	expect(forA.trips.find((t: any) => t.name === 'Owned Trip')?.isShared).toBe(false);
	expect(forA.trips.find((t: any) => t.name === 'Owned Trip')?.defaultVisibility).toBe('private');
});

test('trip list defaults to startDate ascending', () => {
	const a = makeUser(kit, { email: 'sort-a@x.c', passwordHash: 'x', displayName: 'A' });

	makeTrip(kit, a.id, { name: 'Zulu', startDate: '2026-09-01' });
	makeTrip(kit, a.id, { name: 'Alpha', startDate: '2026-07-01' });
	makeTrip(kit, a.id, { name: 'Mike', startDate: '2026-08-01' });

	const result = load(event(a)) as any;
	expect(result.trips.map((t: any) => t.name)).toEqual(['Alpha', 'Mike', 'Zulu']);
	expect(result.sort).toBe('startDate');
	expect(result.order).toBe('asc');
});

test('trip list filters by query on name and destination', () => {
	const a = makeUser(kit, { email: 'q-a@x.c', passwordHash: 'x', displayName: 'A' });
	const b = makeUser(kit, { email: 'q-b@x.c', passwordHash: 'x', displayName: 'B' });

	makeTrip(kit, a.id, { name: 'Paris Trip', destinationCountryCode: 'FR', destinationCityName: 'Paris', destinationCityLat: 48.8566, destinationCityLng: 2.3522, startDate: '2026-07-01' });
	makeTrip(kit, a.id, { name: 'Tokyo Trip', destinationCountryCode: 'JP', destinationCityName: 'Tokyo', destinationCityLat: 35.6762, destinationCityLng: 139.6503, startDate: '2026-08-01' });
	const shared = makeTrip(kit, a.id, { name: 'Berlin Trip', destinationCountryCode: 'DE', destinationCityName: 'Berlin', destinationCityLat: 52.52, destinationCityLng: 13.405, startDate: '2026-09-01', notes: 'SECRET' });
	makeShare(kit, { tripId: shared.id, sharedWithUserId: b.id });

	const byName = load(event(a, '?q=tokyo')) as any;
	expect(byName.trips.map((t: any) => t.name)).toEqual(['Tokyo Trip']);

	const byDest = load(event(a, '?q=paris')) as any;
	expect(byDest.trips.map((t: any) => t.name)).toEqual(['Paris Trip']);

	const sharedFilter = load(event(b, '?q=berlin')) as any;
	expect(sharedFilter.trips.map((t: any) => t.name)).toEqual(['Berlin Trip']);
	expect(JSON.stringify(sharedFilter.trips)).not.toContain('SECRET');
});

test('trip list sorts by name and order', () => {
	const a = makeUser(kit, { email: 'name-a@x.c', passwordHash: 'x', displayName: 'A' });

	makeTrip(kit, a.id, { name: 'Zebra', startDate: '2026-09-01' });
	makeTrip(kit, a.id, { name: 'Apple', startDate: '2026-07-01' });
	makeTrip(kit, a.id, { name: 'Mango', startDate: '2026-08-01' });

	const asc = load(event(a, '?sort=name&order=asc')) as any;
	expect(asc.trips.map((t: any) => t.name)).toEqual(['Apple', 'Mango', 'Zebra']);

	const desc = load(event(a, '?sort=name&order=desc')) as any;
	expect(desc.trips.map((t: any) => t.name)).toEqual(['Zebra', 'Mango', 'Apple']);
});

test('trip list filters archived and favorite trips', () => {
	const a = makeUser(kit, { email: 'af-a@x.c', passwordHash: 'x', displayName: 'A' });
	makeTrip(kit, a.id, { name: 'Active', startDate: '2026-07-01' });
	makeTrip(kit, a.id, { name: 'Archived', startDate: '2026-08-01', archived: true });
	makeTrip(kit, a.id, { name: 'Favorite', startDate: '2026-09-01', favorite: true });

	const active = load(event(a, '?filter=active')) as any;
	expect(active.trips.map((t: any) => t.name).sort()).toEqual(['Active', 'Favorite']);

	const archived = load(event(a, '?filter=archived')) as any;
	expect(archived.trips.map((t: any) => t.name)).toEqual(['Archived']);

	const favorites = load(event(a, '?filter=favorites')) as any;
	expect(favorites.trips.map((t: any) => t.name)).toEqual(['Favorite']);
});

test('trip list filters by status', () => {
	const a = makeUser(kit, { email: 'status-a@x.c', passwordHash: 'x', displayName: 'A' });
	makeTrip(kit, a.id, { name: 'Planning Trip', startDate: '2026-07-01', status: 'planning' });
	makeTrip(kit, a.id, { name: 'Booked Trip', startDate: '2026-08-01', status: 'booked' });
	makeTrip(kit, a.id, { name: 'Active Trip', startDate: '2026-09-01', status: 'active' });
	makeTrip(kit, a.id, { name: 'Completed Trip', startDate: '2026-06-01', status: 'completed' });

	const planning = load(event(a, '?status=planning')) as any;
	expect(planning.trips.map((t: any) => t.name)).toEqual(['Planning Trip']);
	expect(planning.status).toBe('planning');

	const active = load(event(a, '?status=active')) as any;
	expect(active.trips.map((t: any) => t.name)).toEqual(['Active Trip']);

	// A trip the user marked completed is not part of the default planned list.
	const all = load(event(a)) as any;
	expect(all.trips.map((t: any) => t.name).sort()).toEqual(['Active Trip', 'Booked Trip', 'Planning Trip']);
	expect(all.status).toBeUndefined();

	const completed = load(event(a, '?status=completed')) as any;
	expect(completed.trips.map((t: any) => t.name)).toEqual(['Completed Trip']);
	expect(completed.trips[0].status).toBe('completed');
});

test('past trips leave the default Active list and show as completed without rewriting the saved status', () => {
	const zone = 'America/Chicago';
	const a = makeUser(kit, { email: 'past@x.c', passwordHash: 'x', displayName: 'A', timezone: zone });
	const today = DateTime.now().setZone(zone).toISODate()!;
	const yesterday = DateTime.fromISO(today).minus({ days: 1 }).toISODate()!;
	const tomorrow = DateTime.fromISO(today).plus({ days: 1 }).toISODate()!;
	const nextMonth = DateTime.fromISO(today).plus({ months: 2 }).toISODate()!;

	const past = makeTrip(kit, a.id, {
		name: 'Thailand, Aug 2026',
		destinationCityName: 'Hua Hin',
		startDate: DateTime.fromISO(today).minus({ months: 2 }).toISODate()!,
		endDate: yesterday,
		status: 'booked',
		favorite: true
	});
	const endingToday = makeTrip(kit, a.id, {
		name: 'Ends Today',
		startDate: yesterday,
		endDate: today,
		status: 'booked'
	});
	const upcoming = makeTrip(kit, a.id, {
		name: 'Bangkok, Thailand, December 2026',
		startDate: nextMonth,
		endDate: DateTime.fromISO(nextMonth).plus({ days: 10 }).toISODate()!,
		status: 'booked'
	});
	const inProgress = makeTrip(kit, a.id, {
		name: 'On the road',
		startDate: yesterday,
		endDate: tomorrow,
		status: 'planning'
	});

	const planned = load(event(a)) as any;
	expect(planned.trips.map((t: any) => t.name).sort()).toEqual(
		['Bangkok, Thailand, December 2026', 'Ends Today', 'On the road'].sort()
	);
	expect(planned.trips.find((t: any) => t.name === 'Ends Today').status).toBe('active');
	expect(planned.trips.find((t: any) => t.name === 'On the road').status).toBe('active');
	expect(planned.trips.find((t: any) => t.name === 'Bangkok, Thailand, December 2026').status).toBe('booked');
	expect(planned.completedHidden).toBe(false);

	const completed = load(event(a, '?status=completed')) as any;
	expect(completed.trips.map((t: any) => t.name)).toEqual(['Thailand, Aug 2026']);
	expect(completed.trips[0].status).toBe('completed');

	const booked = load(event(a, '?status=booked')) as any;
	expect(booked.trips.map((t: any) => t.name)).toEqual(['Bangkok, Thailand, December 2026']);

	const byName = load(event(a, '?q=Hua')) as any;
	expect(byName.trips.map((t: any) => t.name)).toEqual(['Thailand, Aug 2026']);
	expect(byName.trips[0].status).toBe('completed');

	const favorites = load(event(a, '?filter=favorites')) as any;
	expect(favorites.trips.map((t: any) => t.name)).toEqual(['Thailand, Aug 2026']);
	expect(favorites.trips[0].status).toBe('completed');

	expect(getTripById(past.id)?.status).toBe('booked');
	expect(getTripById(endingToday.id)?.status).toBe('booked');
	expect(getTripById(upcoming.id)?.status).toBe('booked');
	expect(getTripById(inProgress.id)?.status).toBe('planning');
});

test('default Active list points at Completed when every trip has ended', () => {
	const a = makeUser(kit, { email: 'only-past@x.c', passwordHash: 'x', displayName: 'A', timezone: 'America/Chicago' });
	const today = DateTime.now().setZone('America/Chicago').toISODate()!;
	makeTrip(kit, a.id, {
		name: 'Done',
		startDate: DateTime.fromISO(today).minus({ days: 10 }).toISODate()!,
		endDate: DateTime.fromISO(today).minus({ days: 1 }).toISODate()!,
		status: 'booked'
	});

	const planned = load(event(a)) as any;
	expect(planned.trips).toEqual([]);
	expect(planned.completedHidden).toBe(true);
});

test('trip list rejects invalid status values', () => {
	const a = makeUser(kit, { email: 'status-bad@x.c', passwordHash: 'x', displayName: 'A' });
	makeTrip(kit, a.id, { name: 'Only', startDate: '2026-07-01' });

	const bad = load(event(a, '?status=foo')) as any;
	expect(bad.trips.map((t: any) => t.name)).toEqual(['Only']);
	expect(bad.status).toBeUndefined();
});

test('trip list rejects invalid sort and order values', () => {
	const a = makeUser(kit, { email: 'bad-a@x.c', passwordHash: 'x', displayName: 'A' });
	makeTrip(kit, a.id, { name: 'Only', startDate: '2026-07-01' });

	const badSort = load(event(a, '?sort=ownerId&order=asc')) as any;
	expect(badSort.trips.map((t: any) => t.name)).toEqual(['Only']);
	expect(badSort.sort).toBe('startDate');

	const badOrder = load(event(a, '?sort=name&order=side')) as any;
	expect(badOrder.trips.map((t: any) => t.name)).toEqual(['Only']);
	expect(badOrder.order).toBe('asc');
});


function makeEvent(user: { id: number }, body: FormData) {
	return {
		locals: { user } as App.Locals,
		request: { formData: async () => body } as Request
	} as any;
}

test('bulk unarchive and unfavorite actions update selected trips', async () => {
	const a = makeUser(kit, { email: 'bulk@x.c', passwordHash: 'x', displayName: 'A' });
	const t1 = makeTrip(kit, a.id, { name: 'A', archived: true, favorite: true });
	const t2 = makeTrip(kit, a.id, { name: 'B', archived: true, favorite: true });

	const unarchive = new FormData();
	unarchive.append('selected', String(t1.id));
	unarchive.append('selected', String(t2.id));
	await expect(actions.unarchive(makeEvent(a, unarchive))).rejects.toMatchObject({
		status: 303,
		location: '/trips'
	});
	expect(kit.selectFrom(trips).where(eq(trips.id, BigInt(t1.id))).executeSync()[0]!.archived).toBe(false);
	expect(kit.selectFrom(trips).where(eq(trips.id, BigInt(t2.id))).executeSync()[0]!.archived).toBe(false);

	const unfavorite = new FormData();
	unfavorite.append('selected', String(t1.id));
	await expect(actions.unfavorite(makeEvent(a, unfavorite))).rejects.toMatchObject({
		status: 303,
		location: '/trips'
	});
	expect(kit.selectFrom(trips).where(eq(trips.id, BigInt(t1.id))).executeSync()[0]!.favorite).toBe(false);
	expect(kit.selectFrom(trips).where(eq(trips.id, BigInt(t2.id))).executeSync()[0]!.favorite).toBe(true);
});


test('bulk delete removes trip-level and segment reminders', async () => {
	const a = makeUser(kit, { email: 'del-a@x.c', passwordHash: 'x', displayName: 'A' });
	const t = makeTrip(kit, a.id, { name: 'ToDelete', startDate: '2099-01-01' });
	upsertCustomReminder(a.id, 'trip', t.id, `${t.startDate}T09:00:00Z`, 60);
	expect(kit.selectFrom(reminders).where(eq(reminders.ref_type, 'trip')).executeSync()).toHaveLength(1);

	const body = new FormData();
	body.append('selected', String(t.id));
	await expect(actions.delete(makeEvent(a, body))).rejects.toMatchObject({ status: 303, location: '/trips' });
	expect(kit.selectFrom(trips).where(eq(trips.id, BigInt(t.id))).executeSync()[0]).toBeUndefined();
	expect(kit.selectFrom(reminders).where(eq(reminders.ref_type, 'trip')).executeSync()).toHaveLength(0);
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
	const dir = mkdtempSync(path.join(tmpdir(), 'roamarr-trip-delete-'));
	process.env.ATTACHMENTS_PATH = dir;
	try {
		await fn(dir);
	} finally {
		if (previous === undefined) delete process.env.ATTACHMENTS_PATH;
		else process.env.ATTACHMENTS_PATH = previous;
		rmSync(dir, { recursive: true, force: true });
	}
}

test('bulk delete removes trip attachments, ciphertext, and reminders once per trip', async () => {
	await withAttachmentsDir(async (dir) => {
		const a = makeUser(kit, { email: 'del-files@x.c', passwordHash: 'x', displayName: 'A' });
		const t = makeTrip(kit, a.id, { name: 'ToDelete', startDate: '2099-01-01' });
		const seg = makeSegment(kit, t.id, { title: 'Leg', startAt: '2099-01-02T09:00:00Z' });
		upsertCustomReminder(a.id, 'trip', t.id, '2099-01-01T09:00:00Z', 60);
		upsertCustomReminder(a.id, 'segment', seg.id, '2099-01-02T09:00:00Z', 30);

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
		const expense = makeExpense(kit, { tripId: t.id, description: 'Taxi', amount: 1200 });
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

		const body = new FormData();
		body.append('selected', String(t.id));
		body.append('selected', String(t.id));
		body.append('selected', 'nope');
		await expect(actions.delete(makeEvent(a, body))).rejects.toMatchObject({ status: 303, location: '/trips' });

		expect(kit.selectFrom(trips).where(eq(trips.id, BigInt(t.id))).executeSync()).toHaveLength(0);
		const leftoverReminders = kit
			.selectFrom(reminders)
			.executeSync()
			.filter((row) => Number(row.ref_id) === t.id || Number(row.ref_id) === seg.id);
		expect(leftoverReminders).toHaveLength(0);
		expect(kit.selectFrom(galleryImages).where(eq(galleryImages.owner_id, BigInt(t.id))).executeSync()).toHaveLength(0);
		expect(kit.selectFrom(tripDocuments).where(eq(tripDocuments.trip_id, BigInt(t.id))).executeSync()).toHaveLength(0);
		expect(
			kit
				.selectFrom(tripExpenseAttachments)
				.where(eq(tripExpenseAttachments.expense_id, BigInt(expense.id)))
				.executeSync()
		).toHaveLength(0);
		for (const attachmentId of [document.id, receipt.id, poster.id, gallery.id]) {
			expect(kit.selectFrom(attachments).where(eq(attachments.id, BigInt(attachmentId))).executeSync()).toHaveLength(0);
		}
		expect(existsSync(document.filePath)).toBe(false);
		expect(existsSync(receipt.filePath)).toBe(false);
		expect(existsSync(poster.filePath)).toBe(false);
		expect(existsSync(gallery.filePath)).toBe(false);
		const deletes = kit
			.selectFrom(auditLogs)
			.where(eq(auditLogs.action, 'trip_delete'))
			.executeSync()
			.filter((row) => Number(row.entity_id) === t.id);
		expect(deletes).toHaveLength(1);
	});
});

test('bulk delete skips shared and unowned trips', async () => {
	await withAttachmentsDir(async (dir) => {
		const a = makeUser(kit, { email: 'del-owner-skip@x.c', passwordHash: 'x', displayName: 'A' });
		const b = makeUser(kit, { email: 'del-other-skip@x.c', passwordHash: 'x', displayName: 'B' });
		const owned = makeTrip(kit, a.id, { name: 'Mine', startDate: '2099-03-01' });
		const shared = makeTrip(kit, b.id, { name: 'Theirs', startDate: '2099-04-01' });
		makeShare(kit, { tripId: shared.id, sharedWithUserId: a.id, permission: 'edit' });
		const ownedFile = seedCipherAttachment(a.id, dir);
		const sharedFile = seedCipherAttachment(b.id, dir);
		kit.insertInto(tripDocuments)
			.values({
				trip_id: BigInt(owned.id),
				segment_id: null,
				attachment_id: BigInt(ownedFile.id),
				label: 'Mine',
				notes: null
			} as never)
			.executeSync();
		kit.insertInto(tripDocuments)
			.values({
				trip_id: BigInt(shared.id),
				segment_id: null,
				attachment_id: BigInt(sharedFile.id),
				label: 'Theirs',
				notes: null
			} as never)
			.executeSync();

		const body = new FormData();
		body.append('selected', String(owned.id));
		body.append('selected', String(shared.id));
		body.append('selected', '999999');
		await expect(actions.delete(makeEvent(a, body))).rejects.toMatchObject({ status: 303, location: '/trips' });

		expect(kit.selectFrom(trips).where(eq(trips.id, BigInt(owned.id))).executeSync()).toHaveLength(0);
		expect(kit.selectFrom(trips).where(eq(trips.id, BigInt(shared.id))).executeSync()).toHaveLength(1);
		expect(kit.selectFrom(attachments).where(eq(attachments.id, BigInt(sharedFile.id))).executeSync()).toHaveLength(1);
		expect(kit.selectFrom(tripDocuments).where(eq(tripDocuments.trip_id, BigInt(shared.id))).executeSync()).toHaveLength(1);
		expect(existsSync(sharedFile.filePath)).toBe(true);
		expect(existsSync(ownedFile.filePath)).toBe(false);
		const deletes = kit
			.selectFrom(auditLogs)
			.where(eq(auditLogs.action, 'trip_delete'))
			.executeSync()
			.filter((row) => Number(row.entity_id) === owned.id || Number(row.entity_id) === shared.id);
		expect(deletes).toHaveLength(1);
		expect(Number(deletes[0]!.entity_id)).toBe(owned.id);
	});
});


function seedPrivateTrip(ownerId: number) {
	const t = makeTrip(kit, ownerId, {
		name: 'Private Trip',
		notes: 'OWNER NOTES',
		calendarToken: 'cal-secret-1',
		calendarTokenExpiresAt: '2027-01-01T00:00:00.000Z',
		publicToken: 'pub-secret-1'
	});
	const seg = makeSegment(kit, t.id, {
		type: 'flight',
		title: 'UA1',
		startAt: '2026-07-01T12:00:00Z',
		confirmationNumber: 'CONF123',
		detailsJson: '{"seat":"12A"}'
	});
	return { t, seg };
}

test('edit share without details withholds tokens and details from the editor', () => {
	const a = makeUser(kit, { email: 'ed-o@x.c', passwordHash: 'x', displayName: 'A' });
	const b = makeUser(kit, { email: 'ed-b@x.c', passwordHash: 'x', displayName: 'B' });
	const { t } = seedPrivateTrip(a.id);
	makeShare(kit, { tripId: t.id, sharedWithUserId: b.id, permission: 'edit', showDetails: false });

	const view = loadTripFor(b.id, t.id) as {
		owner: false;
		editor: true;
		trip: { name: string; notes: string | null; calendarToken: string | null; calendarTokenExpiresAt: string | null; publicToken: string | null };
		segments: Array<{ title: string; startAt: string; confirmationNumber: string | null; detailsJson: string | null }>;
	};
	expect(view.owner).toBe(false);
	expect(view.editor).toBe(true);
	expect(view.trip.name).toBe('Private Trip');
	expect(view.trip.notes).toBeNull();
	expect(view.trip.calendarToken).toBeNull();
	expect(view.trip.calendarTokenExpiresAt).toBeNull();
	expect(view.trip.publicToken).toBeNull();
	expect(view.segments).toHaveLength(1);
	expect(view.segments[0].title).toBe('UA1');
	expect(view.segments[0].startAt).toBe('2026-07-01T12:00:00Z');
	expect(view.segments[0].confirmationNumber).toBeNull();
	expect(view.segments[0].detailsJson).toBeNull();
});

test('edit share with details keeps notes and segment details but still withholds tokens', () => {
	const a = makeUser(kit, { email: 'ed-o2@x.c', passwordHash: 'x', displayName: 'A' });
	const b = makeUser(kit, { email: 'ed-b2@x.c', passwordHash: 'x', displayName: 'B' });
	const { t } = seedPrivateTrip(a.id);
	makeShare(kit, { tripId: t.id, sharedWithUserId: b.id, permission: 'edit', showDetails: true });

	const view = loadTripFor(b.id, t.id) as {
		owner: false;
		editor: true;
		trip: { notes: string | null; calendarToken: string | null; calendarTokenExpiresAt: string | null; publicToken: string | null };
		segments: Array<{ confirmationNumber: string | null; detailsJson: string | null }>;
	};
	expect(view.owner).toBe(false);
	expect(view.editor).toBe(true);
	expect(view.trip.notes).toBe('OWNER NOTES');
	expect(view.trip.calendarToken).toBeNull();
	expect(view.trip.calendarTokenExpiresAt).toBeNull();
	expect(view.trip.publicToken).toBeNull();
	expect(view.segments[0].confirmationNumber).toBe('CONF123');
	expect(view.segments[0].detailsJson).toBe('{"seat":"12A"}');
});

test('group edit share without details strips the same fields', () => {
	const a = makeUser(kit, { email: 'g-o@x.c', passwordHash: 'x', displayName: 'A' });
	const b = makeUser(kit, { email: 'g-b@x.c', passwordHash: 'x', displayName: 'B' });
	const { t } = seedPrivateTrip(a.id);
	const g = makeGroup(kit, a.id, 'fam');
	makeGroupMember(kit, g.id, b.id);
	makeShare(kit, { tripId: t.id, sharedWithGroupId: g.id, permission: 'edit', showDetails: false });

	const view = loadTripFor(b.id, t.id) as {
		owner: false;
		editor: true;
		trip: { notes: string | null; calendarToken: string | null; calendarTokenExpiresAt: string | null; publicToken: string | null };
		segments: Array<{ confirmationNumber: string | null; detailsJson: string | null }>;
	};
	expect(view.owner).toBe(false);
	expect(view.editor).toBe(true);
	expect(view.trip.notes).toBeNull();
	expect(view.trip.calendarToken).toBeNull();
	expect(view.trip.calendarTokenExpiresAt).toBeNull();
	expect(view.trip.publicToken).toBeNull();
	expect(view.segments[0].confirmationNumber).toBeNull();
	expect(view.segments[0].detailsJson).toBeNull();
});

test('owner sees the full trip including tokens and details', () => {
	const a = makeUser(kit, { email: 'o-a@x.c', passwordHash: 'x', displayName: 'A' });
	const { t } = seedPrivateTrip(a.id);

	const view = loadTripFor(a.id, t.id) as {
		owner: true;
		editor: true;
		trip: { notes: string | null; calendarToken: string | null; calendarTokenExpiresAt: string | null; publicToken: string | null };
		segments: Array<{ confirmationNumber: string | null; detailsJson: string | null }>;
	};
	expect(view.owner).toBe(true);
	expect(view.editor).toBe(true);
	expect(view.trip.notes).toBe('OWNER NOTES');
	expect(view.trip.calendarToken).toBe('cal-secret-1');
	expect(view.trip.calendarTokenExpiresAt).toBe('2027-01-01T00:00:00.000Z');
	expect(view.trip.publicToken).toBe('pub-secret-1');
	expect(view.segments[0].confirmationNumber).toBe('CONF123');
	expect(view.segments[0].detailsJson).toBe('{"seat":"12A"}');
});

test('view-only share without details keeps the stripped projection (regression guard)', () => {
	const a = makeUser(kit, { email: 'v-o@x.c', passwordHash: 'x', displayName: 'A' });
	const b = makeUser(kit, { email: 'v-b@x.c', passwordHash: 'x', displayName: 'B' });
	const { t } = seedPrivateTrip(a.id);
	makeShare(kit, { tripId: t.id, sharedWithUserId: b.id, permission: 'read', showDetails: false });

	const view = loadTripFor(b.id, t.id) as { owner: false; editor: false; trip: Record<string, any> };
	expect(view.owner).toBe(false);
	expect(view.editor).toBe(false);
	const json = JSON.stringify(view.trip);
	expect(json).not.toContain('CONF123');
	expect(json).not.toContain('12A');
	expect(json).not.toContain('cal-secret-1');
	expect(json).not.toContain('pub-secret-1');
	expect(json).not.toContain('OWNER NOTES');
});

test('stripping is non-destructive: stored rows keep notes, tokens, and segment details', () => {
	const a = makeUser(kit, { email: 'n-o@x.c', passwordHash: 'x', displayName: 'A' });
	const b = makeUser(kit, { email: 'n-b@x.c', passwordHash: 'x', displayName: 'B' });
	const { t, seg } = seedPrivateTrip(a.id);
	makeShare(kit, { tripId: t.id, sharedWithUserId: b.id, permission: 'edit', showDetails: false });
	loadTripFor(b.id, t.id);

	const stored = getTripById(t.id)!;
	expect(stored.notes).toBe('OWNER NOTES');
	expect(stored.calendarToken).toBe('cal-secret-1');
	expect(stored.calendarTokenExpiresAt).toBe('2027-01-01T00:00:00.000Z');
	expect(stored.publicToken).toBe('pub-secret-1');
	const storedSeg = getSegmentById(seg.id)!;
	expect(storedSeg.confirmationNumber).toBe('CONF123');
	expect(storedSeg.detailsJson).toBe('{"seat":"12A"}');

	const g = makeGroup(kit, a.id, 'group-no-details');
	makeGroupMember(kit, g.id, b.id);
	makeShare(kit, { tripId: t.id, sharedWithGroupId: g.id, permission: 'edit', showDetails: false });
	loadTripFor(b.id, t.id);
	expect(getTripById(t.id)!.notes).toBe('OWNER NOTES');
	expect(getSegmentById(seg.id)!.confirmationNumber).toBe('CONF123');
});

test('editor without details keeps stored notes and segment details on update', async () => {
	const a = makeUser(kit, { email: 'u-o@x.c', passwordHash: 'x', displayName: 'A' });
	const b = makeUser(kit, { email: 'u-b@x.c', passwordHash: 'x', displayName: 'B' });
	const { t, seg } = seedPrivateTrip(a.id);
	makeShare(kit, { tripId: t.id, sharedWithUserId: b.id, permission: 'edit', showDetails: false });

	const form = makeFormData({ name: 'Updated Trip', notes: '' });
	const event = {
		request: new Request(`http://localhost/trips/${t.id}/edit`, { method: 'POST', body: form }),
		params: { id: String(t.id) },
		locals: makeLocals({ id: b.id }),
		cookies: { set: vi.fn() },
		url: new URL(`http://localhost/trips/${t.id}/edit`)
	} as any;
	await expect(tripEditActions.save(event)).rejects.toMatchObject({ status: 303 });
	expect(getTripById(t.id)!.notes).toBe('OWNER NOTES');
	expect(getTripById(t.id)!.name).toBe('Updated Trip');

	updateSegment(b.id, t.id, seg.id, {
		title: 'UA1 Renamed',
		localStart: '2026-07-01T15:00:00',
		startTz: 'UTC'
	});
	const storedSeg = getSegmentById(seg.id)!;
	expect(storedSeg.title).toBe('UA1 Renamed');
	expect(storedSeg.confirmationNumber).toBe('CONF123');
	expect(storedSeg.detailsJson).toBe('{"seat":"12A"}');
});

test('owner can still overwrite notes and segment details on update', async () => {
	const a = makeUser(kit, { email: 'own-o@x.c', passwordHash: 'x', displayName: 'A' });
	const { t, seg } = seedPrivateTrip(a.id);

	const form = makeFormData({ name: 'Updated Trip', notes: 'new notes' });
	const event = {
		request: new Request(`http://localhost/trips/${t.id}/edit`, { method: 'POST', body: form }),
		params: { id: String(t.id) },
		locals: makeLocals({ id: a.id }),
		cookies: { set: vi.fn() },
		url: new URL(`http://localhost/trips/${t.id}/edit`)
	} as any;
	await expect(tripEditActions.save(event)).rejects.toMatchObject({ status: 303 });
	expect(getTripById(t.id)!.notes).toBe('new notes');

	updateSegment(a.id, t.id, seg.id, {
		title: 'UA1 Renamed',
		localStart: '2026-07-01T15:00:00',
		startTz: 'UTC',
		confirmationNumber: 'NEWCONF',
		details: { seat: '14C' }
	});
	const storedSeg = getSegmentById(seg.id)!;
	expect(storedSeg.confirmationNumber).toBe('NEWCONF');
	expect(storedSeg.detailsJson).toBe('{"seat":"14C"}');
});

test('duplicateTrip 404s for non-owner and copies details for the owner', () => {
	const a = makeUser(kit, { email: 'd-o@x.c', passwordHash: 'x', displayName: 'A' });
	const b = makeUser(kit, { email: 'd-b@x.c', passwordHash: 'x', displayName: 'B' });
	const { t } = seedPrivateTrip(a.id);
	makeShare(kit, { tripId: t.id, sharedWithUserId: b.id, permission: 'edit', showDetails: true });

	const tripCountBefore = kit.selectFrom(trips).executeSync().length;
	let err: any;
	try {
		duplicateTrip(b.id, t.id);
	} catch (e) {
		err = e;
	}
	expect(err?.status).toBe(404);
	expect(kit.selectFrom(trips).executeSync().length).toBe(tripCountBefore);

	const copy = duplicateTrip(a.id, t.id);
	expect(copy.id).not.toBe(t.id);
	expect(copy.notes).toBe('OWNER NOTES');
	expect(copy.baseCurrency).toBe(t.baseCurrency);
	expect(copy.calendarToken).toBeTruthy();
	expect(copy.calendarToken).not.toBe(t.calendarToken);
	const copySegs = kit.selectFrom(segments).where(eq(segments.trip_id, BigInt(copy.id))).executeSync();
	expect(copySegs).toHaveLength(1);
	expect(copySegs[0]!.confirmation_number).toBeNull();
	expect(copySegs[0]!.details_json).toBe('{"seat":"12A"}');
	expect(copySegs[0]!.status).toBe('planned');
	expect(copySegs[0]!.payment_status).toBe('quoted');
});

test('duplicateTrip keeps owner fidelity, strips booking identifiers, and arms flight reminders', () => {
	const owner = makeUser(kit, { email: 'dup-own@x.c', passwordHash: 'x', displayName: 'Owner' });
	const editor = makeUser(kit, { email: 'dup-ed@x.c', passwordHash: 'x', displayName: 'Editor' });
	const other = makeUser(kit, { email: 'dup-oth@x.c', passwordHash: 'x', displayName: 'Other' });
	const ownCard = makeCard(kit, owner.id, { nickname: 'Own card' });
	const foreignCard = makeCard(kit, other.id, { nickname: 'Foreign card' });
	const source = makeTrip(kit, owner.id, {
		name: 'Kyoto',
		notes: 'OWNER NOTES',
		baseCurrency: 'JPY',
		calendarToken: 'source-calendar-token',
		startDate: '2027-06-01',
		endDate: '2027-06-10'
	});
	makeShare(kit, { tripId: source.id, sharedWithUserId: editor.id, permission: 'edit', showDetails: true });

	const flight = makeSegment(kit, source.id, {
		type: 'flight',
		title: 'JL1',
		startAt: '2027-06-01T15:00:00.000Z',
		startTz: 'Asia/Tokyo',
		endAt: '2027-06-01T23:00:00.000Z',
		endTz: 'America/Los_Angeles',
		venue: 'Gate B12',
		meetingPoint: 'Check-in desk',
		meetingAt: '2027-06-01T12:30:00.000Z',
		status: 'completed',
		paymentStatus: 'fully_paid',
		confirmationNumber: 'OLDCONF',
		cardId: ownCard.id,
		detailsJson: JSON.stringify({
			seat: '12A',
			departAirport: 'NRT',
			recordLocator: 'ABC123',
			pnr: 'PNR9',
			confirmationNumber: 'HIDE',
			bookingInfo: { site: 'airline.example', reference: 'REF1' }
		})
	});
	kit.updateTable(segments).set({ day_sort_order: 4n }).where(eq(segments.id, BigInt(flight.id))).executeSync();

	const hotel = makeSegment(kit, source.id, {
		type: 'hotel',
		title: 'Inn',
		startAt: '2027-06-01T18:00:00.000Z',
		startTz: 'Europe/Paris',
		endAt: '2027-06-10T02:00:00.000Z',
		status: 'checked_in',
		paymentStatus: 'deposit_paid',
		confirmationNumber: 'HOTEL1',
		cardId: foreignCard.id,
		detailsJson: JSON.stringify({
			notes: 'quiet room',
			booking_ref: 'H-9',
			bookingInfo: { reference: 'ONLY' }
		})
	});

	const tripCountBefore = kit.selectFrom(trips).executeSync().length;
	let err: any;
	try {
		duplicateTrip(editor.id, source.id);
	} catch (e) {
		err = e;
	}
	expect(err?.status).toBe(404);
	expect(kit.selectFrom(trips).executeSync().length).toBe(tripCountBefore);

	const copy = duplicateTrip(owner.id, source.id);
	expect(copy.id).not.toBe(source.id);
	expect(copy.notes).toBe('OWNER NOTES');
	expect(copy.baseCurrency).toBe('JPY');
	expect(copy.calendarToken).toBeTruthy();
	expect(copy.calendarToken).not.toBe(source.calendarToken);

	const copySegs = kit.selectFrom(segments).where(eq(segments.trip_id, BigInt(copy.id))).executeSync();
	expect(copySegs).toHaveLength(2);
	const flightCopy = copySegs.find((row) => row.title === 'JL1')!;
	const hotelCopy = copySegs.find((row) => row.title === 'Inn')!;

	expect(flightCopy.end_tz).toBe('America/Los_Angeles');
	expect(flightCopy.venue).toBe('Gate B12');
	expect(flightCopy.meeting_point).toBe('Check-in desk');
	expect(flightCopy.meeting_at).toBe('2027-06-01T12:30:00.000Z');
	expect(Number(flightCopy.day_sort_order)).toBe(4);
	expect(flightCopy.status).toBe('planned');
	expect(flightCopy.payment_status).toBe('quoted');
	expect(flightCopy.confirmation_number).toBeNull();
	expect(Number(flightCopy.card_id)).toBe(ownCard.id);
	const flightDetails = JSON.parse(String(flightCopy.details_json));
	expect(flightDetails).toEqual({
		seat: '12A',
		departAirport: 'NRT',
		bookingInfo: { site: 'airline.example' }
	});

	expect(hotelCopy.end_tz).toBe('Europe/Paris');
	expect(hotelCopy.day_sort_order).toBeNull();
	expect(hotelCopy.status).toBe('planned');
	expect(hotelCopy.payment_status).toBe('quoted');
	expect(hotelCopy.confirmation_number).toBeNull();
	expect(hotelCopy.card_id).toBeNull();
	expect(JSON.parse(String(hotelCopy.details_json))).toEqual({ notes: 'quiet room' });
	expect(hotel.id).not.toBe(hotelCopy.id);

	const pending = kit
		.selectFrom(reminders)
		.executeSync()
		.filter(
			(row) =>
				row.kind === 'flight_checkin' &&
				row.status === 'pending' &&
				row.ref_type === 'segment' &&
				Number(row.ref_id) === Number(flightCopy.id)
		);
	expect(pending).toHaveLength(1);

	const audits = kit
		.selectFrom(auditLogs)
		.where(eq(auditLogs.action, 'trip_duplicate'))
		.executeSync()
		.filter((row) => Number(row.entity_id) === copy.id);
	expect(audits).toHaveLength(1);
	expect(audits[0]!.entity_type).toBe('trip');
	expect(Number(audits[0]!.user_id)).toBe(owner.id);
	const meta =
		typeof audits[0]!.meta_json === 'string' ? JSON.parse(audits[0]!.meta_json) : audits[0]!.meta_json;
	expect(meta).toEqual({ sourceTripId: source.id, segmentCount: 2 });
});

test('trip list matches a tag that contains reserved characters, ignoring case', () => {
	const a = makeUser(kit, { email: 'tag-res@x.c', passwordHash: 'x', displayName: 'A' });
	makeTrip(kit, a.id, {
		name: 'Lab Week',
		startDate: '2030-07-01',
		tags: JSON.stringify(['R&D #1+2'])
	});
	makeTrip(kit, a.id, {
		name: 'Leisure',
		startDate: '2030-08-01',
		tags: JSON.stringify(['leisure'])
	});

	const result = load(event(a, '?tag=r%26d%20%231%2B2')) as any;
	expect(result.tag).toBe('r&d #1+2');
	expect(result.trips.map((t: any) => t.name)).toEqual(['Lab Week']);
});

test('trip list load keeps archived, favorites, status, query, and tag together', () => {
	const owner = makeUser(kit, { email: 'combo-o@x.c', passwordHash: 'x', displayName: 'Owner' });
	const viewer = makeUser(kit, { email: 'combo-v@x.c', passwordHash: 'x', displayName: 'Viewer' });
	const editor = makeUser(kit, { email: 'combo-e@x.c', passwordHash: 'x', displayName: 'Editor' });
	const tag = JSON.stringify(['R&D #1+2']);

	const archived = makeTrip(kit, owner.id, {
		name: 'Shelf Trip',
		startDate: '2030-06-01',
		endDate: '2030-06-10',
		status: 'booked',
		archived: true,
		tags: tag
	});
	makeSegment(kit, archived.id, { title: 'Ignore me', venue: 'Copper Hall', cityName: 'Oslo' });

	makeTrip(kit, owner.id, {
		name: 'Active decoy',
		startDate: '2030-06-01',
		endDate: '2030-06-10',
		status: 'booked',
		tags: tag
	});
	const shared = makeTrip(kit, owner.id, {
		name: 'Shared Shelf',
		startDate: '2030-07-01',
		endDate: '2030-07-10',
		status: 'booked',
		archived: true,
		tags: tag
	});
	makeSegment(kit, shared.id, {
		title: 'Walk',
		venue: 'Birch Lodge',
		cityName: 'Bergen',
		confirmationNumber: 'NO-LEAK-44'
	});
	makeShare(kit, { tripId: shared.id, sharedWithUserId: viewer.id, permission: 'read' });
	makeShare(kit, {
		tripId: shared.id,
		sharedWithUserId: editor.id,
		permission: 'edit',
		showDetails: true
	});

	const favorite = makeTrip(kit, owner.id, {
		name: 'Star Trip',
		startDate: '2030-08-01',
		endDate: '2030-08-10',
		status: 'planning',
		favorite: true,
		tags: tag
	});
	makeSegment(kit, favorite.id, { title: 'Deck time', venue: 'Maple Deck', cityName: 'Quebec' });
	makeTrip(kit, owner.id, {
		name: 'Booked favorite',
		startDate: '2030-09-01',
		status: 'booked',
		favorite: true,
		tags: tag
	});

	const archivedUrl =
		'?filter=archived&status=booked&q=birch%20lodge&tag=r%26d%20%231%2B2&sort=name&order=desc';
	const forViewer = load(event(viewer, archivedUrl)) as any;
	expect(forViewer.filter).toBe('archived');
	expect(forViewer.status).toBe('booked');
	expect(forViewer.q).toBe('birch lodge');
	expect(forViewer.tag).toBe('r&d #1+2');
	expect(forViewer.sort).toBe('name');
	expect(forViewer.order).toBe('desc');
	expect(forViewer.trips.map((t: any) => t.id)).toEqual([shared.id]);

	const forOwnerCity = load(event(owner, '?filter=archived&status=booked&q=oslo&tag=R%26D%20%231%2B2')) as any;
	expect(forOwnerCity.filter).toBe('archived');
	expect(forOwnerCity.status).toBe('booked');
	expect(forOwnerCity.q).toBe('oslo');
	expect(forOwnerCity.tag).toBe('R&D #1+2');
	expect(forOwnerCity.trips.map((t: any) => t.name)).toEqual(['Shelf Trip']);

	const forOwnerVenue = load(
		event(owner, '?filter=archived&status=booked&q=copper%20hall&tag=r%26d%20%231%2B2')
	) as any;
	expect(forOwnerVenue.trips.map((t: any) => t.name)).toEqual(['Shelf Trip']);

	const favorites = load(
		event(owner, '?filter=favorites&status=planning&q=quebec&tag=r%26d%20%231%2B2&sort=name&order=asc')
	) as any;
	expect(favorites.filter).toBe('favorites');
	expect(favorites.status).toBe('planning');
	expect(favorites.q).toBe('quebec');
	expect(favorites.tag).toBe('r&d #1+2');
	expect(favorites.sort).toBe('name');
	expect(favorites.order).toBe('asc');
	expect(favorites.trips.map((t: any) => t.name)).toEqual(['Star Trip']);

	expect((load(event(viewer, '?q=NO-LEAK-44')) as any).trips).toEqual([]);
	expect((load(event(editor, '?filter=archived&q=NO-LEAK-44')) as any).trips).toEqual([]);
});

test('trips page form and links keep filter, status, and encoded tags', () => {
	const source = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
	expect(source).toContain('<form method="GET" action="/trips"');
	expect(source).toContain("{#if data.filter && data.filter !== 'active'}");
	expect(source).toContain('<input type="hidden" name="filter" value={data.filter} />');
	expect(source).toContain('{#if data.status}');
	expect(source).toContain('<input type="hidden" name="status" value={data.status} />');
	expect(source).toContain("searchHref({ filter: 'active' })");
	expect(source).toContain("searchHref({ filter: 'archived' })");
	expect(source).toContain("searchHref({ filter: 'favorites' })");
	expect(source).toContain("searchHref({ status: 'completed' })");
	expect(source).toContain("const activeTagLower = $derived(data.tag?.trim().toLowerCase() ?? '');");
	expect(source).toContain('activeTagLower === tag.toLowerCase()');
	expect(source).toContain('href={searchHref({ tag: active ? null : tag })}');
	expect(source).toContain("aria-current={active ? 'true' : undefined}");
	expect(source).toContain("active ? 'badge-brand' : 'badge-slate'");
	expect(source).not.toContain('?filter=');
	expect(source).not.toContain('?tag={tag}');
});
