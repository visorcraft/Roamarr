import { test, expect, vi } from 'vitest';
import { render } from 'svelte/server';

const ctx = vi.hoisted(() => ({ kit: null as never }));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});
import { kit } from '$lib/server/db';

import { makeUser, makeTrip, makeSegment } from '../../../tests/helpers';


import { _loadByToken as loadByToken, load } from './[token]/+page.server';
import PublicSharePage from './[token]/+page.svelte';
import { resetRateLimit } from '$lib/server/rateLimit';
import * as tripsRepo from '$lib/server/repositories/tripsRepo';
import { updateSegment } from '$lib/server/repositories/segmentsRepo';
import { createMailHold } from '$lib/server/repositories/tripMiscRepo';

test('valid token returns projection without sensitive data; bad token 404s', () => {
	const a = makeUser(kit, { email: 'a@x.c', passwordHash: 'x', displayName: 'A' });
	const t = makeTrip(kit, a.id, { name: 'T', notes: 'SECRET', publicToken: 'tok123' });
	makeSegment(kit, t.id, {
			type: 'flight',
			title: 'UA1',
			startAt: '2026-07-01T00:00:00Z',
			startTz: 'UTC',
			confirmationNumber: 'CONF'
		});
	createMailHold({
		tripId: t.id,
		carrier: 'USPS',
		startDate: '2026-07-01',
		endDate: '2026-07-10',
		confirmationNumber: 'HOLDSECRET',
		addressLabel: 'HOMEADDR'
	});
	const data = loadByToken('tok123') as { trip: { segments: unknown[] } };
	expect(JSON.stringify(data)).not.toContain('SECRET');
	expect(JSON.stringify(data)).not.toContain('CONF');
	expect(JSON.stringify(data)).not.toContain('HOLDSECRET');
	expect(JSON.stringify(data)).not.toContain('HOMEADDR');
	expect(() => loadByToken('nope')).toThrow();
});

test('load is rate limited after many requests from the same IP', () => {
	resetRateLimit();
	const a = makeUser(kit, { email: 'rl@x.c', passwordHash: 'x', displayName: 'A' });
	makeTrip(kit, a.id, { name: 'T', publicToken: 'rltok' });

	for (let i = 0; i < 20; i++) {
		load({ params: { token: 'rltok' }, getClientAddress: () => '1.2.3.4' } as any);
	}
	try {
		load({ params: { token: 'rltok' }, getClientAddress: () => '1.2.3.4' } as any);
		expect.fail('expected 429');
	} catch (e: any) {
		expect(e.status).toBe(429);
		expect(e.body?.message).toBe('Too many requests');
	}
});

test('rate limit does not block a different IP', () => {
	resetRateLimit();
	const a = makeUser(kit, { email: 'rl2@x.c', passwordHash: 'x', displayName: 'A' });
	makeTrip(kit, a.id, { name: 'T', publicToken: 'rltok2' });

	for (let i = 0; i < 20; i++) {
		load({ params: { token: 'rltok2' }, getClientAddress: () => '1.2.3.4' } as any);
	}
	const data = load({ params: { token: 'rltok2' }, getClientAddress: () => '5.6.7.8' } as any) as {
		trip: { name: string };
	};
	expect(data.trip.name).toBe('T');
});

test('expired public token returns 404', () => {
	resetRateLimit();
	const a = makeUser(kit, { email: 'exp@x.c', passwordHash: 'x', displayName: 'A' });
	makeTrip(kit, a.id, {
		name: 'T',
		publicToken: 'expired',
		publicTokenExpiresAt: '2020-01-01T00:00:00Z'
	});

	try {
		loadByToken('expired');
		expect.fail('expected 404');
	} catch (e: any) {
		expect(e.status).toBe(404);
	}
});

test('public link never exposes confirmation or details, even when publicShowDetails is set', () => {
	const a = makeUser(kit, { email: 'pub-det@x.c', passwordHash: 'x', displayName: 'A' });
	const t = makeTrip(kit, a.id, { name: 'T', publicToken: 'det-hidden' });
	const seg = makeSegment(kit, t.id, {
			type: 'flight',
			title: 'UA1',
			startAt: '2026-07-01T16:30:00.000Z',
			startTz: 'Asia/Tokyo',
			endAt: '2026-07-01T18:00:00.000Z',
			endTz: 'America/New_York',
			confirmationNumber: 'CONF123',
			detailsJson: '{"seat":"12A"}'
		});
	updateSegment(seg.id, { day_sort_order: 4n });

	const hidden = loadByToken('det-hidden') as { trip: { segments: Array<Record<string, unknown>> } };
	expect(JSON.stringify(hidden)).not.toContain('CONF123');
	expect(JSON.stringify(hidden)).not.toContain('12A');
	expect(hidden.trip.segments[0]).toMatchObject({
		startTz: 'Asia/Tokyo',
		endTz: 'America/New_York',
		daySortOrder: 4
	});

	tripsRepo.updateTrip(t.id, { publicShowDetails: true });

	const visible = loadByToken('det-hidden') as { trip: { segments: Array<Record<string, unknown>> } };
	expect(JSON.stringify(visible)).not.toContain('CONF123');
	expect(JSON.stringify(visible)).not.toContain('12A');
	expect(visible.trip.segments[0]).not.toHaveProperty('confirmationNumber');
	expect(visible.trip.segments[0]).not.toHaveProperty('detailsJson');
	expect(visible.trip.segments[0]).toMatchObject({
		startTz: 'Asia/Tokyo',
		endTz: 'America/New_York',
		daySortOrder: 4
	});
});

test('public itinerary groups by local day and omits private fields', () => {
	const { body } = render(PublicSharePage, {
		props: {
			data: {
				instanceName: 'Roamarr',
				trip: {
					name: 'Tokyo overnight',
					destinationCityName: null,
					destinationCountryCode: null,
					startDate: '2026-07-01',
					endDate: '2026-07-02',
					notes: 'TRIP-SECRET-NOTE',
					segments: [
						{
							id: 1,
							type: 'food',
							title: 'Museum',
							status: 'planned',
							startAt: '2026-07-01T04:00:00.000Z',
							endAt: null,
							startTz: 'America/New_York',
							endTz: null,
							daySortOrder: 2,
							location: null,
							venue: null,
							cityName: null,
							countryCode: null,
							meetingPoint: null,
							meetingAt: null,
							confirmationNumber: 'CONF-SECRET',
							detailsJson: 'SEAT-9A',
							notes: 'DAY-SECRET-NOTE'
						},
						{
							id: 2,
							type: 'food',
							title: 'Cafe',
							status: 'planned',
							startAt: '2026-07-01T04:00:00.000Z',
							endAt: null,
							startTz: 'America/New_York',
							endTz: null,
							daySortOrder: 1,
							location: null,
							venue: null,
							cityName: null,
							countryCode: null,
							meetingPoint: null,
							meetingAt: null
						},
						{
							id: 3,
							type: 'flight',
							title: 'Red-eye',
							status: 'planned',
							startAt: '2026-07-02T02:00:00.000Z',
							endAt: '2026-07-02T06:15:00.000Z',
							startTz: 'America/New_York',
							endTz: 'America/New_York',
							daySortOrder: null,
							location: null,
							venue: null,
							cityName: null,
							countryCode: null,
							meetingPoint: null,
							meetingAt: null
						},
						{
							id: 4,
							type: 'flight',
							title: 'Haneda arrival',
							status: 'boarded',
							startAt: '2026-07-01T16:30:00.000Z',
							endAt: '2026-07-01T18:00:00.000Z',
							startTz: 'Asia/Tokyo',
							endTz: 'Asia/Tokyo',
							daySortOrder: null,
							venue: 'Haneda',
							cityName: 'Tokyo',
							countryCode: 'JP',
							location: 'Terminal 3',
							meetingPoint: 'Gate 12',
							meetingAt: '2026-07-01T15:45:00.000Z',
							confirmationNumber: 'CONF-SECRET',
							detailsJson: 'SEAT-9A'
						}
					]
				}
			}
		} as any
	});

	const july1 = body.slice(body.indexOf('July 1, 2026'), body.indexOf('July 2, 2026'));
	expect(july1.indexOf('Cafe')).toBeGreaterThan(-1);
	expect(july1.indexOf('Cafe')).toBeLessThan(july1.indexOf('Museum'));
	expect(july1.indexOf('Museum')).toBeLessThan(july1.indexOf('Red-eye'));
	expect(body.indexOf('July 1, 2026')).toBeLessThan(body.indexOf('July 2, 2026'));
	expect(body).toContain('22:00 EDT');
	expect(body).toContain('2026-07-02 2:15 AM EDT');
	expect(body).not.toContain('02:00');
	expect(body).toContain('01:30 GMT+9');
	expect(body).toContain('03:00 GMT+9');
	expect(body).not.toContain('16:30');
	expect(body).toContain('Haneda');
	expect(body).toContain('Tokyo, Japan');
	expect(body).toContain('Terminal 3');
	expect(body).toContain('Gate 12');
	expect(body).toContain('00:45 GMT+9');
	expect(body).toContain('Boarded');
	expect(body).toContain('badge-amber');
	expect(body).not.toContain('Planned');
	expect(body).not.toContain('CONF-SECRET');
	expect(body).not.toContain('SEAT-9A');
	expect(body).not.toContain('TRIP-SECRET-NOTE');
	expect(body).not.toContain('DAY-SECRET-NOTE');
});

test('disabled owner public token returns 404 from load and _loadByToken', () => {
	resetRateLimit();
	const a = makeUser(kit, {
		email: 'disabled-share@x.c',
		passwordHash: 'x',
		displayName: 'A',
		disabled: true
	});
	makeTrip(kit, a.id, {
		name: 'Hidden',
		notes: 'SECRET',
		publicToken: 'disabled-owner-tok',
		publicTokenExpiresAt: '2030-01-01T00:00:00Z'
	});

	expect(() => loadByToken('disabled-owner-tok')).toThrow(expect.objectContaining({ status: 404 }));
	expect(() =>
		load({ params: { token: 'disabled-owner-tok' }, getClientAddress: () => '8.8.4.4' } as any)
	).toThrow(expect.objectContaining({ status: 404 }));
});
