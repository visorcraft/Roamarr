import { test, expect, vi, beforeEach } from 'vitest';

const ctx = vi.hoisted(() => ({ kit: null as never }));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});
vi.mock('$lib/server/notify', () => ({
	sendMail: vi.fn(async () => true)
}));

import { _requestReset, actions } from './+page.server';
import { sendMail } from '$lib/server/notify';
import { notifications, users, passwordResetTokens } from '$lib/server/db/mongrelSchema';
import { checkRateLimit, resetRateLimit, DEFAULT_MAX_ATTEMPTS } from '$lib/server/rateLimit';
import { makeKitUser } from '../../../tests/kitHelpers';

function kitDb(): import('@visorcraft/mongreldb-kit').KitDatabase {
	return (ctx as { kit: import('@visorcraft/mongreldb-kit').KitDatabase }).kit;
}

const origin = 'https://example.com';

beforeEach(() => {
	const kit = kitDb();
	// Cascading delete on kit users removes sessions and reset tokens too.
	kit.deleteFrom(notifications).executeSync();
	kit.deleteFrom(passwordResetTokens).executeSync();
	kit.deleteFrom(users).executeSync();
	vi.mocked(sendMail).mockReset();
	vi.mocked(sendMail).mockResolvedValue(true);
});

function formEvent(email: string, ip = '203.0.113.20') {
	return {
		request: { formData: async () => new Map([['email', email]]) },
		url: new URL('https://example.com/forgot-password'),
		getClientAddress: () => ip
	} as any;
}

test('sends reset email for existing active user', async () => {
	const kit = kitDb();
	const u = makeKitUser({ email: 'a@b.c', password_hash: 'x', display_name: 'A' });
	await _requestReset('A@B.c', origin);
	const row = kit.selectFrom(passwordResetTokens).executeSync()[0];
	expect(row.user_id).toBe(u.id);
	expect(vi.mocked(sendMail)).toHaveBeenCalledOnce();
	expect(vi.mocked(sendMail).mock.calls[0]).toHaveLength(2);
	expect(vi.mocked(sendMail).mock.calls[0][0]).toBe('a@b.c');
	expect(vi.mocked(sendMail).mock.calls[0][1]).toMatchObject({
		title: 'Reset your Roamarr password',
		body: 'Click the link below to reset your password. This link expires in 1 hour.',
		linkLabel: 'Reset password'
	});
	expect(vi.mocked(sendMail).mock.calls[0][1].link).toMatch(new RegExp(`^${origin}/reset-password/`));
	expect(kit.selectFrom(notifications).executeSync()).toHaveLength(0);
});

test('does not send email for unknown or disabled user', async () => {
	const kit = kitDb();
	makeKitUser({ email: 'd@b.c', password_hash: 'x', display_name: 'D', disabled: true });
	await _requestReset('unknown@b.c', origin);
	await _requestReset('d@b.c', origin);
	expect(kit.selectFrom(users).executeSync()[0]).toBeDefined();
	expect(kit.selectFrom(passwordResetTokens).executeSync()).toHaveLength(0);
	expect(vi.mocked(sendMail)).not.toHaveBeenCalled();
});

test('reset mail uses ORIGIN and still sends when email notifications are off', async () => {
	makeKitUser({ email: 'quiet@b.c', password_hash: 'x', display_name: 'Q', email_notifications: false });
	const previous = process.env.ORIGIN;
	process.env.ORIGIN = 'https://from-env.example/';
	try {
		await _requestReset('quiet@b.c', origin);
		expect(vi.mocked(sendMail)).toHaveBeenCalledOnce();
		expect(vi.mocked(sendMail).mock.calls[0]).toHaveLength(2);
		expect(vi.mocked(sendMail).mock.calls[0][1].link).toMatch(/^https:\/\/from-env\.example\/reset-password\//);
		expect(vi.mocked(sendMail).mock.calls[0][1].linkLabel).toBe('Reset password');
		expect(kitDb().selectFrom(notifications).executeSync()).toHaveLength(0);
	} finally {
		if (previous === undefined) delete process.env.ORIGIN;
		else process.env.ORIGIN = previous;
	}
});

test('SMTP failure still looks like success', async () => {
	makeKitUser({ email: 'a@b.c', password_hash: 'x', display_name: 'A' });
	vi.mocked(sendMail).mockResolvedValue(false);
	await expect(_requestReset('a@b.c', origin)).resolves.toBeUndefined();
	expect(await actions.default(formEvent('a@b.c'))).toEqual({ success: true });

	vi.mocked(sendMail).mockRejectedValue(new Error('smtp down'));
	await expect(_requestReset('a@b.c', origin)).resolves.toBeUndefined();
	expect(await actions.default(formEvent('a@b.c', '203.0.113.21'))).toEqual({ success: true });
});

test('action always returns success even for unknown email', async () => {
	const result = await actions.default({
		request: { formData: async () => new Map([['email', 'noone@b.c']]) },
		url: new URL('https://example.com/forgot-password'),
		getClientAddress: () => '1.1.1.1'
	} as any);
	expect(result).toEqual({ success: true });
});

test('action returns 429 when rate limited', async () => {
	resetRateLimit();
	const ip = '9.9.9.9';
	for (let i = 0; i < DEFAULT_MAX_ATTEMPTS; i++) checkRateLimit(ip, 'forgot-password');
	const result = (await actions.default({
		request: { formData: async () => new Map() },
		url: new URL('https://example.com/forgot-password'),
		getClientAddress: () => ip
	} as any)) as { status: number; data: { error: string; retryAfter?: number } };
	expect(result.status).toBe(429);
	expect(result.data.error).toMatch(/too many/i);
	expect(result.data.retryAfter).toBeGreaterThan(0);
});
