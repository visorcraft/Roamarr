import { expect, test, vi } from 'vitest';
import type { KitDatabase } from '@visorcraft/mongreldb-kit';

const ctx = vi.hoisted(() => ({ kit: null as unknown as KitDatabase }));
vi.mock('$lib/server/db', async () => { const { freshDb } = await import('../../../tests/helpers'); Object.assign(ctx, freshDb()); return ctx; });

import { POST } from '../../routes/api/mobile/segments/+server';
import { GET, PATCH } from '../../routes/api/mobile/segments/[id]/+server';
import { makeCard, makeUser } from '../../../tests/helpers';
import { makeCompanion } from '../../../tests/helpers';
import * as tripsRepo from './repositories/tripsRepo';
import { POST as setAttendee, GET as listAttendees, DELETE as removeAttendee } from '../../routes/api/mobile/segments/[id]/attendees/+server';
import { POST as mergeTrips } from '../../routes/api/mobile/trip-merge/+server';
import { POST as shareTrip } from '../../routes/api/mobile/trips/[id]/sharing/+server';
import { parseMobileSegment } from './mobileSegments';

test('mobile segment API round-trips timezone, booking, payment, and details', async () => {
	const user = makeUser(ctx.kit, { timezone: 'America/Chicago' }), other = makeUser(ctx.kit), trip = tripsRepo.createTrip(user.id, { name: 'Detailed' }), card = makeCard(ctx.kit, user.id, { nickname: 'Trip', network: 'visa' });
	const response = await POST({ locals: { user }, request: new Request('http://localhost', { method: 'POST', body: JSON.stringify({ tripId: trip.id, type: 'flight', title: 'Flight 1', localStart: '2026-08-01T10:00', startTz: 'America/Chicago', endAt: '2026-08-01T12:00', endTz: 'America/Chicago', confirmationNumber: 'ABC123', cardId: card.id, paymentStatus: 'fully_paid', details: { departAirport: 'ORD', arriveAirport: 'LAX' } }) }) } as any);
	expect(response.status).toBe(201); const created = (await response.json()).segment;
	expect(created.startAt).toContain('15:00:00');
	const read = await GET({ params: { id: String(created.id) }, locals: { user } } as any); const body = await read.json();
	expect(body.segment).toMatchObject({ localStart: expect.stringContaining('10:00:00'), confirmationNumber: 'ABC123', cardId: card.id });
	expect(JSON.parse(body.segment.detailsJson)).toMatchObject({ departAirport: 'ORD' });
	tripsRepo.createShare({ tripId: trip.id, sharedWithUserId: other.id, permission: 'read', showDetails: false });
	const limited = await GET({ params: { id: String(created.id) }, locals: { user: other } } as any);
	expect(await limited.json()).toMatchObject({ segment: { id: created.id, title: 'Flight 1' }, attendees: [] });
	expect((await (await GET({ params: { id: String(created.id) }, locals: { user: other } } as any)).json()).segment.confirmationNumber).toBeUndefined();
	tripsRepo.updateShare(tripsRepo.listSharesForTrip(trip.id)[0].id, { showDetails: true });
	expect((await (await GET({ params: { id: String(created.id) }, locals: { user: other } } as any)).json()).segment.confirmationNumber).toBe('ABC123');
	const updated = await PATCH({ params: { id: String(created.id) }, locals: { user }, request: new Request('http://localhost', { method: 'PATCH', body: JSON.stringify({ title: 'Updated flight' }) }) } as any);
	expect((await updated.json()).segment.title).toBe('Updated flight');
	const companion = makeCompanion(ctx.kit, trip.id, { name: 'Alex' });
	await setAttendee({ params: { id: String(created.id) }, locals: { user }, request: new Request('http://localhost', { method: 'POST', body: JSON.stringify({ companionId: companion.id, status: 'going' }) }) } as any);
	const attendeeList = await listAttendees({ params: { id: String(created.id) }, locals: { user } } as any);
	expect((await attendeeList.json()).rows).toMatchObject([{ companionId: companion.id, status: 'going' }]);
});

const segmentFields = { type: 'flight', title: 'Flight 1', localStart: '2026-08-01T10:00', startTz: 'UTC' };

test('mobile PATCH preserves omitted location and admin1Code and clears explicit blanks', async () => {
	const user = makeUser(ctx.kit, { timezone: 'UTC' }), trip = tripsRepo.createTrip(user.id, { name: 'Fields' });
	const createdRes = await POST({ locals: { user }, request: new Request('http://localhost', { method: 'POST', body: JSON.stringify({ tripId: trip.id, ...segmentFields, location: 'ORD-LAX', admin1Code: 'IL' }) }) } as any);
	expect(createdRes.status).toBe(201);
	const created = (await createdRes.json()).segment;
	expect(created).toMatchObject({ location: 'ORD-LAX', admin1Code: 'IL' });
	const patch = (body: unknown) => PATCH({ params: { id: String(created.id) }, locals: { user }, request: new Request('http://localhost', { method: 'PATCH', body: JSON.stringify(body) }) } as any);

	const kept = await (await patch({ title: 'Renamed' })).json();
	expect(kept.segment).toMatchObject({ title: 'Renamed', location: 'ORD-LAX', admin1Code: 'IL' });

	const cleared = await (await patch({ location: '', admin1Code: '' })).json();
	expect(cleared.segment.location).toBeNull();
	expect(cleared.segment.admin1Code).toBeNull();

	const restored = await (await patch({ location: 'Gate 2', admin1Code: 'CA' })).json();
	expect(restored.segment).toMatchObject({ location: 'Gate 2', admin1Code: 'CA' });
	const nulled = await (await patch({ location: null, admin1Code: null })).json();
	expect(nulled.segment.location).toBeNull();
	expect(nulled.segment.admin1Code).toBeNull();

	expect(parseMobileSegment(segmentFields).location).toBeUndefined();
	expect(parseMobileSegment({ ...segmentFields, location: '' }).location).toBeNull();
	expect(parseMobileSegment({ ...segmentFields, location: '   ' }).location).toBeNull();
	expect(parseMobileSegment({ ...segmentFields, location: null }).location).toBeNull();
	expect(parseMobileSegment({ ...segmentFields, location: 'Gate' }).location).toBe('Gate');
	expect(() => parseMobileSegment({ ...segmentFields, location: 5 })).toThrow();
	await expect(patch({ location: 5 })).rejects.toMatchObject({ status: 400 });
});

test('mobile segment detailsJson must be a JSON object', async () => {
	const user = makeUser(ctx.kit, { timezone: 'UTC' }), trip = tripsRepo.createTrip(user.id, { name: 'Details' });
	const post = (extra: Record<string, unknown>) => POST({ locals: { user }, request: new Request('http://localhost', { method: 'POST', body: JSON.stringify({ tripId: trip.id, ...segmentFields, ...extra }) }) } as any);
	const ok = await post({ detailsJson: '{"gate":"B2"}' });
	expect(ok.status).toBe(201);
	expect(JSON.parse((await ok.json()).segment.detailsJson)).toEqual({ gate: 'B2' });
	for (const detailsJson of ['null', '[]', '123', '"str"', 'true', '{bad', 12, true]) {
		await expect(post({ detailsJson }), JSON.stringify(detailsJson)).rejects.toMatchObject({ status: 400 });
	}
});

test('mobile write endpoints reject malformed and non-object JSON', async () => {
	const user = makeUser(ctx.kit, { timezone: 'UTC' }), trip = tripsRepo.createTrip(user.id, { name: 'JSON' });
	const created = await POST({ locals: { user }, request: new Request('http://localhost', { method: 'POST', body: JSON.stringify({ tripId: trip.id, ...segmentFields }) }) } as any);
	const id = String((await created.json()).segment.id);
	for (const raw of ['{bad', 'null']) {
		const request = (method: string) => new Request('http://localhost', { method, body: raw });
		await expect(POST({ locals: { user }, request: request('POST') } as any)).rejects.toMatchObject({ status: 400 });
		await expect(PATCH({ params: { id }, locals: { user }, request: request('PATCH') } as any)).rejects.toMatchObject({ status: 400 });
		await expect(setAttendee({ params: { id }, locals: { user }, request: request('POST') } as any)).rejects.toMatchObject({ status: 400 });
		await expect(removeAttendee({ params: { id }, locals: { user }, request: request('DELETE') } as any)).rejects.toMatchObject({ status: 400 });
		await expect(mergeTrips({ locals: { user }, request: request('POST') } as any)).rejects.toMatchObject({ status: 400 });
		await expect(shareTrip({ params: { id: String(trip.id) }, locals: { user }, request: request('POST') } as any)).rejects.toMatchObject({ status: 400 });
	}
});
