import { test, expect, vi, beforeEach } from 'vitest';
import type { KitDatabase } from '@visorcraft/mongreldb-kit';

const ctx = vi.hoisted(() => ({ kit: null as unknown as KitDatabase }));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

beforeEach(() => {
	ctx.kit.deleteFrom(loyaltyPrograms).executeSync();
	ctx.kit.deleteFrom(auditLogs).executeSync();
	ctx.kit.deleteFrom(users).executeSync();
	resetRateLimit();
});

import { DELETE, GET, PATCH } from './+server';
import { POST } from '../+server';
import { loyaltyPrograms, auditLogs, users } from '$lib/server/db/mongrelSchema';
import { kit } from '$lib/server/db';
import { makeUser } from '../../../../../tests/helpers';
import { resetRateLimit } from '$lib/server/rateLimit';
import { createLoyaltyProgram } from '$lib/server/repositories/profileRepo';

function makeEvent(params: Record<string, string>, user: unknown) {
	return {
		params,
		locals: { user },
		getClientAddress: () => '127.0.0.1'
	} as any;
}

test('delete removes an owned program, logs audit, and returns 204', async () => {
	const user = makeUser(ctx.kit, { email: 'owner@x.c' });
	const program = createLoyaltyProgram(user.id, { programName: 'United' });

	const res = await DELETE(makeEvent({ id: String(program.id) }, user));
	expect(res.status).toBe(204);
	expect(kit.selectFrom(loyaltyPrograms).executeSync()).toHaveLength(0);

	const logs = kit.selectFrom(auditLogs).executeSync();
	// create + delete
	expect(logs.some((l) => l.action === 'loyalty_program_delete' && Number(l.entity_id) === program.id)).toBe(true);
});

test('delete returns 404 for another users program', async () => {
	const owner = makeUser(ctx.kit, { email: 'owner@x.c' });
	const other = makeUser(ctx.kit, { email: 'other@x.c' });
	const program = createLoyaltyProgram(owner.id, { programName: 'United' });

	await expect(DELETE(makeEvent({ id: String(program.id) }, other))).rejects.toMatchObject({ status: 404 });
	expect(kit.selectFrom(loyaltyPrograms).executeSync()).toHaveLength(1);
});

test('delete rejects unauthenticated request', async () => {
	await expect(DELETE(makeEvent({ id: '1' }, null))).rejects.toMatchObject({ status: 401 });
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

test('partial patch preserves balance and does not restamp balanceUpdatedAt', async () => {
	const user = makeUser(ctx.kit, { email: 'owner@x.c' });
	const created = await POST(postEvent(user, JSON.stringify({
		programName: 'United',
		membershipNumber: 'ABC',
		balance: 5000,
		notes: 'Gold'
	})));
	expect(created.status).toBe(201);
	const original = (await created.json()).program;
	const id = original.id as number;

	const notesOnly = await PATCH(patchEvent(id, user, JSON.stringify({ notes: 'Updated' })));
	expect(notesOnly.status).toBe(200);
	expect((await notesOnly.json()).program).toMatchObject({
		programName: 'United',
		membershipNumber: 'ABC',
		balance: 5000,
		notes: 'Updated',
		balanceUpdatedAt: original.balanceUpdatedAt
	});

	const nameOnly = await PATCH(patchEvent(id, user, JSON.stringify({ programName: 'United MileagePlus' })));
	expect(nameOnly.status).toBe(200);
	expect((await nameOnly.json()).program).toMatchObject({
		programName: 'United MileagePlus',
		membershipNumber: 'ABC',
		balance: 5000,
		notes: 'Updated',
		balanceUpdatedAt: original.balanceUpdatedAt
	});

	const cleared = await PATCH(patchEvent(id, user, JSON.stringify({
		balance: null,
		membershipNumber: null,
		notes: null
	})));
	expect(cleared.status).toBe(200);
	expect((await cleared.json()).program).toMatchObject({
		programName: 'United MileagePlus',
		balance: null,
		membershipNumber: null,
		notes: null
	});
});

test('fractional and boolean balances return 400', async () => {
	const user = makeUser(ctx.kit, { email: 'owner@x.c' });
	for (const balance of [123.45, true]) {
		const created = await POST(postEvent(user, JSON.stringify({ programName: 'Miles', balance })));
		expect(created.status).toBe(400);
		expect((await created.json()).errors.balance).toBe('Balance must be a non-negative integer');
	}
	expect(kit.selectFrom(loyaltyPrograms).executeSync()).toHaveLength(0);

	const program = createLoyaltyProgram(user.id, { programName: 'United', balance: 10, membershipNumber: 'ABC' });
	for (const balance of [123.45, true]) {
		const patched = await PATCH(patchEvent(program.id, user, JSON.stringify({ balance })));
		expect(patched.status).toBe(400);
		expect((await patched.json()).errors.balance).toBe('Balance must be a non-negative integer');
	}
	const got = await GET(makeEvent({ id: String(program.id) }, user));
	expect((await got.json()).program).toMatchObject({ balance: 10, membershipNumber: 'ABC' });
});

test('malformed and non-object JSON returns 400 on create and update', async () => {
	const user = makeUser(ctx.kit, { email: 'owner@x.c' });
	const program = createLoyaltyProgram(user.id, { programName: 'United' });
	for (const body of ['{', 'null', '[]', '1']) {
		await expect(POST(postEvent(user, body))).rejects.toMatchObject({
			status: 400,
			body: { message: 'Invalid JSON' }
		});
		await expect(PATCH(patchEvent(program.id, user, body))).rejects.toMatchObject({
			status: 400,
			body: { message: 'Invalid JSON' }
		});
	}
});

test('rate limits create and update independently of delete', async () => {
	const user = makeUser(ctx.kit, { email: 'rate@x.c' });
	const ids: number[] = [];
	for (let i = 0; i < 10; i++) {
		const res = await POST(postEvent(user, JSON.stringify({ programName: `Miles ${i}` })));
		expect(res.status).toBe(201);
		ids.push((await res.json()).program.id);
	}
	await expect(POST(postEvent(user, JSON.stringify({ programName: 'Overflow' })))).rejects.toMatchObject({ status: 429 });

	const patched = await PATCH(patchEvent(ids[0], user, JSON.stringify({ notes: 'Still open' })));
	expect(patched.status).toBe(200);
	const removed = await DELETE(makeEvent({ id: String(ids[0]) }, user));
	expect(removed.status).toBe(204);
});

test('rate limits update independently of create and delete', async () => {
	const user = makeUser(ctx.kit, { email: 'rate-patch@x.c' });
	const program = createLoyaltyProgram(user.id, { programName: 'United', balance: 10 });
	for (let i = 0; i < 10; i++) {
		const res = await PATCH(patchEvent(program.id, user, JSON.stringify({ notes: `N${i}` })));
		expect(res.status).toBe(200);
	}
	await expect(PATCH(patchEvent(program.id, user, JSON.stringify({ notes: 'overflow' })))).rejects.toMatchObject({ status: 429 });

	const created = await POST(postEvent(user, JSON.stringify({ programName: 'Fresh' })));
	expect(created.status).toBe(201);
	const removed = await DELETE(makeEvent({ id: String(program.id) }, user));
	expect(removed.status).toBe(204);
});
