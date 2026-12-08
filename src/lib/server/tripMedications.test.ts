import { test, expect, vi, beforeEach } from 'vitest';

const ctx = vi.hoisted(() => ({ kit: null as never }));
vi.mock('./db', async () => {
	const { freshDb } = await import('../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

import { addMedication, addMedicationAction, deleteMedication, deleteMedicationAction, listMedications } from './tripMedications';
import { tripMedications, tripCompanions, trips, users } from './db/mongrelSchema';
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
	kit.deleteFrom(tripMedications).executeSync();
	kit.deleteFrom(tripCompanions).executeSync();
	kit.deleteFrom(trips).executeSync();
	kit.deleteFrom(users).executeSync();
});

function seed() {
	const kit = getKit();
	const u = makeSyncedUser(kit, { email: 'med@x.c' });
	const t = makeSyncedTrip(kit, { ownerId: u.id, name: 'T' });
	const c = makeSyncedCompanion(kit, { tripId: t.id, name: 'Sam', category: 'child' });
	const other = makeSyncedUser(kit, { email: 'oth@x.c' });
	return { kit, u, t, c, other };
}

test('addMedication creates a schedule with companion name', () => {
	const { kit, u, t, c } = seed();
	const med = addMedication(u.id, t.id, {
		name: 'Claritin',
		companionId: c.id,
		dosage: '5mg',
		schedule: 'daily',
		startsAt: '2026-07-01T09:00:00Z',
		endsAt: '2026-07-10T09:00:00Z',
		notes: 'With breakfast'
	});
	expect(med.name).toBe('Claritin');
	expect(med.companionId).toBe(c.id);

	const rows = listMedications(t.id);
	expect(rows).toHaveLength(1);
	expect(rows[0].companionName).toBe('Sam');
	expect(kit.selectFrom(tripMedications).where(eq(tripMedications.id, BigInt(med.id))).executeSync()[0]).toBeTruthy();
});

test('addMedication rejects unknown companion', () => {
	const { u, t } = seed();
	expect(() => addMedication(u.id, t.id, { name: 'X', companionId: 999 })).toThrowError(
		expect.objectContaining({ status: 400 })
	);
});

test('addMedication without companion is allowed', () => {
	const { u, t } = seed();
	const med = addMedication(u.id, t.id, { name: 'Advil' });
	expect(med.companionId).toBeNull();
	expect(listMedications(t.id)[0].companionName).toBeNull();
});

test('deleteMedication removes the schedule', () => {
	const { kit, u, t } = seed();
	const med = addMedication(u.id, t.id, { name: 'Zyrtec' });
	deleteMedication(u.id, t.id, med.id);
	expect(kit.selectFrom(tripMedications).where(eq(tripMedications.id, BigInt(med.id))).executeSync()[0]).toBeUndefined();
});

test('non-editor cannot mutate medications', () => {
	const { u, t, other } = seed();
	const med = addMedication(u.id, t.id, { name: 'A' });
	expect(() => addMedication(other.id, t.id, { name: 'B' })).toThrow();
	expect(() => deleteMedication(other.id, t.id, med.id)).toThrow();
});

test('addMedication stores blank optional strings as null', () => {
	const { u, t } = seed();
	const med = addMedication(u.id, t.id, {
		name: '  Ibuprofen  ',
		dosage: '   ',
		schedule: '',
		startsAt: ' ',
		endsAt: '',
		notes: '  '
	});
	expect(med.name).toBe('Ibuprofen');
	expect(med.dosage).toBeNull();
	expect(med.schedule).toBeNull();
	expect(med.startsAt).toBeNull();
	expect(med.endsAt).toBeNull();
	expect(med.notes).toBeNull();
});

test('addMedication rejects an end before the start, including wall time in a profile zone', () => {
	const { u, t } = seed();
	expect(() =>
		addMedication(u.id, t.id, {
			name: 'X',
			startsAt: '2026-07-10T10:00:00Z',
			endsAt: '2026-07-10T09:00:00Z'
		})
	).toThrowError(expect.objectContaining({ status: 400 }));
	expect(() =>
		addMedication(
			u.id,
			t.id,
			{ name: 'X', startsAt: '2026-07-10T09:00', endsAt: '2026-07-10T08:00' },
			'America/Chicago'
		)
	).toThrowError(expect.objectContaining({ status: 400 }));
	const same = addMedication(u.id, t.id, {
		name: 'Y',
		startsAt: '2026-07-10T10:00:00Z',
		endsAt: '2026-07-10T10:00:00Z'
	});
	expect(same.endsAt).toBe('2026-07-10T10:00:00Z');
});

test('addMedication stores offset-less wall time as UTC in the caller zone', () => {
	const { u, t } = seed();
	const med = addMedication(
		u.id,
		t.id,
		{ name: 'Claritin', startsAt: '2026-07-10T09:00', endsAt: '2026-07-10T21:00' },
		'America/Chicago'
	);
	expect(med.startsAt).toBe('2026-07-10T14:00:00.000Z');
	expect(med.endsAt).toBe('2026-07-11T02:00:00.000Z');
});

function formEvent(user: { id: number; timezone?: string }, tripId: number, body: FormData) {
	return {
		locals: { user },
		params: { id: String(tripId) },
		request: new Request(`http://localhost/trips/${tripId}`, { method: 'POST', body })
	} as never;
}

test('addMedicationAction returns fail(400) for invalid input and redirects to the prep tab', async () => {
	const { u, t, c } = seed();
	const blank = new FormData();
	blank.set('name', ' ');
	const invalid = await addMedicationAction(formEvent(u, t.id, blank));
	expect(invalid).toMatchObject({ status: 400, data: { error: expect.any(String), errors: { name: expect.any(String) } } });

	const inverted = new FormData();
	inverted.set('name', 'Claritin');
	inverted.set('startsAt', '2026-07-10T09:00');
	inverted.set('endsAt', '2026-07-10T08:00');
	const chicago = { ...u, timezone: 'America/Chicago' };
	const order = await addMedicationAction(formEvent(chicago, t.id, inverted));
	expect(order).toMatchObject({
		status: 400,
		data: { errors: { endsAt: 'endsAt must be on or after startsAt' } }
	});

	const stranger = new FormData();
	stranger.set('name', 'Claritin');
	stranger.set('companionId', '999');
	const missing = await addMedicationAction(formEvent(u, t.id, stranger));
	expect(missing).toMatchObject({ status: 400, data: { errors: { companionId: expect.any(String) } } });

	const ok = new FormData();
	ok.set('name', 'Claritin');
	ok.set('companionId', String(c.id));
	ok.set('dosage', ' ');
	ok.set('startsAt', '2026-07-10T09:00');
	ok.set('notes', ' ');
	await expect(addMedicationAction(formEvent(chicago, t.id, ok))).rejects.toMatchObject({
		status: 303,
		location: `/trips/${t.id}?tab=prep#prep`
	});
	const rows = listMedications(t.id);
	expect(rows).toHaveLength(1);
	expect(rows[0].dosage).toBeNull();
	expect(rows[0].notes).toBeNull();
	expect(rows[0].startsAt).toBe('2026-07-10T14:00:00.000Z');

	const remove = new FormData();
	remove.set('medicationId', String(rows[0].id));
	await expect(deleteMedicationAction(formEvent(u, t.id, remove))).rejects.toMatchObject({
		status: 303,
		location: `/trips/${t.id}?tab=prep#prep`
	});
});
