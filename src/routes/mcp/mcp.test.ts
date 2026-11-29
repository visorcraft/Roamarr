import { describe, test, expect, beforeEach, vi } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import type { KitDatabase } from '@visorcraft/mongreldb-kit';

const ctx = vi.hoisted(() => ({ kit: null as unknown as KitDatabase }));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

import { POST as mcpPost, GET as mcpGet, DELETE as mcpDelete } from './+server';
import { POST as tokenPost } from '../oauth/token/+server';
import { createClient, createAuthorizationCode } from '$lib/server/oauth';
import { createApiKey } from '$lib/server/apiKeys';
import { oauthTokens, oauthClients } from '$lib/server/db/mongrelSchema';
import { makeUser, makeTrip, makeSegment } from '../../../tests/helpers';
import { resetRateLimit } from '$lib/server/rateLimit';

function pkcePair() {
	const verifier = randomBytes(32).toString('base64url');
	const challenge = createHash('sha256').update(verifier).digest('base64url');
	return { verifier, challenge };
}

async function getAccessToken(userId: number, scopes: string[]): Promise<string> {
	const { client, plaintextSecret } = createClient(userId, {
		clientName: 'MCP Test',
		redirectUris: ['https://app.example/cb'],
		scopes: scopes as any
	});
	const { verifier, challenge } = pkcePair();
	const { code } = createAuthorizationCode({
		userId,
		clientId: client.clientId,
		scopes: scopes as any,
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
	const body = await res.json();
	return body.access_token;
}

function initRequest(token: string, body: unknown, scheme = 'Bearer'): Request {
	return new Request('http://localhost/mcp', {
		method: 'POST',
		body: JSON.stringify(body),
		headers: {
			'Authorization': `${scheme} ${token}`,
			'Content-Type': 'application/json',
			'Accept': 'application/json, text/event-stream'
		}
	});
}

describe('mcp route', () => {
	let userId: number;
	let accessToken: string;

	beforeEach(() => {
		resetRateLimit();
		ctx.kit.deleteFrom(oauthTokens).executeSync();
		ctx.kit.deleteFrom(oauthClients).executeSync();
		userId = makeUser(ctx.kit).id;
	});

	test.each([
		{ method: 'POST', handler: mcpPost },
		{ method: 'GET', handler: mcpGet },
		{ method: 'DELETE', handler: mcpDelete }
	])('$method challenges missing and invalid credentials', async ({ method, handler }) => {
		const credentials: { headers: HeadersInit; error: string }[] = [
			{ headers: {}, error: 'Bearer token required' },
			{ headers: { authorization: 'Bearer invalid' }, error: 'Invalid or expired token' },
			{ headers: { 'x-api-token': 'rk_' + '0'.repeat(64) }, error: 'Invalid or expired API key' }
		];
		const origins = [
			{ override: undefined, url: undefined, expected: 'http://localhost' },
			{ override: undefined, url: new URL('https://kit.example/mcp'), expected: 'https://kit.example' },
			{ override: 'https://public.example/', url: new URL('https://kit.example/mcp'), expected: 'https://public.example' }
		];
		try {
			for (const { override, url, expected } of origins) {
				vi.stubEnv('ORIGIN', override);
				for (const { headers, error } of credentials) {
					const res = await handler({
						request: new Request('http://localhost/mcp', { method, headers }),
						url,
						getClientAddress: () => '127.0.0.1'
					} as any);
					expect(res.status).toBe(401);
					expect(res.headers.get('WWW-Authenticate')).toBe(
						`Bearer resource_metadata="${expected}/.well-known/oauth-protected-resource/mcp"`
					);
					expect(await res.json()).toEqual({ error });
				}
			}
		} finally {
			vi.unstubAllEnvs();
		}
	});

	test('initialize request returns a session id', async () => {
		accessToken = await getAccessToken(userId, ['trips:read']);
		const res = await mcpPost({
			request: initRequest(accessToken, {
				jsonrpc: '2.0',
				id: 1,
				method: 'initialize',
				params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } }
			}),
			getClientAddress: () => '127.0.0.1'
		} as any);

		expect(res.status).toBe(200);
		const sessionId = res.headers.get('mcp-session-id');
		expect(sessionId).toBeTruthy();
		const body = await res.json();
		expect(body.result.protocolVersion).toBeDefined();
	});

	test('non-initialize POST without session id returns 400', async () => {
		accessToken = await getAccessToken(userId, ['trips:read']);
		const res = await mcpPost({
			request: initRequest(accessToken, {
				jsonrpc: '2.0',
				id: 1,
				method: 'tools/list'
			}),
			getClientAddress: () => '127.0.0.1'
		} as any);
		expect(res.status).toBe(400);
	});

	test('session reuse allows tools/list', async () => {
		accessToken = await getAccessToken(userId, ['trips:read']);
		const init = await mcpPost({
			request: initRequest(accessToken, {
				jsonrpc: '2.0',
				id: 1,
				method: 'initialize',
				params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } }
			}),
			getClientAddress: () => '127.0.0.1'
		} as any);
		const sessionId = init.headers.get('mcp-session-id')!;

		const res = await mcpPost({
			request: new Request('http://localhost/mcp', {
				method: 'POST',
				body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
				headers: {
					'Authorization': `Bearer ${accessToken}`,
					'Content-Type': 'application/json',
					'Accept': 'application/json, text/event-stream',
					'mcp-session-id': sessionId
				}
			}),
			getClientAddress: () => '127.0.0.1'
		} as any);

		expect(res.status).toBe(200);
		const body = await res.json();
		const names = body.result.tools.map((t: any) => t.name);
		expect(names).toContain('roamarr_trip_list');
	});

	test('GET requires a valid session id', async () => {
		accessToken = await getAccessToken(userId, ['trips:read']);
		const init = await mcpPost({
			request: initRequest(accessToken, {
				jsonrpc: '2.0',
				id: 1,
				method: 'initialize',
				params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } }
			}),
			getClientAddress: () => '127.0.0.1'
		} as any);
		const sessionId = init.headers.get('mcp-session-id')!;

		const res = await mcpGet({
			request: new Request('http://localhost/mcp', {
				method: 'GET',
				headers: {
					'Authorization': `Bearer ${accessToken}`,
					'Accept': 'text/event-stream',
					'mcp-session-id': sessionId
				}
			}),
			getClientAddress: () => '127.0.0.1'
		} as any);

		expect(res.status).toBe(200);
		expect(res.headers.get('content-type')).toContain('text/event-stream');
	});

	test.each(['bearer', 'BEARER'])('%s initializes and calls tools without leaking sensitive plaintext', async (scheme) => {
		const trip = makeTrip(ctx.kit, userId, {
			name: 'Secret Trip',
			notes: 'very secret notes',
			startDate: '2026-07-01'
		});
		makeSegment(ctx.kit, trip.id, {
			type: 'flight',
			title: 'Flight 1',
			confirmationNumber: 'ABC123',
			detailsJson: { recordLocator: 'XYZ' },
			startAt: '2026-07-01T10:00:00Z'
		});

		accessToken = await getAccessToken(userId, ['trips:read']);
		const init = await mcpPost({
			request: initRequest(accessToken, {
				jsonrpc: '2.0',
				id: 1,
				method: 'initialize',
				params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } }
			}, scheme),
			getClientAddress: () => '127.0.0.1'
		} as any);
		expect(init.status).toBe(200);
		const sessionId = init.headers.get('mcp-session-id')!;

		const res = await mcpPost({
			request: new Request('http://localhost/mcp', {
				method: 'POST',
				body: JSON.stringify({
					jsonrpc: '2.0',
					id: 2,
					method: 'tools/call',
					params: { name: 'roamarr_trip_get', arguments: { tripId: trip.id } }
				}),
				headers: {
					'Authorization': `${scheme} ${accessToken}`,
					'Content-Type': 'application/json',
					'Accept': 'application/json, text/event-stream',
					'mcp-session-id': sessionId
				}
			}),
			getClientAddress: () => '127.0.0.1'
		} as any);

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.result.isError).toBeFalsy();
		const text = JSON.stringify(body);
		expect(text).not.toContain('very secret notes');
		expect(text).not.toContain('ABC123');
		expect(text).not.toContain('recordLocator');
	});

	test('invalid trip status is rejected', async () => {
		const trip = makeTrip(ctx.kit, userId, { name: 'Trip' });
		accessToken = await getAccessToken(userId, ['trips:write']);
		const init = await mcpPost({
			request: initRequest(accessToken, {
				jsonrpc: '2.0',
				id: 1,
				method: 'initialize',
				params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } }
			}),
			getClientAddress: () => '127.0.0.1'
		} as any);
		const sessionId = init.headers.get('mcp-session-id')!;

		const res = await mcpPost({
			request: new Request('http://localhost/mcp', {
				method: 'POST',
				body: JSON.stringify({
					jsonrpc: '2.0',
					id: 2,
					method: 'tools/call',
					params: { name: 'roamarr_trip_update', arguments: { tripId: trip.id, status: 'bogus' } }
				}),
				headers: {
					'Authorization': `Bearer ${accessToken}`,
					'Content-Type': 'application/json',
					'Accept': 'application/json, text/event-stream',
					'mcp-session-id': sessionId
				}
			}),
			getClientAddress: () => '127.0.0.1'
		} as any);

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.result.content[0].text).toContain('status must be one of');
	});

	test('a personal API key authenticates MCP end-to-end and scopes still bind', async () => {
		const { token } = createApiKey(userId, { name: 'agent', scopes: ['trips:read'] });

		// Bearer rk_… works exactly like an OAuth bearer token.
		const init = await mcpPost({
			request: initRequest(token, {
				jsonrpc: '2.0',
				id: 1,
				method: 'initialize',
				params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } }
			}),
			getClientAddress: () => '127.0.0.1'
		} as any);
		expect(init.status).toBe(200);
		const sessionId = init.headers.get('mcp-session-id')!;

		const call = (name: string, args: unknown) =>
			mcpPost({
				request: new Request('http://localhost/mcp', {
					method: 'POST',
					body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }),
					headers: {
						'Authorization': `Bearer ${token}`,
						'Content-Type': 'application/json',
						'Accept': 'application/json, text/event-stream',
						'mcp-session-id': sessionId
					}
				}),
				getClientAddress: () => '127.0.0.1'
			} as any);

		// Within scope: the read tool succeeds.
		const ok = await call('roamarr_trip_list', {});
		expect(ok.status).toBe(200);
		expect((await ok.json()).result.isError).toBeFalsy();

		// Outside scope: the write tool is rejected with the standard scope error.
		const denied = await call('roamarr_trip_create', { name: 'Nope' });
		expect(denied.status).toBe(200);
		const deniedBody = await denied.json();
		expect(deniedBody.result.isError).toBe(true);
		expect(deniedBody.result.content[0].text).toContain('trips:write');
	});

	test('a personal API key is accepted via the X-Api-Token header', async () => {
		const { token } = createApiKey(userId, { name: 'agent', scopes: ['trips:read'] });
		const res = await mcpPost({
			request: new Request('http://localhost/mcp', {
				method: 'POST',
				body: JSON.stringify({
					jsonrpc: '2.0',
					id: 1,
					method: 'initialize',
					params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } }
				}),
				headers: {
					'X-Api-Token': token,
					'Content-Type': 'application/json',
					'Accept': 'application/json, text/event-stream'
				}
			}),
			getClientAddress: () => '127.0.0.1'
		} as any);
		expect(res.status).toBe(200);
		expect(res.headers.get('mcp-session-id')).toBeTruthy();
	});

	test('accepts tool calls above the SDK default 4 MiB body cap and returns large files in full', async () => {
		const { mkdtempSync, rmSync } = await import('node:fs');
		const { tmpdir } = await import('node:os');
		const path = await import('node:path');
		const original = process.env.ATTACHMENTS_PATH;
		const dir = mkdtempSync(path.join(tmpdir(), 'roamarr-mcp-route-'));
		process.env.ATTACHMENTS_PATH = dir;
		try {
			accessToken = await getAccessToken(userId, ['trips:read', 'trips:write']);
			const trip = makeTrip(ctx.kit, userId, { name: 'Big upload' });
			const init = await mcpPost({
				request: initRequest(accessToken, {
					jsonrpc: '2.0',
					id: 1,
					method: 'initialize',
					params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } }
				}),
				getClientAddress: () => '127.0.0.1'
			} as any);
			const sessionId = init.headers.get('mcp-session-id')!;
			const sessionPost = (body: unknown) =>
				mcpPost({
					request: new Request('http://localhost/mcp', {
						method: 'POST',
						body: JSON.stringify(body),
						headers: {
							'Authorization': `Bearer ${accessToken}`,
							'Content-Type': 'application/json',
							'Accept': 'application/json, text/event-stream',
							'mcp-session-id': sessionId
						}
					}),
					getClientAddress: () => '127.0.0.1'
				} as any);

			const bytes = randomBytes(6 * 1024 * 1024);
			bytes.set(Buffer.from('%PDF-1.4\n'), 0);
			const upload = await sessionPost({
				jsonrpc: '2.0',
				id: 2,
				method: 'tools/call',
				params: {
					name: 'roamarr_attachment_upload',
					arguments: {
						tripId: trip.id,
						filename: 'big.pdf',
						mimeType: 'application/pdf',
						contentBase64: bytes.toString('base64')
					}
				}
			});
			expect(upload.status).toBe(200);
			const uploadBody = await upload.json();
			expect(uploadBody.result.isError).toBeFalsy();
			const created = JSON.parse(uploadBody.result.content[0].text);
			expect(created.sizeBytes).toBe(bytes.length);

			const get = await sessionPost({
				jsonrpc: '2.0',
				id: 3,
				method: 'tools/call',
				params: { name: 'roamarr_attachment_get', arguments: { documentId: created.id, includeContent: true } }
			});
			expect(get.status).toBe(200);
			const got = JSON.parse((await get.json()).result.content[0].text);
			expect(got.complete).toBe(true);
			expect(Buffer.from(got.contentBase64, 'base64').equals(bytes)).toBe(true);
		} finally {
			if (original === undefined) delete process.env.ATTACHMENTS_PATH;
			else process.env.ATTACHMENTS_PATH = original;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('an invalid API key is rejected with 401', async () => {
		const res = await mcpPost({
			request: initRequest('rk_' + '0'.repeat(64), {
				jsonrpc: '2.0',
				id: 1,
				method: 'initialize',
				params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } }
			}),
			getClientAddress: () => '127.0.0.1'
		} as any);
		expect(res.status).toBe(401);
		expect(await res.json()).toEqual({ error: 'Invalid or expired API key' });
	});

	test("rejects cross-user reuse of another user's mcp-session-id", async () => {
		const tokenA = await getAccessToken(userId, ['trips:read']);
		const init = await mcpPost({
			request: initRequest(tokenA, {
				jsonrpc: '2.0',
				id: 1,
				method: 'initialize',
				params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } }
			}),
			getClientAddress: () => '127.0.0.1'
		} as any);
		expect(init.status).toBe(200);
		const sessionId = init.headers.get('mcp-session-id')!;

		const userB = makeUser(ctx.kit);
		const tokenB = await getAccessToken(userB.id, ['trips:read']);

		const postRes = await mcpPost({
			request: new Request('http://localhost/mcp', {
				method: 'POST',
				body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
				headers: {
					'Authorization': `Bearer ${tokenB}`,
					'Content-Type': 'application/json',
					'Accept': 'application/json, text/event-stream',
					'mcp-session-id': sessionId
				}
			}),
			getClientAddress: () => '127.0.0.1'
		} as any);
		expect(postRes.status).toBe(404);

		const getRes = await mcpGet({
			request: new Request('http://localhost/mcp', {
				method: 'GET',
				headers: {
					'Authorization': `Bearer ${tokenB}`,
					'Accept': 'text/event-stream',
					'mcp-session-id': sessionId
				}
			}),
			getClientAddress: () => '127.0.0.1'
		} as any);
		expect(getRes.status).toBe(404);

		const reuse = await mcpPost({
			request: new Request('http://localhost/mcp', {
				method: 'POST',
				body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
				headers: {
					'Authorization': `Bearer ${tokenA}`,
					'Content-Type': 'application/json',
					'Accept': 'application/json, text/event-stream',
					'mcp-session-id': sessionId
				}
			}),
			getClientAddress: () => '127.0.0.1'
		} as any);
		expect(reuse.status).toBe(200);
	});

	test('rejects reusing an mcp-session-id with a different scope set', async () => {
		const tokenWide = await getAccessToken(userId, ['trips:read', 'trips:write']);
		const init = await mcpPost({
			request: initRequest(tokenWide, {
				jsonrpc: '2.0',
				id: 1,
				method: 'initialize',
				params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } }
			}),
			getClientAddress: () => '127.0.0.1'
		} as any);
		expect(init.status).toBe(200);
		const sessionId = init.headers.get('mcp-session-id')!;

		const tokenNarrow = await getAccessToken(userId, ['trips:read']);
		const res = await mcpPost({
			request: new Request('http://localhost/mcp', {
				method: 'POST',
				body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
				headers: {
					'Authorization': `Bearer ${tokenNarrow}`,
					'Content-Type': 'application/json',
					'Accept': 'application/json, text/event-stream',
					'mcp-session-id': sessionId
				}
			}),
			getClientAddress: () => '127.0.0.1'
		} as any);
		expect(res.status).toBe(404);
	});
});
