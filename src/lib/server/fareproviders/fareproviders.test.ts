import { test, expect, vi, beforeEach } from 'vitest';

const ctx = vi.hoisted(() => ({
	kit: null as unknown as import('@visorcraft/mongreldb-kit').KitDatabase
}));
vi.mock('../db', async () => {
	const { freshDb } = await import('../../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});
const delivered = vi.hoisted(() => [] as Array<{ uid: number; m: any }>);
vi.mock('../notify', () => ({
	deliver: async (uid: number, m: any) => delivered.push({ uid, m })
}));

beforeEach(() => {
	ctx.kit.deleteFrom(fareWatches).executeSync();
	ctx.kit.deleteFrom(fareProviders).executeSync();
	ctx.kit.deleteFrom(trips).executeSync();
	ctx.kit.deleteFrom(users).executeSync();
	delivered.length = 0;
});

import {
	registry,
	runFareChecks,
	createProvider,
	updateProvider,
	deleteProvider,
	testProvider,
	toggleWatch,
	pauseWatch,
	resumeWatch,
	deleteWatch,
	checkWatch
} from './index';
import { makeKitUser } from '../../../../tests/kitHelpers';
import { createTrip } from '../repositories/tripsRepo';
import { createSegment } from '../repositories/segmentsRepo';
import { getFareWatchById, DEFAULT_FARE_CHECK_COOLDOWN_MS } from '../repositories/travelDataRepo';
import { currentTripRev, subscribeUser } from '../eventBus';
import { users, trips, fareProviders, fareWatches } from '../db/mongrelSchema';
import { eq as kitEq } from '@visorcraft/mongreldb-kit';

test('registry has the stub; key stored encrypted; checks active, skips paused', async () => {
	expect(registry.stub).toBeTruthy();
	const u = makeKitUser({ email: 'fare-a@x.c' });
	const t = createTrip(Number(u.id), { name: 'T' });
	const p = createProvider(Number(u.id), 'stub', 'Work', 'SECRET-KEY', true);
	expect(p.label).toBe('Work');

	const kitRow = (ctx as { kit: import('@visorcraft/mongreldb-kit').KitDatabase }).kit
		.selectFrom(fareProviders)
		.where(kitEq(fareProviders.id, BigInt(p.id)))
		.executeSync()[0];
	expect(kitRow!.api_key).not.toBe('SECRET-KEY');

	toggleWatch(Number(u.id), t.id, p.id);
	await runFareChecks(new Date());
	const w = (ctx as { kit: import('@visorcraft/mongreldb-kit').KitDatabase }).kit
		.selectFrom(fareWatches)
		.executeSync()[0];
	expect(w!.last_result_json).toBeTruthy();
	expect(w!.last_checked_at).toBeTruthy();
});

test('user can save multiple accounts per provider', () => {
	const u = makeKitUser({ email: 'fare-multi@x.c' });
	const a = createProvider(Number(u.id), 'stub', 'Personal', 'KEY-A', true);
	const b = createProvider(Number(u.id), 'stub', 'Work', 'KEY-B', true);
	expect(a.id).not.toBe(b.id);
	const rows = (ctx as { kit: import('@visorcraft/mongreldb-kit').KitDatabase }).kit
		.selectFrom(fareProviders)
		.where(kitEq(fareProviders.user_id, u.id))
		.executeSync();
	expect(rows).toHaveLength(2);
	expect(rows.map((r) => r.label).sort()).toEqual(['Personal', 'Work']);
});

test('updating with a blank apiKey preserves the stored key', () => {
	const u = makeKitUser({ email: 'fare-k@x.c' });
	const p = createProvider(Number(u.id), 'stub', 'Original', 'ORIGINAL-KEY', true);
	updateProvider(Number(u.id), p.id, 'Renamed', '', false); // toggle enabled off without re-entering the key
	const row = (ctx as { kit: import('@visorcraft/mongreldb-kit').KitDatabase }).kit
		.selectFrom(fareProviders)
		.where(kitEq(fareProviders.id, BigInt(p.id)))
		.executeSync()[0];
	expect(row!.label).toBe('Renamed');
	expect(row!.enabled).toBe(false);
	expect(row!.api_key).not.toBeNull();
});

test('provider mutations are owner-checked', () => {
	const a = makeKitUser({ email: 'fare-own@x.c' });
	const b = makeKitUser({ email: 'fare-other@x.c' });
	const p = createProvider(Number(a.id), 'stub', 'Mine', 'KEY', true);

	expect(() => updateProvider(Number(b.id), p.id, 'Hijacked', 'X', true)).toThrow();
	expect(() => deleteProvider(Number(b.id), p.id)).toThrow();

	deleteProvider(Number(a.id), p.id);
	expect(
		(ctx as { kit: import('@visorcraft/mongreldb-kit').KitDatabase }).kit
			.selectFrom(fareProviders)
			.where(kitEq(fareProviders.id, BigInt(p.id)))
			.executeSync()
	).toHaveLength(0);
});

test('toggleWatch is idempotent — no duplicate watches', () => {
	const u = makeKitUser({ email: 'fare-w@x.c' });
	const t = createTrip(Number(u.id), { name: 'T2' });
	const p = createProvider(Number(u.id), 'stub', 'Primary', 'KEY', true);
	const w1 = toggleWatch(Number(u.id), t.id, p.id);
	const w2 = toggleWatch(Number(u.id), t.id, p.id);
	expect(w2.id).toBe(w1.id);
	expect(
		(ctx as { kit: import('@visorcraft/mongreldb-kit').KitDatabase }).kit
			.selectFrom(fareWatches)
			.where(kitEq(fareWatches.trip_id, BigInt(t.id)))
			.executeSync()
	).toHaveLength(1);
});

test('toggleWatch rejects a segment from a different owned trip', () => {
	const u = makeKitUser({ email: 'fare-segment@x.c' });
	const selected = createTrip(Number(u.id), { name: 'Selected' });
	const other = createTrip(Number(u.id), { name: 'Other' });
	const segment = createSegment({ trip_id: BigInt(other.id), type: 'flight', title: 'Wrong trip', start_at: '2027-01-01T00:00:00Z' });
	const provider = createProvider(Number(u.id), 'stub', 'Primary', 'KEY', true);
	expect(() => toggleWatch(Number(u.id), selected.id, provider.id, segment.id)).toThrow();
	try { toggleWatch(Number(u.id), selected.id, provider.id, segment.id); } catch (cause) { expect(cause).toMatchObject({ status: 400, body: { message: 'Segment must belong to the selected trip' } }); }
});

test('pauseWatch, resumeWatch and deleteWatch are owner-checked', () => {
	const a = makeKitUser({ email: 'fare-owner@x.c' });
	const b = makeKitUser({ email: 'fare-other2@x.c' });
	const t = createTrip(Number(a.id), { name: 'T3' });
	const p = createProvider(Number(a.id), 'stub', 'Primary', 'KEY', true);
	const w = toggleWatch(Number(a.id), t.id, p.id);

	expect(pauseWatch(Number(a.id), w.id).status).toBe('paused');
	expect(resumeWatch(Number(a.id), w.id).status).toBe('active');

	expect(() => pauseWatch(Number(b.id), w.id)).toThrow();
	expect(() => resumeWatch(Number(b.id), w.id)).toThrow();
	expect(() => deleteWatch(Number(b.id), w.id)).toThrow();

	deleteWatch(Number(a.id), w.id);
	expect(
		(ctx as { kit: import('@visorcraft/mongreldb-kit').KitDatabase }).kit
			.selectFrom(fareWatches)
			.where(kitEq(fareWatches.id, BigInt(w.id)))
			.executeSync()
	).toHaveLength(0);
});

test('runFareChecks skips paused watches and disabled providers', async () => {
	const a = makeKitUser({ email: 'fare-skip-paused@x.c' });
	const t1 = createTrip(Number(a.id), { name: 'Paused' });
	const p1 = createProvider(Number(a.id), 'stub', 'A', 'K1', true);
	const wPaused = toggleWatch(Number(a.id), t1.id, p1.id);
	pauseWatch(Number(a.id), wPaused.id);

	const b = makeKitUser({ email: 'fare-skip-disabled@x.c' });
	const t2 = createTrip(Number(b.id), { name: 'Disabled' });
	const p2 = createProvider(Number(b.id), 'stub', 'B', 'K2', true);
	const wDisabled = toggleWatch(Number(b.id), t2.id, p2.id);
	updateProvider(Number(b.id), p2.id, 'B', '', false); // disable provider without changing key

	await runFareChecks(new Date());

	const r1 = getFareWatchById(wPaused.id);
	const r2 = getFareWatchById(wDisabled.id);
	expect(r1!.lastCheckedAt).toBeNull();
	expect(r2!.lastCheckedAt).toBeNull();
});

test('createProvider rejects empty or oversized labels', () => {
	const a = makeKitUser({ email: 'fare-label@x.c' });
	expect(() => createProvider(Number(a.id), 'stub', '   ', 'KEY', true)).toThrow(
		'Label is required and must be 200 characters or fewer.'
	);
	expect(() => createProvider(Number(a.id), 'stub', 'x'.repeat(201), 'KEY', true)).toThrow(
		'Label is required and must be 200 characters or fewer.'
	);
	expect(
		(ctx as { kit: import('@visorcraft/mongreldb-kit').KitDatabase }).kit
			.selectFrom(fareProviders)
			.where(kitEq(fareProviders.user_id, a.id))
			.executeSync()
	).toHaveLength(0);
});

test('updateProvider rejects empty or oversized labels', () => {
	const a = makeKitUser({ email: 'fare-label-up@x.c' });
	const p = createProvider(Number(a.id), 'stub', 'Original', 'KEY', true);
	expect(() => updateProvider(Number(a.id), p.id, '   ', 'KEY', true)).toThrow(
		'Label is required and must be 200 characters or fewer.'
	);
	expect(() => updateProvider(Number(a.id), p.id, 'x'.repeat(201), 'KEY', true)).toThrow(
		'Label is required and must be 200 characters or fewer.'
	);
	const row = (ctx as { kit: import('@visorcraft/mongreldb-kit').KitDatabase }).kit
		.selectFrom(fareProviders)
		.where(kitEq(fareProviders.id, BigInt(p.id)))
		.executeSync()[0];
	expect(row!.label).toBe('Original');
});

test('testProvider returns the stub result for an owned account', async () => {
	const a = makeKitUser({ email: 'fare-test@x.c' });
	const p = createProvider(Number(a.id), 'stub', 'Test', 'KEY', true);
	const res = await testProvider(Number(a.id), p.id);
	expect(res.ok).toBe(true);
	expect(res.summary).toContain('stub provider');
});

test('runFareChecks notifies the provider owner when the summary changes', async () => {
	const u = makeKitUser({ email: 'fare-change@x.c' });
	const t = createTrip(Number(u.id), { name: 'Change' });
	const p = createProvider(Number(u.id), 'stub', 'A', 'K', true);
	toggleWatch(Number(u.id), t.id, p.id);
	(ctx as { kit: import('@visorcraft/mongreldb-kit').KitDatabase }).kit
		.updateTable(fareWatches)
		.set({ last_result_json: JSON.stringify({ ok: true, summary: 'old summary' }) })
		.where(kitEq(fareWatches.trip_id, BigInt(t.id)))
		.executeSync();
	delivered.length = 0;

	const original = registry.stub.check;
	registry.stub.check = async () => ({ ok: true, summary: 'new summary' });
	await runFareChecks(new Date());
	registry.stub.check = original;

	expect(delivered.length).toBe(1);
	expect(delivered[0].uid).toBe(Number(u.id));
	expect(delivered[0].m.title).toBe('Fare watch update');
	expect(delivered[0].m.link).toBe(`/trips/${t.id}`);
});

test('runFareChecks does not notify on the first check', async () => {
	const u = makeKitUser({ email: 'fare-first@x.c' });
	const t = createTrip(Number(u.id), { name: 'First' });
	const p = createProvider(Number(u.id), 'stub', 'A', 'K', true);
	toggleWatch(Number(u.id), t.id, p.id);
	delivered.length = 0;
	await runFareChecks(new Date());
	expect(delivered.length).toBe(0);
});

test('toggleWatch rejects creating a new watch on a disabled provider', () => {
	const u = makeKitUser({ email: 'fare-disabled-new@x.c' });
	const t = createTrip(Number(u.id), { name: 'Disabled new' });
	const p = createProvider(Number(u.id), 'stub', 'Off', 'K', false);
	try {
		toggleWatch(Number(u.id), t.id, p.id);
		expect.unreachable();
	} catch (cause) {
		expect(cause).toMatchObject({ status: 400, body: { message: 'Provider not found or disabled' } });
	}
	const enabled = createProvider(Number(u.id), 'stub', 'On', 'K', true);
	const existing = toggleWatch(Number(u.id), t.id, enabled.id);
	updateProvider(Number(u.id), enabled.id, 'On', '', false);
	expect(toggleWatch(Number(u.id), t.id, enabled.id).id).toBe(existing.id);
});

test('a transient failure keeps the last good summary and does not notify', async () => {
	const u = makeKitUser({ email: 'fare-fail@x.c' });
	const t = createTrip(Number(u.id), { name: 'Fail' });
	const p = createProvider(Number(u.id), 'stub', 'A', 'K', true);
	const w = toggleWatch(Number(u.id), t.id, p.id);
	const original = registry.stub.check;
	const seen: Array<{ type: string; id: number }> = [];
	const unsub = subscribeUser(Number(u.id), (e) => seen.push(e as { type: string; id: number }))!;
	try {
		registry.stub.check = async () => ({ ok: true, summary: 'fare A' });
		const rev = currentTripRev(t.id);
		await checkWatch(Number(u.id), w.id);
		expect(currentTripRev(t.id)).toBe(rev + 1);
		expect(delivered).toHaveLength(0);

		delivered.length = 0;
		seen.length = 0;
		const checkedAt = getFareWatchById(w.id)!.lastCheckedAt;
		registry.stub.check = async () => ({ ok: false, summary: 'down' });
		await checkWatch(Number(u.id), w.id);
		expect(delivered).toHaveLength(0);
		const failed = getFareWatchById(w.id)!;
		expect(failed.lastCheckedAt).not.toBe(checkedAt);
		expect(JSON.parse(failed.lastResultJson!).lastGoodSummary).toBe('fare A');
		expect(seen.some((e) => e.type === 'trip' && e.id === t.id)).toBe(true);

		delivered.length = 0;
		registry.stub.check = async () => ({ ok: true, summary: 'fare A' });
		await checkWatch(Number(u.id), w.id);
		expect(delivered).toHaveLength(0);

		registry.stub.check = async () => ({ ok: true, summary: 'fare B' });
		await checkWatch(Number(u.id), w.id);
		expect(delivered).toHaveLength(1);
		expect(delivered[0].m.link).toBe(`/trips/${t.id}`);
	} finally {
		registry.stub.check = original;
		unsub();
	}
});

test('runFareChecks respects the 60-minute cooldown', async () => {
	const u = makeKitUser({ email: 'fare-cool@x.c' });
	const t = createTrip(Number(u.id), { name: 'Cool' });
	const recentProvider = createProvider(Number(u.id), 'stub', 'Recent', 'K', true);
	const dueProvider = createProvider(Number(u.id), 'stub', 'Due', 'K', true);
	const recent = toggleWatch(Number(u.id), t.id, recentProvider.id);
	const due = toggleWatch(Number(u.id), t.id, dueProvider.id);
	const now = new Date('2026-06-15T12:00:00.000Z');
	const recentAt = new Date(now.getTime() - 30 * 60 * 1000).toISOString();
	const dueAt = new Date(now.getTime() - DEFAULT_FARE_CHECK_COOLDOWN_MS - 1000).toISOString();
	(ctx as { kit: import('@visorcraft/mongreldb-kit').KitDatabase }).kit
		.updateTable(fareWatches)
		.set({ last_checked_at: recentAt })
		.where(kitEq(fareWatches.id, BigInt(recent.id)))
		.executeSync();
	(ctx as { kit: import('@visorcraft/mongreldb-kit').KitDatabase }).kit
		.updateTable(fareWatches)
		.set({ last_checked_at: dueAt })
		.where(kitEq(fareWatches.id, BigInt(due.id)))
		.executeSync();

	await runFareChecks(now);

	expect(getFareWatchById(recent.id)!.lastCheckedAt).toBe(recentAt);
	expect(getFareWatchById(due.id)!.lastCheckedAt).toBe(now.toISOString());
});
