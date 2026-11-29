import { expect, test, vi } from 'vitest';

const ctx = vi.hoisted(() => ({ kit: null as never }));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

import { eq } from '@visorcraft/mongreldb-kit';
import { DELETE, GET, POST } from './+server';
import { kit } from '$lib/server/db';
import { auditLogs } from '$lib/server/db/mongrelSchema';
import { validateOAuthUser } from '$lib/server/auth';
import { makeKitUser } from '../../../../../tests/kitHelpers';
import { getUserById } from '$lib/server/repositories/usersRepo';
import { actions as calendarActions, load as calendarLoad } from '../../../profile/calendar/+page.server';

const post = (user: ReturnType<typeof validateOAuthUser>, body: unknown) =>
	POST({
		locals: { user },
		url: new URL('https://roamarr.test/api/mobile/calendar'),
		request: new Request('https://roamarr.test/api/mobile/calendar', {
			method: 'POST',
			body: JSON.stringify(body)
		})
	} as any) as Promise<Response>;

test('mobile calendar POST rejects a malformed expiry', async () => {
	const row = makeKitUser({ email: 'cal-bad@example.com', calendar_token: 'old-token-malformed' });
	const user = validateOAuthUser(Number(row.id));
	const res = await post(user, { expiresAt: 'banana' });
	expect(res.status).toBe(400);
	expect(await res.json()).toEqual({ error: 'Calendar feed expiry must be a valid date.' });
	expect(getUserById(Number(row.id))?.calendar_token).toBe('old-token-malformed');
});

test('mobile calendar POST rejects a past expiry', async () => {
	const row = makeKitUser({ email: 'cal-past@example.com', calendar_token: 'old-token-past' });
	const user = validateOAuthUser(Number(row.id));
	const res = await post(user, { expiresAt: '2000-01-01' });
	expect(res.status).toBe(400);
	expect(await res.json()).toEqual({ error: 'Calendar feed expiry must be in the future.' });
	expect(getUserById(Number(row.id))?.calendar_token).toBe('old-token-past');
});

test('mobile calendar POST accepts a valid expiry', async () => {
	const row = makeKitUser({ email: 'cal-ok@example.com' });
	const user = validateOAuthUser(Number(row.id));
	const res = await post(user, { expiresAt: '2030-01-01T00:00:00Z' });
	expect(res.status).toBe(200);
	const body = await res.json();
	expect(body.expiresAt).toBe('2030-01-01T00:00:00Z');
	expect(getUserById(Number(row.id))?.calendar_token_expires_at).toBe('2030-01-01T00:00:00Z');
});

test('mobile calendar POST validates date-only expiry against UTC midnight to match isExpired', async () => {
	const row = makeKitUser({ email: 'cal-utc@example.com', calendar_token: 'old-token-utc' });
	const user = validateOAuthUser(Number(row.id));
	vi.useFakeTimers();
	try {
		// 2026-11-24T02:00:00Z is already past 2026-11-24T00:00:00Z even on UTC-negative servers.
		vi.setSystemTime(new Date('2026-11-24T02:00:00Z'));
		const res = await post(user, { expiresAt: '2026-11-24' });
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: 'Calendar feed expiry must be in the future.' });
		expect(getUserById(Number(row.id))?.calendar_token).toBe('old-token-utc');
	} finally {
		vi.useRealTimers();
	}
});

test('GET and POST build feed URLs from ORIGIN', async () => {
	const previous = process.env.ORIGIN;
	process.env.ORIGIN = 'https://public.example';
	try {
		const row = makeKitUser({ email: 'cal-origin@example.com', calendar_token: 'origin-token' });
		const user = validateOAuthUser(Number(row.id))!;
		const getRes = (await GET({
			locals: { user },
			url: new URL('http://internal.invalid/api/mobile/calendar')
		} as any)) as Response;
		expect(getRes.status).toBe(200);
		expect(await getRes.json()).toMatchObject({
			feedUrl: 'https://public.example/calendar/feed?token=origin-token'
		});

		const postRes = await post(user, { expiresAt: '2030-06-01T00:00:00Z' });
		expect(postRes.status).toBe(200);
		const postBody = await postRes.json();
		expect(postBody.feedUrl).toMatch(/^https:\/\/public\.example\/calendar\/feed\?token=/);
		expect(postBody.feedUrl).not.toContain('roamarr.test');
		expect(postBody.feedUrl).not.toContain('internal.invalid');
	} finally {
		if (previous === undefined) delete process.env.ORIGIN;
		else process.env.ORIGIN = previous;
	}
});

test('DELETE revokes the calendar token and audits', async () => {
	const row = makeKitUser({
		email: 'cal-del@example.com',
		calendar_token: 'delete-me',
		calendar_token_expires_at: '2030-01-01T00:00:00Z'
	});
	const user = validateOAuthUser(Number(row.id))!;
	const res = (await DELETE({ locals: { user } } as any)) as Response;
	expect(res.status).toBe(200);
	expect(await res.json()).toEqual({ feedUrl: null, expiresAt: null });
	const updated = getUserById(Number(row.id));
	expect(updated?.calendar_token).toBeNull();
	expect(updated?.calendar_token_expires_at).toBeNull();
	const logs = kit.selectFrom(auditLogs).where(eq(auditLogs.user_id, row.id)).executeSync();
	const revoke = logs.find((entry) => entry.action === 'calendar_token_revoke');
	expect(revoke?.entity_type).toBe('user');
	expect(Number(revoke?.entity_id)).toBe(Number(row.id));
});

test('profile calendar load uses resolveOrigin', () => {
	const previous = process.env.ORIGIN;
	process.env.ORIGIN = 'https://cal.example';
	try {
		const row = makeKitUser({ email: 'profile-origin@example.com', calendar_token: 'prof-token' });
		const user = validateOAuthUser(Number(row.id))!;
		const data = calendarLoad({
			locals: { user },
			url: new URL('http://internal.invalid/profile/calendar')
		} as any) as { feedUrl: string | null };
		expect(data.feedUrl).toBe('https://cal.example/calendar/feed?token=prof-token');
	} finally {
		if (previous === undefined) delete process.env.ORIGIN;
		else process.env.ORIGIN = previous;
	}
});

test('profile revokeCalendarToken revokes, audits, and redirects', async () => {
	const row = makeKitUser({
		email: 'profile-revoke@example.com',
		calendar_token: 'revoke-me',
		calendar_token_expires_at: '2030-01-01T00:00:00Z'
	});
	const user = validateOAuthUser(Number(row.id))!;
	const cookies = { set: vi.fn(), get: vi.fn() };
	await expect(calendarActions.revokeCalendarToken({ cookies, locals: { user } } as any)).rejects.toMatchObject({
		status: 303,
		location: '/profile/calendar'
	});
	expect(cookies.set).toHaveBeenCalledWith('flash', 'Calendar feed URL revoked.', expect.any(Object));
	const updated = getUserById(Number(row.id));
	expect(updated?.calendar_token).toBeNull();
	expect(updated?.calendar_token_expires_at).toBeNull();
	const logs = kit.selectFrom(auditLogs).where(eq(auditLogs.user_id, row.id)).executeSync();
	expect(logs.some((entry) => entry.action === 'calendar_token_revoke')).toBe(true);
});
