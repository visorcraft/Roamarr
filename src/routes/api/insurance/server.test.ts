import { test, expect, vi, beforeEach } from 'vitest';

const ctx = vi.hoisted(() => ({
	kit: null as unknown as import('@visorcraft/mongreldb-kit').KitDatabase
}));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

beforeEach(() => {
	ctx.kit.deleteFrom(insurancePolicies).executeSync();
	ctx.kit.deleteFrom(trips).executeSync();
	ctx.kit.deleteFrom(users).executeSync();
	resetRateLimit();
});

import { GET } from './+server';
import { insurancePolicies, trips, users } from '$lib/server/db/mongrelSchema';
import { makeUser, makeTrip, makeInsurancePolicy } from '../../../../tests/helpers';
import { resetRateLimit } from '$lib/server/rateLimit';

function makeEvent(url: string, user: unknown) {
	return {
		url: new URL(url, 'http://localhost'),
		locals: { user },
		getClientAddress: () => '127.0.0.1'
	} as any;
}

test('returns paginated policies', async () => {
	const user = makeUser(ctx.kit);
	const trip = makeTrip(ctx.kit, user.id, { name: 'Summer' });
	const policy = makeInsurancePolicy(ctx.kit, user.id, {
		provider: 'Allianz',
		policyNumber: 'PN-1',
		coverageAmount: 50000,
		currency: 'USD',
		startDate: '2025-06-01',
		endDate: '2025-06-30',
		tripId: trip.id
	});

	const res = await GET(makeEvent('/api/insurance', user));
	expect(res.status).toBe(200);

	const body = await res.json();
	expect(body.total).toBe(1);
	expect(body.rows).toHaveLength(1);
	expect(body.rows[0]).toMatchObject({
		id: policy.id,
		provider: 'Allianz',
		policyNumber: 'PN-1',
		coverageAmount: 50000,
		currency: 'USD',
		startDate: '2025-06-01',
		endDate: '2025-06-30',
		tripId: trip.id,
		tripName: 'Summer'
	});
});

test('does not expose other users policies', async () => {
	const userA = makeUser(ctx.kit);
	const userB = makeUser(ctx.kit);
	makeInsurancePolicy(ctx.kit, userA.id, { provider: 'Allianz' });

	const res = await GET(makeEvent('/api/insurance', userB));
	expect(res.status).toBe(200);

	const body = await res.json();
	expect(body.total).toBe(0);
	expect(body.rows).toEqual([]);
});

test('rejects unauthenticated requests', async () => {
	await expect(GET(makeEvent('/api/insurance', null))).rejects.toMatchObject({ status: 401 });
});

test('filters by coverage-period overlap', async () => {
	const user = makeUser(ctx.kit);
	makeInsurancePolicy(ctx.kit, user.id, {
		provider: 'Annual',
		startDate: '2026-01-01',
		endDate: '2026-12-31'
	});
	makeInsurancePolicy(ctx.kit, user.id, {
		provider: 'Open',
		startDate: '2026-06-01',
		endDate: null
	});
	makeInsurancePolicy(ctx.kit, user.id, { provider: 'Undated', startDate: null, endDate: null });
	makeInsurancePolicy(ctx.kit, user.id, {
		provider: 'Ended',
		startDate: '2026-01-01',
		endDate: '2026-05-01'
	});
	makeInsurancePolicy(ctx.kit, user.id, {
		provider: 'Future',
		startDate: '2026-07-01',
		endDate: '2026-07-31'
	});

	const june = await GET(makeEvent('/api/insurance?from=2026-06-01&to=2026-06-30', user));
	const juneBody = await june.json();
	expect(juneBody.rows.map((r: { provider: string }) => r.provider).sort()).toEqual(['Annual', 'Open']);
	expect(juneBody.total).toBe(2);

	const fromMid = await GET(makeEvent('/api/insurance?from=2026-06-15', user));
	const fromMidProviders = (await fromMid.json()).rows.map((r: { provider: string }) => r.provider);
	expect(fromMidProviders).toContain('Open');
	expect(fromMidProviders).toContain('Annual');
	expect(fromMidProviders).not.toContain('Undated');
	expect(fromMidProviders).not.toContain('Ended');

	const toMay = await GET(makeEvent('/api/insurance?to=2026-05-31', user));
	const toMayProviders = (await toMay.json()).rows.map((r: { provider: string }) => r.provider);
	expect(toMayProviders).not.toContain('Open');
	expect(toMayProviders).not.toContain('Undated');
	expect(toMayProviders).not.toContain('Future');
	expect(toMayProviders).toContain('Ended');
	expect(toMayProviders).toContain('Annual');
});

test('rate limits repeated requests', async () => {
	const user = makeUser(ctx.kit);
	makeInsurancePolicy(ctx.kit, user.id, { provider: 'Allianz' });
	for (let i = 0; i < 10; i++) {
		const res = await GET(makeEvent('/api/insurance', user));
		expect(res.status).toBe(200);
	}
	await expect(GET(makeEvent('/api/insurance', user))).rejects.toMatchObject({ status: 429 });
});
