import { test, expect, vi, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ctx = vi.hoisted(() => ({
	kit: null as unknown as import('@visorcraft/mongreldb-kit').KitDatabase
}));
vi.mock('./db', async () => {
	const { freshDb } = await import('../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

vi.mock('./notify', () => ({
	sendMail: vi.fn(async () => true)
}));

import { createHash } from 'node:crypto';
import { eq } from '@visorcraft/mongreldb-kit';
import { hashPassword, verifyPassword } from './auth';
import { apiKeys, attachments, auditLogs, notifications, tripDocuments, users, sessions, oauthTokens } from './db/mongrelSchema';
import { makeKitUser } from '../../../tests/kitHelpers';
import { makeSyncedUser, makeTrip } from '../../../tests/helpers';
import { attachmentPath } from './attachments/attachmentStorage';
import { createApiKey, listApiKeys, verifyApiKey } from './apiKeys';
import { getSettings, updateSettings } from './settings';
import {
	adminCreateUser,
	adminDeleteUser,
	adminSendPasswordReset,
	adminUpdateUser,
	completeRequiredPasswordChange,
	normalizeEmail
} from './users';
import { sendMail } from './notify';

const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');

beforeEach(() => {
	ctx.kit.deleteFrom(apiKeys).executeSync();
	ctx.kit.deleteFrom(notifications).executeSync();
	ctx.kit.deleteFrom(oauthTokens).executeSync();
	ctx.kit.deleteFrom(sessions).executeSync();
	ctx.kit.deleteFrom(users).executeSync();
	vi.mocked(sendMail).mockReset();
	vi.mocked(sendMail).mockResolvedValue(true);
});

test('normalizeEmail trims and lowercases', () => {
	expect(normalizeEmail('  Admin@X.com ')).toBe('admin@x.com');
});

test('adminUpdateUser updates profile fields', async () => {
	const u = makeSyncedUser(ctx.kit, { email: 'admin@x.c', passwordHash: 'x', displayName: 'Admin', role: 'admin' });
	const target = ctx.kit
		.insertInto(users)
		.values({ email: 'target@x.c', password_hash: 'x', display_name: 'T', role: 'user' } as never)
		.executeSync();

	await adminUpdateUser(u.id, Number(target.id), {
		displayName: 'Target',
		email: 'new@x.c',
		role: 'user',
		disabled: false,
		mustResetPassword: true
	});

	const updated = ctx.kit.selectFrom(users).where(eq(users.id, BigInt(target.id))).executeSync()[0]!;
	expect(updated.display_name).toBe('Target');
	expect(updated.email).toBe('new@x.c');
	expect(updated.must_reset_password).toBe(true);
});

test('adminUpdateUser sets a new password and clears forced reset', async () => {
	const admin = makeSyncedUser(ctx.kit, { email: 'admin@x.c', passwordHash: 'x', displayName: 'Admin', role: 'admin' });
	const target = ctx.kit
		.insertInto(users)
		.values({
			email: 'target@x.c',
			password_hash: await hashPassword('oldpassword'),
			display_name: 'T',
			role: 'user',
			must_reset_password: true
		} as never)
		.executeSync();
	ctx.kit.insertInto(sessions).values({ token_hash: 'abc', user_id: BigInt(target.id), expires_at: '2099-01-01T00:00:00.000Z' } as never).executeSync();
	const { token: apiToken } = createApiKey(Number(target.id), { name: 'kept', scopes: ['trips:read'] });

	await adminUpdateUser(admin.id, Number(target.id), {
		displayName: 'T',
		email: 'target@x.c',
		role: 'user',
		disabled: false,
		mustResetPassword: false,
		newPassword: 'newpassword',
		confirmPassword: 'newpassword'
	});

	const updated = ctx.kit.selectFrom(users).where(eq(users.id, BigInt(target.id))).executeSync()[0]!;
	expect(await verifyPassword(updated.password_hash, 'newpassword')).toBe(true);
	expect(updated.must_reset_password).toBe(false);
	expect(ctx.kit.selectFrom(sessions).executeSync()).toHaveLength(0);
	expect(verifyApiKey(apiToken)?.userId).toBe(Number(target.id));
});

test('completeRequiredPasswordChange clears mustResetPassword', async () => {
	const u = makeSyncedUser(ctx.kit, {
		email: 'u@x.c',
		passwordHash: await hashPassword('oldpassword'),
		displayName: 'U',
		mustResetPassword: true
	});
	ctx.kit.insertInto(sessions).values({ token_hash: tokenHash('keep-token'), user_id: BigInt(u.id), expires_at: '2099-01-01T00:00:00.000Z' } as never).executeSync();
	ctx.kit.insertInto(sessions).values({ token_hash: tokenHash('drop-token'), user_id: BigInt(u.id), expires_at: '2099-01-01T00:00:00.000Z' } as never).executeSync();

	await completeRequiredPasswordChange(u.id, 'keep-token', 'newpassword', 'newpassword');

	const updated = ctx.kit.selectFrom(users).where(eq(users.id, BigInt(u.id))).executeSync()[0]!;
	expect(updated.must_reset_password).toBe(false);
	expect(await verifyPassword(updated.password_hash, 'newpassword')).toBe(true);
	expect(ctx.kit.selectFrom(sessions).executeSync()).toHaveLength(1);
});

test('adminCreateUser creates a user with a random password and forced reset', async () => {
	const admin = makeSyncedUser(ctx.kit, { email: 'admin@x.c', passwordHash: 'x', displayName: 'Admin', role: 'admin' });

	const { user: created, temporaryPassword } = await adminCreateUser(admin.id, {
		displayName: 'New User',
		email: 'new@x.c'
	});

	expect(created.display_name).toBe('New User');
	expect(created.email).toBe('new@x.c');
	expect(created.role).toBe('user');
	expect(created.must_reset_password).toBe(true);
	expect(temporaryPassword.length).toBeGreaterThanOrEqual(16);
	expect(await verifyPassword(created.password_hash, temporaryPassword)).toBe(true);
});

test('adminCreateUser rejects duplicate email', async () => {
	const admin = ctx.kit
		.insertInto(users)
		.values({ email: 'admin@x.c', password_hash: 'x', display_name: 'Admin', role: 'admin' } as never)
		.executeSync();
	ctx.kit.insertInto(users).values({ email: 'exists@x.c', password_hash: 'x', display_name: 'Existing' } as never).executeSync();

	await expect(
		adminCreateUser(Number(admin.id), { displayName: 'Duplicate', email: 'exists@x.c' })
	).rejects.toThrow(/already in use/i);
});

test('adminDeleteUser removes a user', async () => {
	const admin = makeSyncedUser(ctx.kit, { email: 'admin@x.c', passwordHash: 'x', displayName: 'Admin', role: 'admin' });
	const target = ctx.kit
		.insertInto(users)
		.values({ email: 'target@x.c', password_hash: 'x', display_name: 'T' } as never)
		.executeSync();

	await adminDeleteUser(admin.id, Number(target.id));

	expect(ctx.kit.selectFrom(users).where(eq(users.id, BigInt(target.id))).executeSync()[0]).toBeUndefined();
});

test('adminDeleteUser refuses to delete the last admin', async () => {
	const admin = ctx.kit
		.insertInto(users)
		.values({ email: 'admin@x.c', password_hash: 'x', display_name: 'Admin', role: 'admin' } as never)
		.executeSync();

	await expect(adminDeleteUser(Number(admin.id), Number(admin.id))).rejects.toThrow(/last admin/i);
});

test('adminSendPasswordReset sends mail through admin SMTP without a user id', async () => {
	const kitUser = makeKitUser({ email: 'target@x.c', password_hash: 'x', display_name: 'T' });
	const target = ctx.kit.selectFrom(users).where(eq(users.id, BigInt(kitUser.id))).executeSync()[0]!;

	await adminSendPasswordReset(Number(target.id), 'https://roamarr.test');
	expect(vi.mocked(sendMail)).toHaveBeenCalledOnce();
	expect(vi.mocked(sendMail).mock.calls[0]).toHaveLength(2);
	expect(vi.mocked(sendMail).mock.calls[0][0]).toBe('target@x.c');
	expect(vi.mocked(sendMail).mock.calls[0][1]).toMatchObject({
		title: 'Reset your Roamarr password',
		body: 'An administrator requested a password reset. Click the link below to choose a new password. This link expires in 1 hour.',
		linkLabel: 'Reset password'
	});
	expect(vi.mocked(sendMail).mock.calls[0][1].link).toMatch(/^https:\/\/roamarr\.test\/reset-password\//);
	expect(ctx.kit.selectFrom(notifications).executeSync()).toHaveLength(0);
});

test('adminUpdateUser invalidates sessions and revokes OAuth tokens when disabling a user', async () => {
	const admin = makeSyncedUser(ctx.kit, { email: 'admin@x.c', passwordHash: 'x', displayName: 'Admin', role: 'admin' });
	const target = ctx.kit
		.insertInto(users)
		.values({ email: 'target@x.c', password_hash: 'x', display_name: 'T', role: 'user' } as never)
		.executeSync();
	ctx.kit.insertInto(sessions).values({ token_hash: 'abc', user_id: BigInt(target.id), expires_at: '2099-01-01T00:00:00.000Z' } as never).executeSync();
	ctx.kit.insertInto(oauthTokens).values({ access_token_hash: 'h1', client_id: 'c1', user_id: BigInt(target.id), scopes: '["trips:read"]', expires_at: '2099-01-01T00:00:00.000Z', revoked_at: null } as never).executeSync();

	await adminUpdateUser(admin.id, Number(target.id), {
		displayName: 'T',
		email: 'target@x.c',
		role: 'user',
		disabled: true,
		mustResetPassword: false
	});

	expect(ctx.kit.selectFrom(sessions).where(eq(sessions.user_id, BigInt(target.id))).executeSync()).toHaveLength(0);
	const token = ctx.kit.selectFrom(oauthTokens).where(eq(oauthTokens.user_id, BigInt(target.id))).executeSync()[0]!;
	expect(token.revoked_at).toBeTruthy();
});

test('adminUpdateUser invalidates sessions when demoting an admin', async () => {
	const admin = makeSyncedUser(ctx.kit, { email: 'admin@x.c', passwordHash: 'x', displayName: 'Admin', role: 'admin' });
	const second = makeSyncedUser(ctx.kit, { email: 'second@x.c', passwordHash: 'x', displayName: 'Second', role: 'admin' });
	ctx.kit.insertInto(sessions).values({ token_hash: 'abc', user_id: BigInt(second.id), expires_at: '2099-01-01T00:00:00.000Z' } as never).executeSync();

	await adminUpdateUser(admin.id, Number(second.id), {
		displayName: 'Second',
		email: 'second@x.c',
		role: 'user',
		disabled: false,
		mustResetPassword: false
	});

	expect(ctx.kit.selectFrom(sessions).where(eq(sessions.user_id, BigInt(second.id))).executeSync()).toHaveLength(0);
});

test('last enabled admin cannot be disabled, demoted, or deleted while another admin is disabled', async () => {
	const active = makeSyncedUser(ctx.kit, { email: 'active@x.c', passwordHash: 'x', displayName: 'Active', role: 'admin' });
	const disabledAdmin = makeSyncedUser(ctx.kit, { email: 'disabled@x.c', passwordHash: 'x', displayName: 'Disabled', role: 'admin', disabled: true });
	const profile = { displayName: 'Active', email: 'active@x.c', mustResetPassword: false };

	await expect(adminUpdateUser(active.id, active.id, { ...profile, role: 'admin', disabled: true })).rejects.toThrow(/last admin/i);
	await expect(adminUpdateUser(disabledAdmin.id, active.id, { ...profile, role: 'user', disabled: false })).rejects.toThrow(/last admin/i);
	await expect(adminDeleteUser(active.id, active.id)).rejects.toThrow(/last admin/i);
	await expect(adminDeleteUser(disabledAdmin.id, active.id)).rejects.toThrow(/last admin/i);

	const row = ctx.kit.selectFrom(users).where(eq(users.id, BigInt(active.id))).executeSync()[0]!;
	expect(row.role).toBe('admin');
	expect(row.disabled).toBe(false);
});

test('an already-disabled admin can be updated, demoted, and deleted while one enabled admin remains', async () => {
	const active = makeSyncedUser(ctx.kit, { email: 'active@x.c', passwordHash: 'x', displayName: 'Active', role: 'admin' });
	const disabledAdmin = makeSyncedUser(ctx.kit, { email: 'disabled@x.c', passwordHash: 'x', displayName: 'Disabled', role: 'admin', disabled: true });

	await adminUpdateUser(active.id, disabledAdmin.id, {
		displayName: 'Former',
		email: 'disabled@x.c',
		role: 'user',
		disabled: true,
		mustResetPassword: false
	});
	const demoted = ctx.kit.selectFrom(users).where(eq(users.id, BigInt(disabledAdmin.id))).executeSync()[0]!;
	expect(demoted.role).toBe('user');
	expect(demoted.display_name).toBe('Former');

	const removable = makeSyncedUser(ctx.kit, { email: 'removable@x.c', passwordHash: 'x', displayName: 'Removable', role: 'admin', disabled: true });
	await adminDeleteUser(active.id, removable.id);
	expect(ctx.kit.selectFrom(users).where(eq(users.id, BigInt(removable.id))).executeSync()[0]).toBeUndefined();
	expect(ctx.kit.selectFrom(users).where(eq(users.id, BigInt(active.id))).executeSync()[0]?.role).toBe('admin');
});

test('adminUpdateUser preserves leading and trailing spaces and rejects a padded mismatch', async () => {
	const admin = makeSyncedUser(ctx.kit, { email: 'admin@x.c', passwordHash: 'x', displayName: 'Admin', role: 'admin' });
	const target = ctx.kit
		.insertInto(users)
		.values({
			email: 'target@x.c',
			password_hash: await hashPassword('oldpassword'),
			display_name: 'T',
			role: 'user'
		} as never)
		.executeSync();
	const profile = { displayName: 'T', email: 'target@x.c', role: 'user' as const, disabled: false, mustResetPassword: false };

	await expect(adminUpdateUser(admin.id, Number(target.id), {
		...profile,
		newPassword: 'newpassword',
		confirmPassword: 'newpassword '
	})).rejects.toThrow(/do not match/i);
	const unchanged = ctx.kit.selectFrom(users).where(eq(users.id, BigInt(target.id))).executeSync()[0]!;
	expect(await verifyPassword(unchanged.password_hash, 'oldpassword')).toBe(true);

	const padded = '  newpassword  ';
	await adminUpdateUser(admin.id, Number(target.id), { ...profile, newPassword: padded, confirmPassword: padded });
	const updated = ctx.kit.selectFrom(users).where(eq(users.id, BigInt(target.id))).executeSync()[0]!;
	expect(await verifyPassword(updated.password_hash, padded)).toBe(true);
	expect(await verifyPassword(updated.password_hash, padded.trim())).toBe(false);
});

test('adminCreateUser applies instance defaults and returns the chosen role', async () => {
	const previous = getSettings();
	updateSettings({
		defaultTimezone: 'Pacific/Auckland',
		defaultCurrency: 'NZD',
		defaultFlightCheckinLeadHours: 12,
		defaultDocumentExpiryLeadDays: 45,
		defaultMailHoldLeadDays: 9
	});
	try {
		const admin = makeSyncedUser(ctx.kit, { email: 'admin@x.c', passwordHash: 'x', displayName: 'Admin', role: 'admin' });
		const { user } = await adminCreateUser(admin.id, { displayName: 'New Admin', email: 'new-admin@x.c', role: 'admin' });
		expect(user.role).toBe('admin');
		expect(user.disabled).toBe(false);
		expect(user.must_reset_password).toBe(true);
		expect(user.timezone).toBe('Pacific/Auckland');
		expect(user.default_currency).toBe('NZD');
		expect(user.flight_checkin_lead_hours).toBe(12n);
		expect(user.document_expiry_lead_days).toBe(45n);
		expect(user.mail_hold_lead_days).toBe(9n);
		expect(user.email_notifications).toBe(true);
		expect(user.webhook_notifications).toBe(true);
		expect(user.theme_id).toBe('system');
		expect(user.calendar_token).toBeNull();
		expect(user.calendar_token_expires_at).toBeNull();
		const stored = ctx.kit.selectFrom(users).where(eq(users.email, 'new-admin@x.c')).executeSync()[0]!;
		expect(stored.role).toBe('admin');
		expect(stored.id).toBe(user.id);
	} finally {
		updateSettings({
			defaultTimezone: previous.defaultTimezone,
			defaultCurrency: previous.defaultCurrency,
			defaultFlightCheckinLeadHours: previous.defaultFlightCheckinLeadHours,
			defaultDocumentExpiryLeadDays: previous.defaultDocumentExpiryLeadDays,
			defaultMailHoldLeadDays: previous.defaultMailHoldLeadDays
		});
	}
});

test('adminSendPasswordReset uses ORIGIN, ignores the email toggle, and fails closed when SMTP does not send', async () => {
	const quiet = makeKitUser({ email: 'quiet@x.c', password_hash: 'x', display_name: 'Q', email_notifications: false });
	const previous = process.env.ORIGIN;
	process.env.ORIGIN = 'https://public.example/';
	try {
		await adminSendPasswordReset(Number(quiet.id), 'https://request.example');
		expect(vi.mocked(sendMail)).toHaveBeenCalledOnce();
		expect(vi.mocked(sendMail).mock.calls[0]).toHaveLength(2);
		expect(vi.mocked(sendMail).mock.calls[0][0]).toBe('quiet@x.c');
		expect(vi.mocked(sendMail).mock.calls[0][1].link).toMatch(/^https:\/\/public\.example\/reset-password\//);
		expect(vi.mocked(sendMail).mock.calls[0][1].linkLabel).toBe('Reset password');
		expect(ctx.kit.selectFrom(notifications).executeSync()).toHaveLength(0);
	} finally {
		if (previous === undefined) delete process.env.ORIGIN;
		else process.env.ORIGIN = previous;
	}

	vi.mocked(sendMail).mockResolvedValueOnce(false);
	await expect(adminSendPasswordReset(Number(quiet.id), 'https://roamarr.test')).rejects.toThrow(
		'Password reset email could not be sent because outbound SMTP is not configured.'
	);
	vi.mocked(sendMail).mockRejectedValueOnce(new Error('smtp down'));
	await expect(adminSendPasswordReset(Number(quiet.id), 'https://roamarr.test')).rejects.toThrow('smtp down');
});

test('disabling a user revokes active API keys and re-enabling does not restore them', async () => {
	const admin = makeSyncedUser(ctx.kit, { email: 'admin@x.c', passwordHash: 'x', displayName: 'Admin', role: 'admin' });
	const target = makeSyncedUser(ctx.kit, { email: 'target@x.c', passwordHash: 'x', displayName: 'T', role: 'user' });
	const { key, token } = createApiKey(target.id, { name: 'phone', scopes: ['trips:read'] });
	const already = createApiKey(target.id, { name: 'old', scopes: ['trips:read'] });
	ctx.kit.updateTable(apiKeys).set({ revoked_at: '2020-01-01T00:00:00.000Z' }).where(eq(apiKeys.id, BigInt(already.key.id))).executeSync();
	const stamped = ctx.kit.selectFrom(apiKeys).where(eq(apiKeys.id, BigInt(already.key.id))).executeSync()[0]!.revoked_at;

	const profile = { displayName: 'T', email: 'target@x.c', role: 'user' as const, mustResetPassword: false };
	await adminUpdateUser(admin.id, target.id, { ...profile, disabled: true });
	expect(verifyApiKey(token)).toBeNull();
	expect(listApiKeys(target.id).find((row) => row.id === key.id)?.revoked).toBe(true);
	expect(ctx.kit.selectFrom(apiKeys).where(eq(apiKeys.id, BigInt(already.key.id))).executeSync()[0]?.revoked_at).toBe(stamped);

	await adminUpdateUser(admin.id, target.id, { ...profile, disabled: false });
	expect(listApiKeys(target.id).find((row) => row.id === key.id)?.revoked).toBe(true);
	expect(verifyApiKey(token)).toBeNull();
});

test('adminDeleteUser revokes active API keys and audits under the acting admin', async () => {
	const admin = makeSyncedUser(ctx.kit, { email: 'admin@x.c', passwordHash: 'x', displayName: 'Admin', role: 'admin' });
	const target = makeSyncedUser(ctx.kit, { email: 'target@x.c', passwordHash: 'x', displayName: 'T', role: 'user' });
	const { token } = createApiKey(target.id, { name: 'phone', scopes: ['trips:read'] });
	const other = makeSyncedUser(ctx.kit, { email: 'other@x.c', passwordHash: 'x', displayName: 'O', role: 'user' });
	const otherKey = createApiKey(other.id, { name: 'other', scopes: ['trips:read'] });

	await adminDeleteUser(admin.id, target.id);

	const rows = ctx.kit.selectFrom(apiKeys).where(eq(apiKeys.user_id, BigInt(target.id))).executeSync();
	expect(rows).toHaveLength(1);
	expect(rows[0]?.revoked_at).toBeTruthy();
	expect(verifyApiKey(token)).toBeNull();
	expect(verifyApiKey(otherKey.token)?.userId).toBe(other.id);
	const log = ctx.kit.selectFrom(auditLogs).executeSync().find((row) => row.action === 'api_key_revoke_all');
	expect(log).toBeTruthy();
	expect(Number(log?.user_id)).toBe(admin.id);
	expect(Number(log?.entity_id)).toBe(0);
	expect(JSON.parse(String(log?.meta_json))).toEqual({ userId: target.id, count: 1 });
});

test('adminDeleteUser removes owned attachment rows and ciphertext files', async () => {
	const previous = process.env.ATTACHMENTS_PATH;
	const dir = mkdtempSync(path.join(tmpdir(), 'roamarr-user-delete-'));
	process.env.ATTACHMENTS_PATH = dir;
	try {
		const admin = makeSyncedUser(ctx.kit, { email: 'admin@x.c', passwordHash: 'x', displayName: 'Admin', role: 'admin' });
		const target = makeSyncedUser(ctx.kit, { email: 'target@x.c', passwordHash: 'x', displayName: 'T', role: 'user' });
		const other = makeSyncedUser(ctx.kit, { email: 'other@x.c', passwordHash: 'x', displayName: 'O', role: 'user' });
		const trip = makeTrip(ctx.kit, target.id, { name: 'Owned' });

		function seed(ownerId: number) {
			const storageKey = randomUUID();
			const filePath = attachmentPath(storageKey, dir);
			mkdirSync(path.dirname(filePath), { recursive: true });
			writeFileSync(filePath, 'cipher');
			const row = ctx.kit
				.insertInto(attachments)
				.values({
					owner_id: BigInt(ownerId),
					storage_key: storageKey,
					filename: 'file.bin',
					content_type: 'application/octet-stream',
					size_bytes: 6n,
					context: '{}'
				} as never)
				.executeSync();
			return { id: Number(row.id), filePath };
		}

		const owned = seed(target.id);
		const collaboratorOnTrip = seed(other.id);
		const unrelated = seed(other.id);
		ctx.kit
			.insertInto(tripDocuments)
			.values({
				trip_id: BigInt(trip.id),
				segment_id: null,
				attachment_id: BigInt(collaboratorOnTrip.id),
				label: 'Shared upload',
				notes: null
			} as never)
			.executeSync();
		expect(existsSync(owned.filePath)).toBe(true);
		expect(existsSync(unrelated.filePath)).toBe(true);

		await adminDeleteUser(admin.id, target.id);

		expect(ctx.kit.selectFrom(users).where(eq(users.id, BigInt(target.id))).executeSync()).toHaveLength(0);
		expect(ctx.kit.selectFrom(attachments).where(eq(attachments.id, BigInt(owned.id))).executeSync()).toHaveLength(0);
		expect(ctx.kit.selectFrom(attachments).where(eq(attachments.id, BigInt(collaboratorOnTrip.id))).executeSync()).toHaveLength(0);
		expect(existsSync(owned.filePath)).toBe(false);
		expect(existsSync(collaboratorOnTrip.filePath)).toBe(false);
		expect(ctx.kit.selectFrom(users).where(eq(users.id, BigInt(other.id))).executeSync()).toHaveLength(1);
		expect(ctx.kit.selectFrom(attachments).where(eq(attachments.id, BigInt(unrelated.id))).executeSync()).toHaveLength(1);
		expect(existsSync(unrelated.filePath)).toBe(true);
	} finally {
		if (previous === undefined) delete process.env.ATTACHMENTS_PATH;
		else process.env.ATTACHMENTS_PATH = previous;
		rmSync(dir, { recursive: true, force: true });
	}
});
