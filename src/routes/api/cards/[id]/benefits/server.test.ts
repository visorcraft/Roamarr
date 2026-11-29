import { beforeEach, expect, test, vi } from 'vitest';
import type { KitDatabase } from '@visorcraft/mongreldb-kit';

const ctx = vi.hoisted(() => ({ kit: null as unknown as KitDatabase }));
vi.mock('$lib/server/db', async () => { const { freshDb } = await import('../../../../../../tests/helpers'); Object.assign(ctx, freshDb()); return ctx; });

import { GET, POST } from './+server';
import { DELETE, PATCH } from './[benefitId]/+server';
import { makeCard, makeUser } from '../../../../../../tests/helpers';
import { cardBenefits, cards, users } from '$lib/server/db/mongrelSchema';
import { resetRateLimit } from '$lib/server/rateLimit';
import { createCardBenefit } from '$lib/server/repositories/profileRepo';

beforeEach(() => { ctx.kit.deleteFrom(cardBenefits).executeSync(); ctx.kit.deleteFrom(cards).executeSync(); ctx.kit.deleteFrom(users).executeSync(); resetRateLimit(); });

test('benefit CRUD is scoped to card owner', async () => {
	const owner = makeUser(ctx.kit), other = makeUser(ctx.kit), card = makeCard(ctx.kit, owner.id, { nickname: 'Card', network: 'visa' });
	const create = await POST({ params: { id: String(card.id) }, locals: { user: owner }, request: new Request('http://localhost', { method: 'POST', body: JSON.stringify({ benefitType: 'trip_delay', coverageAmount: 50000, currency: 'USD', notes: 'Six hours' }) }) } as any);
	expect(create.status).toBe(201);
	const list = await GET({ params: { id: String(card.id) }, locals: { user: owner } } as any);
	expect((await list.json()).rows).toHaveLength(1);
	expect(() => GET({ params: { id: String(card.id) }, locals: { user: other } } as any)).toThrow();
});

function jsonRequest(method: string, body: string) {
	return new Request('http://localhost', {
		method,
		headers: { 'content-type': 'application/json' },
		body
	});
}

function postEvent(cardId: number, user: unknown, body: string) {
	return {
		params: { id: String(cardId) },
		locals: { user },
		request: jsonRequest('POST', body),
		getClientAddress: () => '127.0.0.1'
	} as any;
}

function patchEvent(cardId: number, benefitId: number, user: unknown, body: string) {
	return {
		params: { id: String(cardId), benefitId: String(benefitId) },
		locals: { user },
		request: jsonRequest('PATCH', body),
		getClientAddress: () => '127.0.0.1'
	} as any;
}

function deleteEvent(cardId: number, benefitId: number, user: unknown) {
	return {
		params: { id: String(cardId), benefitId: String(benefitId) },
		locals: { user },
		getClientAddress: () => '127.0.0.1'
	} as any;
}

test('partial patch preserves benefit type, coverage, and currency', async () => {
	const owner = makeUser(ctx.kit);
	const card = makeCard(ctx.kit, owner.id, { nickname: 'Card', network: 'visa' });
	const created = await POST(postEvent(card.id, owner, JSON.stringify({
		benefitType: 'baggage_delay',
		coverageAmount: 75000,
		currency: 'EUR',
		notes: 'Original'
	})));
	expect(created.status).toBe(201);
	const benefitId = (await created.json()).benefit.id as number;

	const notesOnly = await PATCH(patchEvent(card.id, benefitId, owner, JSON.stringify({ notes: 'Updated' })));
	expect(notesOnly.status).toBe(200);
	expect((await notesOnly.json()).benefit).toMatchObject({
		benefitType: 'baggage_delay',
		coverageAmount: 75000,
		currency: 'EUR',
		notes: 'Updated'
	});

	const cleared = await PATCH(patchEvent(card.id, benefitId, owner, JSON.stringify({ coverageAmount: null, notes: null })));
	expect(cleared.status).toBe(200);
	expect((await cleared.json()).benefit).toMatchObject({
		benefitType: 'baggage_delay',
		coverageAmount: null,
		currency: 'EUR',
		notes: null
	});
});

test('explicit null benefit type or currency returns 400', async () => {
	const owner = makeUser(ctx.kit);
	const card = makeCard(ctx.kit, owner.id, { nickname: 'Card', network: 'visa' });
	const benefit = createCardBenefit(owner.id, card.id, {
		benefitType: 'trip_delay',
		coverageAmount: 50000,
		currency: 'EUR',
		notes: 'Keep'
	});
	await expect(PATCH(patchEvent(card.id, benefit.id, owner, JSON.stringify({ benefitType: null })))).rejects.toMatchObject({ status: 400 });
	await expect(PATCH(patchEvent(card.id, benefit.id, owner, JSON.stringify({ currency: null })))).rejects.toMatchObject({ status: 400 });
	const list = await GET({ params: { id: String(card.id) }, locals: { user: owner } } as any);
	expect((await list.json()).rows[0]).toMatchObject({
		benefitType: 'trip_delay',
		coverageAmount: 50000,
		currency: 'EUR',
		notes: 'Keep'
	});
});

test('malformed and non-object JSON returns 400 on create and update', async () => {
	const owner = makeUser(ctx.kit);
	const card = makeCard(ctx.kit, owner.id, { nickname: 'Card', network: 'visa' });
	const benefit = createCardBenefit(owner.id, card.id, { benefitType: 'other', currency: 'USD' });
	for (const body of ['{', 'null', '[]', '1']) {
		await expect(POST(postEvent(card.id, owner, body))).rejects.toMatchObject({
			status: 400,
			body: { message: 'Invalid JSON' }
		});
		await expect(PATCH(patchEvent(card.id, benefit.id, owner, body))).rejects.toMatchObject({
			status: 400,
			body: { message: 'Invalid JSON' }
		});
	}
});

test('rate limits benefit create, update, and delete independently', async () => {
	const owner = makeUser(ctx.kit);
	const card = makeCard(ctx.kit, owner.id, { nickname: 'Card', network: 'visa' });
	const ids: number[] = [];
	for (let i = 0; i < 10; i++) {
		const res = await POST(postEvent(card.id, owner, JSON.stringify({ benefitType: 'trip_delay', notes: `N${i}` })));
		expect(res.status).toBe(201);
		ids.push((await res.json()).benefit.id);
	}
	await expect(POST(postEvent(card.id, owner, JSON.stringify({ benefitType: 'other' })))).rejects.toMatchObject({ status: 429 });

	for (let i = 0; i < 10; i++) {
		const res = await PATCH(patchEvent(card.id, ids[0], owner, JSON.stringify({ notes: `P${i}` })));
		expect(res.status).toBe(200);
	}
	await expect(PATCH(patchEvent(card.id, ids[0], owner, JSON.stringify({ notes: 'overflow' })))).rejects.toMatchObject({ status: 429 });

	const extras = [];
	for (let i = 0; i < 10; i++) extras.push(createCardBenefit(owner.id, card.id, { benefitType: 'other', coverageAmount: 1, currency: 'USD' }));
	for (const benefit of extras) {
		const res = await DELETE(deleteEvent(card.id, benefit.id, owner));
		expect(res.status).toBe(204);
	}
	const oneMore = createCardBenefit(owner.id, card.id, { benefitType: 'other', currency: 'USD' });
	await expect(DELETE(deleteEvent(card.id, oneMore.id, owner))).rejects.toMatchObject({ status: 429 });
});
