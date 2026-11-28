import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const ctx = vi.hoisted(() => ({ kit: null as never, link: '' }));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});
vi.mock('$lib/server/notify', () => ({ sendMail: vi.fn(async (_to: string, message: { link: string }) => { ctx.link = message.link; return true; }) }));

import { actions, load } from './+page.server';
import * as tripSharing from '$lib/server/tripSharing';
import * as users from '$lib/server/users';
import { makeTrip, makeUser } from '../../../../tests/helpers';
import type { KitDatabase } from '@visorcraft/mongreldb-kit';
import { getUserByEmail } from '$lib/server/repositories/usersRepo';
import { getTripById } from '$lib/server/repositories/tripsRepo';
import { canEdit } from '$lib/server/sharing';
import { DEFAULT_MAX_ATTEMPTS, resetRateLimit } from '$lib/server/rateLimit';

const kit = () => (ctx as { kit: KitDatabase }).kit;

beforeEach(() => resetRateLimit());
afterEach(() => vi.restoreAllMocks());

test('invited outsider can register and claim trip while public registration is off', async () => {
	const owner = makeUser(kit(), { email: 'owner@x.c', passwordHash: 'x', displayName: 'Owner' });
	const trip = makeTrip(kit(), owner.id, { name: 'T' });
	await tripSharing.emailTripShare(owner.id, trip.id, 'outsider@x.c', 'edit', 'https://roamarr.test');
	const token = ctx.link.split('/').pop()!;
	const event = { params: { token }, locals: { user: null } };
	expect(load(event as any)).toMatchObject({ email: 'outsider@x.c', existingUser: false });
	expect(load({
		...event, getClientAddress: () => { throw new Error('Client address unavailable'); }
	} as any)).toMatchObject({ email: 'outsider@x.c', existingUser: false });
	const form = new FormData();
	form.set('displayName', 'Outsider');
	form.set('password', 'correcthorse');
	form.set('confirmPassword', 'correcthorse');
	await expect(actions.default({
		params: { token }, locals: { user: null }, request: new Request('https://roamarr.test', { method: 'POST', body: form }),
		cookies: { set: vi.fn() }, getClientAddress: () => '203.0.113.5'
	} as any)).rejects.toMatchObject({ status: 303, location: `/trips/${trip.id}` });
	const user = getUserByEmail('outsider@x.c')!;
	expect(canEdit(Number(user.id), getTripById(trip.id)!)).toBe(true);
});

test('load rate-limits repeated token probes before looking up the token', () => {
	const lookup = vi.spyOn(tripSharing, 'getInvitationByToken');
	const event = { params: { token: 'invalid' }, locals: { user: null }, getClientAddress: () => '203.0.113.5' };
	for (let attempt = 0; attempt < DEFAULT_MAX_ATTEMPTS; attempt++) {
		expect(() => load(event as any)).toThrow(expect.objectContaining({ status: 404 }));
	}
	expect(() => load(event as any)).toThrow(expect.objectContaining({ status: 429 }));
	expect(lookup).toHaveBeenCalledTimes(DEFAULT_MAX_ATTEMPTS);
});

test('invalid and signed-in POSTs share a claim limit enforced before token lookup', async () => {
	const owner = makeUser(kit(), { email: 'claim-owner@x.c', passwordHash: 'x', displayName: 'Owner' });
	const trip = makeTrip(kit(), owner.id, { name: 'T' });
	await tripSharing.emailTripShare(owner.id, trip.id, 'claim-invitee@x.c', 'read', 'https://roamarr.test');
	const token = ctx.link.split('/').pop()!;
	const invited = makeUser(kit(), { email: 'claim-invitee@x.c', passwordHash: 'x', displayName: 'Invitee' });
	const lookup = vi.spyOn(tripSharing, 'getInvitationByToken');
	const claim = vi.spyOn(tripSharing, 'claimInvitation');
	const event = { params: { token: 'invalid' }, locals: { user: null }, getClientAddress: () => '203.0.113.5' };
	for (let attempt = 0; attempt < DEFAULT_MAX_ATTEMPTS - 1; attempt++) {
		await expect(actions.default(event as any)).resolves.toMatchObject({ status: 404 });
	}
	await expect(actions.default({ ...event, params: { token }, locals: { user: owner } } as any))
		.rejects.toMatchObject({ status: 403 });
	expect(claim).toHaveBeenCalledTimes(1);

	const throttled = { status: 429, data: { error: 'Too many attempts. Try again later.', retryAfter: expect.any(Number) } };
	await expect(actions.default(event as any)).resolves.toMatchObject(throttled);
	await expect(actions.default({ ...event, params: { token }, locals: { user: invited } } as any))
		.resolves.toMatchObject(throttled);
	expect(lookup).toHaveBeenCalledTimes(DEFAULT_MAX_ATTEMPTS);
	expect(claim).toHaveBeenCalledTimes(1);
});

test('signup removes the new account if the invitation disappears before claim', async () => {
	const owner = makeUser(kit(), { email: 'rollback-owner@x.c', passwordHash: 'x', displayName: 'Owner' });
	const trip = makeTrip(kit(), owner.id, { name: 'T' });
	const email = 'rollback-invitee@x.c';
	await tripSharing.emailTripShare(owner.id, trip.id, email, 'edit', 'https://roamarr.test');
	const token = ctx.link.split('/').pop()!;
	const [invitation] = tripSharing.listTripInvitations(owner.id, trip.id);
	const registerUser = users.registerUser;
	vi.spyOn(users, 'registerUser').mockImplementationOnce(async (...args) => {
		const user = await registerUser(...args);
		tripSharing.revokeTripInvitation(owner.id, trip.id, invitation.id);
		return user;
	});

	const form = new URLSearchParams({ displayName: 'Invitee', password: 'correcthorse', confirmPassword: 'correcthorse' });
	const cookies = { set: vi.fn() };
	await expect(actions.default({
		params: { token }, locals: { user: null }, request: new Request('https://roamarr.test', { method: 'POST', body: form }),
		cookies, getClientAddress: () => '203.0.113.5'
	} as any)).resolves.toMatchObject({ status: 400, data: { error: 'Invitation not found or expired' } });
	expect(getUserByEmail(email)).toBeNull();
	expect(cookies.set).not.toHaveBeenCalled();
});
