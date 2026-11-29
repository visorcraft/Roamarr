import { test, expect, vi } from 'vitest';

const ctx = vi.hoisted(() => ({ kit: null as never }));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});
import { kit } from '$lib/server/db';

import { makeUser, makeTrip, makeSegment } from '../../../../../../tests/helpers';


import { GET } from './+server';
import { resetRateLimit } from '$lib/server/rateLimit';

function event(tripId: number, token: string, ip: string) {
	return {
		params: { id: String(tripId) },
		url: new URL(`http://localhost/trips/${tripId}/calendar/feed?token=${token}`),
		getClientAddress: () => ip
	} as any;
}

test('GET returns an ICS calendar for a valid trip and token', () => {
	resetRateLimit();
	const u = makeUser(kit, { email: 'feed@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeTrip(kit, u.id, { name: 'F', calendarToken: 'cal-tok-1' });

	const res = GET(event(t.id, 'cal-tok-1', '1.2.3.4')) as Response;
	expect(res.status).toBe(200);
	expect(res.headers.get('Content-Type')).toContain('text/calendar');
	expect(res.headers.get('Cache-Control')).toBe('private, no-store');
});

test('GET is rate limited after many requests from the same IP', () => {
	resetRateLimit();
	const u = makeUser(kit, { email: 'feed-rl@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeTrip(kit, u.id, { name: 'F', calendarToken: 'cal-tok-2' });

	for (let i = 0; i < 30; i++) {
		GET(event(t.id, 'cal-tok-2', '1.2.3.4'));
	}
	const res = GET(event(t.id, 'cal-tok-2', '1.2.3.4')) as Response;
	expect(res.status).toBe(429);
	expect(res.headers.get('Retry-After')).toBeTruthy();
});

test('rate limit does not block a different IP', () => {
	resetRateLimit();
	const u = makeUser(kit, { email: 'feed-rl2@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeTrip(kit, u.id, { name: 'F', calendarToken: 'cal-tok-3' });

	for (let i = 0; i < 30; i++) {
		GET(event(t.id, 'cal-tok-3', '1.2.3.4'));
	}
	const res = GET(event(t.id, 'cal-tok-3', '5.6.7.8')) as Response;
	expect(res.status).toBe(200);
});

test('expired calendar token returns 404', () => {
	resetRateLimit();
	const u = makeUser(kit, { email: 'feed-exp@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeTrip(kit, u.id, {
			name: 'F',
			calendarToken: 'cal-expired',
			calendarTokenExpiresAt: '2020-01-01T00:00:00Z'
		});

	try {
		GET(event(t.id, 'cal-expired', '1.2.3.4'));
		expect.fail('expected 404');
	} catch (e: any) {
		expect(e.status).toBe(404);
	}
});

test('unparseable calendar token expiry returns 404', () => {
	resetRateLimit();
	const u = makeUser(kit, { email: 'feed-bad-expiry@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeTrip(kit, u.id, {
		name: 'F',
		calendarToken: 'cal-bad-expiry',
		calendarTokenExpiresAt: 'not-a-date'
	});

	try {
		GET(event(t.id, 'cal-bad-expiry', '1.2.3.4'));
		expect.fail('expected 404');
	} catch (e: any) {
		expect(e.status).toBe(404);
	}
});

test('GET emits id-based segment UIDs', async () => {
	resetRateLimit();
	const u = makeUser(kit, { email: 'feed-uid@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeTrip(kit, u.id, { name: 'F', calendarToken: 'cal-uid', startDate: '2026-07-01' });
	const seg = makeSegment(kit, t.id, {
		type: 'flight',
		title: 'UA1',
		startAt: '2026-07-02T10:00:00Z',
		startTz: 'UTC'
	});

	const res = GET(event(t.id, 'cal-uid', '9.9.9.1')) as Response;
	expect(res.status).toBe(200);
	expect(res.headers.get('Cache-Control')).toBe('private, no-store');
	const body = await res.text();
	expect(body).toContain(`UID:roamarr-trip-${t.id}-segment-id-${seg.id}@roamarr`);
	expect(body).not.toContain(`UID:roamarr-trip-${t.id}-segment-1@roamarr`);
});

test('GET returns 404 when the trip owner is disabled', () => {
	resetRateLimit();
	const u = makeUser(kit, {
		email: 'feed-disabled-owner@x.c',
		passwordHash: 'x',
		displayName: 'U',
		disabled: true
	});
	const t = makeTrip(kit, u.id, {
		name: 'F',
		calendarToken: 'cal-disabled-owner',
		calendarTokenExpiresAt: '2030-01-01T00:00:00Z'
	});

	try {
		GET(event(t.id, 'cal-disabled-owner', '9.9.9.2'));
		expect.fail('expected 404');
	} catch (e: any) {
		expect(e.status).toBe(404);
	}
});
