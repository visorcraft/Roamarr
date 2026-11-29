import { test, expect, vi, beforeEach } from 'vitest';
import type { KitDatabase } from '@visorcraft/mongreldb-kit';

const ctx = vi.hoisted(() => ({ kit: null as unknown as KitDatabase }));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

beforeEach(() => {
	ctx.kit.deleteFrom(insurancePolicies).executeSync();
	ctx.kit.deleteFrom(auditLogs).executeSync();
	ctx.kit.deleteFrom(trips).executeSync();
	ctx.kit.deleteFrom(users).executeSync();
	resetRateLimit();
});

import { DELETE, GET, PATCH } from './+server';
import { POST } from '../+server';
import { insurancePolicies, auditLogs, trips, users } from '$lib/server/db/mongrelSchema';
import { kit } from '$lib/server/db';
import { makeInsurancePolicy, makeTrip, makeUser } from '../../../../../tests/helpers';
import { resetRateLimit } from '$lib/server/rateLimit';

function makeEvent(params: Record<string, string>, user: unknown) {
	return {
		params,
		locals: { user },
		getClientAddress: () => '127.0.0.1'
	} as any;
}

test('delete removes an owned policy, logs audit, and returns 204', async () => {
	const user = makeUser(ctx.kit, { email: 'owner@x.c' });
	const policy = makeInsurancePolicy(ctx.kit, user.id, { provider: 'Allianz' });

	const res = await DELETE(makeEvent({ id: String(policy.id) }, user));
	expect(res.status).toBe(204);

	expect(kit.selectFrom(insurancePolicies).executeSync()).toHaveLength(0);

	const logs = kit.selectFrom(auditLogs).executeSync();
	expect(logs).toHaveLength(1);
	expect(logs[0].action).toBe('insurance_policy_delete');
	expect(logs[0].entity_type).toBe('insurance_policy');
	expect(Number(logs[0].entity_id)).toBe(policy.id);
});

test('delete returns 404 for another users policy', async () => {
	const owner = makeUser(ctx.kit, { email: 'owner@x.c' });
	const other = makeUser(ctx.kit, { email: 'other@x.c' });
	const policy = makeInsurancePolicy(ctx.kit, owner.id, { provider: 'Allianz' });

	await expect(DELETE(makeEvent({ id: String(policy.id) }, other))).rejects.toMatchObject({ status: 404 });

	expect(kit.selectFrom(insurancePolicies).executeSync()).toHaveLength(1);
});

test('delete rejects unauthenticated requests', async () => {
	await expect(DELETE(makeEvent({ id: '1' }, null))).rejects.toMatchObject({ status: 401 });
});

test('delete rate limits repeated requests', async () => {
	const user = makeUser(ctx.kit, { email: 'rate@x.c' });
	for (let i = 0; i < 10; i++) {
		const policy = makeInsurancePolicy(ctx.kit, user.id, { provider: `Ins ${i}` });
		const res = await DELETE(makeEvent({ id: String(policy.id) }, user));
		expect(res.status).toBe(204);
	}

	const last = makeInsurancePolicy(ctx.kit, user.id, { provider: 'Last' });
	await expect(DELETE(makeEvent({ id: String(last.id) }, user))).rejects.toMatchObject({ status: 429 });
});

function jsonRequest(method: string, body: string) {
	return new Request('http://localhost', {
		method,
		headers: { 'content-type': 'application/json' },
		body
	});
}

function postEvent(user: unknown, body: string) {
	return {
		locals: { user },
		request: jsonRequest('POST', body),
		getClientAddress: () => '127.0.0.1'
	} as any;
}

function patchEvent(id: number, user: unknown, body: string) {
	return {
		params: { id: String(id) },
		locals: { user },
		request: jsonRequest('PATCH', body),
		getClientAddress: () => '127.0.0.1'
	} as any;
}

test('partial patch preserves omitted fields and explicit null clears them', async () => {
	const user = makeUser(ctx.kit, { email: 'owner@x.c' });
	const trip = makeTrip(ctx.kit, user.id, { name: 'Summer' });
	const created = await POST(postEvent(user, JSON.stringify({
		provider: 'Allianz',
		policyNumber: 'PN-9',
		coverageSummary: 'Medical',
		coverageAmount: 250000,
		currency: 'EUR',
		startDate: '2026-01-01',
		endDate: '2026-12-31',
		tripId: trip.id,
		notes: 'Keep'
	})));
	expect(created.status).toBe(201);
	const id = (await created.json()).policy.id as number;

	const providerOnly = await PATCH(patchEvent(id, user, JSON.stringify({ provider: 'Axa' })));
	expect(providerOnly.status).toBe(200);
	expect((await providerOnly.json()).policy).toMatchObject({
		provider: 'Axa',
		policyNumber: 'PN-9',
		coverageSummary: 'Medical',
		coverageAmount: 250000,
		currency: 'EUR',
		startDate: '2026-01-01',
		endDate: '2026-12-31',
		tripId: trip.id,
		notes: 'Keep'
	});

	const cleared = await PATCH(patchEvent(id, user, JSON.stringify({
		coverageAmount: null,
		tripId: null,
		policyNumber: null,
		coverageSummary: null,
		startDate: null,
		endDate: null,
		notes: null
	})));
	expect(cleared.status).toBe(200);
	expect((await cleared.json()).policy).toMatchObject({
		provider: 'Axa',
		currency: 'EUR',
		coverageAmount: null,
		tripId: null,
		policyNumber: null,
		coverageSummary: null,
		startDate: null,
		endDate: null,
		notes: null
	});
});

test('explicit null on provider or currency returns 400', async () => {
	const user = makeUser(ctx.kit, { email: 'owner@x.c' });
	const policy = makeInsurancePolicy(ctx.kit, user.id, { provider: 'Allianz', currency: 'EUR', coverageAmount: 100 });
	const missingProvider = await PATCH(patchEvent(policy.id, user, JSON.stringify({ provider: null })));
	expect(missingProvider.status).toBe(400);
	const missingCurrency = await PATCH(patchEvent(policy.id, user, JSON.stringify({ currency: null })));
	expect(missingCurrency.status).toBe(400);
	const got = await GET(makeEvent({ id: String(policy.id) }, user));
	expect((await got.json()).policy).toMatchObject({ provider: 'Allianz', currency: 'EUR', coverageAmount: 100 });
});

test('boolean coverage amount is rejected', async () => {
	const user = makeUser(ctx.kit, { email: 'owner@x.c' });
	const created = await POST(postEvent(user, JSON.stringify({ provider: 'Allianz', coverageAmount: true })));
	expect(created.status).toBe(400);
	const policy = makeInsurancePolicy(ctx.kit, user.id, { provider: 'Allianz', coverageAmount: 100 });
	const patched = await PATCH(patchEvent(policy.id, user, JSON.stringify({ coverageAmount: true })));
	expect(patched.status).toBe(400);
	const got = await GET(makeEvent({ id: String(policy.id) }, user));
	expect((await got.json()).policy.coverageAmount).toBe(100);
});

test('malformed and non-object JSON returns 400 on create and update', async () => {
	const user = makeUser(ctx.kit, { email: 'owner@x.c' });
	const policy = makeInsurancePolicy(ctx.kit, user.id, { provider: 'Allianz' });
	for (const body of ['{', 'null', '[]', '1']) {
		await expect(POST(postEvent(user, body))).rejects.toMatchObject({
			status: 400,
			body: { message: 'Invalid JSON' }
		});
		await expect(PATCH(patchEvent(policy.id, user, body))).rejects.toMatchObject({
			status: 400,
			body: { message: 'Invalid JSON' }
		});
	}
});

test('rate limits create and update independently of delete', async () => {
	const user = makeUser(ctx.kit, { email: 'rate@x.c' });
	const ids: number[] = [];
	for (let i = 0; i < 10; i++) {
		const res = await POST(postEvent(user, JSON.stringify({ provider: `Ins ${i}` })));
		expect(res.status).toBe(201);
		ids.push((await res.json()).policy.id);
	}
	await expect(POST(postEvent(user, JSON.stringify({ provider: 'Overflow' })))).rejects.toMatchObject({ status: 429 });

	const patched = await PATCH(patchEvent(ids[0], user, JSON.stringify({ notes: 'Still open' })));
	expect(patched.status).toBe(200);
	const removed = await DELETE(makeEvent({ id: String(ids[0]) }, user));
	expect(removed.status).toBe(204);
});

test('rate limits update independently of create and delete', async () => {
	const user = makeUser(ctx.kit, { email: 'rate-patch@x.c' });
	const policy = makeInsurancePolicy(ctx.kit, user.id, { provider: 'Allianz' });
	for (let i = 0; i < 10; i++) {
		const res = await PATCH(patchEvent(policy.id, user, JSON.stringify({ notes: `N${i}` })));
		expect(res.status).toBe(200);
	}
	await expect(PATCH(patchEvent(policy.id, user, JSON.stringify({ notes: 'overflow' })))).rejects.toMatchObject({ status: 429 });

	const created = await POST(postEvent(user, JSON.stringify({ provider: 'Fresh' })));
	expect(created.status).toBe(201);
	const removed = await DELETE(makeEvent({ id: String(policy.id) }, user));
	expect(removed.status).toBe(204);
});
