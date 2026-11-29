import { test, expect, vi, beforeEach, afterAll } from 'vitest';
import { DateTime } from 'luxon';
import { eq, type KitDatabase } from '@visorcraft/mongreldb-kit';
import { checkRateLimit, resetRateLimit, DEFAULT_MAX_ATTEMPTS } from '$lib/server/rateLimit';

const ctx = vi.hoisted(() => ({
	kit: null as unknown as KitDatabase,
	close: null as unknown as () => void
}));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

import { DEMO_USER_EMAIL, seedDemoData } from './seed';
import { SeedDateBuilder } from './seedDates';
import { load, actions } from '../../routes/seed/+page.server';
import {
	users,
	trips,
	segments,
	cards,
	insurancePolicies,
	loyaltyPrograms,
	tripComments,
	tripShares,
	auditLogs
} from './db/mongrelSchema';
import * as usersRepo from './repositories/usersRepo';
import * as tripsRepo from './repositories/tripsRepo';
import * as segmentsRepo from './repositories/segmentsRepo';
import * as profileRepo from './repositories/profileRepo';

const ANCHOR = new Date('2031-04-15T15:04:00Z');

function kitDb(): KitDatabase {
	return ctx.kit;
}

afterAll(() => {
	ctx.close?.();
});

beforeEach(() => {
	resetRateLimit();
	const kit = kitDb();
	kit.deleteFrom(tripComments).executeSync();
	kit.deleteFrom(tripShares).executeSync();
	kit.deleteFrom(auditLogs).executeSync();
	kit.deleteFrom(loyaltyPrograms).executeSync();
	kit.deleteFrom(insurancePolicies).executeSync();
	kit.deleteFrom(cards).executeSync();
	kit.deleteFrom(segments).executeSync();
	kit.deleteFrom(trips).executeSync();
	kit.deleteFrom(users).executeSync();
});

function createAccount(email: string, role: 'admin' | 'user' = 'user') {
	return usersRepo.createUser({
		email,
		password_hash: 'x',
		display_name: email,
		calendar_token: null,
		calendar_token_expires_at: null,
		role
	});
}

function idOf(row: { id: bigint }): number {
	return Number(row.id);
}

function tagList(tags: unknown): unknown {
	if (typeof tags === 'string') return JSON.parse(tags);
	return tags;
}

function plantRealTrip(ownerId: number, name: string, sharedWithUserId: number, tags?: string) {
	const trip = tripsRepo.createTrip(ownerId, {
		name,
		startDate: '2030-05-01',
		endDate: '2030-05-08',
		tags: tags ?? JSON.stringify(['work'])
	});
	const segment = segmentsRepo.createSegment({
		trip_id: BigInt(trip.id),
		type: 'flight',
		title: `${name} flight`,
		start_at: '2030-05-01T09:00:00Z',
		start_tz: 'UTC',
		location: 'HOME'
	});
	const comment = tripsRepo.createComment(ownerId, trip.id, `${name} note`);
	const share = tripsRepo.createShare({
		tripId: trip.id,
		sharedWithUserId,
		permission: 'edit'
	});
	return { trip, segment, comment, share };
}

function plantRealWallet(userId: number, suffix: string) {
	const card = profileRepo.createCard(userId, {
		nickname: `Real Card ${suffix}`,
		network: 'mc',
		last4: '1111',
		notes: `personal ${suffix}`
	});
	const policy = profileRepo.createInsurancePolicy(userId, {
		provider: `Real Insurer ${suffix}`,
		policyNumber: `REAL-${suffix}`,
		startDate: '2030-01-01',
		endDate: '2030-12-31'
	});
	const loyalty = profileRepo.createLoyaltyProgram(userId, {
		programName: `Real Air ${suffix}`,
		membershipNumber: `RA-${suffix}`,
		balance: 10
	});
	return { card, policy, loyalty };
}

function ownedTripNames(userId: number): string[] {
	return tripsRepo.listTripsForUser(userId).map((trip) => trip.name);
}

test('seedDemoData creates evergreen demo records from the anchor date', () => {
	const kit = kitDb();
	const admin = createAccount('admin@x.c', 'admin');
	const adminId = idOf(admin);
	const dates = new SeedDateBuilder(ANCHOR);
	const tokyo = dates.futureTrips()[0]!;
	const tokyoDay2 = DateTime.fromISO(tokyo.startDate, { zone: 'utc' }).plus({ days: 1 }).toISODate();
	const paris = dates.paymentDueSoon();

	const seeded = seedDemoData(adminId, ANCHOR);

	expect(seeded.demoUser.email).toBe(DEMO_USER_EMAIL);
	expect(seeded.demoUser.display_name).toBe('Demo Traveler');
	expect(kit.selectFrom(users).where(eq(users.email, DEMO_USER_EMAIL)).executeSync()).toHaveLength(1);

	expect(seeded.trips[0].name).toBe('Demo Trip to Tokyo');
	expect(seeded.trips[0].ownerId).toBe(adminId);
	expect(seeded.trips[0].startDate).toBe(tokyo.startDate);
	expect(seeded.trips[0].endDate).toBe(tokyo.endDate);
	expect(seeded.trips[0].startDate).toBe('2032-03-15');
	expect(seeded.trips[0].endDate).toBe('2032-03-22');
	expect(seeded.trips[0].startDate).not.toBe('2026-09-15');
	expect(String(dates.now.year + 1)).toBe('2032');
	expect(tagList(seeded.trips[0].tags)).toEqual(['demo', 'asia']);

	const segs = segmentsRepo.listSegmentsForTrip(seeded.trips[0].id);
	expect(segs).toHaveLength(3);
	const flight = segs.find((segment) => segment.title === 'JL outbound');
	const hotel = segs.find((segment) => segment.title === 'Shinjuku Hotel');
	const food = segs.find((segment) => segment.title === 'Tsukiji lunch');
	expect(flight).toMatchObject({
		type: 'flight',
		startAt: `${tokyo.startDate}T08:00:00Z`,
		endAt: `${tokyo.startDate}T16:00:00Z`,
		startTz: 'UTC',
		location: 'NRT'
	});
	expect(hotel).toMatchObject({
		type: 'hotel',
		startAt: `${tokyo.startDate}T17:00:00Z`,
		endAt: `${tokyo.endDate}T10:00:00Z`,
		startTz: 'Asia/Tokyo',
		location: 'Shinjuku, Tokyo'
	});
	expect(food).toMatchObject({
		type: 'food',
		startAt: `${tokyoDay2}T12:00:00Z`,
		startTz: 'Asia/Tokyo',
		location: 'Tsukiji'
	});
	expect(flight?.startAt).not.toContain('2026-09-15');

	expect(seeded.trips[1].name).toBe('Shared demo trip');
	expect(seeded.trips[1].ownerId).toBe(Number(seeded.demoUser.id));
	expect(seeded.trips[1].startDate).toBe(paris.startDate);
	expect(seeded.trips[1].endDate).toBe(paris.endDate);
	expect(seeded.trips[1].startDate).toBe('2031-06-15');
	expect(seeded.trips[1].endDate).toBe('2031-06-20');
	expect(seeded.trips[1].startDate).not.toBe('2026-10-01');
	expect(tagList(seeded.trips[1].tags)).toEqual(['demo', 'europe']);
	expect(tripsRepo.listSharesForTrip(seeded.trips[1].id)).toEqual([
		expect.objectContaining({ sharedWithUserId: adminId, permission: 'read' })
	]);

	expect(profileRepo.listCards(adminId)).toEqual([
		expect.objectContaining({
			nickname: 'Travel Card',
			network: 'visa',
			last4: '4242',
			notes: 'Demo card'
		})
	]);
	expect(profileRepo.listInsurancePolicies(adminId)).toEqual([
		expect.objectContaining({
			provider: 'Demo Insurer',
			policyNumber: 'DEMO-123',
			startDate: `${dates.now.year}-01-01`,
			endDate: `${dates.now.year + 1}-12-31`
		})
	]);
	expect(profileRepo.listInsurancePolicies(adminId)[0]?.startDate).toBe('2031-01-01');
	expect(profileRepo.listInsurancePolicies(adminId)[0]?.endDate).toBe('2032-12-31');
	expect(profileRepo.listLoyaltyPrograms(adminId)).toEqual([
		expect.objectContaining({ programName: 'Demo Air', membershipNumber: 'DA12345', balance: 5000 })
	]);
});

test('seedDemoData preserves the admin real trips, segments, comments, shares, and wallet', () => {
	const admin = createAccount('admin.real@x.c', 'admin');
	const adminId = idOf(admin);
	const friend = createAccount('friend@x.c');
	const real = plantRealTrip(adminId, 'Real Tokyo', idOf(friend));
	const demolition = plantRealTrip(adminId, 'Office move', idOf(friend), JSON.stringify(['demolition']));
	const nearMissCard = profileRepo.createCard(adminId, {
		nickname: 'Travel Card',
		network: 'visa',
		last4: '4242',
		notes: 'personal card'
	});
	const nearMissPolicy = profileRepo.createInsurancePolicy(adminId, {
		provider: 'Demo Insurer',
		policyNumber: 'REAL-POLICY'
	});
	const nearMissLoyalty = profileRepo.createLoyaltyProgram(adminId, {
		programName: 'Demo Air',
		membershipNumber: 'REAL-LOYALTY',
		balance: 3
	});
	const wallet = plantRealWallet(adminId, 'admin');
	const oldDemo = tripsRepo.createTrip(adminId, {
		name: 'Old demo',
		tags: JSON.stringify(['Demo', 'asia'])
	});
	segmentsRepo.createSegment({
		trip_id: BigInt(oldDemo.id),
		type: 'food',
		title: 'Old demo meal',
		start_at: '2030-01-02T12:00:00Z'
	});
	tripsRepo.createComment(adminId, oldDemo.id, 'old demo comment');
	tripsRepo.createShare({ tripId: oldDemo.id, sharedWithUserId: idOf(friend), permission: 'read' });

	seedDemoData(adminId, ANCHOR);

	expect(tripsRepo.getTripById(oldDemo.id)).toBeNull();
	expect(segmentsRepo.listSegmentsForTrip(oldDemo.id)).toHaveLength(0);
	expect(tripsRepo.listCommentsForTrip(oldDemo.id)).toHaveLength(0);
	expect(tripsRepo.listSharesForTrip(oldDemo.id)).toHaveLength(0);

	for (const kept of [real, demolition]) {
		expect(tripsRepo.getTripById(kept.trip.id)?.name).toBe(kept.trip.name);
		expect(segmentsRepo.listSegmentsForTrip(kept.trip.id).map((segment) => segment.id)).toEqual([
			kept.segment.id
		]);
		expect(tripsRepo.listCommentsForTrip(kept.trip.id).map((comment) => comment.body)).toEqual([
			`${kept.trip.name} note`
		]);
		expect(tripsRepo.listSharesForTrip(kept.trip.id)).toEqual([
			expect.objectContaining({ id: kept.share.id, sharedWithUserId: idOf(friend), permission: 'edit' })
		]);
	}
	expect(tagList(tripsRepo.getTripById(demolition.trip.id)?.tags)).toEqual(['demolition']);

	const cards = profileRepo.listCards(adminId);
	expect(cards.map((card) => card.id).sort((a, b) => a - b)).toEqual(
		[wallet.card.id, nearMissCard.id, cards.find((card) => card.notes === 'Demo card')!.id].sort((a, b) => a - b)
	);
	expect(profileRepo.listInsurancePolicies(adminId).map((policy) => policy.id)).toEqual(
		expect.arrayContaining([wallet.policy.id, nearMissPolicy.id])
	);
	expect(profileRepo.listLoyaltyPrograms(adminId).map((program) => program.id)).toEqual(
		expect.arrayContaining([wallet.loyalty.id, nearMissLoyalty.id])
	);
	expect(profileRepo.listCards(adminId).filter((card) => card.notes === 'Demo card')).toHaveLength(1);
	expect(ownedTripNames(adminId)).toEqual(expect.arrayContaining(['Real Tokyo', 'Office move', 'Demo Trip to Tokyo']));
	expect(ownedTripNames(adminId)).not.toContain('Old demo');
});

test('seedDemoData preserves other real users and admins and their records', () => {
	const kit = kitDb();
	const admin = createAccount('seeding.admin@x.c', 'admin');
	const adminId = idOf(admin);
	const standard = createAccount('other@x.c', 'user');
	const otherAdmin = createAccount('other.admin@x.c', 'admin');
	const standardId = idOf(standard);
	const otherAdminId = idOf(otherAdmin);

	const standardTrip = plantRealTrip(standardId, 'Other real trip', adminId, JSON.stringify(['demo', 'personal']));
	const adminTrip = plantRealTrip(otherAdminId, 'Other admin trip', standardId);
	const standardWallet = plantRealWallet(standardId, 'user');
	const adminWallet = plantRealWallet(otherAdminId, 'other-admin');

	const priorDemo = createAccount(DEMO_USER_EMAIL);
	const priorDemoId = idOf(priorDemo);
	const priorDemoTrip = tripsRepo.createTrip(priorDemoId, { name: 'Stale sample trip', tags: '[]' });
	segmentsRepo.createSegment({
		trip_id: BigInt(priorDemoTrip.id),
		type: 'hotel',
		title: 'Stale hotel',
		start_at: '2030-02-01T00:00:00Z'
	});
	profileRepo.createCard(priorDemoId, { nickname: 'Sample card', network: 'visa', last4: '9999' });

	seedDemoData(adminId, ANCHOR);

	expect(kit.selectFrom(users).where(eq(users.id, BigInt(standardId))).executeSync()[0]?.email).toBe('other@x.c');
	expect(kit.selectFrom(users).where(eq(users.id, BigInt(otherAdminId))).executeSync()[0]).toMatchObject({
		email: 'other.admin@x.c',
		role: 'admin'
	});
	expect(kit.selectFrom(users).where(eq(users.id, BigInt(priorDemoId))).executeSync()[0]).toBeUndefined();
	expect(tripsRepo.getTripById(priorDemoTrip.id)).toBeNull();

	expect(tripsRepo.getTripById(standardTrip.trip.id)?.name).toBe('Other real trip');
	expect(tagList(tripsRepo.getTripById(standardTrip.trip.id)?.tags)).toEqual(['demo', 'personal']);
	expect(segmentsRepo.listSegmentsForTrip(standardTrip.trip.id)).toHaveLength(1);
	expect(tripsRepo.listCommentsForTrip(standardTrip.trip.id)[0]?.body).toBe('Other real trip note');
	expect(tripsRepo.listSharesForTrip(standardTrip.trip.id)[0]?.sharedWithUserId).toBe(adminId);

	expect(tripsRepo.getTripById(adminTrip.trip.id)?.name).toBe('Other admin trip');
	expect(segmentsRepo.listSegmentsForTrip(adminTrip.trip.id)).toHaveLength(1);
	expect(tripsRepo.listCommentsForTrip(adminTrip.trip.id)[0]?.body).toBe('Other admin trip note');
	expect(tripsRepo.listSharesForTrip(adminTrip.trip.id)[0]?.sharedWithUserId).toBe(standardId);

	expect(profileRepo.listCards(standardId).map((card) => card.id)).toEqual([standardWallet.card.id]);
	expect(profileRepo.listInsurancePolicies(standardId).map((policy) => policy.id)).toEqual([
		standardWallet.policy.id
	]);
	expect(profileRepo.listLoyaltyPrograms(standardId).map((program) => program.id)).toEqual([
		standardWallet.loyalty.id
	]);
	expect(profileRepo.listCards(otherAdminId).map((card) => card.id)).toEqual([adminWallet.card.id]);
	expect(profileRepo.listInsurancePolicies(otherAdminId).map((policy) => policy.id)).toEqual([
		adminWallet.policy.id
	]);
	expect(profileRepo.listLoyaltyPrograms(otherAdminId).map((program) => program.id)).toEqual([
		adminWallet.loyalty.id
	]);

	const demo = usersRepo.getUserByEmail(DEMO_USER_EMAIL);
	expect(demo).toBeTruthy();
	expect(Number(demo!.id)).not.toBe(priorDemoId);
});

test('seedDemoData is idempotent and does not duplicate demo records', () => {
	const admin = createAccount('repeat.admin@x.c', 'admin');
	const adminId = idOf(admin);
	const friend = createAccount('repeat.friend@x.c');
	const real = plantRealTrip(adminId, 'Kept trip', idOf(friend));
	const realWallet = plantRealWallet(adminId, 'kept');

	const priorDemo = createAccount(DEMO_USER_EMAIL);
	const priorTrip = tripsRepo.createTrip(adminId, {
		name: 'Demo Trip to Tokyo',
		tags: JSON.stringify(['demo'])
	});
	segmentsRepo.createSegment({
		trip_id: BigInt(priorTrip.id),
		type: 'flight',
		title: 'stale segment',
		start_at: '2030-01-01T00:00:00Z'
	});
	tripsRepo.createComment(adminId, priorTrip.id, 'stale comment');
	tripsRepo.createShare({ tripId: priorTrip.id, sharedWithUserId: idOf(friend), permission: 'read' });
	const priorCard = profileRepo.createCard(adminId, {
		nickname: 'Travel Card',
		network: 'visa',
		last4: '4242',
		notes: 'Demo card'
	});
	const priorPolicy = profileRepo.createInsurancePolicy(adminId, {
		provider: 'Demo Insurer',
		policyNumber: 'DEMO-123'
	});
	const priorLoyalty = profileRepo.createLoyaltyProgram(adminId, {
		programName: 'Demo Air',
		membershipNumber: 'DA12345',
		balance: 1
	});

	const first = seedDemoData(adminId, ANCHOR);
	segmentsRepo.createSegment({
		trip_id: BigInt(first.trips[0].id),
		type: 'food',
		title: 'extra snack',
		start_at: '2032-03-16T18:00:00Z'
	});
	tripsRepo.createComment(adminId, first.trips[0].id, 'extra comment');
	tripsRepo.createShare({
		tripId: first.trips[0].id,
		sharedWithUserId: idOf(friend),
		permission: 'read'
	});

	const second = seedDemoData(adminId, ANCHOR);

	expect(Number(second.demoUser.id)).not.toBe(idOf(priorDemo));
	expect(Number(second.demoUser.id)).not.toBe(Number(first.demoUser.id));
	expect(kitDb().selectFrom(users).where(eq(users.email, DEMO_USER_EMAIL)).executeSync()).toHaveLength(1);

	const tokyoTrips = tripsRepo.listTripsForUser(adminId).filter((trip) => trip.name === 'Demo Trip to Tokyo');
	const sharedTrips = tripsRepo
		.listTripsForUser(Number(second.demoUser.id))
		.filter((trip) => trip.name === 'Shared demo trip');
	expect(tokyoTrips).toHaveLength(1);
	expect(sharedTrips).toHaveLength(1);
	expect(tokyoTrips[0]?.id).not.toBe(priorTrip.id);
	expect(tokyoTrips[0]?.id).not.toBe(first.trips[0].id);
	expect(segmentsRepo.listSegmentsForTrip(tokyoTrips[0]!.id).map((segment) => segment.title).sort()).toEqual([
		'JL outbound',
		'Shinjuku Hotel',
		'Tsukiji lunch'
	]);
	expect(tripsRepo.listCommentsForTrip(tokyoTrips[0]!.id)).toHaveLength(0);
	expect(tripsRepo.listSharesForTrip(tokyoTrips[0]!.id)).toHaveLength(0);
	expect(tripsRepo.listSharesForTrip(sharedTrips[0]!.id)).toHaveLength(1);
	expect(tripsRepo.getTripById(priorTrip.id)).toBeNull();
	expect(tripsRepo.getTripById(first.trips[0].id)).toBeNull();
	expect(tripsRepo.getTripById(first.trips[1].id)).toBeNull();

	const demoCards = profileRepo
		.listCards(adminId)
		.filter((card) => card.nickname === 'Travel Card' && card.last4 === '4242' && card.notes === 'Demo card');
	const demoPolicies = profileRepo
		.listInsurancePolicies(adminId)
		.filter((policy) => policy.provider === 'Demo Insurer' && policy.policyNumber === 'DEMO-123');
	const demoLoyalty = profileRepo
		.listLoyaltyPrograms(adminId)
		.filter((program) => program.programName === 'Demo Air' && program.membershipNumber === 'DA12345');
	expect(demoCards).toHaveLength(1);
	expect(demoPolicies).toHaveLength(1);
	expect(demoLoyalty).toHaveLength(1);
	expect(demoCards[0]?.id).not.toBe(priorCard.id);
	expect(demoPolicies[0]?.id).not.toBe(priorPolicy.id);
	expect(demoLoyalty[0]?.id).not.toBe(priorLoyalty.id);

	expect(tripsRepo.getTripById(real.trip.id)?.name).toBe('Kept trip');
	expect(segmentsRepo.listSegmentsForTrip(real.trip.id)).toHaveLength(1);
	expect(tripsRepo.listCommentsForTrip(real.trip.id)).toHaveLength(1);
	expect(tripsRepo.listSharesForTrip(real.trip.id)).toHaveLength(1);
	expect(profileRepo.getCardById(realWallet.card.id, adminId)?.nickname).toBe('Real Card kept');
});

function formEvent(
	user: { id: number; role: 'admin' | 'user' } | null,
	fields: Record<string, string> = {},
	ip = '203.0.113.10'
) {
	const form = new FormData();
	for (const [key, value] of Object.entries(fields)) form.set(key, value);
	const set = vi.fn();
	return {
		event: {
			locals: { user },
			request: { formData: async () => form },
			cookies: { set, get: vi.fn(), delete: vi.fn(), getAll: () => [] },
			getClientAddress: () => ip
		} as any,
		set
	};
}

test('seed load allows admins and rejects other callers', () => {
	const admin = createAccount('route.admin@x.c', 'admin');
	expect(load({ locals: { user: { id: idOf(admin), role: 'admin' } } } as any)).toEqual({});

	expect(() => load({ locals: { user: { id: idOf(admin), role: 'user' } } } as any)).toThrow(
		expect.objectContaining({ status: 403 })
	);

	try {
		load({ locals: {} } as any);
		expect.fail('unauthenticated load should redirect');
	} catch (error) {
		expect(error).toMatchObject({ status: 302, location: '/login' });
	}
});

test('seed action rejects non-admins', async () => {
	const user = createAccount('route.user@x.c', 'user');
	const { event } = formEvent({ id: idOf(user), role: 'user' }, { confirmSeed: 'seed' });
	await expect(actions.default(event)).rejects.toMatchObject({ status: 403 });
	expect(usersRepo.getUserByEmail(DEMO_USER_EMAIL)).toBeNull();
});

test('seed action requires an explicit confirmSeed value', async () => {
	const admin = createAccount('confirm.admin@x.c', 'admin');
	const adminUser = { id: idOf(admin), role: 'admin' as const };

	const missing = formEvent(adminUser, {}, '203.0.113.20');
	const missingResult = (await actions.default(missing.event)) as {
		status: number;
		data: { error: string };
	};
	expect(missingResult.status).toBe(400);
	expect(missingResult.data.error).toBe('Confirm demo data seeding before continuing.');

	const wrong = formEvent(adminUser, { confirmSeed: 'yes' }, '203.0.113.21');
	const wrongResult = (await actions.default(wrong.event)) as { status: number; data: { error: string } };
	expect(wrongResult.status).toBe(400);
	expect(wrongResult.data.error).toBe('Confirm demo data seeding before continuing.');
	expect(usersRepo.getUserByEmail(DEMO_USER_EMAIL)).toBeNull();
	expect(kitDb().selectFrom(trips).executeSync()).toHaveLength(0);
	expect(kitDb().selectFrom(auditLogs).executeSync()).toHaveLength(0);
});

test('seed action seeds demo data, sets a flash, and redirects', async () => {
	const admin = createAccount('go.admin@x.c', 'admin');
	const { event, set } = formEvent({ id: idOf(admin), role: 'admin' }, { confirmSeed: 'seed' }, '203.0.113.30');

	await expect(actions.default(event)).rejects.toMatchObject({ status: 303, location: '/trips' });

	expect(set).toHaveBeenCalledWith('flash', 'Demo data seeded.', expect.objectContaining({ path: '/' }));
	expect(usersRepo.getUserByEmail(DEMO_USER_EMAIL)?.display_name).toBe('Demo Traveler');
	expect(ownedTripNames(idOf(admin))).toContain('Demo Trip to Tokyo');
	const log = kitDb()
		.selectFrom(auditLogs)
		.where(eq(auditLogs.user_id, BigInt(idOf(admin))))
		.executeSync()[0];
	expect(log?.action).toBe('demo_seed');
	expect(log?.entity_type).toBe('settings');
});

test('seed action rate limits each IP', async () => {
	const admin = createAccount('limit.admin@x.c', 'admin');
	const ip = '203.0.113.40';
	for (let i = 0; i < DEFAULT_MAX_ATTEMPTS; i++) checkRateLimit(ip, 'admin:seed');

	const { event } = formEvent({ id: idOf(admin), role: 'admin' }, { confirmSeed: 'seed' }, ip);
	const result = (await actions.default(event)) as {
		status: number;
		data: { error: string; retryAfter?: number };
	};

	expect(result.status).toBe(429);
	expect(result.data.error).toBe('Too many attempts. Try again later.');
	expect(result.data.retryAfter).toBeGreaterThan(0);
	expect(usersRepo.getUserByEmail(DEMO_USER_EMAIL)).toBeNull();
	expect(kitDb().selectFrom(trips).executeSync()).toHaveLength(0);
});
