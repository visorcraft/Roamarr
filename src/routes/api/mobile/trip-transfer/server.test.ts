import { beforeEach, expect, test, vi } from 'vitest';
import { resetRateLimit } from '$lib/server/rateLimit';

const ctx = vi.hoisted(() => ({ kit: null as never }));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

import { GET, POST } from './+server';
import { GET as browserExport } from '../../../trips/export/+server';
import { validateOAuthUser } from '$lib/server/auth';
import { makeKitUser } from '../../../../../tests/kitHelpers';
import { createTrip } from '$lib/server/repositories/tripsRepo';
import { createSegment } from '$lib/server/repositories/segmentsRepo';
import { createMailHold } from '$lib/server/repositories/tripMiscRepo';
import { updateSettings } from '$lib/server/settings';
import type { Scope } from '$lib/server/oauth';

function signedIn() {
	const row = makeKitUser({ email: `transfer-${Math.random().toString(16).slice(2)}@example.com`, display_name: 'Traveler' });
	const user = validateOAuthUser(Number(row.id));
	if (!user) throw new Error('user did not validate');
	return user;
}

function seedPrivateTrip(userId: number) {
	const trip = createTrip(userId, {
		name: 'Lisbon',
		notes: 'NOTESECRET',
		tags: '["work","a,b"]',
		startDate: '2026-08-01',
		endDate: '2026-08-20'
	});
	createSegment({
		trip_id: BigInt(trip.id),
		type: 'flight',
		title: 'TP201',
		start_at: '2026-08-01T10:00:00Z',
		start_tz: 'UTC',
		confirmation_number: 'CONFIRMSECRET',
		details_json: JSON.stringify({ pnr: 'PNRSECRET' }),
		location: 'LIS'
	});
	createMailHold({
		tripId: trip.id,
		carrier: 'USPS',
		startDate: '2026-08-01',
		endDate: '2026-08-10',
		confirmationNumber: 'HOLDSECRET',
		addressLabel: 'HOMEADDR',
		notes: 'HOLDNOTE',
		status: 'requested'
	});
	return trip;
}

function oauth(userId: number, scopes: Scope[]) {
	return { userId, scopes, clientId: 'transfer-client' };
}

function getTransfer(user: ReturnType<typeof signedIn>, format?: 'csv' | 'json', scopes?: Scope[]) {
	const url = new URL('https://roamarr.test/api/mobile/trip-transfer');
	if (format === 'csv') url.searchParams.set('format', 'csv');
	return GET({
		locals: { user, ...(scopes ? { oauth: oauth(user.id, scopes) } : {}) },
		url
	} as any) as Response;
}

beforeEach(() => {
	resetRateLimit();
	updateSettings({ allowMcpPii: false });
});

test('GET trip-transfer sets private no-store and an attachment filename', async () => {
	const user = signedIn();
	seedPrivateTrip(user.id);
	const json = getTransfer(user);
	expect(json.headers.get('cache-control')).toBe('private, no-store');
	expect(json.headers.get('content-type')).toBe('application/json; charset=utf-8');
	expect(json.headers.get('content-disposition')).toBe('attachment; filename="roamarr-trips.json"');
	const csv = getTransfer(user, 'csv');
	expect(csv.headers.get('cache-control')).toBe('private, no-store');
	expect(csv.headers.get('content-type')).toBe('text/csv; charset=utf-8');
	expect(csv.headers.get('content-disposition')).toBe('attachment; filename="roamarr-trips.csv"');
});

test('a browser session exports notes, confirmation numbers, details, and mail holds', async () => {
	const user = signedIn();
	seedPrivateTrip(user.id);
	const response = getTransfer(user);
	const body = await response.json();
	expect(body.trips[0]).toMatchObject({
		name: 'Lisbon',
		notes: 'NOTESECRET',
		tags: ['work', 'a,b'],
		segments: [{ title: 'TP201', confirmationNumber: 'CONFIRMSECRET', details: { pnr: 'PNRSECRET' } }],
		mailHolds: [
			{
				carrier: 'USPS',
				confirmationNumber: 'HOLDSECRET',
				addressLabel: 'HOMEADDR',
				notes: 'HOLDNOTE'
			}
		]
	});
	const csv = await getTransfer(user, 'csv').text();
	expect(csv).toContain('NOTESECRET');
	expect(csv).toContain('CONFIRMSECRET');
	expect(csv).toContain('TP201');
});

test('trips:read without private or mail-hold scopes redacts plaintext in JSON and CSV', async () => {
	const user = signedIn();
	seedPrivateTrip(user.id);
	const response = getTransfer(user, 'json', ['trips:read']);
	expect(response.status).toBe(200);
	const body = await response.json();
	expect(body.trips[0].name).toBe('Lisbon');
	expect(body.trips[0].tags).toEqual(['work', 'a,b']);
	expect(body.trips[0].notes).toBeUndefined();
	expect(body.trips[0].segments[0].confirmationNumber).toBeUndefined();
	expect(body.trips[0].segments[0].details).toBeUndefined();
	expect(body.trips[0].segments[0].title).toBe('TP201');
	expect(body.trips[0].mailHolds).toBeUndefined();
	const text = JSON.stringify(body);
	expect(text).not.toContain('NOTESECRET');
	expect(text).not.toContain('CONFIRMSECRET');
	expect(text).not.toContain('PNRSECRET');
	expect(text).not.toContain('HOLDSECRET');
	expect(text).not.toContain('HOMEADDR');
	expect(text).not.toContain('HOLDNOTE');

	const csv = await getTransfer(user, 'csv', ['trips:read']).text();
	expect(csv).toContain('Lisbon');
	expect(csv).toContain('TP201');
	expect(csv).not.toContain('NOTESECRET');
	expect(csv).not.toContain('CONFIRMSECRET');
	expect(csv).not.toContain('HOLDSECRET');
	expect(csv).not.toContain('HOMEADDR');
});

test('private-details:read follows allowMcpPii and mail holds need their own scope', async () => {
	const user = signedIn();
	seedPrivateTrip(user.id);

	updateSettings({ allowMcpPii: false });
	const blocked = await getTransfer(user, 'json', ['trips:read', 'private-details:read']).json();
	expect(blocked.trips[0].notes).toBeUndefined();
	expect(blocked.trips[0].segments[0].confirmationNumber).toBeUndefined();
	expect(blocked.trips[0].segments[0].details).toBeUndefined();
	expect(blocked.trips[0].mailHolds).toBeUndefined();
	expect(JSON.stringify(blocked)).not.toContain('NOTESECRET');
	expect(JSON.stringify(blocked)).not.toContain('PNRSECRET');

	updateSettings({ allowMcpPii: true });
	const detailsOnly = await getTransfer(user, 'json', ['trips:read', 'private-details:read']).json();
	expect(detailsOnly.trips[0].notes).toBe('NOTESECRET');
	expect(detailsOnly.trips[0].segments[0].confirmationNumber).toBe('CONFIRMSECRET');
	expect(detailsOnly.trips[0].segments[0].details).toEqual({ pnr: 'PNRSECRET' });
	expect(detailsOnly.trips[0].mailHolds).toBeUndefined();
	expect(JSON.stringify(detailsOnly)).not.toContain('HOLDSECRET');
	expect(JSON.stringify(detailsOnly)).not.toContain('HOMEADDR');
	expect(JSON.stringify(detailsOnly)).not.toContain('HOLDNOTE');

	const holdsOnly = await getTransfer(user, 'json', ['trips:read', 'mail-holds:read']).json();
	expect(holdsOnly.trips[0].notes).toBeUndefined();
	expect(holdsOnly.trips[0].segments[0].confirmationNumber).toBeUndefined();
	expect(holdsOnly.trips[0].segments[0].details).toBeUndefined();
	expect(holdsOnly.trips[0].mailHolds).toEqual([
		{
			carrier: 'USPS',
			startDate: '2026-08-01',
			endDate: '2026-08-10',
			confirmationNumber: undefined,
			addressLabel: undefined,
			notes: undefined,
			status: 'requested'
		}
	]);
	expect(JSON.stringify(holdsOnly)).not.toContain('HOLDSECRET');
	expect(JSON.stringify(holdsOnly)).not.toContain('NOTESECRET');
	expect(JSON.stringify(holdsOnly)).toContain('USPS');

	const both = await getTransfer(user, 'json', ['trips:read', 'private-details:read', 'mail-holds:read']).json();
	expect(both.trips[0].notes).toBe('NOTESECRET');
	expect(both.trips[0].mailHolds[0]).toMatchObject({
		confirmationNumber: 'HOLDSECRET',
		addressLabel: 'HOMEADDR',
		notes: 'HOLDNOTE'
	});
});

function post(user: ReturnType<typeof signedIn>, body: BodyInit, ip: string, headers?: HeadersInit) {
	return POST({
		locals: { user },
		getClientAddress: () => ip,
		request: new Request('https://roamarr.test/api/mobile/trip-transfer', {
			method: 'POST',
			body,
			headers
		})
	} as any) as Promise<Response>;
}

test('POST rejects malformed form data, JSON, and CSV quoting', async () => {
	const user = signedIn();
	await expect(
		post(user, '{}', '203.0.113.21', { 'content-type': 'application/json' })
	).rejects.toMatchObject({ status: 400, body: { message: 'Invalid form data' } });

	const badJson = new FormData();
	badJson.set('format', 'json');
	badJson.set('file', new File(['not json'], 'trips.json', { type: 'application/json' }));
	await expect(post(user, badJson, '203.0.113.22')).rejects.toMatchObject({ status: 400 });

	const badCsv = new FormData();
	badCsv.set('format', 'csv');
	badCsv.set('file', new File(['name\n"unterminated'], 'trips.csv', { type: 'text/csv' }));
	await expect(post(user, badCsv, '203.0.113.23')).rejects.toMatchObject({
		status: 400,
		body: { message: 'Malformed CSV: unterminated quoted field' }
	});
});

test('POST imports JSON and BOM CSV, including dry-run, with private no-store', async () => {
	const user = signedIn();
	const jsonBody = new FormData();
	jsonBody.set('format', 'json');
	jsonBody.set('dryRun', 'true');
	jsonBody.set(
		'file',
		new File(
			[
				JSON.stringify({
					trips: [{ name: 'Preview', startDate: '2026-08-01', tags: ['work', 'a,b', 'say "hi"'] }]
				})
			],
			'trips.json',
			{ type: 'application/json' }
		)
	);
	const preview = await post(user, jsonBody, '203.0.113.24');
	expect(preview.status).toBe(200);
	expect(preview.headers.get('cache-control')).toBe('private, no-store');
	const previewBody = await preview.json();
	expect(previewBody.imported).toBe(1);
	expect(previewBody.preview[0].tags).toEqual(['work', 'a,b', 'say "hi"']);
	expect(previewBody.errors).toEqual([]);

	const csvBody = new FormData();
	csvBody.set('format', 'csv');
	csvBody.set(
		'file',
		new File(
			['\uFEFFname,startDate,tags\nBombed,2026-09-01,"[""work"",""a,b""]"\n'],
			'trips.csv',
			{ type: 'text/csv' }
		)
	);
	const imported = await post(user, csvBody, '203.0.113.25');
	expect(imported.status).toBe(200);
	expect(imported.headers.get('cache-control')).toBe('private, no-store');
	const importedBody = await imported.json();
	expect(importedBody.imported).toBe(1);
	expect(importedBody.errors).toEqual([]);

	const { listTripsForUser } = await import('$lib/server/repositories/tripsRepo');
	const stored = listTripsForUser(user.id);
	expect(stored.map((trip) => trip.name).sort()).toEqual(['Bombed']);
	expect(JSON.parse(stored[0]!.tags)).toEqual(['work', 'a,b']);
});

test('GET /trips/export sets private no-store and an attachment disposition', async () => {
	const user = signedIn();
	seedPrivateTrip(user.id);
	const json = browserExport({
		locals: { user },
		url: new URL('https://roamarr.test/trips/export')
	} as any) as Response;
	expect(json.headers.get('cache-control')).toBe('private, no-store');
	expect(json.headers.get('content-type')).toBe('application/json; charset=utf-8');
	expect(json.headers.get('content-disposition')).toBe('attachment; filename="roamarr-trips.json"');
	expect(await json.json()).toMatchObject({ trips: [{ notes: 'NOTESECRET' }] });

	const csv = browserExport({
		locals: { user },
		url: new URL('https://roamarr.test/trips/export?format=csv')
	} as any) as Response;
	expect(csv.headers.get('cache-control')).toBe('private, no-store');
	expect(csv.headers.get('content-type')).toBe('text/csv; charset=utf-8');
	expect(csv.headers.get('content-disposition')).toBe('attachment; filename="roamarr-trips.csv"');
	expect(await csv.text()).toContain('NOTESECRET');
});
