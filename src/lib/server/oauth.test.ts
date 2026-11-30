import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { eq as kitEq, type KitDatabase } from '@visorcraft/mongreldb-kit';

const ctx = vi.hoisted(() => ({ kit: null as unknown as KitDatabase }));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

import { oauthClients, oauthCodes, oauthTokens } from './db/mongrelSchema';
import {
	createClient,
	claimDynamicClient,
	getClient,
	deleteClient,
	createAuthorizationCode,
	exchangeAuthorizationCode,
	refreshAccessToken,
	verifyAccessToken,
	revokeTokensForUser,
	revokeTokenForUser,
	purgeExpiredOauth,
	isClientAllowed,
	assertClientAllowed,
	OAUTH_LAST_USED_THROTTLE_MS,
	type Scope
} from './oauth';
import { updateSettings, getSettings } from './settings';
import * as usersRepo from './repositories/usersRepo';
import { makeUser } from '../../../tests/helpers';

function pkcePair() {
	const verifier = randomBytes(32).toString('base64url');
	const challenge = createHash('sha256').update(verifier).digest('base64url');
	return { verifier, challenge };
}

function sha256(value: string) {
	return createHash('sha256').update(value).digest('hex');
}

describe('oauth', () => {
	let userId: number;

	beforeEach(() => {
		ctx.kit.deleteFrom(oauthTokens).executeSync();
		ctx.kit.deleteFrom(oauthClients).executeSync();
		userId = makeUser(ctx.kit).id;
	});

	function newClient() {
		return createClient(userId, {
			clientName: 'Test',
			redirectUris: ['https://app.example/cb'],
			scopes: ['trips:read', 'trips:write']
		});
	}

	// Drive a full authorize → token exchange and return the issued tokens.
	function issueTokens(scopes: ('trips:read' | 'trips:write')[] = ['trips:read']) {
		const { client, plaintextSecret } = newClient();
		const { verifier, challenge } = pkcePair();
		const { code } = createAuthorizationCode({
			userId,
			clientId: client.clientId,
			scopes,
			codeChallenge: challenge,
			redirectUri: client.redirectUris[0]
		});
		const result = exchangeAuthorizationCode({
			code,
			clientId: client.clientId,
			clientSecret: plaintextSecret,
			codeVerifier: verifier
		});
		return { client, plaintextSecret, verifier, challenge, code, result };
	}

	test('authorization-code + PKCE flow issues a usable access token', () => {
		const { result } = issueTokens(['trips:read']);
		expect('error' in result).toBe(false);
		if ('error' in result) return;

		const auth = verifyAccessToken(result.accessToken);
		expect(auth?.userId).toBe(userId);
		expect(auth?.scopes).toEqual(['trips:read']);
	});

	test('access tokens remain valid until revoked', () => {
		const { result } = issueTokens();
		if ('error' in result) throw new Error('exchange failed');
		ctx.kit.updateTable(oauthTokens).set({ expires_at: '2000-01-01T00:00:00.000Z' }).executeSync();
		expect(verifyAccessToken(result.accessToken)?.userId).toBe(userId);
		revokeTokensForUser(userId);
		expect(verifyAccessToken(result.accessToken)).toBeNull();
	});

	test('wrong PKCE verifier is rejected and the code is single-use', () => {
		const { client, plaintextSecret } = newClient();
		const { challenge } = pkcePair();
		const { code } = createAuthorizationCode({
			userId,
			clientId: client.clientId,
			scopes: ['trips:read'],
			codeChallenge: challenge,
			redirectUri: client.redirectUris[0]
		});

		const bad = exchangeAuthorizationCode({
			code,
			clientId: client.clientId,
			clientSecret: plaintextSecret,
			codeVerifier: 'not-the-verifier'
		});
		expect('error' in bad).toBe(true);

		// a code that already failed cannot be reused
		const replay = exchangeAuthorizationCode({
			code,
			clientId: client.clientId,
			clientSecret: plaintextSecret,
			codeVerifier: 'whatever'
		});
		expect('error' in replay).toBe(true);
	});

	test('confidential client requires its secret', () => {
		const { client } = newClient();
		const { verifier, challenge } = pkcePair();
		const { code } = createAuthorizationCode({
			userId,
			clientId: client.clientId,
			scopes: ['trips:read'],
			codeChallenge: challenge,
			redirectUri: client.redirectUris[0]
		});
		const noSecret = exchangeAuthorizationCode({
			code,
			clientId: client.clientId,
			clientSecret: null,
			codeVerifier: verifier
		});
		expect('error' in noSecret).toBe(true);
	});

	test('a mismatched redirect_uri is rejected at the token endpoint', () => {
		const { client, plaintextSecret } = newClient();
		const { verifier, challenge } = pkcePair();
		const { code } = createAuthorizationCode({
			userId,
			clientId: client.clientId,
			scopes: ['trips:read'],
			codeChallenge: challenge,
			redirectUri: client.redirectUris[0]
		});
		const res = exchangeAuthorizationCode({
			code,
			clientId: client.clientId,
			clientSecret: plaintextSecret,
			codeVerifier: verifier,
			redirectUri: 'https://evil.example/cb'
		});
		expect('error' in res).toBe(true);
	});

	test('a public (PKCE-only) client needs no secret', () => {
		const { client, plaintextSecret } = createClient(userId, {
			clientName: 'Public',
			redirectUris: ['https://app.example/cb'],
			scopes: ['trips:read'],
			isPublic: true
		});
		expect(plaintextSecret).toBeNull();
		expect(client.isConfidential).toBe(false);

		const { verifier, challenge } = pkcePair();
		const { code } = createAuthorizationCode({
			userId,
			clientId: client.clientId,
			scopes: ['trips:read'],
			codeChallenge: challenge,
			redirectUri: client.redirectUris[0]
		});
		const res = exchangeAuthorizationCode({ code, clientId: client.clientId, clientSecret: null, codeVerifier: verifier });
		expect('error' in res).toBe(false);
	});

	test('refresh_token rotates and revokes the old token', () => {
		const { client, plaintextSecret, result } = issueTokens();
		if ('error' in result) throw new Error('exchange failed');

		const refreshed = refreshAccessToken({ refreshToken: result.refreshToken, clientId: client.clientId, clientSecret: plaintextSecret });
		expect('error' in refreshed).toBe(false);
		if ('error' in refreshed) return;

		// old refresh token is revoked
		const reuse = refreshAccessToken({ refreshToken: result.refreshToken, clientId: client.clientId, clientSecret: plaintextSecret });
		expect('error' in reuse).toBe(true);
		// new access token works
		expect(verifyAccessToken(refreshed.accessToken)?.userId).toBe(userId);
		expect(plaintextSecret).toBeTruthy();
	});

	test('verifyAccessToken rejects tokens of a disabled user', () => {
		const { result } = issueTokens();
		if ('error' in result) throw new Error('exchange failed');
		expect(verifyAccessToken(result.accessToken)).not.toBeNull();

		usersRepo.updateUser(userId, { disabled: true });
		expect(verifyAccessToken(result.accessToken)).toBeNull();
	});

	test.each([false, true])('rejects code exchange for a disabled user (requires_reauth: %s)', (requiresReauth) => {
		const { client, plaintextSecret } = newClient();
		const { verifier, challenge } = pkcePair();
		const { code } = createAuthorizationCode({
			userId,
			clientId: client.clientId,
			scopes: ['trips:read'],
			codeChallenge: challenge,
			redirectUri: client.redirectUris[0]
		});
		ctx.kit.updateTable(oauthClients)
			.set({ requires_reauth: requiresReauth })
			.where(kitEq(oauthClients.client_id, client.clientId))
			.executeSync();
		usersRepo.updateUser(userId, { disabled: true });

		expect(exchangeAuthorizationCode({
			code,
			clientId: client.clientId,
			clientSecret: plaintextSecret,
			codeVerifier: verifier
		})).toEqual({ error: 'invalid_grant' });
		expect(getClient(client.clientId)?.requiresReauth).toBe(requiresReauth);
		const [stored] = ctx.kit.selectFrom(oauthCodes)
			.where(kitEq(oauthCodes.client_id, client.clientId))
			.executeSync();
		expect(stored.used_at).toBeNull();
		expect(ctx.kit.selectFrom(oauthTokens).executeSync()).toHaveLength(0);
	});

	test('rejects refresh for a disabled user without rotating the token', () => {
		const { client, plaintextSecret, result } = issueTokens();
		if ('error' in result) throw new Error('exchange failed');
		usersRepo.updateUser(userId, { disabled: true });

		expect(refreshAccessToken({
			refreshToken: result.refreshToken,
			clientId: client.clientId,
			clientSecret: plaintextSecret
		})).toEqual({ error: 'invalid_grant' });
		const tokens = ctx.kit.selectFrom(oauthTokens).executeSync();
		expect(tokens).toHaveLength(1);
		expect(tokens[0].revoked_at).toBeNull();
	});

	test('deleteClient cannot delete another user’s client (IDOR)', () => {
		const { client } = newClient();
		const otherUser = makeUser(ctx.kit).id;

		expect(deleteClient(otherUser, client.clientId)).toBe(false);
		expect(getClient(client.clientId)).not.toBeNull();

		// the owner can delete it
		expect(deleteClient(userId, client.clientId)).toBe(true);
		expect(getClient(client.clientId)).toBeNull();
	});

	test('revokeTokensForUser invalidates all of a user’s tokens', () => {
		const { result } = issueTokens();
		if ('error' in result) throw new Error('exchange failed');

		expect(revokeTokensForUser(userId)).toBeGreaterThan(0);
		expect(verifyAccessToken(result.accessToken)).toBeNull();
	});

	test('verifyAccessToken throttles last_used_at DB writes', () => {
		const { result } = issueTokens();
		if ('error' in result) throw new Error('exchange failed');

		expect(verifyAccessToken(result.accessToken)?.userId).toBe(userId);
		let row = ctx.kit.selectFrom(oauthTokens).executeSync()[0];
		expect(row.last_used_at).toBeTruthy();

		// inside the throttle window: write is skipped, value stays unchanged
		const recent = new Date(Date.now() - 10_000).toISOString();
		ctx.kit.updateTable(oauthTokens).set({ last_used_at: recent }).executeSync();
		expect(verifyAccessToken(result.accessToken)?.userId).toBe(userId);
		row = ctx.kit.selectFrom(oauthTokens).executeSync()[0];
		expect(row.last_used_at).toBe(recent);

		// stale: write happens, last_used_at is refreshed to a fresh timestamp
		const stale = new Date(Date.now() - OAUTH_LAST_USED_THROTTLE_MS - 10_000).toISOString();
		ctx.kit.updateTable(oauthTokens).set({ last_used_at: stale }).executeSync();
		expect(verifyAccessToken(result.accessToken)?.userId).toBe(userId);
		row = ctx.kit.selectFrom(oauthTokens).executeSync()[0];
		expect(row.last_used_at).not.toBe(stale);
		expect(new Date(row.last_used_at as string).getTime()).toBeGreaterThan(Date.now() - 60_000);
	});

	describe('client allow-list', () => {
		afterEach(() => {
			updateSettings({ oauthClientAllowList: null });
		});

		test('client creation succeeds when no allow-list is configured', () => {
			expect(getSettings().oauthClientAllowList).toBeNull();
			const { client } = createClient(userId, {
				clientName: 'Unrestricted',
				redirectUris: ['https://app.example/cb'],
				scopes: ['trips:read']
			});
			expect(client.clientId).toBeTruthy();
			expect(isClientAllowed(client.clientId)).toBe(true);
		});

		test('client creation with a pre-approved ID succeeds when allow-list is set', () => {
			const approvedId = 'pre-approved-client-id';
			updateSettings({ oauthClientAllowList: [approvedId] });
			const { client } = createClient(userId, {
				clientId: approvedId,
				clientName: 'Approved',
				redirectUris: ['https://app.example/cb'],
				scopes: ['trips:read']
			});
			expect(client.clientId).toBe(approvedId);
			expect(isClientAllowed(approvedId)).toBe(true);
		});

		test('client creation fails when generated ID is not on the allow-list', () => {
			updateSettings({ oauthClientAllowList: ['only-this-one'] });
			expect(() =>
				createClient(userId, {
					clientName: 'Not Approved',
					redirectUris: ['https://app.example/cb'],
					scopes: ['trips:read']
				})
			).toThrow('Client ID is not on the admin allow-list');
		});

		test('assertClientAllowed throws for unlisted clients when allow-list is non-empty', () => {
			updateSettings({ oauthClientAllowList: ['listed'] });
			expect(() => assertClientAllowed('not-listed')).toThrow('Client ID is not on the admin allow-list');
			expect(() => assertClientAllowed('listed')).not.toThrow();
		});

		test('a narrowed allow-list blocks verification, exchange, and refresh without consuming grants', () => {
			const { client, plaintextSecret, result } = issueTokens();
			if ('error' in result) throw new Error('exchange failed');
			const { verifier, challenge } = pkcePair();
			const { code } = createAuthorizationCode({
				userId,
				clientId: client.clientId,
				scopes: ['trips:read'],
				codeChallenge: challenge,
				redirectUri: client.redirectUris[0]
			});
			updateSettings({ oauthClientAllowList: ['some-other-client'] });

			expect(verifyAccessToken(result.accessToken)).toBeNull();
			expect(exchangeAuthorizationCode({
				code,
				clientId: client.clientId,
				clientSecret: plaintextSecret,
				codeVerifier: verifier
			})).toEqual({ error: 'invalid_client' });
			const [storedCode] = ctx.kit.selectFrom(oauthCodes).where(kitEq(oauthCodes.code_hash, sha256(code))).executeSync();
			expect(storedCode.used_at).toBeNull();
			expect(refreshAccessToken({
				refreshToken: result.refreshToken,
				clientId: client.clientId,
				clientSecret: plaintextSecret
			})).toEqual({ error: 'invalid_client' });
			const tokens = ctx.kit.selectFrom(oauthTokens).executeSync();
			expect(tokens).toHaveLength(1);
			expect(tokens[0].revoked_at).toBeNull();
		});
	});

	test('verifyAccessToken fails closed when the client row is missing', () => {
		const { client, result } = issueTokens();
		if ('error' in result) throw new Error('exchange failed');
		ctx.kit.deleteFrom(oauthClients).where(kitEq(oauthClients.client_id, client.clientId)).executeSync();
		expect(verifyAccessToken(result.accessToken)).toBeNull();
	});

	test('revokeTokenForUser revokes the grant by refresh token', () => {
		const { client, plaintextSecret, result } = issueTokens();
		if ('error' in result) throw new Error('exchange failed');
		const otherUserId = makeUser(ctx.kit).id;
		expect(revokeTokenForUser(otherUserId, result.refreshToken)).toBe(false);
		expect(verifyAccessToken(result.accessToken)?.userId).toBe(userId);

		expect(revokeTokenForUser(userId, result.refreshToken)).toBe(true);
		expect(verifyAccessToken(result.accessToken)).toBeNull();
		expect(refreshAccessToken({
			refreshToken: result.refreshToken,
			clientId: client.clientId,
			clientSecret: plaintextSecret
		})).toEqual({ error: 'invalid_grant' });

		const [row] = ctx.kit.selectFrom(oauthTokens).executeSync();
		const revokedAt = row.revoked_at;
		expect(revokedAt).toBeTruthy();
		expect(revokeTokenForUser(userId, result.refreshToken)).toBe(true);
		expect(ctx.kit.selectFrom(oauthTokens).executeSync()[0].revoked_at).toBe(revokedAt);
	});

	describe('createClient redirect URIs', () => {
		const base = { clientName: 'Redirect', scopes: ['trips:read'] as Scope[] };

		test('accepts https, loopback http, and a public reverse-DNS scheme', () => {
			for (const uri of ['https://app.example/cb', 'http://localhost/cb', 'http://127.0.0.1:9/cb', 'http://[::1]/cb']) {
				const { client } = createClient(userId, { ...base, redirectUris: [uri] });
				expect(client.redirectUris).toEqual([uri]);
				expect(deleteClient(userId, client.clientId)).toBe(true);
			}
			const { client } = createClient(userId, {
				...base,
				redirectUris: ['com.example.app:/oauth'],
				isPublic: true
			});
			expect(client.redirectUris).toEqual(['com.example.app:/oauth']);
			expect(client.isConfidential).toBe(false);
		});

		test('rejects unsafe, confidential-custom, empty, and oversized redirect lists', () => {
			for (const uri of [
				'http://evil.example/cb',
				'javascript:alert(1)',
				'data:text/html,x',
				'file:///etc/passwd',
				'https://user:pass@example.com/cb',
				'https://example.com/cb#frag',
				'com.example.app:/oauth'
			]) {
				expect(() => createClient(userId, { ...base, redirectUris: [uri] }), uri).toThrow('Invalid redirect URI');
			}
			expect(() => createClient(userId, { ...base, redirectUris: [] })).toThrow('Provide 1 to 10 redirect URIs');
			expect(() => createClient(userId, {
				...base,
				redirectUris: Array.from({ length: 11 }, (_, i) => `https://app.example/cb/${i}`)
			})).toThrow('Provide 1 to 10 redirect URIs');
		});
	});

	describe('createClient admin scopes', () => {
		test('strips admin scopes for non-admin and disabled creators', () => {
			expect(createClient(userId, {
				clientName: 'User',
				redirectUris: ['https://app.example/cb'],
				scopes: ['trips:read', 'admin:read', 'admin:write']
			}).client.scopes).toEqual(['trips:read']);

			const disabledAdmin = makeUser(ctx.kit, { role: 'admin', disabled: true });
			expect(createClient(disabledAdmin.id, {
				clientName: 'Disabled admin',
				redirectUris: ['https://app.example/cb'],
				scopes: ['trips:read', 'admin:read']
			}).client.scopes).toEqual(['trips:read']);
		});

		test('dynamic clients keep explicitly requested admin scopes until claimDynamicClient filters by role', () => {
			const forUser = createClient(null, {
				clientName: 'Dynamic user',
				redirectUris: ['https://app.example/cb'],
				scopes: ['segments:read', 'admin:write', 'trips:read', 'admin:read'],
				isPublic: true
			}).client;
			expect(forUser.scopes).toEqual(['segments:read', 'admin:write', 'trips:read', 'admin:read']);

			claimDynamicClient(forUser.clientId, userId);
			expect(getClient(forUser.clientId)?.scopes).toEqual(['segments:read', 'trips:read']);

			const admin = makeUser(ctx.kit, { role: 'admin' });
			const forAdmin = createClient(null, {
				clientName: 'Dynamic admin',
				redirectUris: ['https://app.example/cb'],
				scopes: ['trips:read', 'admin:read', 'admin:write'],
				isPublic: true
			}).client;
			claimDynamicClient(forAdmin.clientId, admin.id);
			expect(getClient(forAdmin.clientId)?.scopes).toEqual(['trips:read', 'admin:read', 'admin:write']);
		});

		test('rejects an admin-only scope list when the creator cannot hold it', () => {
			expect(() => createClient(userId, {
				clientName: 'Admin only',
				redirectUris: ['https://app.example/cb'],
				scopes: ['admin:read', 'admin:write']
			})).toThrow('At least one scope is required');
		});

		test('an active admin can register admin scopes', () => {
			const admin = makeUser(ctx.kit, { role: 'admin' });
			expect(createClient(admin.id, {
				clientName: 'Admin',
				redirectUris: ['https://app.example/cb'],
				scopes: ['admin:read', 'trips:read', 'admin:write']
			}).client.scopes).toEqual(['admin:read', 'trips:read', 'admin:write']);
		});

		test('unknown scopes fail before admin scopes are stripped', () => {
			expect(() => createClient(userId, {
				clientName: 'Unknown',
				redirectUris: ['https://app.example/cb'],
				scopes: ['admin:read', 'not-a-scope' as Scope]
			})).toThrow('Unknown scope(s): not-a-scope');
		});
	});

	test('purgeExpiredOauth removes expired codes, old revoked tokens, and stale unclaimed clients', () => {
		ctx.kit.deleteFrom(oauthCodes).executeSync();
		ctx.kit.deleteFrom(oauthTokens).executeSync();
		ctx.kit.deleteFrom(oauthClients).executeSync();

		const keptClaimed = createClient(userId, {
			clientName: 'Claimed',
			redirectUris: ['https://app.example/cb'],
			scopes: ['trips:read']
		}).client;
		const freshDynamic = createClient(null, {
			clientName: 'Fresh dynamic',
			redirectUris: ['https://app.example/cb'],
			scopes: ['trips:read'],
			isPublic: true
		}).client;
		const staleDynamic = createClient(null, {
			clientName: 'Stale dynamic',
			redirectUris: ['https://app.example/cb'],
			scopes: ['trips:read'],
			isPublic: true
		}).client;
		const staleWithCode = createClient(null, {
			clientName: 'Stale with code',
			redirectUris: ['https://app.example/cb'],
			scopes: ['trips:read'],
			isPublic: true
		}).client;
		const staleWithToken = createClient(null, {
			clientName: 'Stale with token',
			redirectUris: ['https://app.example/cb'],
			scopes: ['trips:read'],
			isPublic: true
		}).client;
		const staleRevokedOnly = createClient(null, {
			clientName: 'Stale revoked only',
			redirectUris: ['https://app.example/cb'],
			scopes: ['trips:read'],
			isPublic: true
		}).client;
		for (const clientId of [keptClaimed.clientId, staleDynamic.clientId, staleWithCode.clientId, staleWithToken.clientId, staleRevokedOnly.clientId]) {
			ctx.kit.updateTable(oauthClients).set({ created_at: '2000-01-01T00:00:00.000Z' }).where(kitEq(oauthClients.client_id, clientId)).executeSync();
		}

		const insertCode = (clientId: string, hash: string, expiresAt: string) => {
			ctx.kit.insertInto(oauthCodes).values({
				code_hash: hash,
				client_id: clientId,
				user_id: BigInt(userId),
				scopes: JSON.stringify(['trips:read']),
				code_challenge: 'challenge',
				code_challenge_method: 'S256',
				redirect_uri: 'https://app.example/cb',
				expires_at: expiresAt,
				used_at: null
			} as any).executeSync();
		};
		const insertToken = (clientId: string, hash: string, revokedAt: string | null, expiresAt: string) => {
			ctx.kit.insertInto(oauthTokens).values({
				access_token_hash: hash,
				refresh_token_hash: sha256(`${hash}:refresh`),
				client_id: clientId,
				user_id: BigInt(userId),
				scopes: JSON.stringify(['trips:read']),
				expires_at: expiresAt,
				refresh_expires_at: null,
				revoked_at: revokedAt,
				created_at: '2000-01-01T00:00:00.000Z',
				last_used_at: null
			} as any).executeSync();
		};

		const expiredHash = sha256('expired-code');
		const liveHash = sha256('live-code');
		const protectingCode = sha256('protecting-code');
		const staleExpiredCode = sha256('stale-expired-code');
		insertCode(keptClaimed.clientId, expiredHash, '2000-01-01T00:00:00.000Z');
		insertCode(keptClaimed.clientId, liveHash, '2999-01-01T00:00:00.000Z');
		insertCode(staleWithCode.clientId, protectingCode, '2999-01-01T00:00:00.000Z');
		insertCode(staleDynamic.clientId, staleExpiredCode, '2000-01-01T00:00:00.000Z');

		const oldRevoked = sha256('old-revoked');
		const recentRevoked = sha256('recent-revoked');
		const unrevokedPast = sha256('unrevoked-past');
		const protectingToken = sha256('protecting-token');
		const staleRecentRevoked = sha256('stale-recent-revoked');
		const recent = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
		insertToken(keptClaimed.clientId, oldRevoked, '2000-01-01T00:00:00.000Z', '2999-01-01T00:00:00.000Z');
		insertToken(keptClaimed.clientId, recentRevoked, recent, '2999-01-01T00:00:00.000Z');
		insertToken(keptClaimed.clientId, unrevokedPast, null, '2000-01-01T00:00:00.000Z');
		insertToken(staleWithToken.clientId, protectingToken, null, '2000-01-01T00:00:00.000Z');
		insertToken(staleRevokedOnly.clientId, staleRecentRevoked, recent, '2000-01-01T00:00:00.000Z');

		expect(purgeExpiredOauth()).toEqual({ codes: 2, tokens: 1, clients: 2 });

		const codeHashes = ctx.kit.selectFrom(oauthCodes).executeSync().map((row) => row.code_hash);
		expect(codeHashes).toEqual(expect.arrayContaining([liveHash, protectingCode]));
		expect(codeHashes).not.toContain(expiredHash);
		expect(codeHashes).not.toContain(staleExpiredCode);

		const tokenHashes = ctx.kit.selectFrom(oauthTokens).executeSync().map((row) => row.access_token_hash);
		expect(tokenHashes).toEqual(expect.arrayContaining([recentRevoked, unrevokedPast, protectingToken, staleRecentRevoked]));
		expect(tokenHashes).not.toContain(oldRevoked);

		const clientIds = ctx.kit.selectFrom(oauthClients).executeSync().map((row) => row.client_id);
		expect(clientIds).toEqual(expect.arrayContaining([
			keptClaimed.clientId,
			freshDynamic.clientId,
			staleWithCode.clientId,
			staleWithToken.clientId
		]));
		expect(clientIds).not.toContain(staleDynamic.clientId);
		expect(clientIds).not.toContain(staleRevokedOnly.clientId);
	});
});
