import { test, expect, vi, beforeEach } from 'vitest';
import type { KitDatabase } from '@visorcraft/mongreldb-kit';

const ctx = vi.hoisted(() => ({ kit: null as unknown as KitDatabase }));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

beforeEach(() => {
	ctx.kit.deleteFrom(reminders).executeSync();
	ctx.kit.deleteFrom(travelDocuments).executeSync();
	ctx.kit.deleteFrom(auditLogs).executeSync();
	ctx.kit.deleteFrom(tripCompanions).executeSync();
	ctx.kit.deleteFrom(trips).executeSync();
	ctx.kit.deleteFrom(users).executeSync();
	resetRateLimit();
});

import { DELETE, PATCH } from './+server';
import { POST } from '../+server';
import { travelDocuments, auditLogs, tripCompanions, trips, users, reminders } from '$lib/server/db/mongrelSchema';
import { kit } from '$lib/server/db';
import { makeCompanion, makeTrip, makeUser } from '../../../../../tests/helpers';
import { resetRateLimit } from '$lib/server/rateLimit';
import { addDocument } from '$lib/server/travelDocuments';

function makeEvent(params: Record<string, string>, user: unknown) {
	return {
		params,
		locals: { user },
		getClientAddress: () => '127.0.0.1'
	} as any;
}

test('delete removes an owned document + its reminders, logs audit, returns 204', async () => {
	const user = makeUser(ctx.kit, { email: 'owner@x.c' });
	const doc = addDocument(user.id, { type: 'passport', expiresOn: '2030-01-01' });
	// Reminder armed by addDocument; delete should cancel it.
	expect(kit.selectFrom(reminders).executeSync()).toHaveLength(1);

	const res = await DELETE(makeEvent({ id: String(doc.id) }, user));
	expect(res.status).toBe(204);
	expect(kit.selectFrom(travelDocuments).executeSync()).toHaveLength(0);
	expect(kit.selectFrom(reminders).executeSync()).toHaveLength(0);

	const logs = kit.selectFrom(auditLogs).executeSync();
	expect(logs).toHaveLength(1);
	expect(logs[0].action).toBe('document_delete');
	expect(logs[0].entity_type).toBe('document');
});

test('delete returns 404 for another users document', async () => {
	const owner = makeUser(ctx.kit, { email: 'owner@x.c' });
	const other = makeUser(ctx.kit, { email: 'other@x.c' });
	const doc = addDocument(owner.id, { type: 'passport' });

	await expect(DELETE(makeEvent({ id: String(doc.id) }, other))).rejects.toMatchObject({ status: 404 });
	expect(kit.selectFrom(travelDocuments).executeSync()).toHaveLength(1);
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

test('partial patch preserves omitted fields and explicit null clears them', async () => {
	const user = makeUser(ctx.kit, { email: 'owner@x.c' });
	const trip = makeTrip(ctx.kit, user.id, { name: 'Tokyo' });
	const companion = makeCompanion(ctx.kit, trip.id, { name: 'Sam' });
	const created = await POST(postEvent(user, JSON.stringify({
		type: 'passport',
		number: 'P123',
		issuingAuthority: 'USA',
		expiresOn: '2030-01-01',
		notes: 'Keep',
		companionId: companion.id
	})));
	expect(created.status).toBe(201);
	const id = (await created.json()).document.id as number;

	const notesOnly = await PATCH(patchEvent(id, user, JSON.stringify({ notes: 'Updated' })));
	expect(notesOnly.status).toBe(200);
	expect((await notesOnly.json()).document).toMatchObject({
		type: 'passport',
		number: 'P123',
		issuingAuthority: 'USA',
		expiresOn: '2030-01-01',
		notes: 'Updated',
		companionId: companion.id
	});

	const typeOnly = await PATCH(patchEvent(id, user, JSON.stringify({ type: 'visa' })));
	expect(typeOnly.status).toBe(200);
	expect((await typeOnly.json()).document).toMatchObject({
		type: 'visa',
		number: 'P123',
		issuingAuthority: 'USA',
		expiresOn: '2030-01-01',
		notes: 'Updated',
		companionId: companion.id
	});

	const cleared = await PATCH(patchEvent(id, user, JSON.stringify({
		number: null,
		issuingAuthority: null,
		expiresOn: null,
		notes: null,
		companionId: null
	})));
	expect(cleared.status).toBe(200);
	expect((await cleared.json()).document).toMatchObject({
		type: 'visa',
		number: null,
		issuingAuthority: null,
		expiresOn: null,
		notes: null,
		companionId: null
	});

	const relinked = await PATCH(patchEvent(id, user, JSON.stringify({ companionId: companion.id, number: 'P9' })));
	expect(relinked.status).toBe(200);
	const blankCompanion = await PATCH(patchEvent(id, user, JSON.stringify({ companionId: '' })));
	expect(blankCompanion.status).toBe(200);
	expect((await blankCompanion.json()).document).toMatchObject({
		number: 'P9',
		companionId: null
	});
});

test('malformed and non-object JSON returns 400 on create and update', async () => {
	const user = makeUser(ctx.kit, { email: 'owner@x.c' });
	const doc = addDocument(user.id, { type: 'passport' });
	for (const body of ['{', 'null', '[]', '1']) {
		await expect(POST(postEvent(user, body))).rejects.toMatchObject({
			status: 400,
			body: { message: 'Invalid JSON' }
		});
		await expect(PATCH(patchEvent(doc.id, user, body))).rejects.toMatchObject({
			status: 400,
			body: { message: 'Invalid JSON' }
		});
	}
});

test('rate limits create and update independently of delete', async () => {
	const user = makeUser(ctx.kit, { email: 'rate@x.c' });
	const ids: number[] = [];
	for (let i = 0; i < 10; i++) {
		const res = await POST(postEvent(user, JSON.stringify({ type: 'passport', number: `N${i}` })));
		expect(res.status).toBe(201);
		ids.push((await res.json()).document.id);
	}
	await expect(POST(postEvent(user, JSON.stringify({ type: 'passport' })))).rejects.toMatchObject({ status: 429 });

	const patched = await PATCH(patchEvent(ids[0], user, JSON.stringify({ notes: 'Still open' })));
	expect(patched.status).toBe(200);
	const removed = await DELETE(makeEvent({ id: String(ids[0]) }, user));
	expect(removed.status).toBe(204);
});

test('rate limits update independently of create and delete', async () => {
	const user = makeUser(ctx.kit, { email: 'rate-patch@x.c' });
	const doc = addDocument(user.id, { type: 'passport', notes: 'A' });
	for (let i = 0; i < 10; i++) {
		const res = await PATCH(patchEvent(doc.id, user, JSON.stringify({ notes: `N${i}` })));
		expect(res.status).toBe(200);
	}
	await expect(PATCH(patchEvent(doc.id, user, JSON.stringify({ notes: 'overflow' })))).rejects.toMatchObject({ status: 429 });

	const created = await POST(postEvent(user, JSON.stringify({ type: 'visa' })));
	expect(created.status).toBe(201);
	const removed = await DELETE(makeEvent({ id: String(doc.id) }, user));
	expect(removed.status).toBe(204);
});

test('delete rate limit does not block create or update', async () => {
	const user = makeUser(ctx.kit, { email: 'rate-del@x.c' });
	for (let i = 0; i < 10; i++) {
		const doc = addDocument(user.id, { type: 'passport' });
		const res = await DELETE(makeEvent({ id: String(doc.id) }, user));
		expect(res.status).toBe(204);
	}
	const extra = addDocument(user.id, { type: 'visa' });
	await expect(DELETE(makeEvent({ id: String(extra.id) }, user))).rejects.toMatchObject({ status: 429 });

	const created = await POST(postEvent(user, JSON.stringify({ type: 'passport', notes: 'fresh' })));
	expect(created.status).toBe(201);
	const id = (await created.json()).document.id as number;
	const patched = await PATCH(patchEvent(id, user, JSON.stringify({ notes: 'edited' })));
	expect(patched.status).toBe(200);
});
