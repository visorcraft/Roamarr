import { beforeEach, test, expect, vi } from 'vitest';

const ctx = vi.hoisted(() => ({ kit: null as never }));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

import { _registerUser as registerUser, actions } from './+page.server';
import { updateSettings } from '$lib/server/settings';
import { checkRateLimit, resetRateLimit, DEFAULT_MAX_ATTEMPTS } from '$lib/server/rateLimit';
import { getUserByEmail, listSessionsForUser } from '$lib/server/repositories/usersRepo';

beforeEach(() => {
	resetRateLimit();
	updateSettings({ setupComplete: true, allowRegistration: true });
});

function registerEvent(
	fields: Partial<Record<'email' | 'password' | 'displayName', string>> = {},
	headers?: Headers
) {
	return {
		request: {
			headers,
			formData: async () =>
				new Map(Object.entries({
					email: 'new@user.com',
					password: 'correcthorse',
					displayName: 'New',
					...fields
				}))
		},
		getClientAddress: () => '192.0.2.2',
		cookies: { set: vi.fn() }
	};
}

test('registers a normal user with normalized email and default leads; rejects dupes', async () => {
	updateSettings({
		defaultTimezone: 'America/New_York',
		defaultFlightCheckinLeadHours: 48,
		defaultDocumentExpiryLeadDays: 60
	});
	const u = await registerUser('New@User.com', 'correcthorse', 'New');
	expect(u.role).toBe('user');
	expect(u.email).toBe('new@user.com');
	expect(u.timezone).toBe('America/New_York');
	expect(u.flightCheckinLeadHours).toBe(48);
	expect(u.documentExpiryLeadDays).toBe(60);
	await expect(registerUser('new@user.com', 'correcthorse', 'Dup')).rejects.toThrow();
});

test.each([
	['an oversized ASCII password', { password: 'a'.repeat(1025) }, 'Password must be 1024 bytes or fewer.'],
	['an oversized UTF-8 password', { password: 'é'.repeat(513) }, 'Password must be 1024 bytes or fewer.'],
	['an invalid email', { email: 'not-an-email' }, 'A valid email is required.'],
	[
		'an oversized display name',
		{ displayName: 'a'.repeat(201) },
		'Display name is required and must be 200 characters or fewer.'
	]
] as const)('register rejects %s', async (_description, fields, message) => {
	await expect(actions.default(registerEvent(fields) as any)).resolves.toMatchObject({
		status: 400,
		data: { error: message }
	});
});

test('register stores session metadata and returns 409 on duplicate registration', async () => {
	const fields = { email: 'session@user.com', password: 'é'.repeat(512) };
	const event = registerEvent(fields, new Headers({ 'user-agent': 'RegisterTest/1.0' }));
	await expect(actions.default(event as any)).rejects.toMatchObject({ status: 303, location: '/' });
	expect(event.cookies.set).toHaveBeenCalledWith('session', expect.any(String), expect.any(Object));
	const user = getUserByEmail(fields.email);
	expect(user).not.toBeNull();
	expect(listSessionsForUser(Number(user!.id))).toMatchObject([
		{ last_ip: '192.0.2.2', user_agent: 'RegisterTest/1.0' }
	]);
	await expect(actions.default(registerEvent(fields) as any)).resolves.toMatchObject({
		status: 409,
		data: { error: 'Email already registered.' }
	});
});

test('register action returns 429 when rate limited', async () => {
	const ip = '9.9.9.9';
	for (let i = 0; i < DEFAULT_MAX_ATTEMPTS; i++) checkRateLimit(ip, 'register');
	const result = (await actions.default({
		request: { formData: async () => new Map() },
		getClientAddress: () => ip,
		cookies: { set: vi.fn() }
	} as any)) as { status: number; data: { error: string; retryAfter?: number } };
	expect(result.status).toBe(429);
	expect(result.data.error).toMatch(/too many/i);
	expect(result.data.retryAfter).toBeGreaterThan(0);
});
