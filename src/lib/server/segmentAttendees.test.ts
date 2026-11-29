import { test, expect, vi } from 'vitest';

const ctx = vi.hoisted(() => ({ kit: null as never }));
vi.mock('./db', async () => {
	const { freshDb } = await import('../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});
import { kit } from './db';

import { makeUser, makeTrip, makeSegment, makeCompanion } from '../../../tests/helpers';


import { eq } from '@visorcraft/mongreldb-kit';
import {
	listAttendeesForSegment,
	listAttendeesForSegments,
	upsertAttendee,
	deleteAttendee,
	setAttendee,
	removeAttendee
} from './segmentAttendees';
import { currentTripRev } from './eventBus';
import { auditLogs } from './db/mongrelSchema';

function expectHttpError(fn: () => void, status: number) {
	try {
		fn();
		throw new Error('Expected HTTP error');
	} catch (e: unknown) {
		const err = e as { status?: number; body?: { message?: string } };
		expect(err.status).toBe(status);
		expect(err.body?.message).toBeDefined();
	}
}

test('sets and updates attendee status for a segment', () => {
	const u = makeUser(kit, { email: 'o@x.c', passwordHash: 'x', displayName: 'O' });
	const t = makeTrip(kit, u.id, { name: 'T' });
	const s = makeSegment(kit, t.id, { type: 'flight', title: 'A', startAt: '2026-01-01T10:00:00Z', startTz: 'UTC' });
	const c = makeCompanion(kit, t.id, { name: 'A', category: 'adult' });

	upsertAttendee(u.id, t.id, s.id, c.id, 'going');
	let rows = listAttendeesForSegment(s.id);
	expect(rows).toHaveLength(1);
	expect(rows[0].status).toBe('going');

	upsertAttendee(u.id, t.id, s.id, c.id, 'maybe');
	rows = listAttendeesForSegment(s.id);
	expect(rows).toHaveLength(1);
	expect(rows[0].status).toBe('maybe');

	const audit = kit.selectFrom(auditLogs).where(eq(auditLogs.entity_id, BigInt(s.id))).executeSync();
	expect(audit.length).toBeGreaterThanOrEqual(2);
	expect(audit[audit.length - 1].action).toBe('set_attendee_status');
});

test('deletes an attendee', () => {
	const u = makeUser(kit, { email: 'o2@x.c', passwordHash: 'x', displayName: 'O2' });
	const t = makeTrip(kit, u.id, { name: 'T2' });
	const s = makeSegment(kit, t.id, { type: 'flight', title: 'B', startAt: '2026-01-02T10:00:00Z', startTz: 'UTC' });
	const c = makeCompanion(kit, t.id, { name: 'B' });

	upsertAttendee(u.id, t.id, s.id, c.id, 'going');
	expect(listAttendeesForSegment(s.id)).toHaveLength(1);

	deleteAttendee(u.id, t.id, s.id, c.id);
	expect(listAttendeesForSegment(s.id)).toHaveLength(0);

	const audit = kit.selectFrom(auditLogs).where(eq(auditLogs.entity_id, BigInt(s.id))).executeSync();
	expect(audit.some((a: Record<string, unknown>) => a.action === 'remove_attendee')).toBe(true);
});

test('loads attendees grouped by segment', () => {
	const u = makeUser(kit, { email: 'o3@x.c', passwordHash: 'x', displayName: 'O3' });
	const t = makeTrip(kit, u.id, { name: 'T3' });
	const s1 = makeSegment(kit, t.id, { type: 'hotel', title: 'H1', startAt: '2026-01-03T10:00:00Z', startTz: 'UTC' });
	const s2 = makeSegment(kit, t.id, { type: 'hotel', title: 'H2', startAt: '2026-01-04T10:00:00Z', startTz: 'UTC' });
	const c1 = makeCompanion(kit, t.id, { name: 'C1' });
	const c2 = makeCompanion(kit, t.id, { name: 'C2' });

	upsertAttendee(u.id, t.id, s1.id, c1.id, 'going');
	upsertAttendee(u.id, t.id, s2.id, c2.id, 'not_going');

	const map = listAttendeesForSegments([s1.id, s2.id]);
	expect(map.get(s1.id)).toHaveLength(1);
	expect(map.get(s1.id)![0].status).toBe('going');
	expect(map.get(s2.id)).toHaveLength(1);
	expect(map.get(s2.id)![0].status).toBe('not_going');
});

test('rejects invalid status', () => {
	const u = makeUser(kit, { email: 'o4@x.c', passwordHash: 'x', displayName: 'O4' });
	const t = makeTrip(kit, u.id, { name: 'T4' });
	const s = makeSegment(kit, t.id, { type: 'flight', title: 'D', startAt: '2026-01-05T10:00:00Z', startTz: 'UTC' });
	const c = makeCompanion(kit, t.id, { name: 'D' });

	expectHttpError(
		() => upsertAttendee(u.id, t.id, s.id, c.id, 'invalid' as 'going'),
		400
	);
});

test('enforces trip ownership via segment and companion', () => {
	const a = makeUser(kit, { email: 'a@x.c', passwordHash: 'x', displayName: 'A' });
	const b = makeUser(kit, { email: 'b@x.c', passwordHash: 'x', displayName: 'B' });
	const tA = makeTrip(kit, a.id, { name: 'TA' });
	const tB = makeTrip(kit, b.id, { name: 'TB' });
	const sA = makeSegment(kit, tA.id, { type: 'flight', title: 'SA', startAt: '2026-01-06T10:00:00Z', startTz: 'UTC' });
	const cB = makeCompanion(kit, tB.id, { name: 'CB' });

	expectHttpError(() => upsertAttendee(b.id, tA.id, sA.id, cB.id, 'going'), 404);
	expectHttpError(() => upsertAttendee(a.id, tA.id, sA.id, cB.id, 'going'), 404);
	expectHttpError(() => deleteAttendee(b.id, tA.id, sA.id, cB.id), 404);
});

test('empty segment id list returns empty map', () => {
	const map = listAttendeesForSegments([]);
	expect(map.size).toBe(0);
});

test('deleting non-existing attendee is idempotent', () => {
	const u = makeUser(kit, { email: 'o5@x.c', passwordHash: 'x', displayName: 'O5' });
	const t = makeTrip(kit, u.id, { name: 'T5' });
	const s = makeSegment(kit, t.id, { type: 'flight', title: 'E', startAt: '2026-01-07T10:00:00Z', startTz: 'UTC' });
	const c = makeCompanion(kit, t.id, { name: 'E' });

	expect(() => deleteAttendee(u.id, t.id, s.id, c.id)).not.toThrow();
});

function formEvent(user: { id: number }, tripId: number, body: FormData) {
	return {
		locals: { user },
		params: { id: String(tripId) },
		request: new Request(`http://localhost/trips/${tripId}`, { method: 'POST', body })
	} as never;
}

test('setAttendee and removeAttendee validate positive ids, fail(400), redirect, and publish', async () => {
	const u = makeUser(kit, { email: 'act@x.c', passwordHash: 'x', displayName: 'Act' });
	const t = makeTrip(kit, u.id, { name: 'TA' });
	const s = makeSegment(kit, t.id, { type: 'flight', title: 'F', startAt: '2026-08-01T10:00:00Z', startTz: 'UTC' });
	const c = makeCompanion(kit, t.id, { name: 'Pat' });

	const badSegment = new FormData();
	badSegment.set('segmentId', '0');
	badSegment.set('companionId', String(c.id));
	badSegment.set('status', 'going');
	const segmentResult = await setAttendee(formEvent(u, t.id, badSegment));
	expect(segmentResult).toMatchObject({ status: 400, data: { error: expect.stringContaining('segmentId') } });

	const fraction = new FormData();
	fraction.set('segmentId', String(s.id));
	fraction.set('companionId', '1.5');
	fraction.set('status', 'going');
	const fractionResult = await setAttendee(formEvent(u, t.id, fraction));
	expect(fractionResult).toMatchObject({ status: 400, data: { error: expect.stringContaining('companionId') } });

	const badStatus = new FormData();
	badStatus.set('segmentId', String(s.id));
	badStatus.set('companionId', String(c.id));
	badStatus.set('status', 'flying');
	const statusResult = await setAttendee(formEvent(u, t.id, badStatus));
	expect(statusResult).toMatchObject({ status: 400, data: { error: 'Invalid status' } });
	expect(listAttendeesForSegment(s.id)).toHaveLength(0);

	const before = currentTripRev(t.id);
	const ok = new FormData();
	ok.set('segmentId', String(s.id));
	ok.set('companionId', String(c.id));
	ok.set('status', 'maybe');
	await expect(setAttendee(formEvent(u, t.id, ok))).rejects.toMatchObject({
		status: 303,
		location: `/trips/${t.id}`
	});
	expect(listAttendeesForSegment(s.id)[0].status).toBe('maybe');
	expect(currentTripRev(t.id)).toBe(before + 1);

	const badRemove = new FormData();
	badRemove.set('segmentId', '-3');
	badRemove.set('companionId', String(c.id));
	const removeResult = await removeAttendee(formEvent(u, t.id, badRemove));
	expect(removeResult).toMatchObject({ status: 400, data: { error: expect.stringContaining('segmentId') } });
	expect(listAttendeesForSegment(s.id)).toHaveLength(1);

	const remove = new FormData();
	remove.set('segmentId', String(s.id));
	remove.set('companionId', String(c.id));
	await expect(removeAttendee(formEvent(u, t.id, remove))).rejects.toMatchObject({
		status: 303,
		location: `/trips/${t.id}`
	});
	expect(listAttendeesForSegment(s.id)).toHaveLength(0);
	expect(currentTripRev(t.id)).toBe(before + 2);
});
