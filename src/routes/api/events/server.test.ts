import { createHash, randomBytes } from 'node:crypto';
import { test, expect, vi, beforeEach, afterEach } from 'vitest';
import { eq } from '@visorcraft/mongreldb-kit';

const ctx = vi.hoisted(() => ({ kit: null as unknown as import('@visorcraft/mongreldb-kit').KitDatabase }));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

import { GET, _MAX_STREAM_DURATION_MS } from './+server';
import {
	apiKeys,
	auditLogs,
	oauthClients,
	oauthCodes,
	oauthTokens,
	sessions,
	tripShares,
	trips,
	users
} from '$lib/server/db/mongrelSchema';
import { makeUser, makeTrip } from '../../../../tests/helpers';
import { resetRateLimit } from '$lib/server/rateLimit';
import { publishTripChanged, streamCounts } from '$lib/server/eventBus';
import * as tripsRepo from '$lib/server/repositories/tripsRepo';
import {
	createSession,
	invalidateAllSessions,
	invalidateOtherSessions,
	invalidateSession
} from '$lib/server/auth';
import {
	createAuthorizationCode,
	createClient,
	deleteClient,
	exchangeAuthorizationCode,
	refreshAccessToken,
	revokeTokenByIdForUser,
	revokeTokenForUser,
	revokeTokensForUser,
	type Scope
} from '$lib/server/oauth';
import { API_KEY_CLIENT_ID, createApiKey, revokeApiKey, revokeApiKeysForUser } from '$lib/server/apiKeys';
import { adminDeleteUser, adminUpdateUser } from '$lib/server/users';
import { updateSettings } from '$lib/server/settings';

const decoder = new TextDecoder();
const openReaders: Array<ReadableStreamDefaultReader<Uint8Array>> = [];
// A timed-out readChunk leaves its read pending; the next call must reuse it,
// otherwise the chunk that arrives later resolves the abandoned read instead.
const pendingReads = new WeakMap<
	ReadableStreamDefaultReader<Uint8Array>,
	Promise<ReadableStreamReadResult<Uint8Array>>
>();

beforeEach(() => {
	ctx.kit.deleteFrom(tripShares).executeSync();
	ctx.kit.deleteFrom(trips).executeSync();
	ctx.kit.deleteFrom(sessions).executeSync();
	ctx.kit.deleteFrom(oauthTokens).executeSync();
	ctx.kit.deleteFrom(oauthCodes).executeSync();
	ctx.kit.deleteFrom(oauthClients).executeSync();
	ctx.kit.deleteFrom(apiKeys).executeSync();
	ctx.kit.deleteFrom(auditLogs).executeSync();
	ctx.kit.deleteFrom(users).executeSync();
	resetRateLimit();
	updateSettings({ oauthClientAllowList: null });
});

afterEach(async () => {
	while (openReaders.length) await openReaders.pop()!.cancel();
});

type StreamExtra = {
	headers?: HeadersInit;
	cookies?: { get?: (name: string) => string | undefined };
	oauth?: { userId: number; clientId: string; scopes: string[] };
};

function sessionCookies(token: string) {
	return { get: (name: string) => (name === 'session' ? token : undefined) };
}

function makeEvent(user: unknown, signal?: AbortSignal, extra?: StreamExtra) {
	return {
		locals: extra?.oauth ? { user, oauth: extra.oauth } : { user },
		request: new Request('http://localhost/api/events', { signal, headers: extra?.headers }),
		getClientAddress: () => '127.0.0.1',
		cookies: extra?.cookies
	} as never;
}

async function openStream(user: unknown, signal?: AbortSignal, extra?: StreamExtra) {
	const res = await GET(makeEvent(user, signal, extra));
	expect(res.status).toBe(200);
	const reader = res.body!.getReader() as ReadableStreamDefaultReader<Uint8Array>;
	openReaders.push(reader);
	// First chunk is always the reconnect-hint prologue.
	const prologue = decoder.decode((await reader.read()).value);
	expect(prologue).toContain('retry:');
	return reader;
}

async function expectClosed(reader: ReadableStreamDefaultReader<Uint8Array>, secrets: string[] = []) {
	const result = await reader.read();
	const text = result.value ? decoder.decode(result.value) : '';
	expect(text).not.toContain('auth-revoked');
	for (const secret of secrets) expect(text).not.toContain(secret);
	expect(result.done).toBe(true);
}

function pkcePair() {
	const verifier = randomBytes(32).toString('base64url');
	const challenge = createHash('sha256').update(verifier).digest('base64url');
	return { verifier, challenge };
}

function issueAccessToken(userId: number, scopes: Scope[] = ['trips:read']) {
	const { client, plaintextSecret } = createClient(userId, {
		clientName: 'Stream',
		redirectUris: ['https://app.example/cb'],
		scopes
	});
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
	if ('error' in result) throw new Error(result.error);
	return { client, plaintextSecret, accessToken: result.accessToken, refreshToken: result.refreshToken };
}

function oauthExtra(userId: number, clientId: string, accessToken: string, sessionToken?: string): StreamExtra {
	return {
		headers: { authorization: `Bearer ${accessToken}` },
		oauth: { userId, clientId, scopes: ['trips:read'] },
		cookies: sessionToken ? sessionCookies(sessionToken) : undefined
	};
}

function tokenId(accessToken: string): number {
	const hash = createHash('sha256').update(accessToken).digest('hex');
	const row = ctx.kit.selectFrom(oauthTokens).where(eq(oauthTokens.access_token_hash, hash)).executeSync()[0];
	if (!row) throw new Error('token row missing');
	return Number(row.id);
}

async function expectHeartbeats(reader: ReadableStreamDefaultReader<Uint8Array>, count: number) {
	for (let i = 0; i < count; i++) {
		const beat = decoder.decode((await reader.read()).value);
		expect(beat).toContain(': hb');
		expect(beat).not.toContain('auth-revoked');
	}
}

/** Read one chunk, or null when nothing arrives within `ms`. */
async function readChunk(reader: ReadableStreamDefaultReader<Uint8Array>, ms = 200): Promise<string | null> {
	const pending = pendingReads.get(reader) ?? reader.read();
	pendingReads.delete(reader);
	const result = await Promise.race([
		pending,
		new Promise<null>((resolve) => setTimeout(() => resolve(null), ms))
	]);
	if (!result) {
		pendingReads.set(reader, pending);
		return null;
	}
	if (result.done || !result.value) return null;
	return decoder.decode(result.value);
}

test('rejects unauthenticated requests with 401', async () => {
	await expect(GET(makeEvent(null))).rejects.toMatchObject({ status: 401 });
});

test('streams SSE headers for a signed-in user', async () => {
	const user = makeUser(ctx.kit);
	const res = await GET(makeEvent(user));
	expect(res.status).toBe(200);
	expect(res.headers.get('content-type')).toBe('text/event-stream');
	expect(res.headers.get('cache-control')).toBe('no-cache');
	expect(res.headers.get('x-accel-buffering')).toBe('no');
	await res.body!.cancel();
});

test('delivers only trips the subscriber can view', async () => {
	const owner = makeUser(ctx.kit, { email: 'o@x.c' });
	const viewer = makeUser(ctx.kit, { email: 'v@x.c' });
	const shared = makeTrip(ctx.kit, owner.id, { name: 'Shared' });
	const privateTrip = makeTrip(ctx.kit, owner.id, { name: 'Private' });
	tripsRepo.createShare({ tripId: shared.id, sharedWithUserId: viewer.id });

	const reader = await openStream(viewer);
	publishTripChanged(privateTrip.id);
	expect(await readChunk(reader, 150)).toBeNull();

	publishTripChanged(shared.id);
	const chunk = await readChunk(reader);
	expect(chunk).toContain('event: trip');
	expect(chunk).toContain(`"id":${shared.id}`);
	expect(chunk).not.toContain(`"id":${privateTrip.id}`);
});

test('share mutations refresh the subscriber viewable set', async () => {
	const owner = makeUser(ctx.kit, { email: 'o@x.c' });
	const viewer = makeUser(ctx.kit, { email: 'v@x.c' });
	const trip = makeTrip(ctx.kit, owner.id, { name: 'T' });

	const reader = await openStream(viewer);
	publishTripChanged(trip.id);
	expect(await readChunk(reader, 150)).toBeNull();

	// Granting a share notifies the viewer and unlocks delivery.
	const share = tripsRepo.createShare({ tripId: trip.id, sharedWithUserId: viewer.id });
	expect(await readChunk(reader)).toContain('event: shares');
	publishTripChanged(trip.id);
	expect(await readChunk(reader)).toContain(`"id":${trip.id}`);

	// Revoking it stops delivery again.
	tripsRepo.deleteShare(share.id);
	expect(await readChunk(reader)).toContain('event: shares');
	publishTripChanged(trip.id);
	expect(await readChunk(reader, 150)).toBeNull();
});

test('heartbeats keep the stream alive and abort cleans up the subscription', async () => {
	vi.useFakeTimers();
	try {
		const user = makeUser(ctx.kit);
		const controller = new AbortController();
		const res = await GET(makeEvent(user, controller.signal));
		const reader = res.body!.getReader() as ReadableStreamDefaultReader<Uint8Array>;
		openReaders.push(reader);
		await reader.read(); // prologue
		expect(streamCounts().total).toBe(1);

		await vi.advanceTimersByTimeAsync(25_000);
		const beat = decoder.decode((await reader.read()).value);
		expect(beat).toContain(': hb');

		controller.abort();
		expect(streamCounts().total).toBe(0);
	} finally {
		vi.useRealTimers();
	}
});

test('closes the stream and cleans up after _MAX_STREAM_DURATION_MS', async () => {
	vi.useFakeTimers();
	try {
		const user = makeUser(ctx.kit);
		const res = await GET(makeEvent(user));
		expect(res.status).toBe(200);
		const reader = res.body!.getReader() as ReadableStreamDefaultReader<Uint8Array>;
		openReaders.push(reader);
		await reader.read(); // prologue
		expect(streamCounts().total).toBe(1);

		await vi.advanceTimersByTimeAsync(_MAX_STREAM_DURATION_MS);
		expect(streamCounts().total).toBe(0);
		// Drain any buffered heartbeats; the stream must reach EOF without hanging.
		let done = false;
		for (let i = 0; i < 64 && !done; i++) {
			done = (await reader.read()).done;
		}
		expect(done).toBe(true);
	} finally {
		vi.useRealTimers();
	}
});

test('caps concurrent streams per user with 429', async () => {
	const user = makeUser(ctx.kit);
	for (let i = 0; i < 5; i++) await openStream(user);
	await expect(GET(makeEvent(user))).rejects.toMatchObject({ status: 429 });
});

test('rate limits repeated connection attempts', async () => {
	const user = makeUser(ctx.kit);
	for (let i = 0; i < 30; i++) {
		const res = await GET(makeEvent(user));
		expect(res.status).toBe(200);
		await res.body!.cancel();
	}
	await expect(GET(makeEvent(user))).rejects.toMatchObject({ status: 429 });
});

test('createTrip refreshes the owner viewable set before the trip event', async () => {
	const owner = makeUser(ctx.kit, { email: 'owner@x.c' });
	const otherUser = makeUser(ctx.kit, { email: 'other@x.c' });
	const ownerReader = await openStream(owner);
	const otherReader = await openStream(otherUser);

	const created = tripsRepo.createTrip(owner.id, { name: 'Fresh Trip' });
	const shares = await readChunk(ownerReader);
	expect(shares).toContain('event: shares');
	expect(shares).not.toContain('event: trip');
	const createdEvent = await readChunk(ownerReader);
	expect(createdEvent).toContain('event: trip');
	expect(createdEvent).toContain(`"id":${created.id}`);

	tripsRepo.updateTrip(created.id, { name: 'Fresh Trip edited' });
	const edited = await readChunk(ownerReader);
	expect(edited).toContain('event: trip');
	expect(edited).toContain(`"id":${created.id}`);

	expect(await readChunk(otherReader, 150)).toBeNull();
	expect(streamCounts().total).toBe(2);
});

test('session revocation closes only the invalidated session stream', async () => {
	const user = makeUser(ctx.kit, { email: 'sessions@x.c' });
	const trip = makeTrip(ctx.kit, user.id, { name: 'Visible' });
	const s1 = createSession(user.id);
	const s2 = createSession(user.id);
	const reader1 = await openStream(user, undefined, { cookies: sessionCookies(s1) });
	const reader2 = await openStream(user, undefined, { cookies: sessionCookies(s2) });
	expect(streamCounts().total).toBe(2);

	invalidateSession(s1);
	expect(streamCounts().total).toBe(1);
	await expectClosed(reader1, [s1, s2]);

	publishTripChanged(trip.id);
	const live = await readChunk(reader2);
	expect(live).toContain('event: trip');
	expect(live).toContain(`"id":${trip.id}`);
	expect(live).not.toContain('auth-revoked');
	expect(live).not.toContain(s1);
	expect(live).not.toContain(s2);

	const s3 = createSession(user.id);
	const reader3 = await openStream(user, undefined, { cookies: sessionCookies(s3) });
	expect(streamCounts().total).toBe(2);
	invalidateOtherSessions(user.id, s2);
	expect(streamCounts().total).toBe(1);
	await expectClosed(reader3, [s2, s3]);
	publishTripChanged(trip.id);
	const stillLive = await readChunk(reader2);
	expect(stillLive).toContain(`"id":${trip.id}`);
	expect(stillLive).not.toContain('auth-revoked');

	invalidateAllSessions(user.id);
	expect(streamCounts().total).toBe(0);
	await expectClosed(reader2, [s2]);
});

test('admin disable closes session and OAuth streams immediately', async () => {
	const admin = makeUser(ctx.kit, { email: 'admin-disable@x.c', role: 'admin', displayName: 'Admin' });
	const user = makeUser(ctx.kit, { email: 'target-disable@x.c', displayName: 'Target' });
	const sessionToken = createSession(user.id);
	const grant = issueAccessToken(user.id);
	const sessionReader = await openStream(user, undefined, { cookies: sessionCookies(sessionToken) });
	const oauthReader = await openStream(user, undefined, oauthExtra(user.id, grant.client.clientId, grant.accessToken));
	expect(streamCounts().total).toBe(2);

	await adminUpdateUser(admin.id, user.id, {
		displayName: 'Target',
		email: user.email,
		role: 'user',
		disabled: true,
		mustResetPassword: false
	});

	expect(streamCounts().total).toBe(0);
	await expectClosed(sessionReader, [sessionToken]);
	await expectClosed(oauthReader, [grant.accessToken]);
});

test('admin delete closes session and API key streams immediately', async () => {
	const admin = makeUser(ctx.kit, { email: 'admin-delete@x.c', role: 'admin', displayName: 'Admin' });
	const user = makeUser(ctx.kit, { email: 'target-delete@x.c', displayName: 'Target' });
	const sessionToken = createSession(user.id);
	const { token } = createApiKey(user.id, { name: 'phone', scopes: ['trips:read'] });
	const sessionReader = await openStream(user, undefined, { cookies: sessionCookies(sessionToken) });
	const keyReader = await openStream(user, undefined, {
		headers: { 'x-api-token': token },
		oauth: { userId: user.id, clientId: API_KEY_CLIENT_ID, scopes: ['trips:read'] }
	});
	expect(streamCounts().total).toBe(2);

	await adminDeleteUser(admin.id, user.id);

	expect(streamCounts().total).toBe(0);
	await expectClosed(sessionReader, [sessionToken]);
	await expectClosed(keyReader, [token]);
});

test('OAuth stream stays bound to its bearer when the session cookie is revoked', async () => {
	const user = makeUser(ctx.kit, { email: 'bearer@x.c' });
	const trip = makeTrip(ctx.kit, user.id, { name: 'Bearer trip' });
	const sessionToken = createSession(user.id);
	const grant = issueAccessToken(user.id);
	const reader = await openStream(
		user,
		undefined,
		oauthExtra(user.id, grant.client.clientId, grant.accessToken, sessionToken)
	);

	invalidateSession(sessionToken);
	expect(streamCounts().total).toBe(1);
	publishTripChanged(trip.id);
	const chunk = await readChunk(reader);
	expect(chunk).toContain('event: trip');
	expect(chunk).toContain(`"id":${trip.id}`);
	expect(chunk).not.toContain('auth-revoked');
	expect(chunk).not.toContain(grant.accessToken);
	expect(chunk).not.toContain(sessionToken);
});

test('revoking one OAuth token closes only the stream bound to it', async () => {
	const user = makeUser(ctx.kit, { email: 'revoke-one@x.c' });
	const trip = makeTrip(ctx.kit, user.id, { name: 'Two grants' });
	const keep = issueAccessToken(user.id);
	const drop = issueAccessToken(user.id);
	const keepReader = await openStream(user, undefined, oauthExtra(user.id, keep.client.clientId, keep.accessToken));
	const dropReader = await openStream(user, undefined, oauthExtra(user.id, drop.client.clientId, drop.accessToken));

	expect(revokeTokenForUser(user.id, drop.accessToken)).toBe(true);
	expect(streamCounts().total).toBe(1);
	await expectClosed(dropReader, [drop.accessToken, keep.accessToken]);
	publishTripChanged(trip.id);
	const chunk = await readChunk(keepReader);
	expect(chunk).toContain(`"id":${trip.id}`);
	expect(chunk).not.toContain('auth-revoked');
});

test('revokeTokenByIdForUser closes only the stream bound to that token', async () => {
	const user = makeUser(ctx.kit, { email: 'revoke-id@x.c' });
	const trip = makeTrip(ctx.kit, user.id, { name: 'By id' });
	const keep = issueAccessToken(user.id);
	const drop = issueAccessToken(user.id);
	const keepReader = await openStream(user, undefined, oauthExtra(user.id, keep.client.clientId, keep.accessToken));
	const dropReader = await openStream(user, undefined, oauthExtra(user.id, drop.client.clientId, drop.accessToken));

	expect(revokeTokenByIdForUser(user.id, tokenId(drop.accessToken))).toBe(true);
	expect(streamCounts().total).toBe(1);
	await expectClosed(dropReader, [drop.accessToken, keep.accessToken]);
	publishTripChanged(trip.id);
	expect(await readChunk(keepReader)).toContain(`"id":${trip.id}`);
});

test('revokeTokensForUser closes that user and leaves another user stream open', async () => {
	const user = makeUser(ctx.kit, { email: 'revoke-all@x.c' });
	const other = makeUser(ctx.kit, { email: 'revoke-all-other@x.c' });
	const otherTrip = makeTrip(ctx.kit, other.id, { name: 'Other' });
	const grant = issueAccessToken(user.id);
	const otherGrant = issueAccessToken(other.id);
	const reader = await openStream(user, undefined, oauthExtra(user.id, grant.client.clientId, grant.accessToken));
	const otherReader = await openStream(
		other,
		undefined,
		oauthExtra(other.id, otherGrant.client.clientId, otherGrant.accessToken)
	);

	expect(revokeTokensForUser(user.id)).toBeGreaterThan(0);
	expect(streamCounts().total).toBe(1);
	await expectClosed(reader, [grant.accessToken]);
	publishTripChanged(otherTrip.id);
	const chunk = await readChunk(otherReader);
	expect(chunk).toContain(`"id":${otherTrip.id}`);
	expect(chunk).not.toContain('auth-revoked');
});

test('deleteClient closes streams for that client and leaves another client open', async () => {
	const user = makeUser(ctx.kit, { email: 'delete-client@x.c' });
	const trip = makeTrip(ctx.kit, user.id, { name: 'Clients' });
	const drop = issueAccessToken(user.id);
	const keep = issueAccessToken(user.id);
	const dropReader = await openStream(user, undefined, oauthExtra(user.id, drop.client.clientId, drop.accessToken));
	const keepReader = await openStream(user, undefined, oauthExtra(user.id, keep.client.clientId, keep.accessToken));

	expect(deleteClient(user.id, drop.client.clientId)).toBe(true);
	expect(streamCounts().total).toBe(1);
	await expectClosed(dropReader, [drop.accessToken, keep.accessToken]);
	publishTripChanged(trip.id);
	expect(await readChunk(keepReader)).toContain(`"id":${trip.id}`);
});

test('refreshAccessToken closes the stream bound to the rotated access token', async () => {
	const user = makeUser(ctx.kit, { email: 'refresh@x.c' });
	const trip = makeTrip(ctx.kit, user.id, { name: 'Rotated' });
	const rotated = issueAccessToken(user.id);
	const keep = issueAccessToken(user.id);
	const rotatedReader = await openStream(
		user,
		undefined,
		oauthExtra(user.id, rotated.client.clientId, rotated.accessToken)
	);
	const keepReader = await openStream(user, undefined, oauthExtra(user.id, keep.client.clientId, keep.accessToken));

	const refreshed = refreshAccessToken({
		refreshToken: rotated.refreshToken,
		clientId: rotated.client.clientId,
		clientSecret: rotated.plaintextSecret
	});
	expect('error' in refreshed).toBe(false);
	expect(streamCounts().total).toBe(1);
	await expectClosed(rotatedReader, [rotated.accessToken, rotated.refreshToken, keep.accessToken]);
	publishTripChanged(trip.id);
	expect(await readChunk(keepReader)).toContain(`"id":${trip.id}`);
});

test('revoking one personal API key closes only that key stream', async () => {
	const user = makeUser(ctx.kit, { email: 'keys@x.c' });
	const trip = makeTrip(ctx.kit, user.id, { name: 'Keys' });
	const headerKey = createApiKey(user.id, { name: 'header', scopes: ['trips:read'] });
	const bearerKey = createApiKey(user.id, { name: 'bearer', scopes: ['trips:read'] });
	const oauth = { userId: user.id, clientId: API_KEY_CLIENT_ID, scopes: ['trips:read'] };
	const headerReader = await openStream(user, undefined, {
		headers: { 'x-api-token': headerKey.token },
		oauth
	});
	const bearerReader = await openStream(user, undefined, {
		headers: { authorization: `Bearer ${bearerKey.token}` },
		oauth
	});

	expect(revokeApiKey(user.id, headerKey.key.id)).toBe(true);
	expect(streamCounts().total).toBe(1);
	await expectClosed(headerReader, [headerKey.token, bearerKey.token]);
	publishTripChanged(trip.id);
	const live = await readChunk(bearerReader);
	expect(live).toContain(`"id":${trip.id}`);
	expect(live).not.toContain('auth-revoked');
	expect(live).not.toContain(bearerKey.token);

	expect(revokeApiKeysForUser(user.id)).toBe(1);
	expect(streamCounts().total).toBe(0);
	await expectClosed(bearerReader, [bearerKey.token]);
});

test('OAuth heartbeat recheck does not touch last_used_at and closes when the client is no longer allowed', async () => {
	vi.useFakeTimers();
	try {
		const user = makeUser(ctx.kit, { email: 'hb-oauth@x.c' });
		const grant = issueAccessToken(user.id);
		const reader = await openStream(user, undefined, oauthExtra(user.id, grant.client.clientId, grant.accessToken));
		expect(streamCounts().total).toBe(1);

		await vi.advanceTimersByTimeAsync(75_000);
		await expectHeartbeats(reader, 3);
		expect(ctx.kit.selectFrom(oauthTokens).executeSync()[0]?.last_used_at).toBeNull();

		updateSettings({ oauthClientAllowList: ['other-client'] });
		await vi.advanceTimersByTimeAsync(25_000);
		expect(streamCounts().total).toBe(0);
		await expectClosed(reader, [grant.accessToken]);
		expect(ctx.kit.selectFrom(oauthTokens).executeSync()[0]?.last_used_at).toBeNull();
	} finally {
		vi.useRealTimers();
	}
});

test('API key heartbeat recheck does not touch last_used_at and closes when the key expires', async () => {
	vi.useFakeTimers();
	try {
		const user = makeUser(ctx.kit, { email: 'hb-key@x.c' });
		const { token } = createApiKey(user.id, { name: 'hb', scopes: ['trips:read'] });
		const reader = await openStream(user, undefined, {
			headers: { 'x-api-token': token },
			oauth: { userId: user.id, clientId: API_KEY_CLIENT_ID, scopes: ['trips:read'] }
		});

		await vi.advanceTimersByTimeAsync(75_000);
		await expectHeartbeats(reader, 3);
		expect(ctx.kit.selectFrom(apiKeys).executeSync()[0]?.last_used_at).toBeNull();

		ctx.kit.updateTable(apiKeys).set({ expires_at: '2000-01-01T00:00:00.000Z' }).executeSync();
		await vi.advanceTimersByTimeAsync(25_000);
		expect(streamCounts().total).toBe(0);
		await expectClosed(reader, [token]);
		expect(ctx.kit.selectFrom(apiKeys).executeSync()[0]?.last_used_at).toBeNull();
	} finally {
		vi.useRealTimers();
	}
});

test('session heartbeat closes when the session is expired, the user is disabled, or a password reset is required', async () => {
	vi.useFakeTimers();
	try {
		const expired = makeUser(ctx.kit, { email: 'hb-session@x.c' });
		const expiredToken = createSession(expired.id);
		const expiredReader = await openStream(expired, undefined, { cookies: sessionCookies(expiredToken) });
		ctx.kit
			.updateTable(sessions)
			.set({ expires_at: '2000-01-01T00:00:00.000Z' })
			.where(eq(sessions.user_id, BigInt(expired.id)))
			.executeSync();
		await vi.advanceTimersByTimeAsync(25_000);
		expect(streamCounts().total).toBe(0);
		await expectClosed(expiredReader, [expiredToken]);

		const disabled = makeUser(ctx.kit, { email: 'hb-disabled@x.c' });
		const disabledToken = createSession(disabled.id);
		const disabledReader = await openStream(disabled, undefined, { cookies: sessionCookies(disabledToken) });
		ctx.kit.updateTable(users).set({ disabled: true }).where(eq(users.id, BigInt(disabled.id))).executeSync();
		await vi.advanceTimersByTimeAsync(25_000);
		expect(streamCounts().total).toBe(0);
		await expectClosed(disabledReader, [disabledToken]);

		const reset = makeUser(ctx.kit, { email: 'hb-reset@x.c' });
		const resetToken = createSession(reset.id);
		const resetReader = await openStream(reset, undefined, { cookies: sessionCookies(resetToken) });
		ctx.kit
			.updateTable(users)
			.set({ must_reset_password: true })
			.where(eq(users.id, BigInt(reset.id)))
			.executeSync();
		await vi.advanceTimersByTimeAsync(25_000);
		expect(streamCounts().total).toBe(0);
		await expectClosed(resetReader, [resetToken]);
	} finally {
		vi.useRealTimers();
	}
});
