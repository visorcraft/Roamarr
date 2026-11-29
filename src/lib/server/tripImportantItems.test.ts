import { test, expect, vi, beforeEach } from 'vitest';

const ctx = vi.hoisted(() => ({ kit: null as never }));
vi.mock('./db', async () => {
	const { freshDb } = await import('../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

import {
	addImportantItem,
	addImportantItemAction,
	deleteImportantItem,
	deleteImportantItemAction,
	listImportantItems
} from './tripImportantItems';
import { tripImportantItems, tripCompanions, trips, users } from './db/mongrelSchema';
import { eq } from '@visorcraft/mongreldb-kit';
import {
	makeSyncedUser,
	makeSyncedTrip,
	makeSyncedCompanion
} from '../../../tests/helpers';

function getKit() {
	return (ctx as { kit: import('@visorcraft/mongreldb-kit').KitDatabase }).kit;
}

beforeEach(() => {
	const kit = getKit();
	kit.deleteFrom(tripImportantItems).executeSync();
	kit.deleteFrom(tripCompanions).executeSync();
	kit.deleteFrom(trips).executeSync();
	kit.deleteFrom(users).executeSync();
});

function seed() {
	const kit = getKit();
	const u = makeSyncedUser(kit, { email: 'ii@x.c' });
	const t = makeSyncedTrip(kit, { ownerId: u.id, name: 'T' });
	const c = makeSyncedCompanion(kit, { tripId: t.id, name: 'Alex', category: 'adult' });
	const other = makeSyncedUser(kit, { email: 'oth@x.c' });
	return { kit, u, t, c, other };
}

test('addImportantItem creates a tracked item with companion name', () => {
	const { kit, u, t, c } = seed();
	const item = addImportantItem(u.id, t.id, {
		name: 'Passport',
		companionId: c.id,
		serialNumber: 'ABC123',
		trackerId: 'tile-1',
		notes: 'In carry-on'
	});
	expect(item.name).toBe('Passport');
	expect(item.serialNumber).toBe('ABC123');

	const rows = listImportantItems(t.id);
	expect(rows).toHaveLength(1);
	expect(rows[0].companionName).toBe('Alex');
	expect(kit.selectFrom(tripImportantItems).where(eq(tripImportantItems.id, BigInt(item.id))).executeSync()[0]).toBeTruthy();
});

test('addImportantItem rejects unknown companion', () => {
	const { u, t } = seed();
	expect(() => addImportantItem(u.id, t.id, { name: 'X', companionId: 999 })).toThrowError(
		expect.objectContaining({ status: 400 })
	);
});

test('addImportantItem without companion is allowed', () => {
	const { u, t } = seed();
	const item = addImportantItem(u.id, t.id, { name: 'Phone' });
	expect(item.companionId).toBeNull();
	expect(listImportantItems(t.id)[0].companionName).toBeNull();
});

test('deleteImportantItem removes the row', () => {
	const { kit, u, t } = seed();
	const item = addImportantItem(u.id, t.id, { name: 'Keys' });
	deleteImportantItem(u.id, t.id, item.id);
	expect(kit.selectFrom(tripImportantItems).where(eq(tripImportantItems.id, BigInt(item.id))).executeSync()[0]).toBeUndefined();
});

test('non-editor cannot mutate important items', () => {
	const { u, t, other } = seed();
	const item = addImportantItem(u.id, t.id, { name: 'A' });
	expect(() => addImportantItem(other.id, t.id, { name: 'B' })).toThrow();
	expect(() => deleteImportantItem(other.id, t.id, item.id)).toThrow();
});

test('addImportantItem stores blank optional strings as null', () => {
	const { u, t } = seed();
	const item = addImportantItem(u.id, t.id, {
		name: '  Phone  ',
		serialNumber: '  ',
		trackerId: '',
		notes: '   '
	});
	expect(item.name).toBe('Phone');
	expect(item.serialNumber).toBeNull();
	expect(item.trackerId).toBeNull();
	expect(item.notes).toBeNull();
});

function formEvent(user: { id: number }, tripId: number, body: FormData) {
	return {
		locals: { user },
		params: { id: String(tripId) },
		request: new Request(`http://localhost/trips/${tripId}`, { method: 'POST', body })
	} as never;
}

test('addImportantItemAction returns fail(400) for invalid input and redirects to the prep tab', async () => {
	const { u, t, c } = seed();
	const blank = new FormData();
	blank.set('name', ' ');
	const invalid = await addImportantItemAction(formEvent(u, t.id, blank));
	expect(invalid).toMatchObject({ status: 400, data: { error: expect.any(String), errors: { name: expect.any(String) } } });

	const stranger = new FormData();
	stranger.set('name', 'Keys');
	stranger.set('companionId', '999');
	const missing = await addImportantItemAction(formEvent(u, t.id, stranger));
	expect(missing).toMatchObject({ status: 400, data: { errors: { companionId: expect.any(String) } } });

	const ok = new FormData();
	ok.set('name', 'Passport');
	ok.set('companionId', String(c.id));
	ok.set('serialNumber', ' ');
	ok.set('trackerId', '');
	ok.set('notes', '  ');
	await expect(addImportantItemAction(formEvent(u, t.id, ok))).rejects.toMatchObject({
		status: 303,
		location: `/trips/${t.id}?tab=prep#prep`
	});
	const rows = listImportantItems(t.id);
	expect(rows).toHaveLength(1);
	expect(rows[0].serialNumber).toBeNull();
	expect(rows[0].notes).toBeNull();

	const remove = new FormData();
	remove.set('itemId', String(rows[0].id));
	await expect(deleteImportantItemAction(formEvent(u, t.id, remove))).rejects.toMatchObject({
		status: 303,
		location: `/trips/${t.id}?tab=prep#prep`
	});
});
