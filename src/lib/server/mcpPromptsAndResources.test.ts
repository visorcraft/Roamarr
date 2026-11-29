import { describe, test, expect, vi } from 'vitest';
import type { KitDatabase } from '@visorcraft/mongreldb-kit';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const ctx = vi.hoisted(() => ({ kit: null as unknown as KitDatabase }));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

import { MCP_PROMPTS, MCP_RESOURCE_TEMPLATES } from './mcpPromptsAndResources';
import { createMcpServer } from './mcpServer';
import { setBudget } from './tripBudgets';
import type { Scope } from './oauth';
import { makeTravelDocument, makeTrip, makeUser } from '../../../tests/helpers';

async function getPrompt(userId: number, scopes: Scope[], name: string, tripId?: number) {
	const server = createMcpServer(userId, scopes);
	const client = new Client({ name: 'test', version: '1.0.0' });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	await client.connect(clientTransport);
	try {
		const response = await client.getPrompt({ name, arguments: tripId ? { tripId: String(tripId) } : {} });
		const content = response.messages[0].content;
		if (content.type !== 'text') throw new Error('Expected a text prompt');
		return content.text;
	} finally {
		await client.close();
		await server.close();
	}
}

describe('MCP_PROMPTS', () => {
	test('has 16 prompts with unique names and non-empty descriptions', () => {
		expect(MCP_PROMPTS).toHaveLength(16);
		const names = MCP_PROMPTS.map((p) => p.name);
		expect(new Set(names).size).toBe(16);
		for (const p of MCP_PROMPTS) {
			expect(p.description.trim().length).toBeGreaterThan(0);
		}
	});

	test('documents-checklist requires travel-docs:read', async () => {
		const user = makeUser(ctx.kit);
		makeTravelDocument(ctx.kit, user.id, { type: 'passport', expiresOn: '2030-01-01', notes: 'Private note' });
		expect(await getPrompt(user.id, ['profile:read'], 'documents-checklist')).toBe('Missing required scope: travel-docs:read');
		expect(JSON.parse(await getPrompt(user.id, ['travel-docs:read'], 'documents-checklist'))).toEqual([
			{ type: 'passport', expiresOn: '2030-01-01' }
		]);
	});

	const subsections = [
		['travel-docs:read', 'documents'],
		['packing:read', 'packing'],
		['home-tasks:read', 'homeTasks']
	] as const;

	test.each([null, ...subsections.map(([scope]) => scope)])(
		'upcoming-checklist with extra scope %s shows only authorized subsections',
		async (scope) => {
			const user = makeUser(ctx.kit);
			const trip = makeTrip(ctx.kit, user.id);
			const scopes: Scope[] = scope ? ['trips:read', scope] : ['trips:read'];
			const output = JSON.parse(await getPrompt(user.id, scopes, 'upcoming-checklist', trip.id));
			expect(output.tripId).toBe(trip.id);
			for (const [required, field] of subsections) {
				expect(Object.hasOwn(output, field), field).toBe(scope === required);
				expect(output.note).toContain(required);
			}
		}
	);

	test('prompts/list only exposes prompts for granted scopes', async () => {
		const user = makeUser(ctx.kit);
		const server = createMcpServer(user.id, ['trips:read']);
		const client = new Client({ name: 'test', version: '1.0.0' });
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		await server.connect(serverTransport);
		await client.connect(clientTransport);
		try {
			const { prompts } = await client.listPrompts();
			const names = prompts.map((p) => p.name);
			expect(names).toContain('trip-summary');
			expect(names).toContain('trip-details');
			expect(names).not.toContain('places-visited');
			expect(names).not.toContain('doc-renewals');
			expect(names).not.toContain('wallet-overview');
		} finally {
			await client.close();
			await server.close();
		}
	});

	test('trip windows follow the user timezone rather than the UTC date', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		try {
			vi.setSystemTime(new Date('2026-06-15T06:00:00.000Z'));
			const user = makeUser(ctx.kit, { timezone: 'Pacific/Honolulu', documentExpiryLeadDays: 90 });
			makeTrip(ctx.kit, user.id, { name: 'Local today', startDate: '2026-06-14', endDate: '2026-06-20' });
			makeTrip(ctx.kit, user.id, { name: 'Before local today', startDate: '2026-06-13', endDate: '2026-06-13' });
			const summary = await getPrompt(user.id, ['trips:read'], 'trip-summary');
			expect(summary).toContain('Local today');
			expect(summary).not.toContain('Before local today');

			makeTravelDocument(ctx.kit, user.id, { type: 'passport', expiresOn: '2026-06-14' });
			const renewals = JSON.parse(await getPrompt(user.id, ['travel-docs:read'], 'doc-renewals'));
			expect(renewals).toEqual([expect.objectContaining({ type: 'passport', expiresOn: '2026-06-14' })]);

			const trip = makeTrip(ctx.kit, user.id, { name: 'Checklist', startDate: '2026-07-01' });
			const checklist = JSON.parse(
				await getPrompt(user.id, ['trips:read', 'travel-docs:read'], 'upcoming-checklist', trip.id)
			);
			expect(checklist.documents.expiringSoon).toEqual([
				expect.objectContaining({ type: 'passport', expiresOn: '2026-06-14' })
			]);
			expect(checklist.documents.expired).toEqual([]);
		} finally {
			vi.useRealTimers();
		}
	});

	test('expense-summary includes budgets only with budgets:read', async () => {
		const user = makeUser(ctx.kit);
		const trip = makeTrip(ctx.kit, user.id);
		setBudget(trip.id, 'food', 1000);
		const read = async (scopes: Scope[]) => JSON.parse(await getPrompt(user.id, scopes, 'expense-summary', trip.id));
		expect(await read(['expenses:read'])).not.toHaveProperty('budgets');
		expect(await read(['expenses:read', 'budgets:read'])).toMatchObject({
			budgets: expect.arrayContaining([{ category: 'food', amountCents: 1000, spentCents: 0, currency: 'USD' }])
		});
	});
});

describe('MCP_RESOURCE_TEMPLATES', () => {
	test('has 9 templates with unique names, unique uriTemplates, and application/json mimeType', () => {
		expect(MCP_RESOURCE_TEMPLATES).toHaveLength(9);
		const names = MCP_RESOURCE_TEMPLATES.map((t) => t.name);
		expect(new Set(names).size).toBe(9);
		const uriTemplates = MCP_RESOURCE_TEMPLATES.map((t) => t.uriTemplate);
		expect(new Set(uriTemplates).size).toBe(9);
		for (const t of MCP_RESOURCE_TEMPLATES) {
			expect(t.mimeType).toBe('application/json');
		}
	});
});
