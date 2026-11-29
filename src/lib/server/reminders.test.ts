import { test, expect, vi, beforeEach } from 'vitest';
import { eq } from '@visorcraft/mongreldb-kit';

const ctx = vi.hoisted(() => ({ kit: null as never }));
vi.mock('./db', async () => {
	const { freshDb } = await import('../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});
import { kit } from './db';

import { makeUser, makeTrip, makeSegment, makeReminder, makeTravelDocument, makeShare } from '../../../tests/helpers';

const delivered = vi.hoisted(() => [] as Array<{ uid: number; m: any }>);
const deliverState = vi.hoisted(() => ({ fail: false }));
vi.mock('./notify', () => ({
	deliver: async (uid: number, m: any) => {
		if (deliverState.fail) throw new Error('delivery down');
		delivered.push({ uid, m });
	}
}));

import {
	upsertRemindersForSegment,
	upsertRemindersForDocument,
	upsertCustomReminder,
	safeUpdateCustomReminder,
	safeUpdateReminderFields,
	cancelRemindersFor,
	listRemindersForUser,
	cancelReminder,
	runDueReminders
} from './reminders';
import { deleteShare } from './repositories/tripsRepo';
import { createMailHold } from './repositories/tripMiscRepo';
import { createTravelDocument } from './repositories/profileRepo';
import { users, trips, segments, reminders } from './db/mongrelSchema';

let owner: any;
let trip: any;

beforeEach(() => {
	kit.deleteFrom(reminders).executeSync();
	kit.deleteFrom(segments).executeSync();
	kit.deleteFrom(trips).executeSync();
	kit.deleteFrom(users).executeSync();
	delivered.length = 0;
	deliverState.fail = false;
	owner = makeUser(kit, { email: 'a@x.c', passwordHash: 'x', displayName: 'A' });
	trip = makeTrip(kit, owner.id, { name: 'T' });
});

test('arms a pending reminder 24h before a future flight', () => {
	const seg = makeSegment(kit, trip.id, {
			type: 'flight',
			title: 'UA1',
			startAt: '2099-01-02T00:00:00.000Z',
			startTz: 'UTC'
		});
	upsertRemindersForSegment(seg as any);
	const r = kit.selectFrom(reminders).executeSync()[0];
	expect(r!.fire_at).toBe('2099-01-01T00:00:00.000Z');
	expect(r!.status).toBe('pending');
});

test('atomic run delivers due, marks sent, no double-deliver on re-run', async () => {
	const seg = makeSegment(kit, trip.id, {
			type: 'flight',
			title: 'UA1',
			startAt: '2000-01-02T00:00:00.000Z',
			startTz: 'UTC'
		});
	upsertRemindersForSegment(seg as any);
	kit.updateTable(reminders).set({ status: 'pending' }).executeSync();
	await runDueReminders(new Date('2000-02-01T00:00:00Z'));
	await runDueReminders(new Date('2000-02-01T00:00:00Z'));
	expect(delivered.length).toBe(1);
	expect(kit.selectFrom(reminders).executeSync()[0]!.status).toBe('sent');
});

test('reclaims a reminder orphaned in "sending" by a prior crash', async () => {
	const seg = makeSegment(kit, trip.id, {
			type: 'flight',
			title: 'UA1',
			startAt: '2000-01-02T00:00:00.000Z',
			startTz: 'UTC'
		});
	upsertRemindersForSegment(seg as any);
	// Simulate a crash mid-delivery: the row is stuck in 'sending', never sent.
	kit.updateTable(reminders).set({ status: 'sending' }).executeSync();
	await runDueReminders(new Date('2000-02-01T00:00:00Z'));
	expect(delivered.length).toBe(1);
	expect(kit.selectFrom(reminders).executeSync()[0]!.status).toBe('sent');
});

test('cancel removes the reminder', () => {
	const seg = makeSegment(kit, trip.id, {
			type: 'flight',
			title: 'UA1',
			startAt: '2099-01-02T00:00:00.000Z',
			startTz: 'UTC'
		});
	upsertRemindersForSegment(seg as any);
	cancelRemindersFor('segment', seg.id);
	expect(kit.selectFrom(reminders).executeSync().length).toBe(0);
});

test('non-flight segments do not arm reminders', () => {
	for (const type of ['hotel', 'rental_car', 'train', 'poi', 'boat'] as const) {
		const seg = makeSegment(kit, trip.id, {
				type,
				title: type,
				startAt: '2099-01-02T00:00:00.000Z',
				startTz: 'UTC'
			});
		upsertRemindersForSegment(seg as any);
	}
	expect(kit.selectFrom(reminders).executeSync().length).toBe(0);
});

test('changing a flight to a non-flight cancels its reminder', () => {
	const seg = makeSegment(kit, trip.id, {
			type: 'flight',
			title: 'UA1',
			startAt: '2099-01-02T00:00:00.000Z',
			startTz: 'UTC'
		});
	upsertRemindersForSegment(seg as any);
	expect(kit.selectFrom(reminders).executeSync().length).toBe(1);

	const lodging = { ...seg, type: 'hotel' as const };
	upsertRemindersForSegment(lodging as any);
	expect(kit.selectFrom(reminders).executeSync().length).toBe(0);
});

test('arms a reminder using the owners configured flight check-in lead', () => {
	kit.updateTable(users)
		.set({ flight_checkin_lead_hours: BigInt(48) })
		.where(eq(users.id, BigInt(owner.id)))
		.executeSync();
	const seg = makeSegment(kit, trip.id, {
			type: 'flight',
			title: 'UA1',
			startAt: '2099-01-02T00:00:00.000Z',
			startTz: 'UTC'
		});
	upsertRemindersForSegment(seg as any);
	const r = kit.selectFrom(reminders).executeSync()[0];
	expect(r!.fire_at).toBe('2098-12-31T00:00:00.000Z');
});

test('arms a reminder using the owners configured document expiry lead', () => {
	kit.updateTable(users)
		.set({ timezone: 'America/New_York', document_expiry_lead_days: BigInt(30) })
		.where(eq(users.id, BigInt(owner.id)))
		.executeSync();
	const doc = makeTravelDocument(kit, owner.id, {
		type: 'passport',
		expiresOn: '2026-12-30'
	});
	upsertRemindersForDocument(doc as any);
	const r = kit.selectFrom(reminders).executeSync()[0];
	expect(r!.fire_at).toBe('2026-11-30T14:00:00.000Z');
});

test('custom reminder arms before a trip start', () => {
	const t = makeTrip(kit, owner.id, { name: 'Custom', startDate: '2099-06-01' });
	upsertCustomReminder(owner.id, 'trip', t.id, `${t.startDate}T09:00:00Z`, 1440);
	const rows = kit.selectFrom(reminders).where(eq(reminders.ref_type, 'trip')).executeSync();
	expect(rows).toHaveLength(1);
	expect(rows[0].kind).toBe('custom');
	expect(rows[0].fire_at).toBe('2099-05-31T09:00:00.000Z');
});


test('listRemindersForUser returns user reminders sorted by fireAt desc', () => {
	makeReminder(kit, {
			userId: owner.id,
			kind: 'custom',
			refType: 'trip',
			refId: 1,
			fireAt: '2026-01-02T00:00:00Z'
		});
	makeReminder(kit, {
			userId: owner.id,
			kind: 'custom',
			refType: 'trip',
			refId: 2,
			fireAt: '2026-01-01T00:00:00Z'
		});
	const list = listRemindersForUser(owner.id);
	expect(list.length).toBe(2);
	expect(list[0].fireAt).toBe('2026-01-02T00:00:00Z');
});

test('cancelReminder deletes only the users own reminder', () => {
	const other = makeUser(kit, { email: 'b@x.c', passwordHash: 'x', displayName: 'B' });
	const r1 = makeReminder(kit, {
			userId: owner.id,
			kind: 'custom',
			refType: 'trip',
			refId: 1,
			fireAt: '2026-01-01T00:00:00Z'
		});
	const r2 = makeReminder(kit, {
			userId: other.id,
			kind: 'custom',
			refType: 'trip',
			refId: 2,
			fireAt: '2026-01-01T00:00:00Z'
		});
	cancelReminder(owner.id, r1.id);
	expect(kit.selectFrom(reminders).where(eq(reminders.id, BigInt(r1.id))).executeSync()[0]).toBeUndefined();
	expect(kit.selectFrom(reminders).where(eq(reminders.id, BigInt(r2.id))).executeSync()[0]).toBeDefined();
	try {
		cancelReminder(owner.id, r2.id);
		expect.fail('should have thrown');
	} catch (e: any) {
		expect(e.status).toBe(404);
	}
});


test('delivered notification copy is generic and links to documents for expiry', async () => {
	kit.updateTable(users)
		.set({ timezone: 'UTC', document_expiry_lead_days: BigInt(90) })
		.where(eq(users.id, BigInt(owner.id)))
		.executeSync();
	const doc = makeTravelDocument(kit, owner.id, { type: 'passport', expiresOn: '2000-01-01' });
	upsertRemindersForDocument(doc as any);
	kit.updateTable(reminders).set({ status: 'pending' }).executeSync();
	await runDueReminders(new Date('2000-02-01T00:00:00Z'));
	expect(delivered.length).toBe(1);
	expect(delivered[0].m.body).toBe('A travel document is expiring soon.');
	expect(delivered[0].m.link).toBe('/profile/documents');
});

test('a flight segment with an unparseable startAt arms no reminder', () => {
	const seg = makeSegment(kit, trip.id, {
		type: 'flight',
		title: 'UA1',
		startAt: 'not-a-date',
		startTz: 'UTC'
	});
	upsertRemindersForSegment(seg as any);
	const list = listRemindersForUser(owner.id);
	expect(list.filter((r) => r.refType === 'segment' && r.refId === seg.id)).toHaveLength(0);
	expect(list.every((r) => r.fireAt != null && r.status !== 'sent')).toBe(true);
});

test('a travel document with an unparseable expiresOn arms no reminder', () => {
	const doc = makeTravelDocument(kit, owner.id, {
		type: 'passport',
		expiresOn: '2026-02-30'
	});
	upsertRemindersForDocument(doc as any);
	const list = listRemindersForUser(owner.id);
	expect(list.filter((r) => r.refType === 'document' && r.refId === doc.id)).toHaveLength(0);
});

test('an existing reminder survives a re-arm with an unparseable reference', () => {
	const seg = makeSegment(kit, trip.id, {
		type: 'flight',
		title: 'UA1',
		startAt: '2099-01-02T00:00:00.000Z',
		startTz: 'UTC'
	});
	upsertRemindersForSegment(seg as any);
	const before = listRemindersForUser(owner.id).filter(
		(r) => r.refType === 'segment' && r.refId === seg.id
	);
	expect(before).toHaveLength(1);
	expect(before[0].fireAt).not.toBeNull();
	expect(before[0].status).toBe('pending');

	upsertRemindersForSegment({ ...seg, startAt: '' } as any);
	const after = listRemindersForUser(owner.id).filter(
		(r) => r.refType === 'segment' && r.refId === seg.id
	);
	expect(after).toHaveLength(1);
	expect(after[0].fireAt).toBe(before[0].fireAt);
	expect(after[0].status).toBe(before[0].status);
});

test('safeUpdateReminderFields rejects rollover ISO dates, non-ISO fireAt, and non-string text', () => {
	const r = makeReminder(kit, {
		userId: owner.id,
		kind: 'custom',
		refType: 'trip',
		refId: trip.id,
		fireAt: '2026-06-01T12:00:00.000Z'
	});
	expect(() => safeUpdateReminderFields(owner.id, r.id, { fireAt: '2026-02-31' })).toThrowError(
		expect.objectContaining({ status: 400 })
	);
	expect(() => safeUpdateReminderFields(owner.id, r.id, { fireAt: '1' })).toThrowError(
		expect.objectContaining({ status: 400 })
	);
	expect(() => safeUpdateReminderFields(owner.id, r.id, { name: {} as any })).toThrowError(
		expect.objectContaining({ status: 400 })
	);
	expect(() => safeUpdateReminderFields(owner.id, r.id, { refId: NaN })).toThrowError(
		expect.objectContaining({ status: 400 })
	);
	safeUpdateReminderFields(owner.id, r.id, { fireAt: '2026-07-01T10:30:00+02:00' });
	const updated = listRemindersForUser(owner.id).find((x) => x.id === r.id);
	expect(updated?.fireAt).toBe('2026-07-01T08:30:00.000Z');
});

test('runDueReminders does not count permanently failed reminders as sent', async () => {
	const seg = makeSegment(kit, trip.id, {
		type: 'flight',
		title: 'UA1',
		startAt: '2000-01-02T00:00:00.000Z',
		startTz: 'UTC'
	});
	upsertRemindersForSegment(seg as any);
	kit.updateTable(reminders).set({ status: 'pending', attempts: 5n }).executeSync();
	deliverState.fail = true;
	const res = await runDueReminders(new Date('2026-01-03T00:00:00Z'));
	expect(res).toEqual({ processed: 1, sent: 0 });
	const row = kit.selectFrom(reminders).executeSync()[0]!;
	expect(row.status).toBe('sent');
	expect(row.attempts).toBe(6n);
});

test('changing a flight to a non-flight drops flight check-in and keeps a custom reminder', () => {
	const seg = makeSegment(kit, trip.id, {
		type: 'flight',
		title: 'UA1',
		startAt: '2099-01-02T00:00:00.000Z',
		startTz: 'UTC'
	});
	upsertRemindersForSegment(seg as any);
	makeReminder(kit, {
		userId: owner.id,
		kind: 'custom',
		refType: 'segment',
		refId: seg.id,
		fireAt: '2099-01-01T00:00:00Z'
	});
	upsertRemindersForSegment({ ...seg, type: 'hotel' } as any);
	const rows = kit.selectFrom(reminders).executeSync();
	expect(rows.map((r) => r.kind)).toEqual(['custom']);
	cancelRemindersFor('segment', seg.id);
	expect(kit.selectFrom(reminders).executeSync()).toHaveLength(0);
});

test('safeUpdateCustomReminder retimes trip and segment reminders by id without touching scheduler state', () => {
	const dated = makeTrip(kit, owner.id, { name: 'Dated', startDate: '2099-06-01' });
	const tripReminder = makeReminder(kit, {
		userId: owner.id,
		kind: 'custom',
		refType: 'trip',
		refId: dated.id,
		fireAt: '2099-01-01T00:00:00.000Z',
		status: 'sent',
		sentAt: '2099-01-01T00:00:05.000Z',
		attempts: 2
	});
	safeUpdateCustomReminder(owner.id, tripReminder.id, { offsetMinutes: 1440, title: 'Pack' });
	const tripRow = kit.selectFrom(reminders).where(eq(reminders.id, BigInt(tripReminder.id))).executeSync()[0]!;
	expect(tripRow.fire_at).toBe('2099-05-31T09:00:00.000Z');
	expect(tripRow.name).toBe('Pack');
	expect(tripRow.status).toBe('sent');
	expect(tripRow.sent_at).toBe('2099-01-01T00:00:05.000Z');
	expect(tripRow.attempts).toBe(2n);

	const seg = makeSegment(kit, trip.id, {
		type: 'hotel',
		title: 'Inn',
		startAt: '2099-07-10T15:00:00.000Z',
		startTz: 'UTC'
	});
	const segReminder = makeReminder(kit, {
		userId: owner.id,
		kind: 'custom',
		refType: 'segment',
		refId: seg.id,
		fireAt: '2099-01-01T00:00:00.000Z',
		status: 'sent',
		sentAt: '2099-01-02T00:00:05.000Z',
		attempts: 4
	});
	safeUpdateCustomReminder(owner.id, segReminder.id, { offsetMinutes: 60, customNote: 'Leave early' });
	const segRow = kit.selectFrom(reminders).where(eq(reminders.id, BigInt(segReminder.id))).executeSync()[0]!;
	expect(segRow.fire_at).toBe('2099-07-10T14:00:00.000Z');
	expect(segRow.description).toBe('Leave early');
	expect(segRow.status).toBe('sent');
	expect(segRow.sent_at).toBe('2099-01-02T00:00:05.000Z');
	expect(segRow.attempts).toBe(4n);
});

test('safeUpdateCustomReminder does not overwrite another user and ignores a revoked share', () => {
	const host = makeUser(kit, { email: 'host-off@x.c', passwordHash: 'x', displayName: 'H' });
	const guest = makeUser(kit, { email: 'guest-off@x.c', passwordHash: 'x', displayName: 'G' });
	const shared = makeTrip(kit, host.id, { name: 'Shared', startDate: '2099-08-15', notes: 'PRIVATENOTES' });
	const share = makeShare(kit, { tripId: shared.id, sharedWithUserId: guest.id });
	const hostReminder = makeReminder(kit, {
		userId: host.id,
		kind: 'custom',
		refType: 'trip',
		refId: shared.id,
		fireAt: '2098-01-01T00:00:00.000Z',
		status: 'pending',
		attempts: 1
	});
	const guestReminder = makeReminder(kit, {
		userId: guest.id,
		kind: 'custom',
		refType: 'trip',
		refId: shared.id,
		fireAt: '2098-06-01T00:00:00.000Z',
		status: 'sent',
		sentAt: '2098-06-01T00:00:05.000Z',
		attempts: 3
	});

	safeUpdateCustomReminder(guest.id, guestReminder.id, { offsetMinutes: 1440, title: 'Guest label' });
	const guestRow = kit.selectFrom(reminders).where(eq(reminders.id, BigInt(guestReminder.id))).executeSync()[0]!;
	expect(guestRow.fire_at).toBe('2099-08-14T09:00:00.000Z');
	expect(guestRow.name).toBe('Guest label');
	expect(guestRow.status).toBe('sent');
	expect(guestRow.sent_at).toBe('2098-06-01T00:00:05.000Z');
	expect(guestRow.attempts).toBe(3n);
	const hostRow = kit.selectFrom(reminders).where(eq(reminders.id, BigInt(hostReminder.id))).executeSync()[0]!;
	expect(hostRow.fire_at).toBe('2098-01-01T00:00:00.000Z');
	expect(hostRow.status).toBe('pending');
	expect(hostRow.attempts).toBe(1n);

	deleteShare(share.id);
	safeUpdateCustomReminder(guest.id, guestReminder.id, { offsetMinutes: 60, title: 'After revoke' });
	const after = kit.selectFrom(reminders).where(eq(reminders.id, BigInt(guestReminder.id))).executeSync()[0]!;
	expect(after.fire_at).toBe('2099-08-14T09:00:00.000Z');
	expect(after.name).toBe('After revoke');
	expect(after.status).toBe('sent');
	expect(after.sent_at).toBe('2098-06-01T00:00:05.000Z');
	expect(after.attempts).toBe(3n);
	const hostAfter = kit.selectFrom(reminders).where(eq(reminders.id, BigInt(hostReminder.id))).executeSync()[0]!;
	expect(hostAfter.fire_at).toBe('2098-01-01T00:00:00.000Z');
	expect(hostAfter.status).toBe('pending');
});

function expectGenericCopy(message: { title: string; body: string; link: string }, link: string) {
	if (message.title === 'Check-in reminder') {
		expect(message.body).toBe('A flight you track is departing soon.');
	} else if (message.title === 'Mail hold ending') {
		expect(message.body).toBe('A mail hold ends soon. Renew it if you will still be away.');
	} else {
		expect(message.title).toBe('Reminder');
		expect(message.body).toBe('A scheduled reminder is due.');
	}
	expect(message.link).toBe(link);
	expect(message.link).not.toBe('/trips/0');
}

test('runDueReminders links authorized flight and segment reminders to the trip', async () => {
	const seg = makeSegment(kit, trip.id, {
		type: 'flight',
		title: 'UA999 SECRET',
		startAt: '2099-01-02T00:00:00.000Z',
		startTz: 'UTC',
		confirmationNumber: 'CONF-998877'
	});
	makeReminder(kit, {
		userId: owner.id,
		kind: 'flight_checkin',
		refType: 'segment',
		refId: seg.id,
		fireAt: '2000-01-01T00:00:00Z'
	});
	makeReminder(kit, {
		userId: owner.id,
		kind: 'custom',
		refType: 'segment',
		refId: seg.id,
		fireAt: '2000-01-01T01:00:00Z'
	});
	await runDueReminders(new Date('2026-01-01T00:00:00Z'));
	expect(delivered).toHaveLength(2);
	for (const item of delivered) expectGenericCopy(item.m, `/trips/${trip.id}`);
	expect(JSON.stringify(delivered)).not.toContain('CONF-998877');
	expect(JSON.stringify(delivered)).not.toContain('UA999');
});

test('runDueReminders links an unlinked custom reminder to /trips', async () => {
	makeReminder(kit, {
		userId: owner.id,
		kind: 'custom',
		refType: 'trip',
		refId: 0,
		fireAt: '2000-01-01T00:00:00Z'
	});
	await runDueReminders(new Date('2026-01-01T00:00:00Z'));
	expect(delivered).toHaveLength(1);
	expectGenericCopy(delivered[0].m, '/trips');
});

test('runDueReminders links a shared trip and segment while shared, then falls back', async () => {
	const host = makeUser(kit, { email: 'host-link@x.c', passwordHash: 'x', displayName: 'H' });
	const guest = makeUser(kit, { email: 'guest-link@x.c', passwordHash: 'x', displayName: 'G' });
	const shared = makeTrip(kit, host.id, { name: 'PRIVATENAME', notes: 'PRIVATENOTES', startDate: '2099-04-01' });
	const seg = makeSegment(kit, shared.id, {
		type: 'train',
		title: 'SECRET TRAIN',
		startAt: '2099-04-02T10:00:00Z',
		startTz: 'UTC',
		confirmationNumber: 'CONF-SECRET'
	});
	const share = makeShare(kit, { tripId: shared.id, sharedWithUserId: guest.id });
	makeReminder(kit, {
		userId: guest.id,
		kind: 'custom',
		refType: 'trip',
		refId: shared.id,
		fireAt: '2000-01-01T00:00:00Z'
	});
	makeReminder(kit, {
		userId: guest.id,
		kind: 'custom',
		refType: 'segment',
		refId: seg.id,
		fireAt: '2000-01-01T01:00:00Z'
	});
	await runDueReminders(new Date('2026-01-01T00:00:00Z'));
	expect(delivered).toHaveLength(2);
	for (const item of delivered) expectGenericCopy(item.m, `/trips/${shared.id}`);
	expect(JSON.stringify(delivered)).not.toContain('PRIVATENAME');
	expect(JSON.stringify(delivered)).not.toContain('PRIVATENOTES');
	expect(JSON.stringify(delivered)).not.toContain('CONF-SECRET');

	deleteShare(share.id);
	kit.updateTable(reminders).set({ status: 'pending' }).executeSync();
	delivered.length = 0;
	await runDueReminders(new Date('2026-01-01T00:00:00Z'));
	expect(delivered).toHaveLength(2);
	for (const item of delivered) expectGenericCopy(item.m, '/trips');
	expect(JSON.stringify(delivered)).not.toContain('PRIVATENOTES');
});

test('runDueReminders falls back when a segment or mail hold is missing or no longer viewable', async () => {
	const host = makeUser(kit, { email: 'host-hold@x.c', passwordHash: 'x', displayName: 'H' });
	const guest = makeUser(kit, { email: 'guest-hold@x.c', passwordHash: 'x', displayName: 'G' });
	const shared = makeTrip(kit, host.id, { name: 'Away', notes: 'NOTESECRET', startDate: '2099-03-01' });
	const share = makeShare(kit, { tripId: shared.id, sharedWithUserId: guest.id });
	const hold = createMailHold({
		tripId: shared.id,
		carrier: 'USPS',
		startDate: '2099-03-01',
		endDate: '2099-03-08',
		confirmationNumber: 'HOLDSECRET'
	});
	makeReminder(kit, {
		userId: guest.id,
		kind: 'mail_hold',
		refType: 'mail_hold',
		refId: hold.id,
		fireAt: '2000-01-01T00:00:00Z'
	});
	await runDueReminders(new Date('2026-01-01T00:00:00Z'));
	expect(delivered).toHaveLength(1);
	expectGenericCopy(delivered[0].m, `/trips/${shared.id}`);
	expect(JSON.stringify(delivered)).not.toContain('HOLDSECRET');
	expect(JSON.stringify(delivered)).not.toContain('NOTESECRET');

	deleteShare(share.id);
	kit.updateTable(reminders).set({ status: 'pending' }).executeSync();
	delivered.length = 0;
	makeReminder(kit, {
		userId: owner.id,
		kind: 'flight_checkin',
		refType: 'segment',
		refId: 42424241,
		fireAt: '2000-01-01T02:00:00Z'
	});
	makeReminder(kit, {
		userId: owner.id,
		kind: 'custom',
		refType: 'segment',
		refId: 42424242,
		fireAt: '2000-01-01T03:00:00Z'
	});
	makeReminder(kit, {
		userId: owner.id,
		kind: 'mail_hold',
		refType: 'mail_hold',
		refId: 42424243,
		fireAt: '2000-01-01T04:00:00Z'
	});
	await runDueReminders(new Date('2026-01-01T00:00:00Z'));
	expect(delivered).toHaveLength(4);
	for (const item of delivered) expectGenericCopy(item.m, '/trips');
	expect(JSON.stringify(delivered)).not.toContain('HOLDSECRET');
});

test('runDueReminders links an owned custom document reminder to documents', async () => {
	const doc = createTravelDocument(owner.id, { type: 'passport', number: 'DOCSECRET' });
	makeReminder(kit, {
		userId: owner.id,
		kind: 'custom',
		refType: 'document',
		refId: doc.id,
		fireAt: '2000-01-01T00:00:00Z'
	});
	await runDueReminders(new Date('2026-01-01T00:00:00Z'));
	expect(delivered).toHaveLength(1);
	expect(delivered[0].m.title).toBe('Reminder');
	expect(delivered[0].m.body).toBe('A scheduled reminder is due.');
	expect(delivered[0].m.link).toBe('/profile/documents');
	expect(JSON.stringify(delivered)).not.toContain('DOCSECRET');
});
