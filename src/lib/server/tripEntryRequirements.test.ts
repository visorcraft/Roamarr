import { test, expect, vi, beforeEach } from 'vitest';

const ctx = vi.hoisted(() => ({ kit: null as never }));
vi.mock('./db', async () => {
	const { freshDb } = await import('../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

import {
	addEntryRequirement,
	addEntryRequirementAction,
	deleteEntryRequirement,
	deleteEntryRequirementAction,
	listEntryRequirements,
	patchEntryRequirement,
	updateEntryRequirementStatus,
	updateEntryRequirementStatusAction
} from './tripEntryRequirements';
import { tripEntryRequirements, trips, users } from './db/mongrelSchema';
import { eq, type KitDatabase } from '@visorcraft/mongreldb-kit';
import { makeSyncedUser, makeSyncedTrip } from '../../../tests/helpers';

function getKit(): KitDatabase {
	return (ctx as { kit: KitDatabase }).kit;
}

beforeEach(() => {
	const kit = getKit();
	kit.deleteFrom(tripEntryRequirements).executeSync();
	kit.deleteFrom(trips).executeSync();
	kit.deleteFrom(users).executeSync();
});

function seed() {
	const kit = getKit();
	const u = makeSyncedUser(kit, { email: 'er@x.c' });
	const t = makeSyncedTrip(kit, { ownerId: u.id, name: 'T' });
	const other = makeSyncedUser(kit, { email: 'oth@x.c' });
	return { kit, u, t, other };
}

test('addEntryRequirement creates a visa requirement', () => {
	const { kit, u, t } = seed();
	const req = addEntryRequirement(u.id, t.id, {
		country: 'France',
		requirementType: 'visa',
		status: 'needed',
		dueDate: '2026-06-01',
		notes: 'Apply online'
	});
	expect(req.country).toBe('France');
	expect(req.status).toBe('needed');

	const rows = listEntryRequirements(t.id);
	expect(rows).toHaveLength(1);
	expect(
		kit.selectFrom(tripEntryRequirements).where(eq(tripEntryRequirements.id, BigInt(req.id))).executeSync()[0]
	).toBeTruthy();
});

test('addEntryRequirement defaults status to needed', () => {
	const { u, t } = seed();
	const req = addEntryRequirement(u.id, t.id, { country: 'Brazil', requirementType: 'vaccination' });
	expect(req.status).toBe('needed');
});

test('addEntryRequirement validates type and country', () => {
	const { u, t } = seed();
	expect(() => addEntryRequirement(u.id, t.id, { country: '', requirementType: 'visa' })).toThrow();
	expect(() =>
		addEntryRequirement(u.id, t.id, { country: 'X', requirementType: 'invalid' })
	).toThrowError(expect.objectContaining({ status: 400 }));
});

test('updateEntryRequirementStatus changes status', () => {
	const { u, t } = seed();
	const req = addEntryRequirement(u.id, t.id, { country: 'China', requirementType: 'visa' });
	const updated = updateEntryRequirementStatus(u.id, t.id, req.id, { status: 'complete' });
	expect(updated.status).toBe('complete');
	expect(listEntryRequirements(t.id)[0].status).toBe('complete');
});

test('updateEntryRequirementStatus rejects invalid status', () => {
	const { u, t } = seed();
	const req = addEntryRequirement(u.id, t.id, { country: 'X', requirementType: 'other' });
	expect(() => updateEntryRequirementStatus(u.id, t.id, req.id, { status: 'nope' })).toThrow();
});

test('deleteEntryRequirement removes the row', () => {
	const { kit, u, t } = seed();
	const req = addEntryRequirement(u.id, t.id, { country: 'Y', requirementType: 'other' });
	deleteEntryRequirement(u.id, t.id, req.id);
	expect(
		kit.selectFrom(tripEntryRequirements).where(eq(tripEntryRequirements.id, BigInt(req.id))).executeSync()[0]
	).toBeUndefined();
});

test('non-editor cannot mutate entry requirements', () => {
	const { u, t, other } = seed();
	const req = addEntryRequirement(u.id, t.id, { country: 'Z', requirementType: 'other' });
	expect(() => addEntryRequirement(other.id, t.id, { country: 'A', requirementType: 'other' })).toThrow();
	expect(() => updateEntryRequirementStatus(other.id, t.id, req.id, { status: 'complete' })).toThrow();
	expect(() => deleteEntryRequirement(other.id, t.id, req.id)).toThrow();
});

test('patchEntryRequirement rejects non-string dueDate with 400 and allows clearing with null or empty string', () => {
	const { u, t } = seed();
	const req = addEntryRequirement(u.id, t.id, {
		country: 'Japan',
		requirementType: 'visa',
		dueDate: '2026-08-01'
	});
	expect(() => patchEntryRequirement(u.id, t.id, req.id, { dueDate: 12345 as any })).toThrowError(
		expect.objectContaining({ status: 400 })
	);
	expect(() => patchEntryRequirement(u.id, t.id, req.id, { dueDate: true as any })).toThrowError(
		expect.objectContaining({ status: 400 })
	);
	const cleared = patchEntryRequirement(u.id, t.id, req.id, { dueDate: null });
	expect(cleared.dueDate).toBeNull();
});

test('addEntryRequirement stores blank notes as null', () => {
	const { u, t } = seed();
	const req = addEntryRequirement(u.id, t.id, {
		country: 'Japan',
		requirementType: 'visa',
		notes: '   '
	});
	expect(req.notes).toBeNull();
});

function formEvent(user: { id: number }, tripId: number, body: FormData) {
	return {
		locals: { user },
		params: { id: String(tripId) },
		request: new Request(`http://localhost/trips/${tripId}`, { method: 'POST', body })
	} as never;
}

test('entry requirement actions return fail(400) for invalid input and redirect to the prep tab', async () => {
	const { u, t } = seed();
	const blank = new FormData();
	blank.set('country', ' ');
	blank.set('requirementType', 'visa');
	const invalid = await addEntryRequirementAction(formEvent(u, t.id, blank));
	expect(invalid).toMatchObject({
		status: 400,
		data: { error: expect.any(String), errors: { country: expect.any(String) } }
	});

	const badType = new FormData();
	badType.set('country', 'Japan');
	badType.set('requirementType', 'passport');
	const typed = await addEntryRequirementAction(formEvent(u, t.id, badType));
	expect(typed).toMatchObject({ status: 400, data: { errors: { requirementType: expect.any(String) } } });

	const ok = new FormData();
	ok.set('country', 'Japan');
	ok.set('requirementType', 'visa');
	ok.set('status', 'needed');
	ok.set('notes', '  ');
	await expect(addEntryRequirementAction(formEvent(u, t.id, ok))).rejects.toMatchObject({
		status: 303,
		location: `/trips/${t.id}?tab=prep#prep`
	});
	const created = listEntryRequirements(t.id)[0];
	expect(created.notes).toBeNull();

	const badStatus = new FormData();
	badStatus.set('requirementId', String(created.id));
	badStatus.set('status', 'nope');
	const statusResult = await updateEntryRequirementStatusAction(formEvent(u, t.id, badStatus));
	expect(statusResult).toMatchObject({ status: 400, data: { errors: { status: expect.any(String) } } });

	const update = new FormData();
	update.set('requirementId', String(created.id));
	update.set('status', 'complete');
	await expect(updateEntryRequirementStatusAction(formEvent(u, t.id, update))).rejects.toMatchObject({
		status: 303,
		location: `/trips/${t.id}?tab=prep#prep`
	});

	const remove = new FormData();
	remove.set('requirementId', String(created.id));
	await expect(deleteEntryRequirementAction(formEvent(u, t.id, remove))).rejects.toMatchObject({
		status: 303,
		location: `/trips/${t.id}?tab=prep#prep`
	});
	expect(listEntryRequirements(t.id)).toHaveLength(0);
});
