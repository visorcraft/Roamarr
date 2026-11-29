import { afterEach, beforeEach, describe, test, expect, vi } from 'vitest';
import type { KitDatabase } from '@visorcraft/mongreldb-kit';

const ctx = vi.hoisted(() => ({ kit: null as unknown as KitDatabase }));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

import { GET } from './+server';
import { appInfo } from '$lib/appInfo';
import { updateSettings } from '$lib/server/settings';

describe('.well-known/mcp.json', () => {
	beforeEach(() => vi.stubEnv('ORIGIN', undefined));
	afterEach(() => vi.unstubAllEnvs());

	test('returns MCP server metadata with OAuth linkage', async () => {
		const res = await GET({ url: new URL('https://roamarr.example.com/.well-known/mcp.json') } as any);
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.name).toContain(appInfo.name);
		expect(body.version).toBe(appInfo.version);
		expect(body.endpoint).toBe('https://roamarr.example.com/mcp');
		expect(body.authentication.type).toBe('oauth2');
		expect(body.authentication.oauth_authorization_server).toBe(
			'https://roamarr.example.com/.well-known/oauth-authorization-server'
		);
		expect(body.capabilities.tools).toEqual({});
		expect(body.scopes_supported).toContain('trips:read');
		expect(body.scopes_supported).toContain('trips:write');
	});

	test.each([false, true])('advertises scopes with allowMcpPii=%s at the configured origin', async (allowMcpPii) => {
		updateSettings({ allowMcpPii });
		vi.stubEnv('ORIGIN', 'https://public.example/');
		const res = await GET({ url: new URL('http://internal/.well-known/mcp.json') } as any);
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.endpoint).toBe('https://public.example/mcp');
		expect(body.authentication.oauth_authorization_server).toBe(
			'https://public.example/.well-known/oauth-authorization-server'
		);
		expect(body.scopes_supported.includes('private-details:read')).toBe(allowMcpPii);
	});
});
