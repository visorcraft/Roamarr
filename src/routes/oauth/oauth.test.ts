import { describe, test, expect, beforeEach, vi } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import type { KitDatabase } from '@visorcraft/mongreldb-kit';

const ctx = vi.hoisted(() => ({ kit: null as unknown as KitDatabase }));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

import { load, actions } from './authorize/+page.server';
import { POST as tokenPost } from './token/+server';
import { POST as revokePost } from './revoke/+server';
import { POST as registerPost } from './register/+server';
import { GET as discoveryGet } from '../.well-known/oauth-authorization-server/+server';
import {
	createClient,
	claimDynamicClient,
	createAuthorizationCode,
	verifyAccessToken,
	getAvailableScopes,
	getClient,
	type Scope
} from '$lib/server/oauth';
import { eq as kitEq } from '@visorcraft/mongreldb-kit';
import { updateSettings } from '$lib/server/settings';
import { oauthTokens, oauthClients, oauthCodes } from '$lib/server/db/mongrelSchema';
import { makeUser } from '../../../tests/helpers';
import { resetRateLimit } from '$lib/server/rateLimit';

function pkcePair() {
	const verifier = randomBytes(32).toString('base64url');
	const challenge = createHash('sha256').update(verifier).digest('base64url');
	return { verifier, challenge };
}

function makeLocals(user: { id: number; email: string }) {
	return { user } as App.Locals;
}

describe('oauth routes', () => {
	let user: { id: number; email: string };

	beforeEach(() => {
		resetRateLimit();
		ctx.kit.deleteFrom(oauthTokens).executeSync();
		ctx.kit.deleteFrom(oauthClients).executeSync();
		updateSettings({ oauthClientAllowList: null, allowUserMcpClients: true, allowMcpPii: false });
		user = makeUser(ctx.kit);
	});

	describe('dynamic client registration', () => {
		test('registers a public PKCE client', async () => {
			const request = new Request('http://localhost/oauth/register', {
				method: 'POST', headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ client_name: 'Open WebUI', redirect_uris: ['https://webui.example.com/oauth/callback'], token_endpoint_auth_method: 'none', scope: 'trips:read' })
			});
			const response = await registerPost({ request, getClientAddress: () => '127.0.0.1' } as any);
			expect(response.status).toBe(201);
			const body = await response.json();
			expect(body).toMatchObject({ client_name: 'Open WebUI', redirect_uris: ['https://webui.example.com/oauth/callback'], token_endpoint_auth_method: 'none', scope: 'trips:read' });
			expect(body.client_id).toBeTruthy();
			expect(body.client_secret).toBeUndefined();
			expect(ctx.kit.selectFrom(oauthClients).executeSync()).toHaveLength(1);
			claimDynamicClient(body.client_id, user.id);
			expect(ctx.kit.selectFrom(oauthClients).executeSync()[0].created_by_user_id).toBe(BigInt(user.id));
		});

		test('rejects insecure non-loopback callbacks', async () => {
			const request = new Request('http://localhost/oauth/register', {
				method: 'POST', headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ redirect_uris: ['http://webui.example.com/callback'] })
			});
			const response = await registerPost({ request, getClientAddress: () => '127.0.0.1' } as any);
			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({ error: 'invalid_redirect_uri' });
		});

		test('registers a public PKCE client with a reverse-DNS custom scheme redirect URI', async () => {
			const request = new Request('http://localhost/oauth/register', {
				method: 'POST', headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					client_name: 'Roamarr Mobile',
					redirect_uris: ['com.roamarr.mobile://oauth'],
					token_endpoint_auth_method: 'none',
					scope: 'trips:read trips:write'
				})
			});
			const response = await registerPost({ request, getClientAddress: () => '127.0.0.1' } as any);
			expect(response.status).toBe(201);
			const body = await response.json();
			expect(body.redirect_uris).toEqual(['com.roamarr.mobile://oauth']);
			expect(body.token_endpoint_auth_method).toBe('none');
			expect(body.client_secret).toBeUndefined();
		});

		test('rejects a custom scheme redirect URI for confidential clients', async () => {
			const request = new Request('http://localhost/oauth/register', {
				method: 'POST', headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					redirect_uris: ['com.roamarr.mobile://oauth'],
					token_endpoint_auth_method: 'client_secret_post'
				})
			});
			const response = await registerPost({ request, getClientAddress: () => '127.0.0.1' } as any);
			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({ error: 'invalid_redirect_uri' });
		});

		test('rejects a custom scheme without a reverse-DNS dot', async () => {
			const request = new Request('http://localhost/oauth/register', {
				method: 'POST', headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					redirect_uris: ['myapp://callback'],
					token_endpoint_auth_method: 'none'
				})
			});
			const response = await registerPost({ request, getClientAddress: () => '127.0.0.1' } as any);
			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({ error: 'invalid_redirect_uri' });
		});

		test('rejects dangerous schemes regardless of public/confidential status', async () => {
			for (const uri of ['javascript://alert', 'data:text/html,<x>', 'file:///etc/passwd']) {
				const request = new Request('http://localhost/oauth/register', {
					method: 'POST', headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ redirect_uris: [uri], token_endpoint_auth_method: 'none' })
				});
				const response = await registerPost({ request, getClientAddress: () => '127.0.0.1' } as any);
				expect(response.status).toBe(400);
				expect(await response.json()).toMatchObject({ error: 'invalid_redirect_uri' });
			}
		});

		test('rejects a custom scheme redirect URI carrying credentials or a fragment', async () => {
			for (const uri of ['com.roamarr.mobile://user:pass@oauth', 'com.roamarr.mobile://oauth#frag']) {
				const request = new Request('http://localhost/oauth/register', {
					method: 'POST', headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ redirect_uris: [uri], token_endpoint_auth_method: 'none' })
				});
				const response = await registerPost({ request, getClientAddress: () => '127.0.0.1' } as any);
				expect(response.status).toBe(400);
				expect(await response.json()).toMatchObject({ error: 'invalid_redirect_uri' });
			}
		});

		test('rejects registration when user MCP clients are disabled', async () => {
			updateSettings({ allowUserMcpClients: false });
			const request = new Request('http://localhost/oauth/register', {
				method: 'POST', headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ redirect_uris: ['https://webui.example.com/callback'] })
			});
			const response = await registerPost({ request, getClientAddress: () => '127.0.0.1' } as any);
			expect(response.status).toBe(403);
		});

		test('omitted scope strips admin scopes and returns the stored list', async () => {
			const response = await registerPost({
				request: new Request('http://localhost/oauth/register', {
					method: 'POST', headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ client_name: 'Wide', redirect_uris: ['https://app.example/cb'] })
				}),
				getClientAddress: () => '127.0.0.1'
			} as any);
			expect(response.status).toBe(201);
			const body = await response.json();
			const stored = getClient(body.client_id);
			const expected = getAvailableScopes().filter((scope) => !scope.startsWith('admin:'));
			expect(stored?.scopes).toEqual(expected);
			expect(body.scope).toBe(expected.join(' '));
			expect(body.scope.split(' ')).not.toContain('admin:read');
			expect(body.scope.split(' ')).not.toContain('admin:write');
			expect(body.redirect_uris).toEqual(['https://app.example/cb']);
		});

		test('mixed scope strips admin scopes and returns the remainder', async () => {
			const response = await registerPost({
				request: new Request('http://localhost/oauth/register', {
					method: 'POST', headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						redirect_uris: ['https://app.example/cb'],
						scope: 'trips:read admin:write segments:read admin:read'
					})
				}),
				getClientAddress: () => '127.0.0.1'
			} as any);
			expect(response.status).toBe(201);
			const body = await response.json();
			expect(body.scope).toBe('trips:read segments:read');
			expect(getClient(body.client_id)?.scopes).toEqual(['trips:read', 'segments:read']);
		});

		test('admin-only scope is rejected', async () => {
			const response = await registerPost({
				request: new Request('http://localhost/oauth/register', {
					method: 'POST', headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						redirect_uris: ['https://app.example/cb'],
						scope: 'admin:read admin:write'
					})
				}),
				getClientAddress: () => '127.0.0.1'
			} as any);
			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({
				error: 'invalid_client_metadata',
				error_description: 'At least one scope is required'
			});
		});

		test('accepts client_secret_basic and rejects a custom-scheme redirect', async () => {
			const ok = await registerPost({
				request: new Request('http://localhost/oauth/register', {
					method: 'POST', headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						client_name: 'Basic client',
						redirect_uris: ['https://app.example/cb'],
						token_endpoint_auth_method: 'client_secret_basic',
						scope: 'trips:read'
					})
				}),
				getClientAddress: () => '127.0.0.1'
			} as any);
			expect(ok.status).toBe(201);
			const body = await ok.json();
			expect(body.client_secret).toBeTruthy();
			expect(body.token_endpoint_auth_method).toBe('client_secret_basic');
			expect(getClient(body.client_id)?.isConfidential).toBe(true);

			const rejected = await registerPost({
				request: new Request('http://localhost/oauth/register', {
					method: 'POST', headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						redirect_uris: ['com.example.app:/oauth'],
						token_endpoint_auth_method: 'client_secret_basic'
					})
				}),
				getClientAddress: () => '127.0.0.1'
			} as any);
			expect(rejected.status).toBe(400);
			expect(await rejected.json()).toMatchObject({ error: 'invalid_redirect_uri' });
		});
	});

	test('discovery advertises client_secret_basic', async () => {
		const res = await discoveryGet({ url: new URL('https://roamarr.example/.well-known/oauth-authorization-server') } as any);
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.token_endpoint_auth_methods_supported).toEqual(['client_secret_post', 'client_secret_basic', 'none']);
	});

	describe('authorize', () => {
		function makeClient(opts: { scopes?: Scope[]; isPublic?: boolean } = {}) {
			return createClient(user.id, {
				clientName: 'Test',
				redirectUris: ['https://app.example/cb'],
				scopes: opts.scopes ?? (['trips:read', 'places:read'] as Scope[]),
				isPublic: opts.isPublic
			});
		}

		test('load renders consent screen for a valid request', async () => {
			const { client } = makeClient();
			const { challenge } = pkcePair();
			const url = new URL('http://localhost/oauth/authorize');
			url.searchParams.set('response_type', 'code');
			url.searchParams.set('client_id', client.clientId);
			url.searchParams.set('redirect_uri', client.redirectUris[0]);
			url.searchParams.set('scope', 'trips:read places:read');
			url.searchParams.set('code_challenge', challenge);
			url.searchParams.set('code_challenge_method', 'S256');
			url.searchParams.set('state', 'xyz');

			const result = (await load({
				locals: makeLocals(user),
				url,
				getClientAddress: () => '127.0.0.1'
			} as any)) as {
				client: { clientId: string };
				scopes: string[];
				state: string;
			};
			expect(result.client.clientId).toBe(client.clientId);
			expect(result.scopes).toEqual(['trips:read', 'places:read']);
			expect(result.state).toBe('xyz');
		});

		test('private details require both admin enablement and user approval', async () => {
			updateSettings({ allowMcpPii: true });
			const { client } = makeClient({
				scopes: ['trips:read', 'private-details:read']
			});
			const { challenge } = pkcePair();
			const url = new URL('http://localhost/oauth/authorize');
			url.searchParams.set('response_type', 'code');
			url.searchParams.set('client_id', client.clientId);
			url.searchParams.set('redirect_uri', client.redirectUris[0]);
			url.searchParams.set('scope', 'trips:read private-details:read');
			url.searchParams.set('code_challenge', challenge);
			url.searchParams.set('code_challenge_method', 'S256');

			const enabled = await load({
				locals: makeLocals(user),
				url,
				getClientAddress: () => '127.0.0.1'
			} as any) as { scopes: Scope[]; privateDetailsRequested: boolean };
			expect(enabled.scopes).toEqual(['trips:read']);
			expect(enabled.privateDetailsRequested).toBe(true);

			const form = new FormData();
			form.set('client_id', client.clientId);
			form.set('redirect_uri', client.redirectUris[0]);
			form.set('code_challenge', challenge);
			form.set('scopes', 'trips:read');
			await expect(actions.approve({
				locals: makeLocals(user),
				request: { formData: async () => form },
				getClientAddress: () => '127.0.0.1'
			} as any)).rejects.toMatchObject({ status: 302 });
			const firstCode = ctx.kit.selectFrom(oauthCodes)
				.where(kitEq(oauthCodes.client_id, client.clientId))
				.executeSync()[0];
			expect(JSON.parse(firstCode.scopes as string)).toEqual(['trips:read']);

			form.append('scopes', 'private-details:read');
			await expect(actions.approve({
				locals: makeLocals(user),
				request: { formData: async () => form },
				getClientAddress: () => '127.0.0.2'
			} as any)).rejects.toMatchObject({ status: 302 });
			const codeRows = ctx.kit.selectFrom(oauthCodes)
				.where(kitEq(oauthCodes.client_id, client.clientId))
				.executeSync();
			expect(JSON.parse(codeRows.at(-1)!.scopes as string)).toEqual([
				'trips:read',
				'private-details:read'
			]);

			updateSettings({ allowMcpPii: false });
			const disabled = await load({
				locals: makeLocals(user),
				url,
				getClientAddress: () => '127.0.0.3'
			} as any) as { scopes: Scope[]; privateDetailsRequested: boolean };
			expect(disabled.scopes).toEqual(['trips:read']);
			expect(disabled.privateDetailsRequested).toBe(false);
		});

		test('load redirects unauthenticated users to login preserving the request URL', () => {
			const url = new URL('http://localhost/oauth/authorize');
			url.searchParams.set('response_type', 'code');
			url.searchParams.set('client_id', 'unknown');
			url.searchParams.set('redirect_uri', 'https://app.example/cb');
			url.searchParams.set('scope', 'trips:read');
			url.searchParams.set('code_challenge', 'challenge');
			url.searchParams.set('code_challenge_method', 'S256');
			url.searchParams.set('state', 'xyz');

			try {
				load({
					locals: {},
					url,
					getClientAddress: () => '127.0.0.1'
				} as any);
				expect.fail('expected load to redirect unauthenticated users');
			} catch (e: any) {
				expect(e.status).toBe(302);
				expect(e.location).toBe(`/login?next=${encodeURIComponent(url.pathname + url.search)}`);
			}
		});

		test('approve action issues a code and redirects', async () => {
			const { client } = makeClient();
			const { challenge } = pkcePair();
			const form = new FormData();
			form.set('client_id', client.clientId);
			form.set('redirect_uri', client.redirectUris[0]);
			form.set('code_challenge', challenge);
			form.set('state', 'xyz');
			form.set('scopes', 'trips:read');

			const event: any = {
				locals: makeLocals(user),
				request: { formData: async () => form },
				getClientAddress: () => '127.0.0.1'
			};

			await expect(actions.approve(event)).rejects.toSatisfy((e: any) => {
				expect(e.status).toBe(302);
				expect(e.location).toMatch(/^https:\/\/app\.example\/cb\?code=/);
				expect(e.location).toContain('state=xyz');
				return true;
			});
		});

		test.each([
			{ role: 'user', expected: ['trips:read'] },
			{ role: 'admin', expected: ['trips:read', 'admin:read', 'admin:write'] }
		])('consent limits admin scopes for role $role', async ({ role, expected }) => {
			const scopes: Scope[] = ['trips:read', 'admin:read', 'admin:write'];
			const { client } = createClient(makeUser(ctx.kit, { role: 'admin' }).id, {
				clientName: 'Admin registered',
				redirectUris: ['https://app.example/cb'],
				scopes
			});
			const { challenge } = pkcePair();
			const params = {
				client_id: client.clientId,
				redirect_uri: client.redirectUris[0],
				code_challenge: challenge
			};
			const url = new URL('http://localhost/oauth/authorize');
			url.search = new URLSearchParams({
				...params,
				response_type: 'code',
				code_challenge_method: 'S256',
				scope: scopes.join(' ')
			}).toString();
			const event = {
				locals: makeLocals(makeUser(ctx.kit, { role })),
				getClientAddress: () => '127.0.0.1'
			};
			expect(await load({ ...event, url } as any)).toMatchObject({ scopes: expected });

			const form = new FormData();
			for (const [key, value] of Object.entries(params)) form.set(key, value);
			for (const scope of scopes) form.append('scopes', scope);
			await expect(actions.approve({
				...event,
				request: { formData: async () => form }
			} as any)).rejects.toMatchObject({ status: 302 });
			const [code] = ctx.kit.selectFrom(oauthCodes)
				.where(kitEq(oauthCodes.client_id, client.clientId))
				.executeSync();
			expect(JSON.parse(code.scopes as string)).toEqual(expected);
		});

		test.each([
			['missing challenge', null, 'trips:read', 'code_challenge is required'],
			['empty challenge', '', 'trips:read', 'code_challenge is required'],
			['no scopes', 'challenge', null, 'At least one valid scope is required'],
			['only disallowed scopes', 'challenge', 'admin:read admin:write', 'At least one valid scope is required']
		])('approve rejects %s without claiming the client or issuing a code', async (_label, challenge, scopes, message) => {
			const { client } = createClient(null, {
				clientName: 'Unclaimed',
				redirectUris: ['https://app.example/cb'],
				scopes: ['trips:read', 'admin:read', 'admin:write'],
				isPublic: true
			});
			const form = new FormData();
			form.set('client_id', client.clientId);
			form.set('redirect_uri', client.redirectUris[0]);
			if (challenge !== null) form.set('code_challenge', challenge);
			if (scopes !== null) form.set('scopes', scopes);

			await expect(actions.approve({
				locals: makeLocals(user),
				request: { formData: async () => form },
				getClientAddress: () => '127.0.0.1'
			} as any)).rejects.toMatchObject({ status: 400, body: { message } });
			const [stored] = ctx.kit.selectFrom(oauthClients)
				.where(kitEq(oauthClients.client_id, client.clientId))
				.executeSync();
			expect(stored.created_by_user_id).toBeNull();
			expect(ctx.kit.selectFrom(oauthCodes)
				.where(kitEq(oauthCodes.client_id, client.clientId))
				.executeSync()).toHaveLength(0);
		});

		test('approve action preserves all multi-value scopes (regression: getAll, not get)', async () => {
			const { client, plaintextSecret } = makeClient({
				scopes: ['trips:read', 'trips:write', 'places:write'],
				isPublic: false
			});
			const { challenge, verifier } = pkcePair();
			const form = new FormData();
			form.set('client_id', client.clientId);
			form.set('redirect_uri', client.redirectUris[0]);
			form.set('code_challenge', challenge);
			form.set('state', 'xyz');
			// Form posts each scope as a separate field — must be collected with getAll,
			// not collapsed by .get() which only returns the first.
			form.append('scopes', 'trips:read');
			form.append('scopes', 'trips:write');
			form.append('scopes', 'places:write');

			const event: any = {
				locals: makeLocals(user),
				request: { formData: async () => form },
				getClientAddress: () => '127.0.0.1'
			};

			let location: string | undefined;
			try {
				await actions.approve(event);
			} catch (e: any) {
				location = e.location;
			}
			const code = new URL(location!).searchParams.get('code');
			expect(code).toBeTruthy();

			// Exchange code; verify the issued token carries all three scopes, not just the first.
			const tokenRes = await tokenPost({
				request: new Request('http://localhost/oauth/token', {
					method: 'POST',
					body: new URLSearchParams({
						grant_type: 'authorization_code',
						code: code!,
						client_id: client.clientId,
						client_secret: plaintextSecret!,
						code_verifier: verifier
					})
				}),
				getClientAddress: () => '127.0.0.1'
			} as any);
			const tokenBody = await tokenRes.json();
			expect(tokenBody.scope).toBe('trips:read trips:write places:write');
		});

		test('deny action redirects with access_denied', async () => {
			const { client } = makeClient();
			const form = new FormData();
			form.set('client_id', client.clientId);
			form.set('redirect_uri', client.redirectUris[0]);
			form.set('state', 'xyz');

			const event: any = {
				locals: makeLocals(user),
				request: { formData: async () => form },
				getClientAddress: () => '127.0.0.1'
			};

			await expect(actions.deny(event)).rejects.toSatisfy((e: any) => {
				expect(e.status).toBe(302);
				expect(e.location).toBe('https://app.example/cb?error=access_denied&state=xyz');
				return true;
			});
		});

		test('deny action rejects a missing or empty client_id', async () => {
			const { client } = makeClient();
			for (const clientId of [undefined, ''] as const) {
				const form = new FormData();
				if (clientId !== undefined) form.set('client_id', clientId);
				form.set('redirect_uri', client.redirectUris[0]);
				form.set('state', 'xyz');
				try {
					await actions.deny({
						locals: makeLocals(user),
						request: { formData: async () => form },
						getClientAddress: () => '127.0.0.1'
					} as any);
					expect.fail('expected deny to reject a missing client_id');
				} catch (e: any) {
					expect(e.status).toBe(400);
				}
			}
		});

		test('deny action requires a signed-in user', async () => {
			const { client } = makeClient();
			const form = new FormData();
			form.set('client_id', client.clientId);
			form.set('redirect_uri', client.redirectUris[0]);
			try {
				await actions.deny({
					locals: {},
					request: { formData: async () => form },
					getClientAddress: () => '127.0.0.1'
				} as any);
				expect.fail('expected deny to reject an anonymous user');
			} catch (e: any) {
				expect(e.status).toBe(401);
			}
		});

		test('deny action rejects a client that is not on the admin allow-list', async () => {
			const { client } = makeClient();
			updateSettings({ oauthClientAllowList: ['some-other-client'] });
			const form = new FormData();
			form.set('client_id', client.clientId);
			form.set('redirect_uri', client.redirectUris[0]);
			try {
				await actions.deny({
					locals: makeLocals(user),
					request: { formData: async () => form },
					getClientAddress: () => '127.0.0.1'
				} as any);
				expect.fail('expected deny to reject an unlisted client');
			} catch (e: any) {
				expect(e.status).toBe(400);
				expect(e.body?.message ?? e.message).toMatch(/allow-list/i);
			}
		});

		test('deny action rejects an unregistered redirect_uri', async () => {
			const { client } = makeClient();
			const form = new FormData();
			form.set('client_id', client.clientId);
			form.set('redirect_uri', 'https://evil.example/cb');
			try {
				await actions.deny({
					locals: makeLocals(user),
					request: { formData: async () => form },
					getClientAddress: () => '127.0.0.1'
				} as any);
				expect.fail('expected deny to reject an unregistered redirect_uri');
			} catch (e: any) {
				expect(e.status).toBe(400);
				expect(e.body?.message ?? e.message).toMatch(/redirect_uri mismatch/);
			}
		});

		test('load rejects a client that is not on the admin allow-list', async () => {
			const { client } = makeClient();
			updateSettings({ oauthClientAllowList: ['some-other-client'] });

			const { challenge } = pkcePair();
			const url = new URL('http://localhost/oauth/authorize');
			url.searchParams.set('response_type', 'code');
			url.searchParams.set('client_id', client.clientId);
			url.searchParams.set('redirect_uri', client.redirectUris[0]);
			url.searchParams.set('scope', 'trips:read');
			url.searchParams.set('code_challenge', challenge);
			url.searchParams.set('code_challenge_method', 'S256');

			try {
				await load({
					locals: makeLocals(user),
					url,
					getClientAddress: () => '127.0.0.1'
				} as any);
				expect.fail('expected load to reject unlisted client');
			} catch (e: any) {
				expect(e.status).toBe(400);
				expect(e.body?.message ?? e.message).toMatch(/allow-list/i);
			}
		});

		test('approve action rejects a client that is not on the admin allow-list', async () => {
			const { client } = makeClient();
			updateSettings({ oauthClientAllowList: ['some-other-client'] });
			const { challenge } = pkcePair();
			const form = new FormData();
			form.set('client_id', client.clientId);
			form.set('redirect_uri', client.redirectUris[0]);
			form.set('code_challenge', challenge);
			form.set('scopes', 'trips:read');

			try {
				await actions.approve({
					locals: makeLocals(user),
					request: { formData: async () => form },
					getClientAddress: () => '127.0.0.1'
				} as any);
				expect.fail('expected approve to reject unlisted client');
			} catch (e: any) {
				expect(e.status).toBe(400);
				expect(e.body?.message ?? e.message).toMatch(/allow-list/i);
			}
		});

		test('load is rate limited after repeated requests', async () => {
			const { client } = makeClient();
			const { challenge } = pkcePair();
			const ip = '9.9.9.9';

			for (let i = 0; i < 12; i++) {
				const url = new URL('http://localhost/oauth/authorize');
				url.searchParams.set('response_type', 'code');
				url.searchParams.set('client_id', client.clientId);
				url.searchParams.set('redirect_uri', client.redirectUris[0]);
				url.searchParams.set('scope', 'trips:read');
				url.searchParams.set('code_challenge', challenge);
				url.searchParams.set('code_challenge_method', 'S256');
				try {
					await load({ locals: makeLocals(user), url, getClientAddress: () => ip } as any);
				} catch {
					/* expected once limit kicks in */
				}
			}

			try {
				await load({ locals: makeLocals(user), url: new URL('http://localhost/oauth/authorize'), getClientAddress: () => ip } as any);
				expect.fail('expected load to be rate limited');
			} catch (e: any) {
				expect(e.status).toBe(429);
			}
		});

		test('deny action is rate limited after repeated requests', async () => {
			const { client } = makeClient();
			const ip = '9.9.9.8';

			for (let i = 0; i < 12; i++) {
				const form = new FormData();
				form.set('client_id', client.clientId);
				form.set('redirect_uri', client.redirectUris[0]);
				form.set('state', 'xyz');
				try {
					await actions.deny({
						locals: makeLocals(user),
						request: { formData: async () => form },
						getClientAddress: () => ip
					} as any);
				} catch {
					/* expected once limit kicks in */
				}
			}

			const form = new FormData();
			form.set('client_id', client.clientId);
			form.set('redirect_uri', client.redirectUris[0]);
			form.set('state', 'xyz');
			const result = await actions.deny({
				locals: makeLocals(user),
				request: { formData: async () => form },
				getClientAddress: () => ip
			} as any);
			expect(result?.status).toBe(429);
		});
	});

	describe('token', () => {
		function issueCode(scopes: string[] = ['trips:read']) {
			const { client, plaintextSecret } = createClient(user.id, {
				clientName: 'Token Test',
				redirectUris: ['https://app.example/cb'],
				scopes: scopes as any
			});
			const { verifier, challenge } = pkcePair();
			const { code } = createAuthorizationCode({
				userId: user.id,
				clientId: client.clientId,
				scopes: scopes as any,
				codeChallenge: challenge,
				redirectUri: client.redirectUris[0]
			});
			return { client, plaintextSecret, verifier, code };
		}

		test('authorization_code exchange issues tokens', async () => {
			const { client, plaintextSecret, verifier, code } = issueCode();
			const form = new URLSearchParams();
			form.set('grant_type', 'authorization_code');
			form.set('code', code);
			form.set('client_id', client.clientId);
			form.set('client_secret', plaintextSecret!);
			form.set('code_verifier', verifier);

			const res = await tokenPost({
				request: new Request('http://localhost/oauth/token', {
					method: 'POST',
					body: form,
					headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
				}),
				getClientAddress: () => '127.0.0.1'
			} as any);

			expect(res.status).toBe(200);
			const body = await res.json();
			// RFC 6749 §5.1: snake_case wire format.
			expect(body.access_token).toBeDefined();
			expect(body.refresh_token).toBeDefined();
			expect(body.token_type).toBe('Bearer');
			expect(typeof body.expires_in).toBe('number');
			expect(verifyAccessToken(body.access_token)?.userId).toBe(user.id);
		});

		test('token response uses RFC 6749 §5.1 snake_case keys (no camelCase leakage)', async () => {
			const { client, plaintextSecret, verifier, code } = issueCode();
			const form = new URLSearchParams();
			form.set('grant_type', 'authorization_code');
			form.set('code', code);
			form.set('client_id', client.clientId);
			form.set('client_secret', plaintextSecret!);
			form.set('code_verifier', verifier);

			const res = await tokenPost({
				request: new Request('http://localhost/oauth/token', {
					method: 'POST',
					body: form,
					headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
				}),
				getClientAddress: () => '127.0.0.1'
			} as any);

			const body = await res.json();
			// Wire surface must match RFC exactly; camelCase is internal-only.
			expect(Object.keys(body).sort()).toEqual(
				['access_token', 'expires_in', 'refresh_token', 'scope', 'token_type'].sort()
			);
		});

		test('refresh_token rotates the token', async () => {
			const { client, plaintextSecret, verifier, code } = issueCode();
			const first = await tokenPost({
				request: new Request('http://localhost/oauth/token', {
					method: 'POST',
					body: new URLSearchParams({
						grant_type: 'authorization_code',
						code,
						client_id: client.clientId,
						client_secret: plaintextSecret!,
						code_verifier: verifier
					})
				}),
				getClientAddress: () => '127.0.0.1'
			} as any);
			const { refresh_token: refreshToken } = await first.json();

			const second = await tokenPost({
				request: new Request('http://localhost/oauth/token', {
					method: 'POST',
					body: new URLSearchParams({
						grant_type: 'refresh_token',
						refresh_token: refreshToken,
						client_id: client.clientId,
						client_secret: plaintextSecret!
					})
				}),
				getClientAddress: () => '127.0.0.1'
			} as any);

			expect(second.status).toBe(200);
			const body = await second.json();
			expect(verifyAccessToken(body.access_token)?.userId).toBe(user.id);
		});

		function expectNoStore(res: Response) {
			expect(res.headers.get('cache-control')).toBe('no-store');
			expect(res.headers.get('pragma')).toBe('no-cache');
		}

		function basicHeader(clientId: string, clientSecret: string) {
			return `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString('base64')}`;
		}

		test('token responses send no-store and no-cache', async () => {
			const { client, plaintextSecret, verifier, code } = issueCode();
			const ok = await tokenPost({
				request: new Request('http://localhost/oauth/token', {
					method: 'POST',
					body: new URLSearchParams({
						grant_type: 'authorization_code',
						code,
						client_id: client.clientId,
						client_secret: plaintextSecret!,
						code_verifier: verifier
					})
				}),
				getClientAddress: () => '127.0.0.1'
			} as any);
			expect(ok.status).toBe(200);
			expectNoStore(ok);

			const bad = await tokenPost({
				request: new Request('http://localhost/oauth/token', {
					method: 'POST',
					body: new URLSearchParams({ grant_type: 'nope' })
				}),
				getClientAddress: () => '127.0.0.1'
			} as any);
			expect(bad.status).toBe(400);
			expect(await bad.json()).toEqual({ error: 'unsupported_grant_type' });
			expectNoStore(bad);
		});

		test('a non-form body is invalid_request', async () => {
			const res = await tokenPost({
				request: new Request('http://localhost/oauth/token', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: '{}'
				}),
				getClientAddress: () => '127.0.0.1'
			} as any);
			expect(res.status).toBe(400);
			expect(await res.json()).toEqual({ error: 'invalid_request' });
			expectNoStore(res);
		});

		test('Basic client authentication exchanges and refreshes URL-encoded credentials', async () => {
			const { client, plaintextSecret } = createClient(user.id, {
				clientId: 'app id',
				clientName: 'Basic',
				redirectUris: ['https://app.example/cb'],
				scopes: ['trips:read']
			});
			const { verifier, challenge } = pkcePair();
			const { code } = createAuthorizationCode({
				userId: user.id,
				clientId: client.clientId,
				scopes: ['trips:read'],
				codeChallenge: challenge,
				redirectUri: client.redirectUris[0]
			});
			const exchanged = await tokenPost({
				request: new Request('http://localhost/oauth/token', {
					method: 'POST',
					headers: { authorization: basicHeader(client.clientId, plaintextSecret!) },
					body: new URLSearchParams({
						grant_type: 'authorization_code',
						code,
						client_id: client.clientId,
						code_verifier: verifier
					})
				}),
				getClientAddress: () => '127.0.0.1'
			} as any);
			expect(exchanged.status).toBe(200);
			expectNoStore(exchanged);
			const first = await exchanged.json();
			expect(verifyAccessToken(first.access_token)?.userId).toBe(user.id);

			const plusHeader = `Basic ${Buffer.from(`app+id:${plaintextSecret}`).toString('base64')}`;
			const refreshed = await tokenPost({
				request: new Request('http://localhost/oauth/token', {
					method: 'POST',
					headers: { authorization: plusHeader },
					body: new URLSearchParams({
						grant_type: 'refresh_token',
						refresh_token: first.refresh_token
					})
				}),
				getClientAddress: () => '127.0.0.1'
			} as any);
			expect(refreshed.status).toBe(200);
			expectNoStore(refreshed);
			const second = await refreshed.json();
			expect(verifyAccessToken(second.access_token)?.userId).toBe(user.id);
			expect(verifyAccessToken(first.access_token)).toBeNull();
		});

		test('rejects mismatched or duplicated client authentication', async () => {
			const { client, plaintextSecret, verifier, code } = issueCode();
			const mismatch = await tokenPost({
				request: new Request('http://localhost/oauth/token', {
					method: 'POST',
					headers: { authorization: basicHeader(client.clientId, plaintextSecret!) },
					body: new URLSearchParams({
						grant_type: 'authorization_code',
						code,
						client_id: 'other-client',
						code_verifier: verifier
					})
				}),
				getClientAddress: () => '127.0.0.1'
			} as any);
			expect(mismatch.status).toBe(400);
			expect(await mismatch.json()).toEqual({ error: 'invalid_request' });
			expectNoStore(mismatch);

			const both = await tokenPost({
				request: new Request('http://localhost/oauth/token', {
					method: 'POST',
					headers: { authorization: basicHeader(client.clientId, plaintextSecret!) },
					body: new URLSearchParams({
						grant_type: 'authorization_code',
						code,
						client_id: client.clientId,
						client_secret: plaintextSecret!,
						code_verifier: verifier
					})
				}),
				getClientAddress: () => '127.0.0.1'
			} as any);
			expect(both.status).toBe(400);
			expect(await both.json()).toEqual({ error: 'invalid_request' });
			expectNoStore(both);
		});

		test('rejects a malformed Basic header', async () => {
			for (const authorization of [
				'Basic !!!',
				`Basic ${Buffer.from('nocolon').toString('base64')}`,
				'Basic'
			]) {
				const res = await tokenPost({
					request: new Request('http://localhost/oauth/token', {
						method: 'POST',
						headers: { authorization },
						body: new URLSearchParams({ grant_type: 'authorization_code' })
					}),
					getClientAddress: () => '127.0.0.1'
				} as any);
				expect(res.status, authorization).toBe(400);
				expect(await res.json()).toEqual({ error: 'invalid_request' });
				expectNoStore(res);
			}
		});

		test('rate limiting blocks repeated requests', async () => {
			const ip = '9.9.9.9';
			for (let i = 0; i < 12; i++) {
				try {
					await tokenPost({
						request: new Request('http://localhost/oauth/token', { method: 'POST', body: new URLSearchParams() }),
						getClientAddress: () => ip
					} as any);
				} catch {
					/* earlier failures are expected for malformed requests */
				}
			}
			await expect(
				tokenPost({
					request: new Request('http://localhost/oauth/token', { method: 'POST', body: new URLSearchParams() }),
					getClientAddress: () => ip
				} as any)
			).rejects.toMatchObject({ status: 429 });
		});
	});

	describe('requires_reauth gate', () => {
		test('flagged client cannot exchange a code for tokens', async () => {
			const { client, plaintextSecret } = createClient(user.id, {
				clientName: 'Reauth Test',
				redirectUris: ['https://app.example/cb'],
				scopes: ['trips:read'] as Scope[]
			});
			// Manually flag the client (simulates post-migration state).
			ctx.kit
				.updateTable(oauthClients)
				.set({ requires_reauth: true })
				.where(kitEq(oauthClients.client_id, client.clientId))
				.executeSync();
			const { challenge, verifier } = pkcePair();
			const { code } = createAuthorizationCode({
				userId: user.id,
				clientId: client.clientId,
				scopes: ['trips:read'] as Scope[],
				codeChallenge: challenge,
				redirectUri: client.redirectUris[0]
			});
			const res = await tokenPost({
				request: new Request('http://localhost/oauth/token', {
					method: 'POST',
					body: new URLSearchParams({
						grant_type: 'authorization_code',
						code,
						client_id: client.clientId,
						client_secret: plaintextSecret!,
						code_verifier: verifier
					})
				}),
				getClientAddress: () => '127.0.0.1'
			} as any);
			expect(res.status).toBe(400);
			const body = await res.json();
			expect(body.error).toBe('invalid_client');
		});

		test('minted access token is rejected by verifyAccessToken once client is flagged', async () => {
			const { client, plaintextSecret } = createClient(user.id, {
				clientName: 'PreFlag Test',
				redirectUris: ['https://app.example/cb'],
				scopes: ['trips:read'] as Scope[]
			});
			const { challenge, verifier } = pkcePair();
			const { code } = createAuthorizationCode({
				userId: user.id,
				clientId: client.clientId,
				scopes: ['trips:read'] as Scope[],
				codeChallenge: challenge,
				redirectUri: client.redirectUris[0]
			});
			// Exchange while unflagged: succeeds and clears the flag.
			const res = await tokenPost({
				request: new Request('http://localhost/oauth/token', {
					method: 'POST',
					body: new URLSearchParams({
						grant_type: 'authorization_code',
						code,
						client_id: client.clientId,
						client_secret: plaintextSecret!,
						code_verifier: verifier
					})
				}),
				getClientAddress: () => '127.0.0.1'
			} as any);
			const ok = await res.json();
			expect(ok.access_token).toBeTruthy();
			// Now flag the client after token issue and verify the access token
			// is no longer honored.
			ctx.kit
				.updateTable(oauthClients)
				.set({ requires_reauth: true })
				.where(kitEq(oauthClients.client_id, client.clientId))
				.executeSync();
			expect(verifyAccessToken(ok.access_token)).toBeNull();
		});
	});

	describe('empty-scope clients are rejected at create time', () => {
		test('createClient with empty scopes throws', () => {
			expect(() =>
				createClient(user.id, {
					clientName: 'Empty',
					redirectUris: ['https://app.example/cb'],
					scopes: []
				})
			).toThrow(/at least one scope/i);
		});
	});

	describe('revoke', () => {
		test('authenticated session can revoke an owned token', async () => {
			const { client, plaintextSecret, verifier, code } = (() => {
				const { client: c, plaintextSecret: s } = createClient(user.id, {
					clientName: 'Revoke Test',
					redirectUris: ['https://app.example/cb'],
					scopes: ['trips:read']
				});
				const ver = randomBytes(32).toString('base64url');
				const chal = createHash('sha256').update(ver).digest('base64url');
				const { code: cd } = createAuthorizationCode({
					userId: user.id,
					clientId: c.clientId,
					scopes: ['trips:read'],
					codeChallenge: chal,
					redirectUri: c.redirectUris[0]
				});
				return { client: c, plaintextSecret: s, verifier: ver, code: cd };
			})();

			const tokenRes = await tokenPost({
				request: new Request('http://localhost/oauth/token', {
					method: 'POST',
					body: new URLSearchParams({
						grant_type: 'authorization_code',
						code,
						client_id: client.clientId,
						client_secret: plaintextSecret!,
						code_verifier: verifier
					})
				}),
				getClientAddress: () => '127.0.0.1'
			} as any);
			const { access_token: accessToken } = await tokenRes.json();
			expect(verifyAccessToken(accessToken)).not.toBeNull();

			const form = new FormData();
			form.set('token', accessToken);
			const res = await revokePost({
				request: new Request('http://localhost/oauth/revoke', { method: 'POST', body: form }),
				locals: makeLocals(user),
				getClientAddress: () => '127.0.0.1'
			} as any);

			expect(res.status).toBe(200);
			expect(verifyAccessToken(accessToken)).toBeNull();
		});

		test('bearer-authenticated revoke only revokes own token', async () => {
			const other = makeUser(ctx.kit);
			const { client, plaintextSecret, verifier, code } = (() => {
				const { client: c, plaintextSecret: s } = createClient(user.id, {
					clientName: 'Revoke Bearer Test',
					redirectUris: ['https://app.example/cb'],
					scopes: ['trips:read']
				});
				const ver = randomBytes(32).toString('base64url');
				const chal = createHash('sha256').update(ver).digest('base64url');
				const { code: cd } = createAuthorizationCode({
					userId: user.id,
					clientId: c.clientId,
					scopes: ['trips:read'],
					codeChallenge: chal,
					redirectUri: c.redirectUris[0]
				});
				return { client: c, plaintextSecret: s, verifier: ver, code: cd };
			})();

			const tokenRes = await tokenPost({
				request: new Request('http://localhost/oauth/token', {
					method: 'POST',
					body: new URLSearchParams({
						grant_type: 'authorization_code',
						code,
						client_id: client.clientId,
						client_secret: plaintextSecret!,
						code_verifier: verifier
					})
				}),
				getClientAddress: () => '127.0.0.1'
			} as any);
			const { access_token: accessToken } = await tokenRes.json();

			const form = new FormData();
			form.set('token', accessToken);
			const res = await revokePost({
				request: new Request('http://localhost/oauth/revoke', { method: 'POST', body: form }),
				locals: makeLocals(other),
				getClientAddress: () => '127.0.0.1'
			} as any);

			expect(res.status).toBe(400);
			expect(verifyAccessToken(accessToken)).not.toBeNull();
		});

		test('unauthenticated revoke returns 401', async () => {
			const res = await revokePost({
				request: new Request('http://localhost/oauth/revoke', {
					method: 'POST',
					body: new FormData()
				}),
				locals: {},
				getClientAddress: () => '127.0.0.1'
			} as any);
			expect(res.status).toBe(401);
		});

		test('revoking a refresh token revokes the access token too', async () => {
			const { client, plaintextSecret, verifier, code } = (() => {
				const { client: c, plaintextSecret: s } = createClient(user.id, {
					clientName: 'Revoke Refresh',
					redirectUris: ['https://app.example/cb'],
					scopes: ['trips:read']
				});
				const ver = randomBytes(32).toString('base64url');
				const chal = createHash('sha256').update(ver).digest('base64url');
				const { code: cd } = createAuthorizationCode({
					userId: user.id,
					clientId: c.clientId,
					scopes: ['trips:read'],
					codeChallenge: chal,
					redirectUri: c.redirectUris[0]
				});
				return { client: c, plaintextSecret: s, verifier: ver, code: cd };
			})();
			const tokenRes = await tokenPost({
				request: new Request('http://localhost/oauth/token', {
					method: 'POST',
					body: new URLSearchParams({
						grant_type: 'authorization_code',
						code,
						client_id: client.clientId,
						client_secret: plaintextSecret!,
						code_verifier: verifier
					})
				}),
				getClientAddress: () => '127.0.0.1'
			} as any);
			const { access_token: accessToken, refresh_token: refreshToken } = await tokenRes.json();
			const form = new FormData();
			form.set('token', refreshToken);
			const res = await revokePost({
				request: new Request('http://localhost/oauth/revoke', { method: 'POST', body: form }),
				locals: makeLocals(user),
				getClientAddress: () => '127.0.0.1'
			} as any);
			expect(res.status).toBe(200);
			expect(verifyAccessToken(accessToken)).toBeNull();
			const again = await tokenPost({
				request: new Request('http://localhost/oauth/token', {
					method: 'POST',
					body: new URLSearchParams({
						grant_type: 'refresh_token',
						refresh_token: refreshToken,
						client_id: client.clientId,
						client_secret: plaintextSecret!
					})
				}),
				getClientAddress: () => '127.0.0.1'
			} as any);
			expect(again.status).toBe(400);
			expect(await again.json()).toEqual({ error: 'invalid_grant' });
		});

		test('accepts a case-insensitive bearer header', async () => {
			const { client, plaintextSecret, verifier, code } = (() => {
				const { client: c, plaintextSecret: s } = createClient(user.id, {
					clientName: 'Revoke Case',
					redirectUris: ['https://app.example/cb'],
					scopes: ['trips:read']
				});
				const ver = randomBytes(32).toString('base64url');
				const chal = createHash('sha256').update(ver).digest('base64url');
				const { code: cd } = createAuthorizationCode({
					userId: user.id,
					clientId: c.clientId,
					scopes: ['trips:read'],
					codeChallenge: chal,
					redirectUri: c.redirectUris[0]
				});
				return { client: c, plaintextSecret: s, verifier: ver, code: cd };
			})();
			const tokenRes = await tokenPost({
				request: new Request('http://localhost/oauth/token', {
					method: 'POST',
					body: new URLSearchParams({
						grant_type: 'authorization_code',
						code,
						client_id: client.clientId,
						client_secret: plaintextSecret!,
						code_verifier: verifier
					})
				}),
				getClientAddress: () => '127.0.0.1'
			} as any);
			const { access_token: accessToken, refresh_token: refreshToken } = await tokenRes.json();
			const form = new FormData();
			form.set('token', refreshToken);
			const res = await revokePost({
				request: new Request('http://localhost/oauth/revoke', {
					method: 'POST',
					headers: { authorization: `bearer ${accessToken}` },
					body: form
				}),
				locals: {},
				getClientAddress: () => '127.0.0.1'
			} as any);
			expect(res.status).toBe(200);
			expect(verifyAccessToken(accessToken)).toBeNull();
		});

		test('a malformed body returns 400', async () => {
			const res = await revokePost({
				request: new Request('http://localhost/oauth/revoke', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: '{"token":"x"}'
				}),
				locals: makeLocals(user),
				getClientAddress: () => '127.0.0.1'
			} as any);
			expect(res.status).toBe(400);
			expect(await res.json()).toEqual({ error: 'Invalid request body' });
		});
	});
});
