import { test, expect, vi, beforeEach } from 'vitest';
import type { KitDatabase } from '@visorcraft/mongreldb-kit';

const ctx = vi.hoisted(() => ({ kit: null as unknown as KitDatabase }));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

import { DELETE, GET, PATCH } from './+server';
import { POST } from '../+server';
import { makeCard, makeUser } from '../../../../../tests/helpers';
import { cards, cardBenefits, auditLogs, users } from '$lib/server/db/mongrelSchema';
import { kit } from '$lib/server/db';
import { resetRateLimit } from '$lib/server/rateLimit';

beforeEach(() => {
	ctx.kit.deleteFrom(cardBenefits).executeSync();
	ctx.kit.deleteFrom(cards).executeSync();
	ctx.kit.deleteFrom(auditLogs).executeSync();
	ctx.kit.deleteFrom(users).executeSync();
	resetRateLimit();
});

function makeEvent(params: Record<string, string>, user: unknown) {
	return {
		params,
		locals: { user },
		getClientAddress: () => '127.0.0.1'
	} as any;
}

test('delete removes an owned card, its benefits, logs audit, and returns 204', async () => {
	const user = makeUser(ctx.kit, { email: 'owner@x.c' });
	const card = makeCard(ctx.kit, user.id, { nickname: 'Sapphire', network: 'visa' });
	kit.insertInto(cardBenefits).values({
		card_id: BigInt(card.id),
		benefit_type: 'trip_delay',
		coverage_amount: BigInt(100),
		currency: 'USD'
	} as any).executeSync();

	const res = await DELETE(makeEvent({ id: String(card.id) }, user));
	expect(res.status).toBe(204);

	const cardRows = kit.selectFrom(cards).executeSync();
	expect(cardRows).toHaveLength(0);
	const benefitRows = kit.selectFrom(cardBenefits).executeSync();
	expect(benefitRows).toHaveLength(0);

	const logs = kit.selectFrom(auditLogs).executeSync();
	expect(logs).toHaveLength(1);
	expect(logs[0].action).toBe('card_delete');
	expect(logs[0].entity_type).toBe('card');
	expect(Number(logs[0].entity_id)).toBe(card.id);
});

test('delete returns 404 for another users card', async () => {
	const owner = makeUser(ctx.kit, { email: 'owner@x.c' });
	const other = makeUser(ctx.kit, { email: 'other@x.c' });
	const card = makeCard(ctx.kit, owner.id, { nickname: 'Sapphire', network: 'visa' });

	await expect(DELETE(makeEvent({ id: String(card.id) }, other))).rejects.toMatchObject({ status: 404 });

	const rows = kit.selectFrom(cards).executeSync();
	expect(rows).toHaveLength(1);
});

test('delete rejects unauthenticated requests', async () => {
	await expect(DELETE(makeEvent({ id: '1' }, null))).rejects.toMatchObject({ status: 401 });
});

test('delete rate limits repeated requests', async () => {
	const user = makeUser(ctx.kit, { email: 'rate@x.c' });
	for (let i = 0; i < 10; i++) {
		const card = makeCard(ctx.kit, user.id, { nickname: `Card ${i}`, network: 'visa' });
		const res = await DELETE(makeEvent({ id: String(card.id) }, user));
		expect(res.status).toBe(204);
	}

	const lastCard = makeCard(ctx.kit, user.id, { nickname: 'Last', network: 'visa' });
	await expect(DELETE(makeEvent({ id: String(lastCard.id) }, user))).rejects.toMatchObject({ status: 429 });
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

test('partial patch preserves omitted fields and explicit null clears last4 and notes', async () => {
	const user = makeUser(ctx.kit, { email: 'owner@x.c' });
	const created = await POST(postEvent(user, JSON.stringify({
		nickname: 'Sapphire',
		network: 'amex',
		last4: '4242',
		notes: 'Primary'
	})));
	expect(created.status).toBe(201);
	const id = (await created.json()).card.id as number;

	const nicknameOnly = await PATCH(patchEvent(id, user, JSON.stringify({ nickname: 'Reserve' })));
	expect(nicknameOnly.status).toBe(200);
	expect((await nicknameOnly.json()).card).toMatchObject({
		nickname: 'Reserve',
		network: 'amex',
		last4: '4242',
		notes: 'Primary'
	});

	const cleared = await PATCH(patchEvent(id, user, JSON.stringify({ last4: null, notes: null })));
	expect(cleared.status).toBe(200);
	expect((await cleared.json()).card).toMatchObject({
		nickname: 'Reserve',
		network: 'amex',
		last4: null,
		notes: null
	});
});

test('explicit null on nickname or network returns 400', async () => {
	const user = makeUser(ctx.kit, { email: 'owner@x.c' });
	const card = makeCard(ctx.kit, user.id, { nickname: 'Sapphire', network: 'visa', last4: '4242', notes: 'Primary' });
	const missingNickname = await PATCH(patchEvent(card.id, user, JSON.stringify({ nickname: null })));
	expect(missingNickname.status).toBe(400);
	const missingNetwork = await PATCH(patchEvent(card.id, user, JSON.stringify({ network: null })));
	expect(missingNetwork.status).toBe(400);
	const got = await GET(makeEvent({ id: String(card.id) }, user));
	expect((await got.json()).card).toMatchObject({
		nickname: 'Sapphire',
		network: 'visa',
		last4: '4242',
		notes: 'Primary'
	});
});

test('malformed and non-object JSON returns 400 on create and update', async () => {
	const user = makeUser(ctx.kit, { email: 'owner@x.c' });
	const card = makeCard(ctx.kit, user.id, { nickname: 'Sapphire', network: 'visa' });
	for (const body of ['{', 'null', '[]', '1']) {
		await expect(POST(postEvent(user, body))).rejects.toMatchObject({
			status: 400,
			body: { message: 'Invalid JSON' }
		});
		await expect(PATCH(patchEvent(card.id, user, body))).rejects.toMatchObject({
			status: 400,
			body: { message: 'Invalid JSON' }
		});
	}
});

test('rate limits create and update independently of delete', async () => {
	const user = makeUser(ctx.kit, { email: 'rate@x.c' });
	const ids: number[] = [];
	for (let i = 0; i < 10; i++) {
		const res = await POST(postEvent(user, JSON.stringify({ nickname: `Card ${i}`, network: 'visa' })));
		expect(res.status).toBe(201);
		ids.push((await res.json()).card.id);
	}
	await expect(POST(postEvent(user, JSON.stringify({ nickname: 'Overflow', network: 'visa' })))).rejects.toMatchObject({ status: 429 });

	const patched = await PATCH(patchEvent(ids[0], user, JSON.stringify({ notes: 'Still open' })));
	expect(patched.status).toBe(200);
	const removed = await DELETE(makeEvent({ id: String(ids[0]) }, user));
	expect(removed.status).toBe(204);
});

test('rate limits update independently of create and delete', async () => {
	const user = makeUser(ctx.kit, { email: 'rate-patch@x.c' });
	const card = makeCard(ctx.kit, user.id, { nickname: 'Sapphire', network: 'visa' });
	for (let i = 0; i < 10; i++) {
		const res = await PATCH(patchEvent(card.id, user, JSON.stringify({ notes: `N${i}` })));
		expect(res.status).toBe(200);
	}
	await expect(PATCH(patchEvent(card.id, user, JSON.stringify({ notes: 'overflow' })))).rejects.toMatchObject({ status: 429 });

	const created = await POST(postEvent(user, JSON.stringify({ nickname: 'Fresh', network: 'mc' })));
	expect(created.status).toBe(201);
	const removed = await DELETE(makeEvent({ id: String(card.id) }, user));
	expect(removed.status).toBe(204);
});
