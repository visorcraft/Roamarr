import { test, expect, vi, beforeEach } from 'vitest';
import * as OTPAuth from 'otpauth';
import { eq } from '@visorcraft/mongreldb-kit';
import type { KitDatabase } from '@visorcraft/mongreldb-kit';

const ctx = vi.hoisted(() => ({ kit: null as never }));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

import { load, actions } from './+page.server';
import { hashPassword } from '$lib/server/auth';
import { auditLogs } from '$lib/server/db/mongrelSchema';
import {
	generateSecret,
	enableTwoFactor,
	createPendingCookie,
	resetTotpReplayCacheForTests,
	getTwoFactorState
} from '$lib/server/twoFactor';
import { updateUser } from '$lib/server/repositories/usersRepo';
import { checkRateLimit, resetRateLimit, DEFAULT_MAX_ATTEMPTS } from '$lib/server/rateLimit';
import { makeUser } from '../../../../tests/helpers';

function kitDb(): KitDatabase {
	return (ctx as { kit: KitDatabase }).kit;
}

function validToken(secret: string): string {
	return new OTPAuth.TOTP({
		issuer: 'Roamarr',
		algorithm: 'SHA1',
		digits: 6,
		period: 30,
		secret: OTPAuth.Secret.fromBase32(secret)
	}).generate();
}

function makeCookies(value?: string) {
	return {
		get: (name: string) => (name === 'tfa_pending' ? value : undefined),
		set: vi.fn(),
		delete: vi.fn()
	};
}

beforeEach(() => {
	resetRateLimit();
	resetTotpReplayCacheForTests();
});

test('load redirects when no pending 2FA cookie', () => {
	try {
		load({
			request: { headers: new Headers() },
			cookies: { get: () => undefined },
			getClientAddress: () => '1.1.1.1'
		} as any);
		expect.fail('should have thrown');
	} catch (e: any) {
		expect(e.status).toBe(303);
		expect(e.location).toBe('/login');
	}
});

test('load succeeds with a valid pending cookie', () => {
	const u = makeUser(kitDb());
	const cookie = createPendingCookie(u.id, '1.1.1.1', undefined).value;
	expect(
		load({
			request: { headers: new Headers() },
			cookies: makeCookies(cookie),
			getClientAddress: () => '1.1.1.1'
		} as any)
	).toEqual({});
});

test('verify action rejects missing or invalid cookies', async () => {
	try {
		await actions.default({
			request: { formData: async () => new FormData(), headers: new Headers() },
			cookies: makeCookies(undefined),
			getClientAddress: () => '1.1.1.1'
		} as any);
		expect.fail('should have redirected');
	} catch (e: any) {
		expect(e.status).toBe(303);
		expect(e.location).toBe('/login');
	}

	const u = makeUser(kitDb());
	const badCookie = createPendingCookie(u.id, '1.1.1.1', undefined).value.slice(0, -1) + 'x';
	try {
		await actions.default({
			request: { formData: async () => new FormData(), headers: new Headers() },
			cookies: makeCookies(badCookie),
			getClientAddress: () => '1.1.1.1'
		} as any);
		expect.fail('should have redirected');
	} catch (e: any) {
		expect(e.status).toBe(303);
		expect(e.location).toBe('/login');
	}
});

test('verify action accepts a TOTP code and creates a session', async () => {
	const kit = kitDb();
	const password = 'correcthorse';
	const u = makeUser(kit, { passwordHash: await hashPassword(password), email: 'u@x.c' });
	const setup = generateSecret(u.email);
	const enabled = enableTwoFactor(u.id, setup.secret, validToken(setup.secret));
	expect(enabled.ok).toBe(true);

	const cookie = createPendingCookie(u.id, '1.1.1.1', undefined).value;
	const form = new FormData();
	form.set('code', validToken(setup.secret));
	const cookies = makeCookies(cookie);

	try {
		await actions.default({
			request: { formData: async () => form, headers: new Headers() },
			cookies,
			getClientAddress: () => '1.1.1.1'
		} as any);
		expect.fail('should have redirected');
	} catch (e: any) {
		expect(e.status).toBe(303);
		expect(e.location).toBe('/');
	}

	expect(cookies.delete).toHaveBeenCalledWith('tfa_pending', expect.any(Object));
	expect(cookies.set).toHaveBeenCalledWith('session', expect.any(String), expect.any(Object));
});

test('verify action rejects off-site next values and keeps same-site ones', async () => {
	const kit = kitDb();
	const password = 'correcthorse';
	const u = makeUser(kit, { passwordHash: await hashPassword(password), email: 'u5@x.c' });
	const setup = generateSecret(u.email);
	const enabled = enableTwoFactor(u.id, setup.secret, validToken(setup.secret));
	expect(enabled.ok).toBe(true);

	const cookie = createPendingCookie(u.id, '1.1.1.1', undefined).value;

	for (const [nextParam, expected] of [
		['/%5Cevil.example', '/'],
		['%2Ftrips%2F42', '/trips/42']
	] as const) {
		// Each iteration simulates a separate login attempt in a fresh TOTP step.
		resetTotpReplayCacheForTests();
		const form = new FormData();
		form.set('code', validToken(setup.secret));
		const cookies = makeCookies(cookie);
		const url = new URL(`https://app.example.com/login/verify?next=${nextParam}`);
		try {
			await actions.default({
				request: { formData: async () => form, headers: new Headers() },
				cookies,
				getClientAddress: () => '1.1.1.1',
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

test('verify action accepts a backup code', async () => {
	const kit = kitDb();
	const u = makeUser(kit, { email: 'u2@x.c' });
	const setup = generateSecret(u.email);
	const enabled = enableTwoFactor(u.id, setup.secret, validToken(setup.secret));
	expect(enabled.ok).toBe(true);
	const backupCode = (enabled as any).backupCodes[0];

	const cookie = createPendingCookie(u.id, '1.1.1.1', undefined).value;
	const form = new FormData();
	form.set('code', backupCode);
	const cookies = makeCookies(cookie);

	try {
		await actions.default({
			request: { formData: async () => form, headers: new Headers() },
			cookies,
			getClientAddress: () => '1.1.1.1'
		} as any);
		expect.fail('should have redirected');
	} catch (e: any) {
		expect(e.status).toBe(303);
		expect(e.location).toBe('/');
	}

	expect(cookies.set).toHaveBeenCalledWith('session', expect.any(String), expect.any(Object));
});

test('verify action returns 401 for an invalid code', async () => {
	const kit = kitDb();
	const u = makeUser(kit, { email: 'u3@x.c' });
	const setup = generateSecret(u.email);
	enableTwoFactor(u.id, setup.secret, validToken(setup.secret));

	const cookie = createPendingCookie(u.id, '1.1.1.1', undefined).value;
	const form = new FormData();
	form.set('code', '000000');
	const result = (await actions.default({
		request: { formData: async () => form, headers: new Headers() },
		cookies: makeCookies(cookie),
		getClientAddress: () => '1.1.1.1'
	} as any)) as { status: number; data: { error: string } };

	expect(result.status).toBe(401);
	expect(result.data.error).toMatch(/invalid code/i);
});

test('verify action rejects a cookie from a different IP or UA', async () => {
	const kit = kitDb();
	const u = makeUser(kit, { email: 'u4@x.c' });
	const setup = generateSecret(u.email);
	enableTwoFactor(u.id, setup.secret, validToken(setup.secret));

	const cookie = createPendingCookie(u.id, '1.1.1.1', 'Mozilla/5.0').value;
	const form = new FormData();
	form.set('code', validToken(setup.secret));

	try {
		await actions.default({
			request: { formData: async () => form, headers: new Headers() },
			cookies: makeCookies(cookie),
			getClientAddress: () => '9.9.9.9'
		} as any);
		expect.fail('should have redirected');
	} catch (e: any) {
		expect(e.status).toBe(303);
		expect(e.location).toBe('/login');
	}
});

test('verify action returns 429 when rate limited', async () => {
	const ip = '9.9.9.9';
	for (let i = 0; i < DEFAULT_MAX_ATTEMPTS; i++) checkRateLimit(ip, 'tfa');

	const result = (await actions.default({
		request: { formData: async () => new FormData(), headers: new Headers() },
		cookies: makeCookies(createPendingCookie(1, ip, undefined).value),
		getClientAddress: () => ip
	} as any)) as { status: number; data: { error: string; retryAfter?: number } };

	expect(result.status).toBe(429);
	expect(result.data.error).toMatch(/too many/i);
	expect(result.data.retryAfter).toBeGreaterThan(0);
});

function loginSuccessLogs(userId: number) {
	return kitDb()
		.selectFrom(auditLogs)
		.where(eq(auditLogs.user_id, BigInt(userId)))
		.executeSync()
		.filter((row) => row.action === 'login_success' || row.action === 'login_failed');
}

test('disabled user cannot spend a backup code', async () => {
	const kit = kitDb();
	const u = makeUser(kit, { email: 'disabled-backup@x.c' });
	const setup = generateSecret(u.email);
	const enabled = enableTwoFactor(u.id, setup.secret, validToken(setup.secret));
	expect(enabled.ok).toBe(true);
	const backupCode = (enabled as { backupCodes: string[] }).backupCodes[0];
	updateUser(u.id, { disabled: true });

	const cookie = createPendingCookie(u.id, '203.0.113.30', undefined).value;
	const form = new FormData();
	form.set('code', backupCode);
	const cookies = makeCookies(cookie);
	const result = (await actions.default({
		request: { formData: async () => form, headers: new Headers() },
		cookies,
		getClientAddress: () => '203.0.113.30'
	} as any)) as { status: number; data: { error: string } };

	expect(result.status).toBe(401);
	expect(result.data.error).toBe('Account disabled.');
	expect(cookies.set).not.toHaveBeenCalled();
	expect(loginSuccessLogs(u.id).filter((row) => row.action === 'login_success')).toHaveLength(0);
	expect(getTwoFactorState(u.id).backupCodesRemaining).toBe(10);

	updateUser(u.id, { disabled: false });
	const retry = new FormData();
	retry.set('code', backupCode);
	const retryCookies = makeCookies(cookie);
	try {
		await actions.default({
			request: { formData: async () => retry, headers: new Headers() },
			cookies: retryCookies,
			getClientAddress: () => '203.0.113.30'
		} as any);
		expect.fail('should have redirected');
	} catch (e: any) {
		expect(e.status).toBe(303);
		expect(e.location).toBe('/');
	}
	expect(retryCookies.set).toHaveBeenCalledWith('session', expect.any(String), expect.any(Object));
	expect(getTwoFactorState(u.id).backupCodesRemaining).toBe(9);
});

test('disabled user cannot burn a TOTP step', async () => {
	const kit = kitDb();
	const u = makeUser(kit, { email: 'disabled-totp@x.c' });
	const setup = generateSecret(u.email);
	const token = validToken(setup.secret);
	expect(enableTwoFactor(u.id, setup.secret, token).ok).toBe(true);
	updateUser(u.id, { disabled: true });

	const cookie = createPendingCookie(u.id, '203.0.113.31', undefined).value;
	const form = new FormData();
	form.set('code', token);
	const blocked = (await actions.default({
		request: { formData: async () => form, headers: new Headers() },
		cookies: makeCookies(cookie),
		getClientAddress: () => '203.0.113.31'
	} as any)) as { status: number; data: { error: string } };
	expect(blocked.status).toBe(401);
	expect(blocked.data.error).toBe('Account disabled.');

	updateUser(u.id, { disabled: false });
	const retry = new FormData();
	retry.set('code', token);
	try {
		await actions.default({
			request: { formData: async () => retry, headers: new Headers() },
			cookies: makeCookies(cookie),
			getClientAddress: () => '203.0.113.31'
		} as any);
		expect.fail('should have redirected');
	} catch (e: any) {
		expect(e.status).toBe(303);
		expect(e.location).toBe('/');
	}
});

test('spaced TOTP and a dashless backup code sign in and are audited', async () => {
	const kit = kitDb();
	const totpUser = makeUser(kit, { email: 'spaced-totp@x.c' });
	const totpSetup = generateSecret(totpUser.email);
	const token = validToken(totpSetup.secret);
	expect(enableTwoFactor(totpUser.id, totpSetup.secret, token).ok).toBe(true);
	const totpForm = new FormData();
	totpForm.set('code', `${token.slice(0, 3)} ${token.slice(3)}`);
	const totpCookies = makeCookies(createPendingCookie(totpUser.id, '203.0.113.32', undefined).value);
	try {
		await actions.default({
			request: { formData: async () => totpForm, headers: new Headers() },
			cookies: totpCookies,
			getClientAddress: () => '203.0.113.32'
		} as any);
		expect.fail('should have redirected');
	} catch (e: any) {
		expect(e.status).toBe(303);
		expect(e.location).toBe('/');
	}
	const totpAudit = loginSuccessLogs(totpUser.id).filter((row) => row.action === 'login_success');
	expect(totpAudit).toHaveLength(1);
	expect(JSON.parse(totpAudit[0]!.meta_json as string)).toEqual({ method: 'password_2fa' });

	const backupUser = makeUser(kit, { email: 'spaced-backup@x.c' });
	const backupSetup = generateSecret(backupUser.email);
	const enabled = enableTwoFactor(backupUser.id, backupSetup.secret, validToken(backupSetup.secret));
	expect(enabled.ok).toBe(true);
	const backupCode = (enabled as { backupCodes: string[] }).backupCodes[0];
	const backupForm = new FormData();
	backupForm.set('code', `${backupCode.slice(0, 4)} ${backupCode.slice(5)}`);
	const dashlessForm = new FormData();
	dashlessForm.set('code', (enabled as { backupCodes: string[] }).backupCodes[1].replace('-', ''));

	for (const [form, ip] of [
		[backupForm, '203.0.113.33'],
		[dashlessForm, '203.0.113.34']
	] as const) {
		resetTotpReplayCacheForTests();
		const cookies = makeCookies(createPendingCookie(backupUser.id, ip, undefined).value);
		try {
			await actions.default({
				request: { formData: async () => form, headers: new Headers() },
				cookies,
				getClientAddress: () => ip
			} as any);
			expect.fail('should have redirected');
		} catch (e: any) {
			expect(e.status).toBe(303);
			expect(e.location).toBe('/');
		}
	}
	const backupAudit = loginSuccessLogs(backupUser.id).filter((row) => row.action === 'login_success');
	expect(backupAudit).toHaveLength(2);
	expect(backupAudit.every((row) => JSON.parse(row.meta_json as string).method === 'password_2fa')).toBe(true);
});

test('invalid code records no login audit row', async () => {
	const kit = kitDb();
	const u = makeUser(kit, { email: 'invalid-audit@x.c' });
	const setup = generateSecret(u.email);
	enableTwoFactor(u.id, setup.secret, validToken(setup.secret));
	const form = new FormData();
	form.set('code', '000000');
	const result = (await actions.default({
		request: { formData: async () => form, headers: new Headers() },
		cookies: makeCookies(createPendingCookie(u.id, '203.0.113.35', undefined).value),
		getClientAddress: () => '203.0.113.35'
	} as any)) as { status: number; data: { error: string } };
	expect(result.status).toBe(401);
	expect(result.data.error).toMatch(/invalid code/i);
	expect(loginSuccessLogs(u.id)).toHaveLength(0);
});
