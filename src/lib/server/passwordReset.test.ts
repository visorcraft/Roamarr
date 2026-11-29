import { test, expect, vi, beforeEach, afterAll } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import type { Insert } from '@visorcraft/mongreldb-kit';

const ctx = vi.hoisted(
	() =>
		({
			kit: null as unknown as import('@visorcraft/mongreldb-kit').KitDatabase,
			close: null as unknown as () => void
		} as {
			kit: import('@visorcraft/mongreldb-kit').KitDatabase;
			close: () => void;
		})
);
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../tests/helpers');
	const { kit, close } = freshDb();
	Object.assign(ctx, { kit, close });
	return { kit, getDb: () => kit };
});

import {
	createPasswordResetToken,
	validatePasswordResetToken,
	consumePasswordResetToken
} from './passwordReset';
import { apiKeys, oauthTokens, passwordResetTokens, sessions, users } from './db/mongrelSchema';
import { createApiKey, verifyApiKey } from './apiKeys';
import { verifyPassword, createSession } from './auth';
import {
	createAuthorizationCode,
	createClient,
	exchangeAuthorizationCode,
	refreshAccessToken,
	verifyAccessToken,
	type Scope
} from './oauth';

type UserInsert = {
	email?: string;
	password_hash?: string;
	display_name?: string;
	role?: 'admin' | 'user';
	disabled?: boolean;
	timezone?: string;
	flight_checkin_lead_hours?: bigint;
	document_expiry_lead_days?: bigint;
	email_notifications?: boolean;
	webhook_notifications?: boolean;
	theme_id?: string;
	default_currency?: string;
	calendar_token?: string | null;
	calendar_token_expires_at?: string | null;
};

function makeKitUser(over: UserInsert = {}) {
	const n = Math.random().toString(36).slice(2);
	const row = {
		email: over.email ?? `u${n}@x.c`,
		password_hash: over.password_hash ?? 'x',
		display_name: over.display_name ?? `U${n}`,
		role: over.role ?? 'user',
		disabled: over.disabled ?? false,
		timezone: over.timezone ?? 'UTC',
		flight_checkin_lead_hours: over.flight_checkin_lead_hours ?? 24n,
		document_expiry_lead_days: over.document_expiry_lead_days ?? 90n,
		email_notifications: over.email_notifications ?? true,
		webhook_notifications: over.webhook_notifications ?? true,
		theme_id: over.theme_id ?? 'system',
		default_currency: over.default_currency ?? 'USD',
		calendar_token: over.calendar_token ?? null,
		calendar_token_expires_at: over.calendar_token_expires_at ?? null
	};
	return ctx.kit.insertInto(users).values(row as Insert<typeof users>).executeSync();
}

function resetKitTables() {
	ctx.kit.deleteFrom(apiKeys).executeSync();
	ctx.kit.deleteFrom(passwordResetTokens).executeSync();
	ctx.kit.deleteFrom(oauthTokens).executeSync();
	ctx.kit.deleteFrom(users).executeSync();
}

beforeEach(() => {
	resetKitTables();
});

afterAll(() => {
	ctx.close();
});

test('raw token is not stored; validate returns row', () => {
	const u = makeKitUser({ email: 'a@b.c' });
	const token = createPasswordResetToken(Number(u.id));
	const row = ctx.kit.selectFrom(passwordResetTokens).executeSync()[0];
	expect(row!.token_hash).not.toBe(token);
	expect(validatePasswordResetToken(token)?.user_id).toBe(u.id);
});

test('expired token is rejected and removed', () => {
	const u = makeKitUser({ email: 'a@b.c' });
	const token = createPasswordResetToken(Number(u.id));
	ctx.kit.updateTable(passwordResetTokens).set({ expires_at: '2000-01-01T00:00:00.000Z' }).executeSync();
	expect(validatePasswordResetToken(token)).toBeNull();
	expect(ctx.kit.selectFrom(passwordResetTokens).executeSync()).toHaveLength(0);
});

test('consume updates password and deletes tokens', async () => {
	const u = makeKitUser({ email: 'a@b.c' });
	const token = createPasswordResetToken(Number(u.id));
	createPasswordResetToken(Number(u.id));
	const ok = await consumePasswordResetToken(token, 'newpassword');
	expect(ok).toBe(true);
	const updated = ctx.kit.selectFrom(users).executeSync()[0];
	expect(await verifyPassword(updated!.password_hash, 'newpassword')).toBe(true);
	expect(ctx.kit.selectFrom(passwordResetTokens).executeSync()).toHaveLength(0);
});

test('consume rejects invalid token', async () => {
	const ok = await consumePasswordResetToken('not-a-token', 'newpassword');
	expect(ok).toBe(false);
});

test('only one concurrent call can consume the same token', async () => {
	const token = createPasswordResetToken(Number(makeKitUser().id));
	const results = await Promise.all([
		consumePasswordResetToken(token, 'newpassword'),
		consumePasswordResetToken(token, 'otherpassword')
	]);
	expect(results.sort()).toEqual([false, true]);
});

test('consume rejects oversized passwords before consuming the token', async () => {
	const token = createPasswordResetToken(Number(makeKitUser().id));
	await expect(consumePasswordResetToken(token, 'é'.repeat(513))).rejects.toThrow('password must be 8–1024 bytes');
	expect(validatePasswordResetToken(token)).not.toBeNull();
});

test('disabled users cannot validate or consume reset tokens', async () => {
	const token = createPasswordResetToken(Number(makeKitUser({ disabled: true }).id));
	expect(validatePasswordResetToken(token)).toBeNull();
	await expect(consumePasswordResetToken(token, 'newpassword')).resolves.toBe(false);
});

test('consume leaves the password intact if the user is disabled during hashing', async () => {
	const token = createPasswordResetToken(Number(makeKitUser().id));
	const reset = consumePasswordResetToken(token, 'newpassword');
	ctx.kit.updateTable(users).set({ disabled: true }).executeSync();
	await expect(reset).resolves.toBe(false);
	expect(ctx.kit.selectFrom(users).executeSync()[0].password_hash).toBe('x');
});

test('consume invalidates existing sessions', async () => {
	const u = makeKitUser({ email: 'a@b.c' });
	createSession(Number(u.id));
	createSession(Number(u.id));
	expect(ctx.kit.selectFrom(sessions).executeSync()).toHaveLength(2);

	const token = createPasswordResetToken(Number(u.id));
	const ok = await consumePasswordResetToken(token, 'newpassword');
	expect(ok).toBe(true);
	expect(ctx.kit.selectFrom(sessions).executeSync()).toHaveLength(0);
});

test('consume revokes existing OAuth access and refresh tokens', async () => {
	const userId = Number(makeKitUser().id);
	const redirectUri = 'https://app.example/cb';
	const scopes: Scope[] = ['trips:read'];
	const { client, plaintextSecret } = createClient(userId, {
		clientName: 'Test',
		redirectUris: [redirectUri],
		scopes
	});
	const { clientId } = client;
	const codeVerifier = randomBytes(32).toString('base64url');
	const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
	const { code } = createAuthorizationCode({ userId, clientId, scopes, codeChallenge, redirectUri });
	const tokens = exchangeAuthorizationCode({ code, clientId, clientSecret: plaintextSecret, codeVerifier });
	if ('error' in tokens) throw new Error(tokens.error);
	expect(verifyAccessToken(tokens.accessToken)?.userId).toBe(userId);

	const token = createPasswordResetToken(userId);
	await expect(consumePasswordResetToken(token, 'newpassword')).resolves.toBe(true);
	expect(verifyAccessToken(tokens.accessToken)).toBeNull();
	expect(refreshAccessToken({ refreshToken: tokens.refreshToken, clientId, clientSecret: plaintextSecret })).toEqual({
		error: 'invalid_grant'
	});
});

test('consume revokes the user personal API keys and leaves other users alone', async () => {
	const userId = Number(makeKitUser().id);
	const otherId = Number(makeKitUser().id);
	const { token } = createApiKey(userId, { name: 'mine', scopes: ['trips:read'] });
	const other = createApiKey(otherId, { name: 'theirs', scopes: ['trips:read'] });
	const reset = createPasswordResetToken(userId);
	await expect(consumePasswordResetToken(reset, 'newpassword')).resolves.toBe(true);
	expect(verifyApiKey(token)).toBeNull();
	expect(verifyApiKey(other.token)?.userId).toBe(otherId);
	const rows = ctx.kit.selectFrom(apiKeys).executeSync();
	expect(rows.find((row) => Number(row.user_id) === userId)?.revoked_at).toBeTruthy();
	expect(rows.find((row) => Number(row.user_id) === otherId)?.revoked_at).toBeFalsy();
});
