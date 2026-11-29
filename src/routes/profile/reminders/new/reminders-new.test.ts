import { test, expect, vi, beforeEach, afterAll } from 'vitest';
import { resetRateLimit } from '$lib/server/rateLimit';

const ctx = vi.hoisted(() => ({
	kit: null as unknown as import('@visorcraft/mongreldb-kit').KitDatabase,
	close: null as unknown as () => void
}));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../../../tests/helpers');
	const { kit, close } = freshDb();
	Object.assign(ctx, { kit, close });
	return { kit, getDb: () => kit };
});

beforeEach(() => {
	ctx.kit.deleteFrom(reminders).executeSync();
	ctx.kit.deleteFrom(auditLogs).executeSync();
	ctx.kit.deleteFrom(segments).executeSync();
	ctx.kit.deleteFrom(tripShares).executeSync();
	ctx.kit.deleteFrom(travelDocuments).executeSync();
	ctx.kit.deleteFrom(groupMembers).executeSync();
	ctx.kit.deleteFrom(groups).executeSync();
	ctx.kit.deleteFrom(trips).executeSync();
	ctx.kit.deleteFrom(users).executeSync();
	resetRateLimit();
});

afterAll(() => {
	ctx.close();
});

import { load, actions } from './+page.server';
import { GET as tripsAutocomplete } from '../../../api/trips/autocomplete/+server';
import { reminders, auditLogs, trips, users, segments, tripShares, travelDocuments, groupMembers, groups } from '$lib/server/db/mongrelSchema';
import { eq as kitEq } from '@visorcraft/mongreldb-kit';
import { makeUser, makeTrip, makeShare, makeGroup, makeGroupMember, makeTravelDocument } from '../../../../../tests/helpers';

function event(user: { id: number; timezone?: string } | null, body?: FormData, clientAddress = '127.0.0.1') {
	return {
		locals: { user } as App.Locals,
		request: body ? ({ formData: async () => body } as Request) : undefined,
		getClientAddress: () => clientAddress
	} as any;
}

test('load requires a signed-in user', () => {
	expect(() => load(event(null))).toThrow(expect.objectContaining({ status: 401 }));
});

test('load returns the users timezone', () => {
	const user = makeUser(ctx.kit, { timezone: 'America/New_York' });
	const result = load(event({ id: user.id, timezone: user.timezone })) as { timezone: string };
	expect(result.timezone).toBe('America/New_York');
});

test('create action adds a custom reminder with name+description, logs audit, redirects', async () => {
	const user = makeUser(ctx.kit, { timezone: 'UTC' });
	const f = new FormData();
	f.set('reminderType', 'trip');
	f.set('name', 'Pack for Tokyo');
	f.set('description', 'Pack winter clothes');
	f.set('fireAt', '2026-02-01T09:00');

	await expect(actions.create(event({ id: user.id, timezone: 'UTC' }, f))).rejects.toEqual(
		expect.objectContaining({ status: 303 })
	);

	const rows = ctx.kit.selectFrom(reminders).where(kitEq(reminders.user_id, BigInt(user.id))).executeSync();
	expect(rows).toHaveLength(1);
	expect(rows[0].kind).toBe('custom');
	expect(rows[0].ref_type).toBe('trip');
	expect(rows[0].name).toBe('Pack for Tokyo');
	expect(rows[0].description).toBe('Pack winter clothes');
	expect(rows[0].fire_at).toBe('2026-02-01T09:00:00.000Z');
	expect(rows[0].status).toBe('pending');

	const logs = ctx.kit.selectFrom(auditLogs).executeSync();
	expect(logs).toHaveLength(1);
	expect(logs[0].action).toBe('reminder_create');
	expect(logs[0].entity_type).toBe('reminder');
});

test('create action respects user timezone for fireAt', async () => {
	const user = makeUser(ctx.kit, { timezone: 'America/New_York' });
	const f = new FormData();
	f.set('reminderType', 'document');
	f.set('name', 'Renew passport');
	f.set('fireAt', '2026-07-04T09:00'); // 9 AM local

	await expect(actions.create(event({ id: user.id, timezone: 'America/New_York' }, f))).rejects.toEqual(
		expect.objectContaining({ status: 303 })
	);

	const rows = ctx.kit.selectFrom(reminders).executeSync();
	// 2026-07-04T09:00 America/New_York (EDT = UTC-4) → 2026-07-04T13:00 UTC
	expect(rows[0].fire_at).toBe('2026-07-04T13:00:00.000Z');
});

test('create action requires name and fireAt', async () => {
	const user = makeUser(ctx.kit);

	const f = new FormData();
	f.set('reminderType', 'trip');
	f.set('fireAt', '2026-02-01T09:00');
	const result = (await actions.create(event({ id: user.id, timezone: 'UTC' }, f))) as {
		status: number;
		data: { error: string; errors: Record<string, string> };
	};
	expect(result.status).toBe(400);
	expect(result.data.errors.name).toBe('name is required');
	expect(ctx.kit.selectFrom(reminders).executeSync()).toHaveLength(0);

	const f2 = new FormData();
	f2.set('reminderType', 'trip');
	f2.set('name', 'Pack');
	const result2 = (await actions.create(event({ id: user.id, timezone: 'UTC' }, f2))) as {
		status: number;
		data: { error: string; errors: Record<string, string> };
	};
	expect(result2.status).toBe(400);
	expect(result2.data.errors.fireAt).toBe('fireAt is required');
});

test('create action rejects bad reminderType', async () => {
	const user = makeUser(ctx.kit);
	const f = new FormData();
	f.set('reminderType', 'banana');
	f.set('name', 'X');
	f.set('fireAt', '2026-02-01T09:00');

	const result = (await actions.create(event({ id: user.id, timezone: 'UTC' }, f))) as {
		status: number;
		data: { errors: Record<string, string> };
	};
	expect(result.status).toBe(400);
	expect(result.data.errors.reminderType).toBe('Pick Trip or Document');
});

test('create action accepts no ref (refId stays 0)', async () => {
	const user = makeUser(ctx.kit);
	const f = new FormData();
	f.set('reminderType', 'trip');
	f.set('name', 'Freeform');
	f.set('fireAt', '2026-02-01T09:00');

	await expect(actions.create(event({ id: user.id, timezone: 'UTC' }, f))).rejects.toEqual(
		expect.objectContaining({ status: 303 })
	);

	const rows = ctx.kit.selectFrom(reminders).executeSync();
	expect(rows).toHaveLength(1);
	expect(Number(rows[0].ref_id)).toBe(0);
});

test('create action rate limits', async () => {
	const user = makeUser(ctx.kit);
	for (let i = 0; i < 10; i++) {
		const f = new FormData();
		f.set('reminderType', 'trip');
		f.set('name', `R${i}`);
		f.set('fireAt', '2026-02-01T09:00');
		await expect(actions.create(event({ id: user.id, timezone: 'UTC' }, f))).rejects.toEqual(
			expect.objectContaining({ status: 303 })
		);
	}

	const f = new FormData();
	f.set('reminderType', 'trip');
	f.set('name', 'Blocked');
	f.set('fireAt', '2026-02-01T09:00');
	const result = (await actions.create(event({ id: user.id, timezone: 'UTC' }, f))) as {
		status: number;
		data: { error: string };
	};
	expect(result.status).toBe(429);
});

test('create action rejects a foreign trip and accepts an owned or shared trip', async () => {
	const user = makeUser(ctx.kit, { timezone: 'UTC' });
	const other = makeUser(ctx.kit, { timezone: 'UTC' });
	const foreign = makeTrip(ctx.kit, other.id, { name: 'Secret' });
	const owned = makeTrip(ctx.kit, user.id, { name: 'Mine' });
	const shared = makeTrip(ctx.kit, other.id, { name: 'Shared' });
	makeShare(ctx.kit, { tripId: shared.id, sharedWithUserId: user.id });

	const denied = new FormData();
	denied.set('reminderType', 'trip');
	denied.set('name', 'Nope');
	denied.set('fireAt', '2026-02-01T09:00');
	denied.set('refId', String(foreign.id));
	await expect(actions.create(event({ id: user.id, timezone: 'UTC' }, denied))).rejects.toMatchObject({
		status: 404
	});
	expect(ctx.kit.selectFrom(reminders).executeSync()).toHaveLength(0);
	expect(ctx.kit.selectFrom(auditLogs).executeSync()).toHaveLength(0);

	const ownForm = new FormData();
	ownForm.set('reminderType', 'trip');
	ownForm.set('name', 'Own trip');
	ownForm.set('fireAt', '2026-02-01T09:00');
	ownForm.set('refId', String(owned.id));
	await expect(actions.create(event({ id: user.id, timezone: 'UTC' }, ownForm))).rejects.toEqual(
		expect.objectContaining({ status: 303 })
	);

	const sharedForm = new FormData();
	sharedForm.set('reminderType', 'trip');
	sharedForm.set('name', 'Shared trip');
	sharedForm.set('fireAt', '2026-03-01T09:00');
	sharedForm.set('refId', String(shared.id));
	await expect(actions.create(event({ id: user.id, timezone: 'UTC' }, sharedForm))).rejects.toEqual(
		expect.objectContaining({ status: 303 })
	);

	const rows = ctx.kit.selectFrom(reminders).executeSync();
	expect(rows.map((r) => Number(r.ref_id)).sort((a, b) => a - b)).toEqual([owned.id, shared.id].sort((a, b) => a - b));
	expect(ctx.kit.selectFrom(auditLogs).executeSync()).toHaveLength(2);
});

test('create action rejects a foreign document and accepts an owned document', async () => {
	const user = makeUser(ctx.kit, { timezone: 'UTC' });
	const other = makeUser(ctx.kit, { timezone: 'UTC' });
	const foreign = makeTravelDocument(ctx.kit, other.id, { type: 'passport' });
	const owned = makeTravelDocument(ctx.kit, user.id, { type: 'visa' });

	const denied = new FormData();
	denied.set('reminderType', 'document');
	denied.set('name', 'Nope');
	denied.set('fireAt', '2026-02-01T09:00');
	denied.set('refId', String(foreign.id));
	await expect(actions.create(event({ id: user.id, timezone: 'UTC' }, denied))).rejects.toMatchObject({
		status: 404
	});
	expect(ctx.kit.selectFrom(reminders).executeSync()).toHaveLength(0);
	expect(ctx.kit.selectFrom(auditLogs).executeSync()).toHaveLength(0);

	const ok = new FormData();
	ok.set('reminderType', 'document');
	ok.set('name', 'Renew visa');
	ok.set('fireAt', '2026-02-01T09:00');
	ok.set('refId', String(owned.id));
	await expect(actions.create(event({ id: user.id, timezone: 'UTC' }, ok))).rejects.toEqual(
		expect.objectContaining({ status: 303 })
	);
	const rows = ctx.kit.selectFrom(reminders).executeSync();
	expect(rows).toHaveLength(1);
	expect(rows[0].ref_type).toBe('document');
	expect(Number(rows[0].ref_id)).toBe(owned.id);
});

test('trip autocomplete includes owned and viewable shared trips', async () => {
	const me = makeUser(ctx.kit);
	const other = makeUser(ctx.kit);
	const stranger = makeUser(ctx.kit);
	const owned = makeTrip(ctx.kit, me.id, {
		name: 'My Lisbon',
		destinationCityName: 'Lisbon',
		destinationCountryCode: 'PT',
		startDate: '2026-05-01',
		endDate: '2026-05-10'
	});
	const direct = makeTrip(ctx.kit, other.id, { name: 'Shared Rome', destinationCityName: 'Rome' });
	makeShare(ctx.kit, { tripId: direct.id, sharedWithUserId: me.id });
	const group = makeGroup(ctx.kit, other.id, 'friends');
	makeGroupMember(ctx.kit, group.id, me.id);
	const grouped = makeTrip(ctx.kit, other.id, { name: 'Group Kyoto', destinationCityName: 'Kyoto' });
	makeShare(ctx.kit, { tripId: grouped.id, sharedWithGroupId: group.id });
	makeTrip(ctx.kit, other.id, { name: 'Private Other' });
	makeTrip(ctx.kit, stranger.id, { name: 'Secret Hidden' });

	const res = await tripsAutocomplete({
		url: new URL('http://localhost/api/trips/autocomplete'),
		locals: { user: { id: me.id } },
		getClientAddress: () => '127.0.0.8'
	} as never);
	expect(res.status).toBe(200);
	const body = (await res.json()) as { trips: Array<{ id: number; label: string }>; total: number };
	const labels = body.trips.map((t) => t.label);
	expect(labels).toContain('My Lisbon');
	expect(labels).toContain('Shared Rome');
	expect(labels).toContain('Group Kyoto');
	expect(labels).not.toContain('Private Other');
	expect(labels).not.toContain('Secret Hidden');
	expect(body.total).toBe(3);
	expect(body.trips.find((t) => t.id === owned.id)?.label).toBe('My Lisbon');
});
