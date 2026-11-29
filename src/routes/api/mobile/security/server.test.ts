import { beforeEach, expect, test, vi } from 'vitest';
import * as OTPAuth from 'otpauth';
import { resetRateLimit, DEFAULT_MAX_ATTEMPTS } from '$lib/server/rateLimit';

const ctx = vi.hoisted(() => ({ kit: null as never }));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

import { GET, POST } from './+server';
import { hashPassword, validateOAuthUser } from '$lib/server/auth';
import { getUserById } from '$lib/server/repositories/usersRepo';
import { createApiKey, MAX_API_KEY_NAME_LENGTH, verifyApiKey } from '$lib/server/apiKeys';
import { enableTwoFactor, generateSecret } from '$lib/server/twoFactor';
import { makeKitUser } from '../../../../../tests/kitHelpers';

function validToken(secret: string): string {
	return new OTPAuth.TOTP({
		issuer: 'Roamarr',
		algorithm: 'SHA1',
		digits: 6,
		period: 30,
		secret: OTPAuth.Secret.fromBase32(secret)
	}).generate();
}

function signedIn(row: { id: bigint | number }) {
	const user = validateOAuthUser(Number(row.id));
	if (!user) throw new Error('user did not validate');
	return user;
}

function post(user: NonNullable<ReturnType<typeof validateOAuthUser>>, body: unknown, ip = '198.51.100.10') {
	return POST({
		locals: { user },
		getClientAddress: () => ip,
		request: new Request('https://roamarr.test/api/mobile/security', {
			method: 'POST',
			body: JSON.stringify(body)
		})
	} as any) as Promise<Response>;
}

beforeEach(() => {
	resetRateLimit();
});

test('mobile security changes email only with password and matching address', async () => {
	const row = makeKitUser({ email: 'old@example.com', password_hash: await hashPassword('correct-password'), display_name: 'User' });
	const user = signedIn(row);
	makeKitUser({ email: 'taken@example.com', password_hash: 'x', display_name: 'Taken' });
	await expect(post(user, { action: 'email', currentPassword: 'wrong', newEmail: 'new@example.com', confirmEmail: 'new@example.com' })).rejects.toMatchObject({ status: 401, body: { message: 'Current password is incorrect' } });
	await expect(post(user, { action: 'email', currentPassword: 'correct-password', newEmail: 'taken@example.com', confirmEmail: 'taken@example.com' })).rejects.toMatchObject({ status: 409, body: { message: 'That email is already in use.' } });
	await expect(post(user, { action: 'email', currentPassword: 'correct-password', newEmail: 'new@example.com', confirmEmail: 'other@example.com' })).rejects.toMatchObject({ status: 400, body: { message: 'Email addresses do not match.' } });
	await expect(post(user, { action: 'email', currentPassword: 'correct-password', newEmail: 'not-an-email', confirmEmail: 'not-an-email' })).rejects.toMatchObject({ status: 400, body: { message: 'A valid email is required.' } });
	const good = await post(user, { action: 'email', currentPassword: 'correct-password', newEmail: 'new@example.com', confirmEmail: 'new@example.com' });
	expect(good.status).toBe(200);
	expect(good.headers.get('Cache-Control')).toBe('no-store');
	expect(getUserById(Number(row.id))?.email).toBe('new@example.com');
});

test('mobile security rejects empty or too-short new passwords', async () => {
	const row = makeKitUser({ email: 'pw@example.com', password_hash: await hashPassword('correct-password'), display_name: 'User' });
	const user = signedIn(row);
	const { token } = createApiKey(user.id, { name: 'kept', scopes: ['trips:read'] });
	await expect(post(user, { action: 'password', oldPassword: 'correct-password', newPassword: '', confirmPassword: '' })).rejects.toMatchObject({ status: 400 });
	await expect(post(user, { action: 'password', oldPassword: 'correct-password', newPassword: 'short', confirmPassword: 'short' })).rejects.toMatchObject({ status: 400 });
	const good = await post(user, { action: 'password', oldPassword: 'correct-password', newPassword: 'long-valid-pass', confirmPassword: 'long-valid-pass' });
	expect(good.status).toBe(200);
	expect(good.headers.get('Cache-Control')).toBe('no-store');
	expect(verifyApiKey(token)?.userId).toBe(user.id);
});

test('mobile security rate-limits credential-verifying POST actions', async () => {
	const row = makeKitUser({ email: 'rl@example.com', password_hash: await hashPassword('correct-password'), display_name: 'User' });
	const user = validateOAuthUser(Number(row.id));
	const makeReq = () => ({
		locals: { user },
		getClientAddress: () => '203.0.113.9',
		request: new Request('https://roamarr.test/api/mobile/security', {
			method: 'POST',
			body: JSON.stringify({ action: 'password', oldPassword: 'wrong', newPassword: 'new-valid-pass', confirmPassword: 'new-valid-pass' })
		})
	} as any);
	for (let i = 0; i < DEFAULT_MAX_ATTEMPTS; i++) {
		await expect(POST(makeReq())).rejects.toMatchObject({ status: 401 });
	}
	await expect(POST(makeReq())).rejects.toMatchObject({ status: 429 });
});

test('GET hides setup once 2FA is on and lists API keys without hashes', async () => {
	const row = makeKitUser({ email: 'get@example.com', password_hash: await hashPassword('correct-password'), display_name: 'User' });
	const user = signedIn(row);
	const off = await GET({ locals: { user } } as any);
	expect(off.headers.get('Cache-Control')).toBe('no-store');
	const offBody = await off.json();
	expect(offBody.twoFactor.enabled).toBe(false);
	expect(offBody.setup.secret).toEqual(expect.any(String));
	expect(offBody.setup.otpauthUri).toContain('otpauth://');
	expect(offBody.apiKeys).toEqual([]);

	const { token } = createApiKey(user.id, { name: 'phone', scopes: ['trips:read'] });
	const setup = generateSecret(user.email);
	expect(enableTwoFactor(user.id, setup.secret, validToken(setup.secret)).ok).toBe(true);
	const on = await GET({ locals: { user } } as any);
	expect(on.headers.get('Cache-Control')).toBe('no-store');
	const onBody = await on.json();
	expect(onBody.twoFactor.enabled).toBe(true);
	expect(onBody).not.toHaveProperty('setup');
	expect(onBody.apiKeys).toHaveLength(1);
	expect(onBody.apiKeys[0]).not.toHaveProperty('key_hash');
	expect(JSON.stringify(onBody.apiKeys)).not.toContain(token);
	expect(JSON.stringify(onBody.apiKeys)).not.toContain('key_hash');
});

test('POST enable-2fa and regenerate-codes set Cache-Control no-store', async () => {
	const row = makeKitUser({ email: 'totp@example.com', password_hash: await hashPassword('correct-password'), display_name: 'User' });
	const user = signedIn(row);
	const setup = generateSecret(user.email);
	const enabled = await post(user, { action: 'enable-2fa', secret: setup.secret, token: validToken(setup.secret) });
	expect(enabled.status).toBe(200);
	expect(enabled.headers.get('Cache-Control')).toBe('no-store');
	const regenerated = await post(user, { action: 'regenerate-codes', token: validToken(setup.secret) });
	expect(regenerated.status).toBe(200);
	expect(regenerated.headers.get('Cache-Control')).toBe('no-store');
	const body = await regenerated.json();
	expect(body.backupCodes).toHaveLength(10);
});

test('POST create-api-key returns the token once and rejects bad scopes', async () => {
	const row = makeKitUser({ email: 'keys@example.com', password_hash: await hashPassword('correct-password'), display_name: 'User' });
	const user = signedIn(row);
	await expect(post(user, { action: 'create-api-key', name: 'bad', scopes: 'trips:read' })).rejects.toMatchObject({ status: 400, body: { message: 'At least one scope is required' } });
	await expect(post(user, { action: 'create-api-key', name: 'bad', scopes: ['admin:read'] })).rejects.toMatchObject({ status: 400 });
	await expect(post(user, { action: 'create-api-key', name: 'bad', scopes: ['nope:read'] })).rejects.toMatchObject({ status: 400 });
	await expect(post(user, { action: 'create-api-key', name: 'bad', scopes: ['trips:read'], expiresAt: 5 })).rejects.toMatchObject({ status: 400, body: { message: 'Invalid expiry date' } });
	await expect(post(user, [])).rejects.toMatchObject({ status: 400, body: { message: 'Invalid JSON' } });

	const created = await post(user, { action: 'create-api-key', name: ' phone ', scopes: ['trips:read'], expiresAt: '' });
	expect(created.status).toBe(201);
	expect(created.headers.get('Cache-Control')).toBe('no-store');
	const body = await created.json();
	expect(body.token).toMatch(/^rk_[0-9a-f]{64}$/);
	expect(body.key).not.toHaveProperty('key_hash');
	expect(body.key.name).toBe('phone');
	expect(body.key.scopes).toEqual(['trips:read']);
	expect(body.key.expiresAt).toBeNull();
	expect(verifyApiKey(body.token)?.userId).toBe(user.id);
	expect(JSON.stringify(body.key)).not.toContain(body.token);

	for (let i = 0; i < DEFAULT_MAX_ATTEMPTS; i++) {
		await expect(post(user, { action: 'create-api-key', name: 'bad', scopes: ['admin:write'] }, '203.0.113.40')).rejects.toMatchObject({ status: 400 });
	}
	await expect(post(user, { action: 'create-api-key', name: 'bad', scopes: ['admin:write'] }, '203.0.113.40')).rejects.toMatchObject({ status: 429 });
});

test('POST rename-api-key and revoke-api-key stay scoped to the owner', async () => {
	const row = makeKitUser({ email: 'owner@example.com', password_hash: await hashPassword('correct-password'), display_name: 'Owner' });
	const user = signedIn(row);
	const other = signedIn(makeKitUser({ email: 'other@example.com', password_hash: await hashPassword('correct-password'), display_name: 'Other' }));
	const { key, token } = createApiKey(user.id, { name: 'phone', scopes: ['trips:read'] });
	const foreign = createApiKey(other.id, { name: 'foreign', scopes: ['trips:read'] });

	await expect(post(user, { action: 'rename-api-key', id: key.id, name: '' })).rejects.toMatchObject({ status: 400, body: { message: 'Invalid name' } });
	await expect(post(user, { action: 'rename-api-key', id: key.id, name: 'x'.repeat(MAX_API_KEY_NAME_LENGTH + 1) })).rejects.toMatchObject({ status: 400, body: { message: 'Invalid name' } });
	await expect(post(user, { action: 'rename-api-key', id: 0, name: 'ok' })).rejects.toMatchObject({ status: 400, body: { message: 'Invalid id' } });
	await expect(post(user, { action: 'rename-api-key', id: 999999, name: 'ok' })).rejects.toMatchObject({ status: 404, body: { message: 'API key not found' } });
	await expect(post(user, { action: 'rename-api-key', id: foreign.key.id, name: 'stolen' })).rejects.toMatchObject({ status: 404, body: { message: 'API key not found' } });

	const renamed = await post(user, { action: 'rename-api-key', id: key.id, name: ' renamed ' });
	expect(renamed.status).toBe(204);
	expect(renamed.headers.get('Cache-Control')).toBe('no-store');
	const listed = await (await GET({ locals: { user } } as any)).json();
	expect(listed.apiKeys.find((item: { id: number }) => item.id === key.id).name).toBe('renamed');

	await expect(post(user, { action: 'revoke-api-key', id: foreign.key.id })).rejects.toMatchObject({ status: 404, body: { message: 'API key not found' } });
	expect(verifyApiKey(foreign.token)?.userId).toBe(other.id);
	const revoked = await post(user, { action: 'revoke-api-key', id: key.id });
	expect(revoked.status).toBe(204);
	expect(revoked.headers.get('Cache-Control')).toBe('no-store');
	expect(verifyApiKey(token)).toBeNull();
	await expect(post(user, { action: 'revoke-api-key', id: key.id })).rejects.toMatchObject({ status: 404, body: { message: 'API key not found' } });
});
