import { readFileSync } from 'node:fs';
import { test, expect, vi, beforeEach } from 'vitest';
import { render } from 'svelte/server';

const ctx = vi.hoisted(() => ({
	kit: null as unknown as import('@visorcraft/mongreldb-kit').KitDatabase
}));
const sent = vi.hoisted(() => [] as Array<Record<string, unknown>>);
const mailControl = vi.hoisted(() => ({ throwOnSend: false }));
vi.mock('./db', async () => {
	const { freshDb } = await import('../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});
vi.mock('$app/forms', () => ({ enhance: () => {} }));
vi.mock('nodemailer', () => ({
	default: {
		createTransport: () => ({
			sendMail: async (m: Record<string, unknown>) => {
				if (mailControl.throwOnSend) throw new Error('smtp down');
				sent.push(m);
			}
		})
	}
}));

import {
	listEmergencyContacts,
	addEmergencyContact,
	updateEmergencyContact,
	deleteEmergencyContact,
	shareItineraryWithContact,
	checkShareRateLimit,
	pruneExpiredShareWindow,
	shareRateLimitSize,
	resetEmergencyShareRateLimit,
	MAX_SHARE_WINDOW_ENTRIES
} from './emergencyContacts';
import { emergencyContacts, trips, users, auditLogs, tripShares } from './db/mongrelSchema';
import { eq } from '@visorcraft/mongreldb-kit';
import { updateSettings } from './settings';
import { createTrip } from './repositories/tripsRepo';
import { makeKitUser } from '../../../tests/kitHelpers';
import { makeShare } from '../../../tests/helpers';
import { shareItineraryWithContactAction } from './tripMetaActions';
import { actions as contactsActions } from '../../routes/profile/contacts/+page.server';
import ContactsPage from '../../routes/profile/contacts/+page.svelte';
import { resetRateLimit, DEFAULT_MAX_ATTEMPTS } from './rateLimit';
import type { Transaction } from '@visorcraft/mongreldb/native.js';

beforeEach(() => {
	mailControl.throwOnSend = false;
	resetEmergencyShareRateLimit();
	resetRateLimit();
	ctx.kit.deleteFrom(tripShares).executeSync();
	ctx.kit.deleteFrom(auditLogs).executeSync();
	ctx.kit.deleteFrom(emergencyContacts).executeSync();
	ctx.kit.deleteFrom(trips).executeSync();
	ctx.kit.deleteFrom(users).executeSync();
});

test('addEmergencyContact creates a contact and audits', () => {
	const kit = ctx.kit;
	const u = makeKitUser({ email: 'ec@x.c' });

	const c = addEmergencyContact(Number(u.id), {
		name: 'Jordan Doe',
		relationship: 'spouse',
		phone: '+1-555-0100',
		email: 'jordan@x.c',
		isPrimary: true
	});

	expect(c.name).toBe('Jordan Doe');
	expect(c.relationship).toBe('spouse');
	expect(c.phone).toBe('+1-555-0100');
	expect(c.email).toBe('jordan@x.c');
	expect(c.isPrimary).toBe(true);

	const logs = kit.selectFrom(auditLogs).where(eq(auditLogs.user_id, BigInt(u.id))).executeSync();
	expect(logs).toHaveLength(1);
	expect(logs[0].action).toBe('emergency_contact_create');
	expect(logs[0].entity_type).toBe('emergency_contact');
});

test('addEmergencyContact enforces single primary contact', () => {
	const kit = ctx.kit;
	const u = makeKitUser({ email: 'ec2@x.c' });

	const first = addEmergencyContact(Number(u.id), { name: 'A', isPrimary: true });
	const second = addEmergencyContact(Number(u.id), { name: 'B', isPrimary: true });

	expect(
		kit
			.selectFrom(emergencyContacts)
			.where(eq(emergencyContacts.id, BigInt(first.id)))
			.executeSync()[0]!.is_primary
	).toBe(false);
	expect(second.isPrimary).toBe(true);
});

test('addEmergencyContact rejects empty name', () => {
	const u = makeKitUser({ email: 'ec3@x.c' });

	expect(() => addEmergencyContact(Number(u.id), { name: '   ' })).toThrow(
		expect.objectContaining({ status: 400, body: { status: 400, message: 'Name is required' } })
	);
});

test('listEmergencyContacts orders primary first then by name', () => {
	const u = makeKitUser({ email: 'ec4@x.c' });

	addEmergencyContact(Number(u.id), { name: 'Zoe', isPrimary: false });
	addEmergencyContact(Number(u.id), { name: 'Aaron', isPrimary: true });
	addEmergencyContact(Number(u.id), { name: 'Maya', isPrimary: false });

	const list = listEmergencyContacts(Number(u.id));
	expect(list.map((c) => c.name)).toEqual(['Aaron', 'Maya', 'Zoe']);
	expect(list[0].isPrimary).toBe(true);
});

test('updateEmergencyContact edits a contact and shifts primary status', () => {
	const kit = ctx.kit;
	const u = makeKitUser({ email: 'ec5@x.c' });

	const a = addEmergencyContact(Number(u.id), { name: 'A', isPrimary: true });
	const b = addEmergencyContact(Number(u.id), { name: 'B', isPrimary: false });

	updateEmergencyContact(Number(u.id), b.id, { name: 'B-updated', isPrimary: true });

	const updatedA = kit
		.selectFrom(emergencyContacts)
		.where(eq(emergencyContacts.id, BigInt(a.id)))
		.executeSync()[0]!;
	const updatedB = kit
		.selectFrom(emergencyContacts)
		.where(eq(emergencyContacts.id, BigInt(b.id)))
		.executeSync()[0]!;
	expect(updatedA.is_primary).toBe(false);
	expect(updatedB.is_primary).toBe(true);
	expect(updatedB.name).toBe('B-updated');

	const logs = kit.selectFrom(auditLogs).where(eq(auditLogs.user_id, BigInt(u.id))).executeSync();
	expect(logs.some((l) => l.action === 'emergency_contact_update')).toBe(true);
});

test('updateEmergencyContact is user-scoped', () => {
	const a = makeKitUser({ email: 'ec6-a@x.c' });
	const b = makeKitUser({ email: 'ec6-b@x.c' });

	const c = addEmergencyContact(Number(a.id), { name: 'A-contact', isPrimary: true });
	try {
		updateEmergencyContact(Number(b.id), c.id, { name: 'Hacked' });
		expect.unreachable('expected ownership error');
	} catch (e: any) {
		expect(e.status).toBe(404);
		expect(e.body?.message).toBe('Not found');
	}
});

test('deleteEmergencyContact removes only the owned contact', () => {
	const kit = ctx.kit;
	const a = makeKitUser({ email: 'ec7-a@x.c' });
	const b = makeKitUser({ email: 'ec7-b@x.c' });

	const c = addEmergencyContact(Number(a.id), { name: 'A-contact' });
	addEmergencyContact(Number(b.id), { name: 'B-contact' });

	deleteEmergencyContact(Number(a.id), c.id);

	const remainingA = kit
		.selectFrom(emergencyContacts)
		.where(eq(emergencyContacts.user_id, BigInt(a.id)))
		.executeSync();
	const remainingB = kit
		.selectFrom(emergencyContacts)
		.where(eq(emergencyContacts.user_id, BigInt(b.id)))
		.executeSync();
	expect(remainingA).toHaveLength(0);
	expect(remainingB).toHaveLength(1);
	expect(remainingB[0].name).toBe('B-contact');
});

test('shareItineraryWithContact sends link and audits', async () => {
	resetEmergencyShareRateLimit();
	sent.length = 0;
	const kit = ctx.kit;
	const u = makeKitUser({ email: 'ec-share@x.c' });
	updateSettings({ smtpHost: 'smtp.x', smtpPort: 587, smtpFrom: 'roamarr@x.c' });
	const contact = addEmergencyContact(Number(u.id), { name: 'Emergency', email: 'em@x.c' });
	const trip = createTrip(Number(u.id), { name: 'Tokyo Trip' });

	const result = await shareItineraryWithContact(
		Number(u.id),
		trip.id,
		contact.id,
		'https://roamarr.test'
	);

	expect(result.link).toMatch(/^https:\/\/roamarr\.test\/share\/[A-Za-z0-9_-]+$/);
	expect(result.sent).toBe(true);
	expect(sent.length).toBe(1);
	expect(sent[0].to).toBe('em@x.c');
	expect(sent[0].subject).toBe('Itinerary shared: Tokyo Trip');
	expect(String(sent[0].text)).toContain('Tokyo Trip');
	expect(String(sent[0].text)).toContain(result.link);

	const updated = kit.selectFrom(trips).where(eq(trips.id, BigInt(trip.id))).executeSync()[0]!;
	expect(updated.public_token).toBeTruthy();

	const logs = kit.selectFrom(auditLogs).where(eq(auditLogs.user_id, BigInt(u.id))).executeSync();
	expect(
		logs.some(
			(l) => l.action === 'emergency_share' && l.entity_type === 'trip' && Number(l.entity_id) === trip.id
		)
	).toBe(true);
});

test('shareItineraryWithContact reuses existing public token', async () => {
	resetEmergencyShareRateLimit();
	sent.length = 0;
	const u = makeKitUser({ email: 'ec-reuse@x.c' });
	updateSettings({ smtpHost: 'smtp.x', smtpPort: 587, smtpFrom: 'roamarr@x.c' });
	const contact = addEmergencyContact(Number(u.id), { name: 'Emergency', email: 'em@x.c' });
	const trip = createTrip(Number(u.id), { name: 'Paris Trip', publicToken: 'existing-token' });

	const result = await shareItineraryWithContact(
		Number(u.id),
		trip.id,
		contact.id,
		'https://roamarr.test'
	);

	expect(result.link).toBe('https://roamarr.test/share/existing-token');
	expect(sent.length).toBe(1);
});

test('shareItineraryWithContact enforces contact ownership', async () => {
	resetEmergencyShareRateLimit();
	const a = makeKitUser({ email: 'ec-own-a@x.c' });
	const b = makeKitUser({ email: 'ec-own-b@x.c' });
	const contact = addEmergencyContact(Number(a.id), { name: 'A-contact', email: 'a@x.c' });
	const trip = createTrip(Number(b.id), { name: 'B Trip' });

	try {
		await shareItineraryWithContact(Number(a.id), trip.id, contact.id, 'https://roamarr.test');
		expect.unreachable('expected ownership error');
	} catch (e: any) {
		expect(e.status).toBe(404);
	}
});

test('shareItineraryWithContact enforces trip ownership', async () => {
	resetEmergencyShareRateLimit();
	const owner = makeKitUser({ email: 'ec-trip-owner@x.c' });
	const other = makeKitUser({ email: 'ec-trip-other@x.c' });
	const contact = addEmergencyContact(Number(other.id), { name: 'Contact', email: 'c@x.c' });
	const trip = createTrip(Number(owner.id), { name: 'Private Trip' });

	try {
		await shareItineraryWithContact(Number(other.id), trip.id, contact.id, 'https://roamarr.test');
		expect.unreachable('expected trip permission error');
	} catch (e: any) {
		expect(e.status).toBe(404);
	}
});

test('shareItineraryWithContact rejects non-owner editors', async () => {
	resetEmergencyShareRateLimit();
	const kit = ctx.kit;
	const owner = makeKitUser({ email: 'ec-editor-owner@x.c' });
	const editor = makeKitUser({ email: 'ec-editor@x.c' });
	const contact = addEmergencyContact(Number(editor.id), { name: 'Contact', email: 'c@x.c' });
	const trip = createTrip(Number(owner.id), { name: 'Shared Trip' });
	makeShare(kit, { tripId: trip.id, sharedWithUserId: Number(editor.id), permission: 'edit' });

	try {
		await shareItineraryWithContact(Number(editor.id), trip.id, contact.id, 'https://roamarr.test');
		expect.unreachable('expected owner-only error');
	} catch (e: any) {
		expect(e.status).toBe(404);
	}
});

test('shareItineraryWithContact rejects contact without email', async () => {
	resetEmergencyShareRateLimit();
	const u = makeKitUser({ email: 'ec-noemail@x.c' });
	const contact = addEmergencyContact(Number(u.id), { name: 'No Email' });
	const trip = createTrip(Number(u.id), { name: 'Trip' });

	try {
		await shareItineraryWithContact(Number(u.id), trip.id, contact.id, 'https://roamarr.test');
		expect.unreachable('expected email required error');
	} catch (e: any) {
		expect(e.status).toBe(400);
	}
});

test('shareItineraryWithContact rate limits repeat shares', async () => {
	resetEmergencyShareRateLimit();
	sent.length = 0;
	const u = makeKitUser({ email: 'ec-rate@x.c' });
	updateSettings({ smtpHost: 'smtp.x', smtpPort: 587, smtpFrom: 'roamarr@x.c' });
	const contact = addEmergencyContact(Number(u.id), { name: 'Emergency', email: 'em@x.c' });
	const trip = createTrip(Number(u.id), { name: 'Rated Trip' });

	await shareItineraryWithContact(Number(u.id), trip.id, contact.id, 'https://roamarr.test');
	await shareItineraryWithContact(Number(u.id), trip.id, contact.id, 'https://roamarr.test');
	await shareItineraryWithContact(Number(u.id), trip.id, contact.id, 'https://roamarr.test');
	expect(sent.length).toBe(3);

	try {
		await shareItineraryWithContact(Number(u.id), trip.id, contact.id, 'https://roamarr.test');
		expect.unreachable('expected rate limit error');
	} catch (e: any) {
		expect(e.status).toBe(429);
	}
	expect(sent.length).toBe(3);
});

test('pruneExpiredShareWindow removes only expired buckets and reports the count', () => {
	resetEmergencyShareRateLimit();
	checkShareRateLimit(1, 1, 1);
	checkShareRateLimit(2, 2, 2);
	expect(shareRateLimitSize()).toBe(2);
	// Simulate the window elapsing by passing a future timestamp (no real waiting).
	expect(pruneExpiredShareWindow(Date.now() + 120_000)).toBe(2);
	expect(shareRateLimitSize()).toBe(0);
});

test('share rate-limit store is capped by evicting the nearest-expiry bucket when full', () => {
	resetEmergencyShareRateLimit();
	for (let i = 0; i < MAX_SHARE_WINDOW_ENTRIES; i++) {
		checkShareRateLimit(i, 1, 1);
	}
	expect(shareRateLimitSize()).toBe(MAX_SHARE_WINDOW_ENTRIES);
	expect(checkShareRateLimit(9_999_999, 9, 9)).toBe(true);
	expect(shareRateLimitSize()).toBeLessThanOrEqual(MAX_SHARE_WINDOW_ENTRIES);
});

function tripRow(tripId: number) {
	return ctx.kit.selectFrom(trips).where(eq(trips.id, BigInt(tripId))).executeSync()[0]!;
}

function shareAudit(userId: number) {
	return ctx.kit
		.selectFrom(auditLogs)
		.where(eq(auditLogs.user_id, BigInt(userId)))
		.executeSync()
		.find((l) => l.action === 'emergency_share');
}

test('shareItineraryWithContact does not mint a token or burn a rate-limit slot when SMTP is unconfigured', async () => {
	sent.length = 0;
	const u = makeKitUser({ email: 'ec-nosmtp@x.c' });
	updateSettings({ smtpHost: null });
	const contact = addEmergencyContact(Number(u.id), { name: 'Emergency', email: 'em@x.c' });
	const trip = createTrip(Number(u.id), { name: 'Private Trip' });

	const result = await shareItineraryWithContact(Number(u.id), trip.id, contact.id, 'https://roamarr.test');

	expect(result.sent).toBe(false);
	expect(result.link).toBeNull();
	expect(sent).toHaveLength(0);
	const stored = tripRow(trip.id);
	expect(stored.public_token).toBeNull();
	expect(stored.public_show_details).toBe(false);
	expect(shareRateLimitSize()).toBe(0);
	expect(JSON.parse(String(shareAudit(Number(u.id))!.meta_json)).sent).toBe(false);

	updateSettings({ smtpHost: 'smtp.x', smtpPort: 587, smtpFrom: 'roamarr@x.c' });
	for (let i = 0; i < 3; i++) {
		const ok = await shareItineraryWithContact(Number(u.id), trip.id, contact.id, 'https://roamarr.test');
		expect(ok.sent).toBe(true);
	}
	expect(sent).toHaveLength(3);
	expect(tripRow(trip.id).public_token).toBeTruthy();
	expect(tripRow(trip.id).public_show_details).toBe(false);
});

test('shareItineraryWithContact does not mint a token or burn a rate-limit slot when sendMail throws', async () => {
	sent.length = 0;
	mailControl.throwOnSend = true;
	const u = makeKitUser({ email: 'ec-throw@x.c' });
	updateSettings({ smtpHost: 'smtp.x', smtpPort: 587, smtpFrom: 'roamarr@x.c' });
	const contact = addEmergencyContact(Number(u.id), { name: 'Emergency', email: 'em@x.c' });
	const trip = createTrip(Number(u.id), { name: 'Private Trip' });

	await expect(
		shareItineraryWithContact(Number(u.id), trip.id, contact.id, 'https://roamarr.test')
	).rejects.toThrow(/smtp down/);

	const stored = tripRow(trip.id);
	expect(stored.public_token).toBeNull();
	expect(stored.public_show_details).toBe(false);
	expect(shareRateLimitSize()).toBe(0);
	expect(JSON.parse(String(shareAudit(Number(u.id))!.meta_json)).sent).toBe(false);

	mailControl.throwOnSend = false;
	for (let i = 0; i < 3; i++) {
		const ok = await shareItineraryWithContact(Number(u.id), trip.id, contact.id, 'https://roamarr.test');
		expect(ok.sent).toBe(true);
	}
	expect(sent).toHaveLength(3);
	expect(tripRow(trip.id).public_show_details).toBe(false);
});

test('failed shares keep an existing public token and show-details flag', async () => {
	const u = makeKitUser({ email: 'ec-keep@x.c' });
	const contact = addEmergencyContact(Number(u.id), { name: 'Emergency', email: 'em@x.c' });
	const trip = createTrip(Number(u.id), {
		name: 'Already Shared',
		publicToken: 'keep-me',
		publicShowDetails: true
	});

	updateSettings({ smtpHost: null });
	const unconfigured = await shareItineraryWithContact(
		Number(u.id),
		trip.id,
		contact.id,
		'https://roamarr.test'
	);
	expect(unconfigured.sent).toBe(false);
	expect(unconfigured.link).toBe('https://roamarr.test/share/keep-me');
	expect(tripRow(trip.id).public_token).toBe('keep-me');
	expect(tripRow(trip.id).public_show_details).toBe(true);

	updateSettings({ smtpHost: 'smtp.x', smtpPort: 587, smtpFrom: 'roamarr@x.c' });
	mailControl.throwOnSend = true;
	await expect(
		shareItineraryWithContact(Number(u.id), trip.id, contact.id, 'https://roamarr.test')
	).rejects.toThrow(/smtp down/);
	expect(tripRow(trip.id).public_token).toBe('keep-me');
	expect(tripRow(trip.id).public_show_details).toBe(true);
});

test('shareItineraryWithContactAction flashes sent and unconfigured outcomes', async () => {
	const u = makeKitUser({ email: 'ec-flash@x.c' });
	const contact = addEmergencyContact(Number(u.id), { name: 'Jordan Doe', email: 'em@x.c' });
	const trip = createTrip(Number(u.id), { name: 'Flash Trip' });
	const cookies = { set: vi.fn(), get: vi.fn() };
	const event = {
		locals: { user: { id: Number(u.id) } },
		params: { id: String(trip.id) },
		cookies,
		url: new URL(`https://roamarr.test/trips/${trip.id}`),
		request: new Request(`https://roamarr.test/trips/${trip.id}`, {
			method: 'POST',
			body: new URLSearchParams({ contactId: String(contact.id) })
		})
	};

	updateSettings({ smtpHost: 'smtp.x', smtpPort: 587, smtpFrom: 'roamarr@x.c' });
	await expect(shareItineraryWithContactAction(event as any)).rejects.toMatchObject({
		status: 303,
		location: `/trips/${trip.id}`
	});
	expect(cookies.set).toHaveBeenCalledWith(
		'flash',
		'Itinerary emailed to Jordan Doe.',
		expect.any(Object)
	);
	expect(tripRow(trip.id).public_token).toBeTruthy();

	const privateTrip = createTrip(Number(u.id), { name: 'Unsent Trip' });
	updateSettings({ smtpHost: null });
	cookies.set.mockClear();
	const unsent = {
		...event,
		params: { id: String(privateTrip.id) },
		url: new URL(`https://roamarr.test/trips/${privateTrip.id}`),
		request: new Request(`https://roamarr.test/trips/${privateTrip.id}`, {
			method: 'POST',
			body: new URLSearchParams({ contactId: String(contact.id) })
		})
	};
	await expect(shareItineraryWithContactAction(unsent as any)).rejects.toMatchObject({
		status: 303,
		location: `/trips/${privateTrip.id}`
	});
	expect(cookies.set).toHaveBeenCalledWith(
		'flash',
		'Email could not be sent because SMTP is not configured.',
		expect.any(Object)
	);
	expect(tripRow(privateTrip.id).public_token).toBeNull();
	expect(tripRow(privateTrip.id).public_show_details).toBe(false);
});

function failOnSecondContactPut() {
	const begin = ctx.kit.begin.bind(ctx.kit);
	return vi.spyOn(ctx.kit, 'begin').mockImplementation(() => {
		const txn = begin();
		const put = txn.put.bind(txn);
		let puts = 0;
		txn.put = ((table: string, cells: Parameters<Transaction['put']>[1]) => {
			if (table === 'emergency_contacts') {
				puts += 1;
				if (puts === 2) throw new Error('put failed');
			}
			return put(table, cells);
		}) as Transaction['put'];
		return txn;
	});
}

test('primary contact changes roll back when the transaction put fails', () => {
	const u = makeKitUser({ email: 'ec-atomic@x.c' });
	const userId = Number(u.id);
	const first = addEmergencyContact(userId, { name: 'A', isPrimary: true });
	const second = addEmergencyContact(userId, { name: 'B', isPrimary: false });

	const createSpy = failOnSecondContactPut();
	try {
		expect(() => addEmergencyContact(userId, { name: 'C', isPrimary: true })).toThrow(/put failed/);
	} finally {
		createSpy.mockRestore();
	}
	expect(listEmergencyContacts(userId).map((c) => c.name)).toEqual(['A', 'B']);
	expect(
		ctx.kit.selectFrom(emergencyContacts).where(eq(emergencyContacts.id, BigInt(first.id))).executeSync()[0]!
			.is_primary
	).toBe(true);

	const updateSpy = failOnSecondContactPut();
	try {
		expect(() => updateEmergencyContact(userId, second.id, { name: 'B-updated', isPrimary: true })).toThrow(
			/put failed/
		);
	} finally {
		updateSpy.mockRestore();
	}
	const storedA = ctx.kit
		.selectFrom(emergencyContacts)
		.where(eq(emergencyContacts.id, BigInt(first.id)))
		.executeSync()[0]!;
	const storedB = ctx.kit
		.selectFrom(emergencyContacts)
		.where(eq(emergencyContacts.id, BigInt(second.id)))
		.executeSync()[0]!;
	expect(storedA.is_primary).toBe(true);
	expect(storedB.is_primary).toBe(false);
	expect(storedB.name).toBe('B');
});

async function postContact(
	action: 'addEmergencyContact' | 'updateEmergencyContact' | 'deleteEmergencyContact',
	userId: number,
	fields: Record<string, string>
) {
	const request = new Request('http://x/profile/contacts', {
		method: 'POST',
		body: new URLSearchParams(fields)
	});
	return contactsActions[action]({
		request,
		locals: { user: { id: userId } },
		cookies: { set: vi.fn(), get: vi.fn() }
	} as any);
}

test('profile contact actions reject invalid fields and accept short test emails', async () => {
	const u = makeKitUser({ email: 'ec-valid-form@x.c' });
	const userId = Number(u.id);

	await expect(postContact('addEmergencyContact', userId, { name: 'Sam', email: 'sam@x.c' })).rejects.toMatchObject({
		status: 303,
		location: '/profile/contacts'
	});

	const invalidEmail = await postContact('addEmergencyContact', userId, { name: 'Sam', email: 'not-an-email' });
	expect(invalidEmail?.status).toBe(400);
	expect(invalidEmail?.data).toMatchObject({
		error: 'Please fix the highlighted fields.',
		formAction: 'add',
		errors: { email: 'email must be a valid email address' }
	});

	const oversized = await postContact('addEmergencyContact', userId, {
		name: 'n'.repeat(201),
		relationship: 'r'.repeat(101),
		phone: 'p'.repeat(51),
		email: `${'e'.repeat(251)}@x.c`
	});
	expect(oversized?.status).toBe(400);
	expect(oversized?.data?.errors).toMatchObject({
		name: 'name must be at most 200 characters',
		relationship: 'relationship must be at most 100 characters',
		phone: 'phone must be at most 50 characters',
		email: 'email must be at most 254 characters'
	});

	const fractional = await postContact('updateEmergencyContact', userId, { id: '1.5', name: 'Sam' });
	expect(fractional?.status).toBe(400);
	expect(fractional?.data?.errors?.id).toBe('id must be a positive integer');

	const badDelete = await postContact('deleteEmergencyContact', userId, { id: '0' });
	expect(badDelete?.status).toBe(400);
	expect(badDelete?.data?.errors?.id).toBe('id must be a positive integer');
	expect(badDelete?.data?.formAction).toBe('delete');
});

test('profile contact update and delete rethrow not-found HttpErrors', async () => {
	const owner = makeKitUser({ email: 'ec-http-a@x.c' });
	const other = makeKitUser({ email: 'ec-http-b@x.c' });
	const contact = addEmergencyContact(Number(owner.id), { name: 'Owned', email: 'owned@x.c' });

	await expect(
		postContact('updateEmergencyContact', Number(other.id), { id: String(contact.id), name: 'Hacked' })
	).rejects.toMatchObject({ status: 404 });
	await expect(
		postContact('deleteEmergencyContact', Number(other.id), { id: String(contact.id) })
	).rejects.toMatchObject({ status: 404 });
	expect(
		ctx.kit.selectFrom(emergencyContacts).where(eq(emergencyContacts.id, BigInt(contact.id))).executeSync()[0]!.name
	).toBe('Owned');
});

test('profile contact actions rate limit each route per IP', async () => {
	const u = makeKitUser({ email: 'ec-ip@x.c' });
	const userId = Number(u.id);
	const contact = addEmergencyContact(userId, { name: 'Existing', email: 'ex@x.c' });

	for (let i = 0; i < DEFAULT_MAX_ATTEMPTS; i++) {
		await expect(
			postContact('addEmergencyContact', userId, { name: `N${i}`, email: 'sam@x.c' })
		).rejects.toMatchObject({ status: 303 });
	}
	const addBlocked = await postContact('addEmergencyContact', userId, { name: 'Overflow', email: 'sam@x.c' });
	expect(addBlocked?.status).toBe(429);
	expect(addBlocked?.data?.error).toBe('Too many attempts. Try again later.');

	for (let i = 0; i < DEFAULT_MAX_ATTEMPTS; i++) {
		await expect(
			postContact('updateEmergencyContact', userId, { id: String(contact.id), name: `U${i}` })
		).rejects.toMatchObject({ status: 303 });
	}
	const updateBlocked = await postContact('updateEmergencyContact', userId, {
		id: String(contact.id),
		name: 'Overflow'
	});
	expect(updateBlocked?.status).toBe(429);

	for (let i = 0; i < DEFAULT_MAX_ATTEMPTS; i++) {
		try {
			const result = await postContact('deleteEmergencyContact', userId, { id: String(contact.id) });
			expect(result?.status).not.toBe(429);
		} catch (e: any) {
			expect(e.status).not.toBe(429);
		}
	}
	const deleteBlocked = await postContact('deleteEmergencyContact', userId, { id: String(contact.id) });
	expect(deleteBlocked?.status).toBe(429);
	expect(deleteBlocked?.data?.error).toBe('Too many attempts. Try again later.');
});

test('contacts page renders field-level errors', () => {
	const { body } = render(ContactsPage, {
		props: {
			data: { emergencyContacts: [] },
			form: {
				error: 'Please fix the highlighted fields.',
				formAction: 'add',
				errors: {
					name: 'name is required',
					relationship: 'relationship must be at most 100 characters',
					phone: 'phone must be at most 50 characters',
					email: 'email must be a valid email address'
				}
			}
		}
	} as any);
	expect(body).toContain('class="field-error"');
	expect(body).toContain('name is required');
	expect(body).toContain('relationship must be at most 100 characters');
	expect(body).toContain('phone must be at most 50 characters');
	expect(body).toContain('email must be a valid email address');

	const src = readFileSync(new URL('../../routes/profile/contacts/+page.svelte', import.meta.url), 'utf8');
	expect(src).toContain("form?.formAction === 'update'");
	expect(src).toContain("form?.formAction !== 'update'");
	expect(src).toContain('class="mt-6 grid gap-3 border-t border-line pt-5 sm:grid-cols-2"');
});

test('trip people tab source has an owner-only emergency contacts share section', () => {
	const src = readFileSync(new URL('../../routes/trips/[id]/+page.svelte', import.meta.url), 'utf8');
	const people = src.slice(src.indexOf("activeTab === 'people'"));
	const section = people.slice(0, people.indexOf("activeTab === 'notes'"));
	const peopleTitle = section.indexOf('trip-modern-panel-title">People');
	const peopleClose = section.indexOf('</section>', peopleTitle);
	const emergency = section.indexOf('Emergency contacts');
	expect(peopleClose).toBeGreaterThan(peopleTitle);
	expect(emergency).toBeGreaterThan(peopleClose);
	expect(section).toContain('{#if data.owner === true}');
	expect(section).toContain('class="trip-modern-panel mt-4"');
	expect(section).toContain('href="/profile/contacts"');
	expect(section).toContain('action="?/shareItineraryWithContact"');
	expect(section).toContain('name="contactId"');
	expect(section).toContain('Email itinerary');
	expect(section).toContain('disabled={!contact.email?.trim()}');
	expect(section).toContain('Add an email address to email this itinerary');
	expect(section).toContain('badge badge-brand badge-compact');
	expect(section).toContain('No emergency contacts saved yet.');
	expect(section).not.toContain('<svg');
});
