import { afterEach, beforeEach, describe, test, expect, vi } from 'vitest';
import type { KitDatabase } from '@visorcraft/mongreldb-kit';

const ctx = vi.hoisted(() => ({ kit: null as unknown as KitDatabase }));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

import { GET } from './+server';
import { GET as getProtectedResource } from '../oauth-protected-resource/mcp/+server';
import { updateSettings } from '$lib/server/settings';

beforeEach(() => vi.stubEnv('ORIGIN', undefined));
afterEach(() => vi.unstubAllEnvs());

describe('.well-known/oauth-authorization-server', () => {
	test('exposes OAuth endpoints and links MCP metadata', async () => {
		const res = await GET({ url: new URL('https://roamarr.example.com/.well-known/oauth-authorization-server') } as any);
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.issuer).toBe('https://roamarr.example.com');
		expect(body.authorization_endpoint).toBe('https://roamarr.example.com/oauth/authorize');
		expect(body.token_endpoint).toBe('https://roamarr.example.com/oauth/token');
		expect(body.registration_endpoint).toBe('https://roamarr.example.com/oauth/register');
		expect(body.mcp_endpoint).toBe('https://roamarr.example.com/mcp');
		expect(body.mcp_metadata_endpoint).toBe('https://roamarr.example.com/.well-known/mcp.json');
		expect(body.scopes_supported).toContain('trips:read');
		expect(body.code_challenge_methods_supported).toEqual(['S256']);
		expect(body.token_endpoint_auth_methods_supported).toEqual(['client_secret_post', 'client_secret_basic', 'none']);
	});

	test.each([false, true])('advertises scopes with allowMcpPii=%s at the configured origin', async (allowMcpPii) => {
		updateSettings({ allowMcpPii });
		vi.stubEnv('ORIGIN', 'https://public.example/');
		const res = await GET({ url: new URL('http://internal/.well-known/oauth-authorization-server') } as any);
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.issuer).toBe('https://public.example');
		expect(body.token_endpoint).toBe('https://public.example/oauth/token');
		expect(body.scopes_supported.includes('private-details:read')).toBe(allowMcpPii);
	});
});

describe('.well-known/oauth-protected-resource/mcp', () => {
	test.each([
		{ allowMcpPii: false, override: undefined, origin: 'http://internal' },
		{ allowMcpPii: true, override: 'https://public.example/', origin: 'https://public.example' }
	])('describes the MCP resource at $origin with allowMcpPii=$allowMcpPii', async ({ allowMcpPii, override, origin }) => {
		updateSettings({ allowMcpPii });
		vi.stubEnv('ORIGIN', override);
		const res = await getProtectedResource({ url: new URL('http://internal/.well-known/oauth-protected-resource/mcp') } as any);
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.resource).toBe(`${origin}/mcp`);
		expect(body.authorization_servers).toEqual([origin]);
		expect(body.bearer_methods_supported).toEqual(['header']);
		expect(body.scopes_supported).toContain('trips:read');
		expect(body.scopes_supported.includes('private-details:read')).toBe(allowMcpPii);
	});
});
