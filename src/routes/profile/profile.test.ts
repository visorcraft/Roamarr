import { createHash } from 'node:crypto';
import type { ComponentProps } from 'svelte';
import { render } from 'svelte/server';
import { beforeEach, test, expect, vi } from 'vitest';

const ctx = vi.hoisted(() => ({
	kit: null as unknown as import('@visorcraft/mongreldb-kit').KitDatabase
}));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});
import { kit } from '$lib/server/db';

import { makeReminder, makeUser } from '../../../tests/helpers';

vi.mock('$lib/server/reminders', async () => {
	const actual = await vi.importActual<typeof import('$lib/server/reminders')>('$lib/server/reminders');
	return {
		...actual,
		upsertRemindersForDocument: vi.fn(actual.upsertRemindersForDocument),
		cancelRemindersFor: vi.fn(actual.cancelRemindersFor),
		rearmDocumentRemindersForUser: vi.fn(actual.rearmDocumentRemindersForUser)
	};
});
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$app/forms', () => ({ enhance: vi.fn() }));

import { addDocument } from '$lib/server/travelDocuments';
import { _updateProfile, actions } from './+page.server';
import { _updatePassword, _changeEmail, _regenerateUserCalendarToken } from '$lib/server/profileActions';
import { actions as emailActions } from './email/+page.server';
import { actions as passwordActions } from './security/+page.server';
import { actions as calendarActions } from './calendar/+page.server';
import { actions as contactsActions } from './contacts/+page.server';
import { load as loadDocuments } from './documents/+page.server';
import DocumentsPage, { documentTypeLabel, expiryText, maskDocumentNumber } from './documents/+page.svelte';
import EditDocumentPage from './documents/[id]/edit/+page.svelte';
import { load as loadEditDocument } from './documents/[id]/edit/+page.server';
import { accountAndTemplatesTools } from '$lib/server/mcpTools/accountAndTemplates';
import { rearmDocumentRemindersForUser, upsertRemindersForDocument } from '$lib/server/reminders';
import { users, travelDocuments, loyaltyPrograms, sessions, auditLogs, emergencyContacts, reminders } from '$lib/server/db/mongrelSchema';
import { decrypt } from '$lib/server/crypto';
import { eq } from '@visorcraft/mongreldb-kit';
import { createSession, hashPassword, verifyPassword } from '$lib/server/auth';
import { makeKitUser } from '../../../tests/kitHelpers';
import * as profileRepo from '$lib/server/repositories/profileRepo';

function makeTestUser(over: any = {}) {
	return makeKitUser({
		email: over.email,
		password_hash: over.passwordHash,
		display_name: over.displayName,
		role: (over.role as 'admin' | 'user') ?? 'user',
		timezone: over.timezone,
		theme_id: over.themeId,
		default_currency: over.defaultCurrency,
		calendar_token: over.calendarToken ?? null,
		calendar_token_expires_at: over.calendarTokenExpiresAt ?? null,
		must_reset_password: over.mustResetPassword ?? false,
		disabled: over.disabled ?? false,
		flight_checkin_lead_hours: over.flightCheckinLeadHours
			? BigInt(over.flightCheckinLeadHours)
			: undefined,
		document_expiry_lead_days: over.documentExpiryLeadDays
			? BigInt(over.documentExpiryLeadDays)
			: undefined,
		email_notifications: over.emailNotifications ?? undefined,
		webhook_notifications: over.webhookNotifications ?? undefined
	});
}

beforeEach(() => {
	vi.clearAllMocks();
	kit.deleteFrom(reminders).executeSync();
	kit.deleteFrom(auditLogs).executeSync();
	kit.deleteFrom(sessions).executeSync();
	kit.deleteFrom(emergencyContacts).executeSync();
	kit.deleteFrom(loyaltyPrograms).executeSync();
	kit.deleteFrom(travelDocuments).executeSync();
	kit.deleteFrom(users).executeSync();
});

test('document number is encrypted at rest and arms a reminder', () => {
	const u = makeTestUser({ email: 'a@x.c', passwordHash: 'x', displayName: 'A' });
	addDocument(Number(u.id), {
		type: 'passport',
		number: 'X1234567',
		issuingAuthority: 'US',
		expiresOn: '2030-01-01'
	});
	const row = kit.selectFrom(travelDocuments).executeSync()[0]!;
	expect(row.number).not.toBe('X1234567');
	expect(decrypt(row.number!)).toBe('X1234567');
	expect(upsertRemindersForDocument).toHaveBeenCalled();
	expect(kit.selectFrom(reminders).executeSync()).toMatchObject([
		{ kind: 'document_expiry', ref_id: row.id }
	]);
});

const reminderProfile = {
	displayName: 'Traveler',
	timezone: 'UTC',
	flightCheckinLeadHours: 24,
	documentExpiryLeadDays: 90,
	emailNotifications: true,
	webhookNotifications: true,
	ntfyNotifications: true,
	defaultCurrency: 'USD',
	temperatureUnit: 'c',
	timeFormat: '24h'
};

function reminderForDocument(id: number) {
	return kit.selectFrom(reminders).where(eq(reminders.ref_id, BigInt(id))).executeSync()[0];
}

test.each([
	{ change: { documentExpiryLeadDays: 60 }, fireAt: '2099-11-02T09:00:00.000Z' },
	{ change: { timezone: 'America/New_York' }, fireAt: '2099-10-03T13:00:00.000Z' }
])('profile changes $change and reschedules only documents with expiry dates', ({ change, fireAt }) => {
	const u = makeUser(kit, reminderProfile);
	const passport = addDocument(u.id, { type: 'passport', expiresOn: '2100-01-01' });
	const license = addDocument(u.id, { type: 'drivers_license' });
	const untouched = makeReminder(kit, {
		userId: u.id,
		kind: 'document_expiry',
		refType: 'document',
		refId: license.id
	});
	const flight = makeReminder(kit, {
		userId: u.id,
		kind: 'flight_checkin',
		refType: 'segment',
		refId: 1000,
		fireAt: '2099-12-01T09:00:00.000Z'
	});
	expect(reminderForDocument(passport.id)).toMatchObject({
		status: 'pending', fire_at: '2099-10-03T09:00:00.000Z'
	});

	_updateProfile(u.id, { ...reminderProfile, ...change });

	expect(rearmDocumentRemindersForUser).toHaveBeenCalledExactlyOnceWith(u.id);
	expect(reminderForDocument(passport.id)).toMatchObject({ status: 'pending', fire_at: fireAt });
	expect(reminderForDocument(license.id)).toMatchObject({
		id: BigInt(untouched.id), fire_at: untouched.fireAt
	});
	expect(kit.selectFrom(reminders).where(eq(reminders.id, BigInt(flight.id))).executeSync()[0])
		.toMatchObject({ status: 'pending', fire_at: flight.fireAt });
});

test.each([
	{
		source: 'web',
		update: (userId: number) => _updateProfile(userId, {
			...reminderProfile, displayName: 'Ada', flightCheckinLeadHours: 48, defaultCurrency: 'EUR'
		})
	},
	{
		source: 'MCP display name update',
		update: (userId: number) => updateProfileTool(userId, { displayName: 'Ada' })
	},
	{
		source: 'MCP flight check-in lead update',
		update: (userId: number) => updateProfileTool(userId, {
			flightCheckinLeadHours: 48, documentExpiryLeadDays: 90, timezone: 'UTC'
		})
	}
])('$source keeps a sent document reminder when unrelated preferences change', async ({ update }) => {
	const u = makeUser(kit, reminderProfile);
	const passport = addDocument(u.id, { type: 'passport', expiresOn: '2100-01-01' });
	const reminder = reminderForDocument(passport.id);
	const sentAt = '2026-01-01T09:00:00.000Z';
	kit.updateTable(reminders).set({ status: 'sent', sent_at: sentAt })
		.where(eq(reminders.id, reminder.id)).executeSync();

	await update(u.id);

	expect(rearmDocumentRemindersForUser).not.toHaveBeenCalled();
	expect(reminderForDocument(passport.id)).toMatchObject({
		id: reminder.id, status: 'sent', sent_at: sentAt, fire_at: reminder.fire_at
	});
});

async function updateProfileTool(userId: number, args: Record<string, unknown>) {
	const result = await accountAndTemplatesTools.roamarr_profile_update.handler({
		userId, args, scopes: ['profile-prefs:write']
	});
	expect(JSON.parse(result.content[0].text)).toEqual({ ok: true });
}

test.each([
	{ change: { documentExpiryLeadDays: 0 }, fireAt: '2100-01-01T09:00:00.000Z' },
	{ change: { timezone: 'America/New_York' }, fireAt: '2099-10-03T13:00:00.000Z' }
])('MCP profile changes $change and reschedules document expiry', async ({ change, fireAt }) => {
	const u = makeUser(kit, reminderProfile);
	const passport = addDocument(u.id, { type: 'passport', expiresOn: '2100-01-01' });
	expect(reminderForDocument(passport.id).fire_at).toBe('2099-10-03T09:00:00.000Z');

	await updateProfileTool(u.id, change);

	expect(rearmDocumentRemindersForUser).toHaveBeenCalledExactlyOnceWith(u.id);
	expect(reminderForDocument(passport.id)).toMatchObject({ status: 'pending', fire_at: fireAt });
});

test.each([
	[60, 'when within 60 days'],
	[1, 'when within 1 day'],
	[0, 'when expired']
])('documents load and render the configured expiry lead of %i days', async (documentExpiryLeadDays, subtitle) => {
	const user = makeUser(kit, { documentExpiryLeadDays });
	const data = await loadDocuments({ locals: { user } } as Parameters<typeof loadDocuments>[0]);
	expect(data).toEqual({ documentExpiryLeadDays });
	const { body } = render(DocumentsPage, {
		props: { data: data as ComponentProps<typeof DocumentsPage>['data'] }
	});
	expect(body).toContain(`Expiry highlighted ${subtitle}.</p>`);
});

test.each([
	[' X1234567 ', '••••4567'],
	['1234', '••••'],
	[' 123 ', '••••']
])('masks document number %j', (number, masked) => {
	expect(maskDocumentNumber(number)).toBe(masked);
});

test.each([
	{ type: 'national_id' as const, label: 'National ID card' },
	{ type: 'drivers_license' as const, label: "Driver's license" }
])('documents use a human label for $type and keep the edit number intact', async ({ type, label }) => {
	const user = makeUser(kit);
	const number = 'X1234567';
	const doc = addDocument(user.id, { type, number });
	const data = await loadEditDocument({
		locals: { user }, params: { id: String(doc.id) }
	} as Parameters<typeof loadEditDocument>[0]);
	const { body } = render(EditDocumentPage, {
		props: { data: data as ComponentProps<typeof EditDocumentPage>['data'] }
	});
	expect(documentTypeLabel(type)).toBe(label.replace("'", '’'));
	expect(documentTypeLabel('other')).toBe('other');
	expect(body).toContain(`<p class="page-subtitle">${label}</p>`);
	expect(body).toMatch(/<input\b[^>]*name="number"[^>]*value="X1234567"/);
});

test('expiry formatting uses the configured lead and keeps passport advice subtle', () => {
	const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-01-01T20:00:00Z'));
	try {
		const format = (type: string, date: string, lead = 60) => expiryText(type, date, lead, (value) => value);
		expect(format('national_id', '2026-03-02')).toContain('<span class="badge badge-amber badge-compact ml-1.5">Expiring soon</span>');
		expect(format('national_id', '2026-03-02')).not.toContain('&lt; 6 mo');
		expect(format('national_id', '2026-01-01', 0)).toContain('<span class="badge badge-amber badge-compact ml-1.5">Expiring soon</span>');
		expect(format('national_id', '2026-01-02', 0)).toContain('var(--theme-readable-muted)">2026-01-02</span>');
		expect(format('passport', '2026-06-30')).toBe(
			'<span style="color: var(--theme-readable-muted)">2026-06-30</span>' +
			'<span style="color: var(--theme-readable-faint)"> · &lt; 6 mo</span>'
		);
		expect(format('passport', '2026-07-01')).not.toContain('&lt; 6 mo');
		expect(format('passport', '2025-12-31')).toBe(
			'<span style="color: var(--theme-readable-muted)">2025-12-31</span>' +
			'<span class="badge badge-red badge-compact ml-1.5">Expired</span>'
		);
	} finally {
		now.mockRestore();
	}
});

test('update profile changes display name, timezone and reminder leads', () => {
	const u = makeUser(kit, { email: 'p1@x.c', passwordHash: 'x', displayName: 'P1', timezone: 'UTC' });
	_updateProfile(u.id, {
		displayName: 'Ada',
		timezone: 'America/New_York',
		flightCheckinLeadHours: 48,
		documentExpiryLeadDays: 60,
		emailNotifications: true,
		webhookNotifications: false,
		ntfyNotifications: false,
		defaultCurrency: 'eur',
		temperatureUnit: 'f',
		timeFormat: '12h'
	});
	const row = kit.selectFrom(users).where(eq(users.id, BigInt(u.id))).executeSync()[0]!;
	expect(row.display_name).toBe('Ada');
	expect(row.timezone).toBe('America/New_York');
	expect(Number(row.flight_checkin_lead_hours)).toBe(48);
	expect(Number(row.document_expiry_lead_days)).toBe(60);
	expect(row.default_currency).toBe('EUR');
	expect(row.temperature_unit).toBe('f');
	expect(row.time_format).toBe('12h');
	expect(row.ntfy_notifications).toBe(false);
});

test('update profile rejects invalid unit preferences', () => {
	const u = makeUser(kit, { email: 'p-units@x.c', passwordHash: 'x', displayName: 'P', timezone: 'UTC' });
	const base = {
		displayName: 'P',
		timezone: 'UTC',
		flightCheckinLeadHours: 24,
		documentExpiryLeadDays: 90,
		emailNotifications: true,
		webhookNotifications: true,
		ntfyNotifications: true,
		defaultCurrency: 'USD'
	};
	expect(() => _updateProfile(u.id, { ...base, temperatureUnit: 'kelvin', timeFormat: '24h' })).toThrow(
		'Temperature unit must be °C or °F'
	);
	expect(() => _updateProfile(u.id, { ...base, temperatureUnit: 'c', timeFormat: '8h' })).toThrow(
		'Time format must be 12h or 24h'
	);
});

test('update profile rejects invalid timezone', () => {
	const u = makeUser(kit, { email: 'p2@x.c', passwordHash: 'x', displayName: 'P2', timezone: 'UTC' });
	expect(() =>
		_updateProfile(u.id, {
			displayName: 'P2',
			timezone: 'Mars/Colony',
			flightCheckinLeadHours: 24,
			documentExpiryLeadDays: 90,
			emailNotifications: true,
			webhookNotifications: true,
			ntfyNotifications: true,
			defaultCurrency: 'USD',
			temperatureUnit: 'c',
			timeFormat: '24h'
		})
	).toThrow('Invalid timezone');
});

test('update profile rejects negative or fractional reminder leads', () => {
	const u = makeUser(kit, { email: 'p-lead@x.c', passwordHash: 'x', displayName: 'P', timezone: 'UTC' });
	expect(() =>
		_updateProfile(u.id, {
			displayName: 'P',
			timezone: 'UTC',
			flightCheckinLeadHours: -1,
			documentExpiryLeadDays: 90,
			emailNotifications: true,
			webhookNotifications: true,
			ntfyNotifications: true,
			defaultCurrency: 'USD',
			temperatureUnit: 'c',
			timeFormat: '24h'
		})
	).toThrow('Flight check-in lead must be a non-negative integer');
	expect(() =>
		_updateProfile(u.id, {
			displayName: 'P',
			timezone: 'UTC',
			flightCheckinLeadHours: 24,
			documentExpiryLeadDays: 1.5,
			emailNotifications: true,
			webhookNotifications: true,
			ntfyNotifications: true,
			defaultCurrency: 'USD',
			temperatureUnit: 'c',
			timeFormat: '24h'
		})
	).toThrow('Document expiry lead must be a non-negative integer');
});

test('update profile rejects invalid default currency', () => {
	const u = makeUser(kit, { email: 'p-currency@x.c', passwordHash: 'x', displayName: 'P', timezone: 'UTC' });
	expect(() =>
		_updateProfile(u.id, {
			displayName: 'P',
			timezone: 'UTC',
			flightCheckinLeadHours: 24,
			documentExpiryLeadDays: 90,
			emailNotifications: true,
			webhookNotifications: true,
			ntfyNotifications: true,
			defaultCurrency: 'US Dollar',
			temperatureUnit: 'c',
			timeFormat: '24h'
		})
	).toThrow('Default currency must be a 3-letter currency code');
});

test('update password requires old password and hashes new password', async () => {
	const initialHash = await hashPassword('oldsecret');
	const u = makeUser(kit, {
			email: 'p3@x.c',
			passwordHash: initialHash,
			displayName: 'P3',
			timezone: 'UTC'
		});
	await _updatePassword(u.id, 'current-token', {
		oldPassword: 'oldsecret',
		newPassword: 'newsecret1',
		confirmPassword: 'newsecret1'
	});
	const row = kit.selectFrom(users).where(eq(users.id, BigInt(u.id))).executeSync()[0]!;
	expect(await verifyPassword(row.password_hash, 'newsecret1')).toBe(true);
	expect(await verifyPassword(row.password_hash, 'oldsecret')).toBe(false);

	const logs = kit.selectFrom(auditLogs).where(eq(auditLogs.user_id, BigInt(u.id))).executeSync();
	expect(logs).toHaveLength(1);
	expect(logs[0].action).toBe('password_change');
	expect(logs[0].entity_type).toBe('user');
	expect(Number(logs[0].entity_id)).toBe(u.id);
});

test('update password rejects wrong old password', async () => {
	const initialHash = await hashPassword('oldsecret');
	const u = makeUser(kit, {
			email: 'p4@x.c',
			passwordHash: initialHash,
			displayName: 'P4',
			timezone: 'UTC'
		});
	await expect(
		_updatePassword(u.id, 'current-token', {
			oldPassword: 'wrong',
			newPassword: 'newsecret1',
			confirmPassword: 'newsecret1'
		})
	).rejects.toThrow('Current password is incorrect');
});

test('update password rejects mismatched confirmation', async () => {
	const initialHash = await hashPassword('oldsecret');
	const u = makeUser(kit, {
			email: 'p5@x.c',
			passwordHash: initialHash,
			displayName: 'P5',
			timezone: 'UTC'
		});
	await expect(
		_updatePassword(u.id, 'current-token', {
			oldPassword: 'oldsecret',
			newPassword: 'newsecret1',
			confirmPassword: 'different'
		})
	).rejects.toThrow('New passwords do not match');
});

test('update password enforces password policy', async () => {
	const initialHash = await hashPassword('oldsecret');
	const u = makeUser(kit, {
			email: 'p6@x.c',
			passwordHash: initialHash,
			displayName: 'P6',
			timezone: 'UTC'
		});
	await expect(
		_updatePassword(u.id, 'current-token', { oldPassword: 'oldsecret', newPassword: 'short', confirmPassword: 'short' })
	).rejects.toThrow();
});

test('update password invalidates all other sessions for the user', async () => {
	const initialHash = await hashPassword('oldsecret');
	const u = makeKitUser({
		email: 'p7@x.c',
		password_hash: initialHash,
		display_name: 'P7',
		timezone: 'UTC'
	});
	const currentToken = createSession(Number(u.id));
	createSession(Number(u.id));
	createSession(Number(u.id));
	expect(kit.selectFrom(sessions).where(eq(sessions.user_id, BigInt(u.id))).executeSync()).toHaveLength(3);

	await _updatePassword(Number(u.id), currentToken, {
		oldPassword: 'oldsecret',
		newPassword: 'newsecret1',
		confirmPassword: 'newsecret1'
	});

	const remaining = kit.selectFrom(sessions).where(eq(sessions.user_id, BigInt(u.id))).executeSync();
	expect(remaining).toHaveLength(1);
	expect(remaining[0].token_hash).toBe(
		createHash('sha256').update(currentToken).digest('hex')
	);

	const logs = kit.selectFrom(auditLogs).where(eq(auditLogs.user_id, BigInt(u.id))).executeSync();
	expect(logs).toHaveLength(1);
	expect(logs[0].action).toBe('password_change');
});

test('updateProfile action sets a flash cookie and redirects', async () => {
	const u = makeUser(kit, { email: 'p-action@x.c', passwordHash: 'x', displayName: 'P', timezone: 'UTC' });
	const cookies = { set: vi.fn(), get: vi.fn() };
	const request = new Request('http://x/profile', {
		method: 'POST',
		body: new URLSearchParams({
			displayName: 'Ada',
			timezone: 'UTC',
			flightCheckinLeadHours: '24',
			documentExpiryLeadDays: '90'
		})
	});
	const locals = { user: u } as App.Locals;
	await expect(actions.updateProfile({ request, locals, cookies } as any)).rejects.toMatchObject({
		status: 303,
		location: '/profile'
	});
	expect(cookies.set).toHaveBeenCalledWith('flash', 'Profile updated.', expect.any(Object));
	expect(kit.selectFrom(users).where(eq(users.id, BigInt(u.id))).executeSync()[0]!.display_name).toBe('Ada');
});

test('updatePassword action sets a flash cookie and redirects', async () => {
	const initialHash = await hashPassword('oldsecret');
	const u = makeUser(kit, { email: 'p-pw-action@x.c', passwordHash: initialHash, displayName: 'P', timezone: 'UTC' });
	const cookies = { set: vi.fn(), get: () => 'current-token' };
	const request = new Request('http://x/profile', {
		method: 'POST',
		body: new URLSearchParams({
			oldPassword: 'oldsecret',
			newPassword: 'newsecret1',
			confirmPassword: 'newsecret1'
		})
	});
	const locals = { user: u } as App.Locals;
	await expect(passwordActions.updatePassword({ request, locals, cookies } as any)).rejects.toMatchObject({
		status: 303,
		location: '/profile/security?tab=password'
	});
	expect(cookies.set).toHaveBeenCalledWith('flash', 'Password changed.', expect.any(Object));
});

test('regenerate user calendar token mints a new token and audits', () => {
	const u = makeUser(kit, { email: 'cal@x.c', passwordHash: 'x', displayName: 'Cal', calendarToken: 'old-token' });

	const token = _regenerateUserCalendarToken(u.id);
	expect(token).not.toBe('old-token');
	expect(token).toMatch(/^[A-Za-z0-9_-]+$/);

	const row = kit.selectFrom(users).where(eq(users.id, BigInt(u.id))).executeSync()[0]!;
	expect(row.calendar_token).toBe(token);
	expect(row.calendar_token_expires_at).toBeNull();

	const logs = kit.selectFrom(auditLogs).where(eq(auditLogs.user_id, BigInt(u.id))).executeSync();
	expect(logs).toHaveLength(1);
	expect(logs[0].action).toBe('calendar_token_regenerate');
	expect(logs[0].entity_type).toBe('user');
});

test('regenerate user calendar token can set an expiry', () => {
	const u = makeUser(kit, { email: 'cal-exp@x.c', passwordHash: 'x', displayName: 'Cal' });

	const expiresAt = '2030-01-01T00:00:00Z';
	const token = _regenerateUserCalendarToken(u.id, expiresAt);

	const row = kit.selectFrom(users).where(eq(users.id, BigInt(u.id))).executeSync()[0]!;
	expect(row.calendar_token).toBe(token);
	expect(row.calendar_token_expires_at).toBe(expiresAt);
});

test('regenerateCalendarToken action sets a flash cookie and redirects', async () => {
	const u = makeUser(kit, { email: 'cal-action@x.c', passwordHash: 'x', displayName: 'Cal' });
	const cookies = { set: vi.fn(), get: vi.fn() };
	const request = new Request('http://x/profile', {
		method: 'POST',
		body: new URLSearchParams({ calendarExpiresAt: '2030-01-01T00:00:00Z' })
	});
	const locals = { user: u } as App.Locals;
	await expect(calendarActions.regenerateCalendarToken({ request, locals, cookies } as any)).rejects.toMatchObject({
		status: 303,
		location: '/profile/calendar'
	});
	expect(cookies.set).toHaveBeenCalledWith('flash', 'Calendar feed URL regenerated.', expect.any(Object));
	const row = kit.selectFrom(users).where(eq(users.id, BigInt(u.id))).executeSync()[0]!;
	expect(row.calendar_token).toBeTruthy();
	expect(row.calendar_token_expires_at).toBe('2030-01-01T00:00:00Z');
});

test('regenerate user calendar token rejects a malformed expiry', () => {
	const u = makeUser(kit, { email: 'cal-bad@x.c', passwordHash: 'x', displayName: 'Cal', calendarToken: 'old-token' });

	expect(() => _regenerateUserCalendarToken(u.id, 'banana')).toThrow(
		'Calendar feed expiry must be a valid date.'
	);
	const row = kit.selectFrom(users).where(eq(users.id, BigInt(u.id))).executeSync()[0]!;
	expect(row.calendar_token).toBe('old-token');
	expect(row.calendar_token_expires_at).toBeNull();
	const logs = kit.selectFrom(auditLogs).where(eq(auditLogs.user_id, BigInt(u.id))).executeSync();
	expect(logs).toHaveLength(0);
});

test('regenerate user calendar token rejects impossible dates and bare years', () => {
	const u = makeUser(kit, { email: 'cal-impossible@x.c', passwordHash: 'x', displayName: 'Cal', calendarToken: 'old-token' });

	expect(() => _regenerateUserCalendarToken(u.id, '2030-02-30')).toThrow(
		'Calendar feed expiry must be a valid date.'
	);
	expect(() => _regenerateUserCalendarToken(u.id, '2030')).toThrow(
		'Calendar feed expiry must be a valid date.'
	);
	const row = kit.selectFrom(users).where(eq(users.id, BigInt(u.id))).executeSync()[0]!;
	expect(row.calendar_token).toBe('old-token');
});

test('regenerate user calendar token rejects a past expiry', () => {
	const u = makeUser(kit, { email: 'cal-past@x.c', passwordHash: 'x', displayName: 'Cal', calendarToken: 'old-token' });

	expect(() => _regenerateUserCalendarToken(u.id, '2000-01-01')).toThrow(
		'Calendar feed expiry must be in the future.'
	);
	const row = kit.selectFrom(users).where(eq(users.id, BigInt(u.id))).executeSync()[0]!;
	expect(row.calendar_token).toBe('old-token');
	expect(row.calendar_token_expires_at).toBeNull();
	const logs = kit.selectFrom(auditLogs).where(eq(auditLogs.user_id, BigInt(u.id))).executeSync();
	expect(logs).toHaveLength(0);
});

test('regenerate user calendar token rejects a non-string expiry', () => {
	const u = makeUser(kit, { email: 'cal-nonstring@x.c', passwordHash: 'x', displayName: 'Cal', calendarToken: 'old-token' });

	expect(() => _regenerateUserCalendarToken(u.id, 123 as any)).toThrow(
		'Calendar feed expiry must be a valid date.'
	);
	const row = kit.selectFrom(users).where(eq(users.id, BigInt(u.id))).executeSync()[0]!;
	expect(row.calendar_token).toBe('old-token');
});

test('regenerate user calendar token stores valid expiries verbatim', () => {
	const u = makeUser(kit, { email: 'cal-valid@x.c', passwordHash: 'x', displayName: 'Cal' });

	const token1 = _regenerateUserCalendarToken(u.id, '2030-01-01');
	let row = kit.selectFrom(users).where(eq(users.id, BigInt(u.id))).executeSync()[0]!;
	expect(row.calendar_token).toBe(token1);
	expect(row.calendar_token_expires_at).toBe('2030-01-01');

	const token2 = _regenerateUserCalendarToken(u.id, '2030-01-01T00:00:00+02:00');
	row = kit.selectFrom(users).where(eq(users.id, BigInt(u.id))).executeSync()[0]!;
	expect(row.calendar_token).toBe(token2);
	expect(row.calendar_token_expires_at).toBe('2030-01-01T00:00:00+02:00');

	const token3 = _regenerateUserCalendarToken(u.id, '  2030-01-01T00:00:00Z  ');
	row = kit.selectFrom(users).where(eq(users.id, BigInt(u.id))).executeSync()[0]!;
	expect(row.calendar_token).toBe(token3);
	expect(row.calendar_token_expires_at).toBe('2030-01-01T00:00:00Z');
});

test('regenerate user calendar token stores datetime-local expiry as UTC in the user zone', () => {
	const u = makeUser(kit, { email: 'cal-wall@x.c', passwordHash: 'x', displayName: 'Cal', timezone: 'America/Chicago' });
	_regenerateUserCalendarToken(u.id, '2030-01-15T15:30');
	const row = kit.selectFrom(users).where(eq(users.id, BigInt(u.id))).executeSync()[0]!;
	expect(row.calendar_token_expires_at).toBe('2030-01-15T21:30:00.000Z');
});

test('regenerateCalendarToken action rejects a malformed expiry', async () => {
	const u = makeUser(kit, { email: 'cal-action-bad@x.c', passwordHash: 'x', displayName: 'Cal', calendarToken: 'old-token' });
	const cookies = { set: vi.fn(), get: vi.fn() };
	const request = new Request('http://x/profile/calendar', {
		method: 'POST',
		body: new URLSearchParams({ calendarExpiresAt: 'banana' })
	});
	const locals = { user: u } as App.Locals;
	const result = (await calendarActions.regenerateCalendarToken({ request, locals, cookies } as any)) as {
		status: number;
		data: { error: string };
	};
	expect(result.status).toBe(400);
	expect(result.data.error).toBe('Calendar feed expiry must be a valid date.');
	expect(cookies.set).not.toHaveBeenCalled();
	const row = kit.selectFrom(users).where(eq(users.id, BigInt(u.id))).executeSync()[0]!;
	expect(row.calendar_token).toBe('old-token');
});

test('change email requires current password and updates the email', async () => {
	const initialHash = await hashPassword('oldsecret');
	const u = makeUser(kit, { email: 'old@x.c', passwordHash: initialHash, displayName: 'U', timezone: 'UTC' });

	await _changeEmail(u.id, {
		currentPassword: 'oldsecret',
		newEmail: 'new@x.c',
		confirmEmail: 'new@x.c'
	});

	const row = kit.selectFrom(users).where(eq(users.id, BigInt(u.id))).executeSync()[0]!;
	expect(row.email).toBe('new@x.c');

	const logs = kit.selectFrom(auditLogs).where(eq(auditLogs.user_id, BigInt(u.id))).executeSync();
	expect(logs).toHaveLength(1);
	expect(logs[0].action).toBe('email_change');
	expect(logs[0].entity_type).toBe('user');
});

test('change email rejects a duplicate email', async () => {
	const initialHash = await hashPassword('oldsecret');
	const a = makeUser(kit, { email: 'dup-a@x.c', passwordHash: initialHash, displayName: 'A', timezone: 'UTC' });
	kit.insertInto(users)
		.values({ email: 'dup-b@x.c', password_hash: initialHash, display_name: 'B' })
		.executeSync();

	await expect(
		_changeEmail(a.id, { currentPassword: 'oldsecret', newEmail: 'dup-b@x.c', confirmEmail: 'dup-b@x.c' })
	).rejects.toThrow('That email is already in use.');
});

test('change email rejects wrong current password', async () => {
	const initialHash = await hashPassword('oldsecret');
	const u = makeUser(kit, { email: 'wrong@x.c', passwordHash: initialHash, displayName: 'U', timezone: 'UTC' });

	await expect(
		_changeEmail(u.id, { currentPassword: 'nope', newEmail: 'new@x.c', confirmEmail: 'new@x.c' })
	).rejects.toThrow('Current password is incorrect');
});

test('change email rejects mismatched confirmation', async () => {
	const initialHash = await hashPassword('oldsecret');
	const u = makeUser(kit, { email: 'mismatch@x.c', passwordHash: initialHash, displayName: 'U', timezone: 'UTC' });

	await expect(
		_changeEmail(u.id, { currentPassword: 'oldsecret', newEmail: 'new@x.c', confirmEmail: 'other@x.c' })
	).rejects.toThrow('Email addresses do not match.');
});

test('changeEmail action sets a flash cookie and redirects', async () => {
	const initialHash = await hashPassword('oldsecret');
	const u = makeUser(kit, { email: 'action@x.c', passwordHash: initialHash, displayName: 'U', timezone: 'UTC' });
	const cookies = { set: vi.fn(), get: vi.fn() };
	const request = new Request('http://x/profile', {
		method: 'POST',
		body: new URLSearchParams({
			currentPassword: 'oldsecret',
			newEmail: 'changed@x.c',
			confirmEmail: 'changed@x.c'
		})
	});
	const locals = { user: u } as App.Locals;
	await expect(emailActions.changeEmail({ request, locals, cookies } as any)).rejects.toMatchObject({
		status: 303,
		location: '/profile/email'
	});
	expect(cookies.set).toHaveBeenCalledWith('flash', 'Email changed.', expect.any(Object));
	expect(kit.selectFrom(users).where(eq(users.id, BigInt(u.id))).executeSync()[0]!.email).toBe('changed@x.c');
});


test('addEmergencyContact action creates a contact and redirects', async () => {
	const u = makeTestUser({ email: 'ec-action@x.c', passwordHash: 'x', displayName: 'U', timezone: 'UTC' });
	const cookies = { set: vi.fn(), get: vi.fn() };
	const request = new Request('http://x/profile', {
		method: 'POST',
		body: new URLSearchParams({
			name: 'Sam Doe',
			relationship: 'sibling',
			phone: '+1-555-0199',
			email: 'sam@x.c',
			isPrimary: 'on'
		})
	});
	const locals = { user: u } as unknown as App.Locals;
	await expect(contactsActions.addEmergencyContact({ request, locals, cookies } as any)).rejects.toMatchObject({
		status: 303,
		location: '/profile/contacts'
	});
	expect(cookies.set).toHaveBeenCalledWith('flash', 'Emergency contact added.', expect.any(Object));
	const row = kit.selectFrom(emergencyContacts).executeSync()[0]!;
	expect(row.name).toBe('Sam Doe');
	expect(row.is_primary).toBe(true);
});

test('updateEmergencyContact action edits a contact and redirects', async () => {
	const u = makeTestUser({ email: 'ec-update-action@x.c', passwordHash: 'x', displayName: 'U', timezone: 'UTC' });
	const c = profileRepo.createEmergencyContact(Number(u.id), { name: 'Old', phone: '000', isPrimary: false });
	const cookies = { set: vi.fn(), get: vi.fn() };
	const request = new Request('http://x/profile', {
		method: 'POST',
		body: new URLSearchParams({
			id: String(c.id),
			name: 'New Name',
			relationship: '',
			phone: '111',
			email: '',
			isPrimary: 'on'
		})
	});
	const locals = { user: u } as unknown as App.Locals;
	await expect(contactsActions.updateEmergencyContact({ request, locals, cookies } as any)).rejects.toMatchObject({
		status: 303,
		location: '/profile/contacts'
	});
	const row = kit.selectFrom(emergencyContacts).where(eq(emergencyContacts.id, BigInt(c.id))).executeSync()[0]!;
	expect(row.name).toBe('New Name');
	expect(row.phone).toBe('111');
	expect(row.is_primary).toBe(true);
});

test('deleteEmergencyContact action removes a contact and redirects', async () => {
	const u = makeTestUser({ email: 'ec-delete-action@x.c', passwordHash: 'x', displayName: 'U', timezone: 'UTC' });
	const c = profileRepo.createEmergencyContact(Number(u.id), { name: 'Remove me', isPrimary: false });
	const cookies = { set: vi.fn(), get: vi.fn() };
	const request = new Request('http://x/profile', {
		method: 'POST',
		body: new URLSearchParams({ id: String(c.id) })
	});
	const locals = { user: u } as unknown as App.Locals;
	await expect(contactsActions.deleteEmergencyContact({ request, locals, cookies } as any)).rejects.toMatchObject({
		status: 303,
		location: '/profile/contacts'
	});
	expect(kit.selectFrom(emergencyContacts).where(eq(emergencyContacts.id, BigInt(c.id))).executeSync()[0]).toBeUndefined();
});

test('emergency contact actions reject invalid contact ids', async () => {
	const u = makeTestUser({ email: 'ec-invalid@x.c', passwordHash: 'x', displayName: 'U', timezone: 'UTC' });
	const cookies = { set: vi.fn(), get: vi.fn() };

	const updateRequest = new Request('http://x/profile', {
		method: 'POST',
		body: new URLSearchParams({ id: 'not-a-number', name: 'X' })
	});
	const updateResult = await contactsActions.updateEmergencyContact({ request: updateRequest, locals: { user: u }, cookies } as any);
	expect(updateResult?.status).toBe(400);

	const deleteRequest = new Request('http://x/profile', {
		method: 'POST',
		body: new URLSearchParams({ id: 'not-a-number' })
	});
	const deleteResult = await contactsActions.deleteEmergencyContact({ request: deleteRequest, locals: { user: u }, cookies } as any);
	expect(deleteResult?.status).toBe(400);
});
