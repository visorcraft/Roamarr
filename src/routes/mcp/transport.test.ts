import { test, expect, beforeEach } from 'vitest';
import {
	registerTransport,
	getTransport,
	deleteTransport,
	getMcpTransportCount,
	resetMcpTransports,
	MCP_SESSION_TTL_MS,
	pruneStaleTransports
} from './transport';
import type { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';

const stub = {} as WebStandardStreamableHTTPServerTransport;

beforeEach(() => resetMcpTransports());

test('getTransport prunes sessions idle past the TTL (not only on init)', () => {
	const staleAt = Date.now() - MCP_SESSION_TTL_MS - 1_000;
	registerTransport('stale', stub, staleAt);
	expect(getMcpTransportCount()).toBe(1);

	// A request for the stale session triggers pruning and misses — so quiet
	// periods cannot keep idle transports resident until restart.
	expect(getTransport('stale')).toBeUndefined();
	expect(getMcpTransportCount()).toBe(0);
});

test('getTransport keeps and refreshes a live session', () => {
	registerTransport('live', stub);
	expect(getTransport('live')).toBe(stub);
	expect(getMcpTransportCount()).toBe(1);
});

test('registerTransport caps at MAX_MCP_SESSIONS by evicting the oldest', () => {
	for (let i = 0; i < 1001; i++) registerTransport(`s${i}`, stub);
	expect(getMcpTransportCount()).toBe(1000);
	// s0 was the oldest-inserted and was evicted when the 1001st arrived.
	expect(getTransport('s0')).toBeUndefined();
	expect(getTransport('s1000')).toBe(stub);
});

test('getTransport enforces session owner binding (userId, clientId, scopesKey)', () => {
	registerTransport('owned', stub, { userId: 1, clientId: 'c1', scopesKey: 'trips:read' });

	expect(getTransport('owned', { userId: 1, clientId: 'c1', scopesKey: 'trips:read' })).toBe(stub);
	expect(getTransport('owned')).toBeUndefined();
	expect(getTransport('owned', { userId: 2, clientId: 'c1', scopesKey: 'trips:read' })).toBeUndefined();
	expect(getTransport('owned', { userId: 1, clientId: 'c2', scopesKey: 'trips:read' })).toBeUndefined();
	expect(getTransport('owned', { userId: 1, clientId: 'c1', scopesKey: 'trips:write' })).toBeUndefined();
});

test('TTL eviction closes the transport after the session is removed', () => {
	let countDuringClose = -1;
	const onclose = () => deleteTransport('stale');
	const transport = {
		onclose,
		close() {
			countDuringClose = getMcpTransportCount();
			onclose();
			return Promise.resolve();
		}
	} as unknown as WebStandardStreamableHTTPServerTransport;
	const staleAt = Date.now() - MCP_SESSION_TTL_MS - 1_000;
	registerTransport('stale', transport, staleAt);
	expect(getMcpTransportCount()).toBe(1);

	pruneStaleTransports();

	expect(countDuringClose).toBe(0);
	expect(getMcpTransportCount()).toBe(0);
	expect(getTransport('stale')).toBeUndefined();
});

test('LRU eviction closes the evicted transport and swallows a rejected close', async () => {
	const now = Date.now();
	let closed = 0;
	const rejecting = {
		close() {
			closed += 1;
			return Promise.reject(new Error('close failed'));
		}
	} as unknown as WebStandardStreamableHTTPServerTransport;
	registerTransport('oldest', rejecting, now);
	for (let i = 0; i < 999; i++) registerTransport(`s${i}`, stub, now + 1 + i);
	expect(getMcpTransportCount()).toBe(1000);

	registerTransport('newest', stub, now + 2000);

	expect(closed).toBe(1);
	expect(getMcpTransportCount()).toBe(1000);
	expect(getTransport('oldest', undefined)).toBeUndefined();
	expect(getTransport('newest')).toBe(stub);
	await Promise.resolve();
});

test('registerTransport evicts the least-recently-used session rather than the first-inserted active one', () => {
	for (let i = 0; i < 1000; i++) registerTransport(`s${i}`, stub);

	expect(getTransport('s0')).toBe(stub);

	registerTransport('s1000', stub);

	expect(getTransport('s0')).toBe(stub);
	expect(getTransport('s1')).toBeUndefined();
});
