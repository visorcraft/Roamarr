import { test, expect, vi } from 'vitest';

const ctx = vi.hoisted(() => ({ kit: null as never }));
vi.mock('./db', async () => {
	const { freshDb } = await import('../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

import {
	listJournalEntries,
	createJournalEntry,
	modifyJournalEntry,
	removeJournalEntry,
	addJournalEntry,
	updateJournalEntry,
	deleteJournalEntry
} from './tripJournal';
import { tripJournalEntries, tripShares, auditLogs } from './db/mongrelSchema';
import { and, eq } from '@visorcraft/mongreldb-kit';
import { DateTime } from 'luxon';
import type { RequestEvent } from '@sveltejs/kit';
import { makeSyncedUser, makeSyncedTrip } from '../../../tests/helpers';
import { currentTripRev, subscribeUser } from './eventBus';

function getKit() {
	return (ctx as { kit: import('@visorcraft/mongreldb-kit').KitDatabase }).kit;
}

function makeEvent(
	user: { id: number; email: string },
	params: Record<string, string>,
	values: Record<string, string>
): RequestEvent {
	const form = new FormData();
	for (const [key, value] of Object.entries(values)) {
		form.append(key, value);
	}
	return {
		locals: { user } as App.Locals,
		params,
		request: { formData: async () => form } as unknown as Request
	} as RequestEvent;
}

test('listJournalEntries sorts by entryDate descending', () => {
	const kit = getKit();
	const u = makeSyncedUser(kit, { email: 'j1@x.c' });
	const t = makeSyncedTrip(kit, { ownerId: u.id, name: 'T' });
	createJournalEntry(u.id, t.id, {
		entryDate: '2026-06-10',
		title: 'Older',
		body: 'Body older'
	});
	createJournalEntry(u.id, t.id, {
		entryDate: '2026-06-12',
		title: 'Newer',
		body: 'Body newer'
	});
	createJournalEntry(u.id, t.id, {
		entryDate: '2026-06-12',
		title: 'Same day second',
		body: 'Body same'
	});

	const entries = listJournalEntries(t.id);
	expect(entries.map((e) => e.title)).toEqual(['Same day second', 'Newer', 'Older']);
});

test('createJournalEntry inserts entry and logs audit', () => {
	const kit = getKit();
	const u = makeSyncedUser(kit, { email: 'j2@x.c' });
	const t = makeSyncedTrip(kit, { ownerId: u.id, name: 'T' });
	const entry = createJournalEntry(u.id, t.id, {
		entryDate: '2026-06-15',
		title: 'Day one',
		body: 'We arrived safely.'
	});
	expect(entry.tripId).toBe(t.id);
	expect(entry.entryDate).toBe('2026-06-15');
	expect(entry.title).toBe('Day one');
	expect(entry.body).toBe('We arrived safely.');
	expect(kit.selectFrom(tripJournalEntries).where(eq(tripJournalEntries.id, BigInt(entry.id))).executeSync()[0]).toBeDefined();

	const audit = kit.selectFrom(auditLogs).where(eq(auditLogs.entity_id, BigInt(entry.id))).executeSync()[0];
	expect(audit).toBeDefined();
	expect(audit?.action).toBe('create');
	expect(audit?.entity_type).toBe('journal_entry');
});

test('createJournalEntry rejects viewers and non-members', () => {
	const kit = getKit();
	const owner = makeSyncedUser(kit, { email: 'j3-owner@x.c' });
	const viewer = makeSyncedUser(kit, { email: 'j3-viewer@x.c' });
	const stranger = makeSyncedUser(kit, { email: 'j3-stranger@x.c' });
	const t = makeSyncedTrip(kit, { ownerId: owner.id, name: 'T' });
	kit.insertInto(tripShares).values({
		trip_id: BigInt(t.id),
		shared_with_user_id: BigInt(viewer.id),
		permission: 'read'
	} as never).executeSync();

	expect(() =>
		createJournalEntry(viewer.id, t.id, {
			entryDate: '2026-06-15',
			title: 'X',
			body: 'Y'
		})
	).toThrow();
	expect(() =>
		createJournalEntry(stranger.id, t.id, {
			entryDate: '2026-06-15',
			title: 'X',
			body: 'Y'
		})
	).toThrow();
});

test('createJournalEntry allows shared editors', () => {
	const kit = getKit();
	const owner = makeSyncedUser(kit, { email: 'j4-owner@x.c' });
	const editor = makeSyncedUser(kit, { email: 'j4-editor@x.c' });
	const t = makeSyncedTrip(kit, { ownerId: owner.id, name: 'T' });
	kit.insertInto(tripShares).values({
		trip_id: BigInt(t.id),
		shared_with_user_id: BigInt(editor.id),
		permission: 'edit'
	} as never).executeSync();

	const entry = createJournalEntry(editor.id, t.id, {
		entryDate: '2026-06-15',
		title: 'Editor note',
		body: 'Shared editor can write.'
	});
	expect(entry.title).toBe('Editor note');
});

test('modifyJournalEntry updates fields and updatedAt', () => {
	const kit = getKit();
	const u = makeSyncedUser(kit, { email: 'j5@x.c' });
	const t = makeSyncedTrip(kit, { ownerId: u.id, name: 'T' });
	const entry = createJournalEntry(u.id, t.id, {
		entryDate: '2026-06-15',
		title: 'Original',
		body: 'Original body'
	});
	const updated = modifyJournalEntry(u.id, entry.id, {
		entryDate: '2026-06-16',
		title: 'Updated',
		body: 'Updated body'
	});
	expect(updated.entryDate).toBe('2026-06-16');
	expect(updated.title).toBe('Updated');
	expect(updated.body).toBe('Updated body');
	const originalTime = DateTime.fromISO(entry.updatedAt, { zone: 'utc' }).toMillis();
	const updatedTime = DateTime.fromISO(updated.updatedAt).toMillis();
	expect(updatedTime).toBeGreaterThanOrEqual(originalTime);
});

test('modifyJournalEntry rejects non-editors', () => {
	const kit = getKit();
	const owner = makeSyncedUser(kit, { email: 'j6-owner@x.c' });
	const viewer = makeSyncedUser(kit, { email: 'j6-viewer@x.c' });
	const t = makeSyncedTrip(kit, { ownerId: owner.id, name: 'T' });
	const entry = createJournalEntry(owner.id, t.id, {
		entryDate: '2026-06-15',
		title: 'X',
		body: 'Y'
	});
	kit.insertInto(tripShares).values({
		trip_id: BigInt(t.id),
		shared_with_user_id: BigInt(viewer.id),
		permission: 'read'
	} as never).executeSync();

	expect(() => modifyJournalEntry(viewer.id, entry.id, { title: 'Hacked' })).toThrow();
});

test('removeJournalEntry deletes entry and logs audit', () => {
	const kit = getKit();
	const u = makeSyncedUser(kit, { email: 'j7@x.c' });
	const t = makeSyncedTrip(kit, { ownerId: u.id, name: 'T' });
	const entry = createJournalEntry(u.id, t.id, {
		entryDate: '2026-06-15',
		title: 'To delete',
		body: 'Body'
	});
	removeJournalEntry(u.id, entry.id);
	expect(kit.selectFrom(tripJournalEntries).where(eq(tripJournalEntries.id, BigInt(entry.id))).executeSync()[0]).toBeUndefined();
	const audit = kit
		.selectFrom(auditLogs)
		.where(and(eq(auditLogs.entity_id, BigInt(entry.id)), eq(auditLogs.action, 'delete')))
		.executeSync()[0];
	expect(audit).toBeDefined();
	expect(audit?.entity_type).toBe('journal_entry');
});

test('addJournalEntry action validates and redirects', async () => {
	const kit = getKit();
	const u = makeSyncedUser(kit, { email: 'j8@x.c' });
	const t = makeSyncedTrip(kit, { ownerId: u.id, name: 'T' });
	const event = makeEvent(u, { id: String(t.id) }, {
		entryDate: '2026-06-20',
		title: 'Action title',
		body: 'Action body'
	});
	await expect(addJournalEntry(event)).rejects.toMatchObject({ status: 303, location: `/trips/${t.id}?tab=notes#notes` });
	expect(listJournalEntries(t.id).map((e) => e.title)).toContain('Action title');
});

test('addJournalEntry action returns fail for invalid input', async () => {
	const kit = getKit();
	const u = makeSyncedUser(kit, { email: 'j9@x.c' });
	const t = makeSyncedTrip(kit, { ownerId: u.id, name: 'T' });
	const event = makeEvent(u, { id: String(t.id) }, {
		entryDate: '',
		title: '',
		body: ''
	});
	const result = await addJournalEntry(event);
	expect(result?.status).toBe(400);
	expect((result as unknown as { data: { error: string } }).data.error).toBe('Please fix the highlighted fields.');
});

test('updateJournalEntry action saves edited notes', async () => {
	const kit = getKit();
	const u = makeSyncedUser(kit, { email: 'j-update@x.c' });
	const t = makeSyncedTrip(kit, { ownerId: u.id, name: 'T' });
	const entry = createJournalEntry(u.id, t.id, {
		entryDate: '2026-06-20',
		title: 'Before',
		body: 'Old body'
	});
	const event = makeEvent(u, { id: String(t.id) }, {
		entryId: String(entry.id),
		entryDate: '2026-06-21',
		title: 'After',
		body: 'New body'
	});
	await expect(updateJournalEntry(event)).rejects.toMatchObject({ status: 303, location: `/trips/${t.id}?tab=notes#notes` });
	expect(listJournalEntries(t.id)[0]).toMatchObject({ entryDate: '2026-06-21', title: 'After', body: 'New body' });
});

test('deleteJournalEntry action deletes and redirects', async () => {
	const kit = getKit();
	const u = makeSyncedUser(kit, { email: 'j10@x.c' });
	const t = makeSyncedTrip(kit, { ownerId: u.id, name: 'T' });
	const entry = createJournalEntry(u.id, t.id, {
		entryDate: '2026-06-20',
		title: 'Delete me',
		body: 'Body'
	});
	const event = makeEvent(u, { id: String(t.id) }, { entryId: String(entry.id) });
	await expect(deleteJournalEntry(event)).rejects.toMatchObject({ status: 303, location: `/trips/${t.id}?tab=notes#notes` });
	expect(listJournalEntries(t.id)).toHaveLength(0);
});

test('journal service mutations publish exactly once', () => {
	const kit = getKit();
	const owner = makeSyncedUser(kit, { email: 'j-pub-owner@x.c' });
	const viewer = makeSyncedUser(kit, { email: 'j-pub-viewer@x.c' });
	const stranger = makeSyncedUser(kit, { email: 'j-pub-stranger@x.c' });
	const t = makeSyncedTrip(kit, { ownerId: owner.id, name: 'T' });
	kit.insertInto(tripShares).values({
		trip_id: BigInt(t.id),
		shared_with_user_id: BigInt(viewer.id),
		permission: 'read'
	} as never).executeSync();

	const events: Array<{ type: string; id: number }> = [];
	const unsubscribe = subscribeUser(owner.id, (e) => events.push(e as never));
	expect(unsubscribe).toBeTypeOf('function');

	let before = currentTripRev(t.id);
	const entry = createJournalEntry(owner.id, t.id, {
		entryDate: '2026-06-15',
		title: 'X',
		body: 'Y'
	});
	expect(currentTripRev(t.id) - before).toBe(1);

	before = currentTripRev(t.id);
	modifyJournalEntry(owner.id, entry.id, { title: 'Updated' });
	expect(currentTripRev(t.id) - before).toBe(1);

	before = currentTripRev(t.id);
	removeJournalEntry(owner.id, entry.id);
	expect(currentTripRev(t.id) - before).toBe(1);

	before = currentTripRev(t.id);
	createJournalEntry(owner.id, t.id, {
		entryDate: '2026-06-16',
		title: 'Second',
		body: 'Body'
	});
	expect(currentTripRev(t.id) - before).toBe(1);

	const entry2 = createJournalEntry(owner.id, t.id, {
		entryDate: '2026-06-17',
		title: 'Third',
		body: 'Body'
	});
	before = currentTripRev(t.id);
	expect(() =>
		createJournalEntry(viewer.id, t.id, { entryDate: '2026-06-17', title: 'X', body: 'Y' })
	).toThrow();
	expect(() => modifyJournalEntry(viewer.id, entry2.id, { title: 'Hacked' })).toThrow();
	expect(() => removeJournalEntry(viewer.id, entry2.id)).toThrow();
	expect(() =>
		createJournalEntry(stranger.id, t.id, { entryDate: '2026-06-17', title: 'X', body: 'Y' })
	).toThrow();
	expect(currentTripRev(t.id) - before).toBe(0);

	expect(events.filter((e) => e.type === 'trip' && e.id === t.id)).toHaveLength(5);
	unsubscribe!();
});
