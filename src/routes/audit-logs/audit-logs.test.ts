import { test, expect, vi, beforeEach } from 'vitest';

const ctx = vi.hoisted(() => ({ kit: null as never }));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

import { load, type AuditLogFilters } from './+page.server';
import { GET } from './export/+server';
import { load as loadDetail } from './[id]/+page.server';
import { kit } from '$lib/server/db';
import { users, auditLogs } from '$lib/server/db/mongrelSchema';
import { DEFAULT_MAX_ATTEMPTS, resetRateLimit } from '$lib/server/rateLimit';
import * as usersRepo from '$lib/server/repositories/usersRepo';

function makeEvent(user: unknown, url: URL, params = {}) {
	return {
		locals: { user },
		url,
		params,
		getClientAddress: () => '127.0.0.1'
	} as any;
}

function makeUser(email: string, displayName: string, role: 'admin' | 'user' = 'user') {
	return usersRepo.createUser({
		email,
		password_hash: 'x',
		display_name: displayName,
		calendar_token: null,
		calendar_token_expires_at: null,
		...(role === 'admin' ? { role: 'admin' } : {})
	} as any);
}

beforeEach(() => {
	resetRateLimit();
	kit.deleteFrom(auditLogs).executeSync();
	kit.deleteFrom(users).executeSync();
});

test('load returns filters for admin', () => {
	const admin = makeUser('admin@x.c', 'Admin', 'admin');
	const result = load(makeEvent({ id: Number(admin.id), role: 'admin' }, new URL('http://localhost/audit-logs')));
	expect(result).toEqual({
		filters: { userId: '', action: '', entityType: '', from: '', to: '' }
	});
});

test('load parses and returns URL filter params', () => {
	const admin = makeUser('admin@x.c', 'Admin', 'admin');
	const result = load(
		makeEvent(
			{ id: Number(admin.id), role: 'admin' },
			new URL(
				'http://localhost/audit-logs?userId=3&action=login&entityType=session&from=2024-01-01&to=2024-01-31'
			)
		)
	);
	expect(result).toEqual({
		filters: {
			userId: '3',
			action: 'login',
			entityType: 'session',
			from: '2024-01-01',
			to: '2024-01-31'
		}
	});
});

test('load rejects non-admin', () => {
	const u = makeUser('user@x.c', 'User');
	try {
		load(makeEvent({ id: Number(u.id), role: 'user' }, new URL('http://localhost/audit-logs')));
		expect.fail('should have thrown');
	} catch (e: any) {
		expect(e.status).toBe(403);
	}
});

test('load returns a plain filters object when export=csv', () => {
	const admin = makeUser('admin-csv@x.c', 'Admin', 'admin');
	const result = load(makeEvent(admin, new URL('http://localhost/audit-logs?export=csv&action=login')));
	expect(result).not.toBeInstanceOf(Response);
	expect(result).toEqual({
		filters: { userId: '', action: 'login', entityType: '', from: '', to: '' }
	});
});

test('GET /audit-logs/export rejects non-admins', () => {
	const user = makeUser('user-csv@x.c', 'User');
	const event = makeEvent(user, new URL('http://localhost/audit-logs/export'));

	expect(() => GET(event)).toThrow(expect.objectContaining({ status: 403 }));
});

test('GET /audit-logs/export returns a private CSV download filtered by all six parameters', async () => {
	const admin = makeUser('admin-filter@x.c', 'Admin', 'admin');
	const target = makeUser('target@x.c', 'Target');
	const matching = {
		user_id: target.id,
		action: 'trip_delete',
		entity_type: 'trip',
		created_at: '2024-01-31T23:59:59.999Z',
		meta_json: '{"name":"Needle"}'
	};
	const excluded = [
		{ user_id: admin.id },
		{ action: 'trip_update' },
		{ entity_type: 'settings' },
		{ created_at: '2023-12-31T23:59:59.999Z' },
		{ created_at: '2024-02-01T00:00:00.000Z' },
		{ meta_json: '{"name":"Other"}' }
	];
	const row = kit.insertInto(auditLogs).values({ ...matching, entity_id: 42n }).executeSync();
	for (const [index, override] of excluded.entries()) {
		kit.insertInto(auditLogs).values({ ...matching, ...override, entity_id: BigInt(index + 1) }).executeSync();
	}

	const url = new URL('http://localhost/audit-logs/export');
	url.search = new URLSearchParams({
		userId: String(target.id),
		action: 'trip_delete',
		entityType: 'trip',
		from: '2024-01-01',
		to: '2024-01-31',
		search: 'needle'
	}).toString();
	const response = await GET(makeEvent(admin, url));

	expect(response.status).toBe(200);
	expect(response.headers.get('Content-Type')).toBe('text/csv; charset=utf-8');
	expect(response.headers.get('Content-Disposition')).toBe('attachment; filename="audit-logs.csv"');
	expect(response.headers.get('Cache-Control')).toBe('private, no-store');
	const [, ...rows] = (await response.text()).trimEnd().split('\n');
	expect(rows).toHaveLength(1);
	expect(rows[0]).toContain(`"${row.id}","trip_delete","trip","42","${target.id}"`);
});

test.each(['userId', 'from', 'to'])('GET /audit-logs/export rejects invalid %s', (param) => {
	const admin = makeUser('admin-invalid@x.c', 'Admin', 'admin');
	const url = new URL(`http://localhost/audit-logs/export?${param}=invalid`);

	expect(() => GET(makeEvent(admin, url))).toThrow(expect.objectContaining({ status: 400 }));
});

test('GET /audit-logs/export uses the api:audit-logs:export rate-limit bucket', async () => {
	const admin = makeUser('admin-rate@x.c', 'Admin', 'admin');
	const event = makeEvent(admin, new URL('http://localhost/audit-logs/export'));
	for (let i = 0; i < DEFAULT_MAX_ATTEMPTS; i++) {
		expect((await GET(event)).status).toBe(200);
	}
	expect(() => GET(event)).toThrow(expect.objectContaining({ status: 429 }));

	resetRateLimit('127.0.0.1', 'api:audit-logs:export');
	expect((await GET(event)).status).toBe(200);
});

test('audit detail load returns the entry for a valid ID', () => {
	const admin = makeUser('admin-detail@x.c', 'Admin', 'admin');
	const row = kit.insertInto(auditLogs).values({
		user_id: admin.id,
		action: 'trip_create',
		entity_type: 'trip',
		entity_id: 42n
	}).executeSync();
	const id = String(row.id);
	const event = makeEvent(admin, new URL(`http://localhost/audit-logs/${id}`), { id });

	expect(loadDetail(event)).toMatchObject({
		log: { id: Number(row.id), action: 'trip_create', entityId: 42 },
		entityUrl: '/trips/42'
	});
});

test.each(['1.5', '0', '-3', '1e20', ' 1 ', 'abc', '9007199254740993'])(
	'audit detail load throws 404 for invalid ID %j',
	(id) => {
		const admin = makeUser('admin-detail-invalid@x.c', 'Admin', 'admin');
		const event = makeEvent(admin, new URL('http://localhost/audit-logs/invalid'), { id });

		expect(() => loadDetail(event)).toThrow(expect.objectContaining({
			status: 404,
			body: expect.objectContaining({ message: 'Audit log entry not found' })
		}));
	}
);

test('load preserves userId filter from URL for direct links and exports', () => {
	const admin = makeUser('admin-user-filter@x.c', 'Admin', 'admin');
	const target = makeUser('target@x.c', 'Target');
	const result = load(
		makeEvent(
			{ id: Number(admin.id), role: 'admin' },
			new URL(`http://localhost/audit-logs?userId=${target.id}`)
		)
	) as { filters: { userId: string } };
	expect(result.filters.userId).toBe(String(target.id));
});

test('load ignores pagination param and returns filters', () => {
	const admin = makeUser('admin-page@x.c', 'Admin', 'admin');
	const result = load(
		makeEvent(
			{ id: Number(admin.id), role: 'admin' },
			new URL('http://localhost/audit-logs?page=2&action=login&from=2024-01-01')
		)
	) as { filters: AuditLogFilters };
	expect(result.filters).toEqual({
		userId: '',
		action: 'login',
		entityType: '',
		from: '2024-01-01',
		to: ''
	});
});
