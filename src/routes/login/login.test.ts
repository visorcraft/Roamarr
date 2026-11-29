import { test, expect, vi } from 'vitest';
import { eq } from '@visorcraft/mongreldb-kit';
import type { KitDatabase } from '@visorcraft/mongreldb-kit';

const ctx = vi.hoisted(() => ({ kit: null as never }));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

import { _authenticate as authenticate, actions, load } from './+page.server';
import { hashPassword, DUMMY_PASSWORD_HASH } from '$lib/server/auth';
import * as auth from '$lib/server/auth';
import { auditLogs } from '$lib/server/db/mongrelSchema';
import { checkRateLimit, resetRateLimit, DEFAULT_MAX_ATTEMPTS } from '$lib/server/rateLimit';
import { generateSecret, enableTwoFactor } from '$lib/server/twoFactor';
import * as OTPAuth from 'otpauth';
import { makeUser } from '../../../tests/helpers';

const ORIGINAL_ORIGIN = process.env.ORIGIN;

function kitDb(): KitDatabase {
	return (ctx as { kit: KitDatabase }).kit;
}

test('authenticate returns user on correct creds, null otherwise', async () => {
	makeUser(kitDb(), {
		email: 'a@b.c',
		passwordHash: await hashPassword('correcthorse'),
		displayName: 'A'
	});
	expect((await authenticate('A@B.c', 'correcthorse'))?.email).toBe('a@b.c');
	expect(await authenticate('a@b.c', 'wrong')).toBeNull();
});

test('authenticate rejects disabled users', async () => {
	makeUser(kitDb(), {
		email: 'disabled@b.c',
		passwordHash: await hashPassword('correcthorse'),
		displayName: 'D',
		disabled: true
	});
	expect(await authenticate('disabled@b.c', 'correcthorse')).toBeNull();
});

test('authenticate runs argon2 verify for unknown emails', async () => {
	const spy = vi.spyOn(auth, 'verifyPassword');
	try {
		expect(await authenticate('missing@b.c', 'whatever1')).toBeNull();
		expect(spy).toHaveBeenCalledWith(DUMMY_PASSWORD_HASH, 'whatever1');
	} finally {
		spy.mockRestore();
	}
});

test('authenticate runs argon2 verify for disabled users and still returns null', async () => {
	const password = 'correcthorse';
	const passwordHash = await hashPassword(password);
	makeUser(kitDb(), {
		email: 'disabled-cost@b.c',
		passwordHash,
		displayName: 'D',
		disabled: true
	});
	const spy = vi.spyOn(auth, 'verifyPassword');
	try {
		expect(await authenticate('disabled-cost@b.c', password)).toBeNull();
		expect(spy).toHaveBeenCalledWith(passwordHash, password);
	} finally {
		spy.mockRestore();
	}
});

test('authenticate runs dummy argon2 verify for non-argon2 password hashes', async () => {
	makeUser(kitDb(), {
		email: 'placeholder@b.c',
		passwordHash: 'disabled-demo-account',
		displayName: 'P'
	});
	const spy = vi.spyOn(auth, 'verifyPassword');
	try {
		expect(await authenticate('placeholder@b.c', 'correcthorse')).toBeNull();
		expect(spy).toHaveBeenCalledWith(DUMMY_PASSWORD_HASH, 'correcthorse');
	} finally {
		spy.mockRestore();
	}
});

test('login action returns 429 when rate limited', async () => {
	resetRateLimit();
	const ip = '9.9.9.9';
	for (let i = 0; i < DEFAULT_MAX_ATTEMPTS; i++) checkRateLimit(ip, 'login');
	const result = (await actions.default({
		request: { formData: async () => new Map() },
		getClientAddress: () => ip,
		cookies: { set: vi.fn() }
	} as any)) as { status: number; data: { error: string; retryAfter?: number } };
	expect(result.status).toBe(429);
	expect(result.data.error).toMatch(/too many/i);
	expect(result.data.retryAfter).toBeGreaterThan(0);
});

test('load exposes passkey availability and public SSO info', () => {
	process.env.ORIGIN = 'https://roamarr.example.com';
	expect(load({} as any)).toEqual({
		passkeyAvailable: true,
		oidc: { enabled: false, displayName: 'SSO' }
	});
	delete process.env.ORIGIN;
	expect(load({} as any)).toEqual({
		passkeyAvailable: false,
		oidc: { enabled: false, displayName: 'SSO' }
	});
	process.env.ORIGIN = ORIGINAL_ORIGIN;
});

test('login action rejects off-site next values and keeps same-site ones', async () => {
	resetRateLimit();
	const kit = kitDb();
	const password = 'correcthorse';
	const u = makeUser(kit, { email: 'no2fa@x.c', passwordHash: await hashPassword(password) });

	for (const [nextParam, expected] of [
		['/%5Cevil.example', '/'],
		['%2Ftrips%2F42', '/trips/42']
	] as const) {
		const form = new FormData();
		form.set('email', u.email);
		form.set('password', password);
		const cookies = { set: vi.fn() };
		const url = new URL(`https://app.example.com/login?next=${nextParam}`);
		try {
			await actions.default({
				request: {
					formData: async () => form,
					headers: new Headers({ 'user-agent': 'TestUA/1.0' })
				},
				getClientAddress: () => '1.2.3.4',
				cookies,
				url
			} as any);
			expect.fail('should have redirected');
		} catch (e: any) {
			expect(e.status).toBe(303);
			expect(e.location).toBe(expected);
		}
		expect(cookies.set).toHaveBeenCalledWith('session', expect.any(String), expect.any(Object));
	}
});

test('login action issues a fingerprint-bound tfa_pending cookie when 2FA is enabled', async () => {
	resetRateLimit();
	const kit = kitDb();
	const password = 'correcthorse';
	const u = makeUser(kit, { email: '2fa@x.c', passwordHash: await hashPassword(password) });
	const setup = generateSecret(u.email);
	const token = new OTPAuth.TOTP({
		issuer: 'Roamarr',
		algorithm: 'SHA1',
		digits: 6,
		period: 30,
		secret: OTPAuth.Secret.fromBase32(setup.secret)
	}).generate();
	enableTwoFactor(u.id, setup.secret, token);

	const form = new FormData();
	form.set('email', u.email);
	form.set('password', password);
	const cookies = { set: vi.fn() };

	try {
		await actions.default({
			request: {
				formData: async () => form,
				headers: new Headers({ 'user-agent': 'TestUA/1.0' })
			},
			getClientAddress: () => '1.2.3.4',
			cookies
		} as any);
		expect.fail('should have redirected');
	} catch (e: any) {
		expect(e.status).toBe(303);
		expect(e.location).toBe('/login/verify');
	}

	expect(cookies.set).toHaveBeenCalledWith('tfa_pending', expect.any(String), expect.any(Object));
	const pendingValue = cookies.set.mock.calls.find((c) => c[0] === 'tfa_pending')![1] as string;
	// userId.nonce.expires.fingerprint.signature
	expect(pendingValue.split('.')).toHaveLength(5);
	const success = kitDb()
		.selectFrom(auditLogs)
		.where(eq(auditLogs.user_id, BigInt(u.id)))
		.executeSync()
		.filter((row) => row.action === 'login_success');
	expect(success).toHaveLength(0);
});

test('password login without 2FA records login_success', async () => {
	resetRateLimit();
	const password = 'correcthorse';
	const u = makeUser(kitDb(), { email: 'audit-ok@x.c', passwordHash: await hashPassword(password) });
	const form = new FormData();
	form.set('email', u.email);
	form.set('password', password);
	const cookies = { set: vi.fn() };
	try {
		await actions.default({
			request: { formData: async () => form, headers: new Headers() },
			getClientAddress: () => '203.0.113.20',
			cookies
		} as any);
		expect.fail('should have redirected');
	} catch (e: any) {
		expect(e.status).toBe(303);
		expect(e.location).toBe('/');
	}
	const success = kitDb()
		.selectFrom(auditLogs)
		.where(eq(auditLogs.user_id, BigInt(u.id)))
		.executeSync()
		.filter((row) => row.action === 'login_success');
	expect(success).toHaveLength(1);
	expect(success[0]).toMatchObject({
		action: 'login_success',
		entity_type: 'user',
		entity_id: BigInt(u.id)
	});
	expect(JSON.parse(success[0]!.meta_json as string)).toEqual({ method: 'password' });
});

test('failed password login records no audit row', async () => {
	resetRateLimit();
	const u = makeUser(kitDb(), {
		email: 'audit-fail@x.c',
		passwordHash: await hashPassword('correcthorse')
	});
	const form = new FormData();
	form.set('email', u.email);
	form.set('password', 'wrong-password');
	const result = (await actions.default({
		request: { formData: async () => form, headers: new Headers() },
		getClientAddress: () => '203.0.113.21',
		cookies: { set: vi.fn() }
	} as any)) as { status: number };
	expect(result.status).toBe(401);
	const logs = kitDb()
		.selectFrom(auditLogs)
		.where(eq(auditLogs.user_id, BigInt(u.id)))
		.executeSync()
		.filter((row) => row.action === 'login_failed' || row.action === 'login_success');
	expect(logs).toHaveLength(0);
});
