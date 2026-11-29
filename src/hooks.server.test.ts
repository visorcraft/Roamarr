import { test, expect, vi } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';

const ctx = vi.hoisted(() => ({ kit: null as never }));
vi.mock('./lib/server/db', async () => {
	const { freshDb } = await import('../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

const bootMock = vi.hoisted(() => ({
	missingSecret: false,
	bootError: undefined as string | undefined
}));
vi.mock('./lib/server/boot', async () => ({
	bootApp: () => {},
	isMissingSecret: () => bootMock.missingSecret,
	getBootError: () => bootMock.bootError
}));

import { handle, handleError, isForbiddenCrossSiteForm, requiredApiScope, extractCspScriptTokens } from './hooks.server';
import { createSession, validateSession } from './lib/server/auth';
import { getSessionByTokenHash, updateSessionByTokenHash } from './lib/server/repositories/usersRepo';
import { updateSettings } from './lib/server/settings';
import { makeKitUser } from '../tests/kitHelpers';
import { createAuthorizationCode, createClient } from './lib/server/oauth';
import { createApiKey } from './lib/server/apiKeys';
import { DEFAULT_MAX_ATTEMPTS, resetRateLimit } from './lib/server/rateLimit';
import { POST as tokenPost } from './routes/oauth/token/+server';
import { GET as protectedResourceGet } from './routes/.well-known/oauth-protected-resource/mcp/+server';
import { GET as mcpGet } from './routes/mcp/+server';

const ev = (path: string) => ({
	url: new URL('http://x' + path),
	cookies: { get: () => undefined },
	locals: {} as App.Locals,
	request: new Request('http://x' + path)
});

async function run(path: string) {
	return (handle({ event: ev(path) as any, resolve: async () => new Response('ok') }) as Promise<
		Response
	>).catch((e: any) => e);
}

test('redirects to /setup before setup is complete', async () => {
	const res: any = await run('/');
	expect(res.status).toBe(302);
	expect(res.headers.get('location')).toBe('/setup');
});

test('anonymous hitting a protected route is redirected to /login', async () => {
	updateSettings({ setupComplete: true });
	const res: any = await run('/trips');
	expect(res.status).toBe(302);
	expect(res.headers.get('location')).toBe('/login');
});

test('OAuth registration is public', async () => {
	updateSettings({ setupComplete: true });
	expect((await run('/oauth/register') as Response).status).toBe(200);
});

test('OAuth browser clients receive CORS preflight and response headers', async () => {
	updateSettings({ setupComplete: true });
	const preflight = ev('/oauth/register');
	preflight.request = new Request(preflight.url, { method: 'OPTIONS', headers: { origin: 'http://127.0.0.1:8087', 'access-control-request-method': 'POST' } });
	const response = await handle({ event: preflight as any, resolve: async () => { throw new Error('preflight must not dispatch'); } }) as Response;
	expect(response.status).toBe(204);
	expect(response.headers.get('access-control-allow-origin')).toBe('*');
	const discovery = await handle({ event: ev('/.well-known/oauth-authorization-server') as any, resolve: async () => new Response('{}') }) as Response;
	expect(discovery.headers.get('access-control-allow-origin')).toBe('*');
});

test.each([
	{ path: '/.well-known/oauth-protected-resource/mcp', get: protectedResourceGet, status: 200 },
	{ path: '/mcp', get: mcpGet, status: 401 }
])('exposes MCP CORS headers on OPTIONS and GET $path', async ({ path, get, status }) => {
	updateSettings({ setupComplete: true });
	const origin = 'https://client.example';
	const preflight = ev(path);
	preflight.request = new Request(preflight.url, {
		method: 'OPTIONS',
		headers: { origin, 'access-control-request-method': 'GET', 'access-control-request-headers': 'x-api-token' }
	});
	const event = { ...ev(path), getClientAddress: () => '192.0.2.1' };
	event.request = new Request(event.url, { headers: { origin } });
	const resolve = vi.fn(async () => get(event as any));
	const options = await handle({ event: preflight as any, resolve }) as Response;
	expect(options.status).toBe(204);
	expect(resolve).not.toHaveBeenCalled();

	const response = await handle({ event: event as any, resolve }) as Response;
	expect(response.status).toBe(status);
	for (const res of [options, response]) {
		expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
		expect(res.headers.get('Access-Control-Allow-Headers')).toContain('X-Api-Token');
		expect(res.headers.get('Access-Control-Expose-Headers')).toContain('WWW-Authenticate');
	}
});

test('keeps form CSRF protection while allowing OAuth protocol POSTs without Origin', () => {
	const form = (path: string, origin?: string, auth?: string) =>
		new Request(`https://roamarr.example${path}`, {
			method: 'POST',
			headers: {
				'content-type': 'application/x-www-form-urlencoded',
				...(origin ? { origin } : {}),
				...(auth ? { authorization: auth } : {})
			}
		});
	expect(isForbiddenCrossSiteForm(form('/login'), new URL('https://roamarr.example/login'))).toBe(true);
	expect(isForbiddenCrossSiteForm(form('/login', 'https://evil.example'), new URL('https://roamarr.example/login'))).toBe(true);
	expect(isForbiddenCrossSiteForm(form('/login', 'https://roamarr.example'), new URL('https://roamarr.example/login'))).toBe(false);
	expect(isForbiddenCrossSiteForm(form('/oauth/token'), new URL('https://roamarr.example/oauth/token'))).toBe(false);
	expect(isForbiddenCrossSiteForm(form('/oauth/revoke'), new URL('https://roamarr.example/oauth/revoke'))).toBe(false);
});

test.each([
	['Authorization', 'Bearer tok'],
	['X-Api-Token', 'rk_x']
])('%s only bypasses form CSRF checks on API routes', (header, value) => {
	const headers = {
		'content-type': 'application/x-www-form-urlencoded',
		origin: 'https://evil.example',
		[header]: value
	};
	const browserUrl = new URL('https://roamarr.example/backup');
	const apiUrl = new URL('https://roamarr.example/api/cards');
	expect(isForbiddenCrossSiteForm(new Request(browserUrl, { method: 'POST', headers }), browserUrl)).toBe(true);
	expect(isForbiddenCrossSiteForm(new Request(apiUrl, { method: 'POST', headers }), apiUrl)).toBe(false);
});

test('allows Bearer-authenticated multipart API uploads without matching Origin', () => {
	const multiport = (path: string, origin?: string, auth?: string) =>
		new Request(`https://roamarr.example${path}`, {
			method: 'POST',
			headers: {
				'content-type': 'multipart/form-data; boundary=----x',
				...(origin ? { origin } : {}),
				...(auth ? { authorization: auth } : {})
			}
		});
	const url = new URL('https://roamarr.example/api/mobile/trips/1/poster');
	// Native mobile upload: multipart + Bearer, no Origin
	expect(
		isForbiddenCrossSiteForm(multiport('/api/mobile/trips/1/poster', undefined, 'Bearer tok'), url)
	).toBe(false);
	// Native with a non-site Origin still allowed when Bearer is present
	expect(
		isForbiddenCrossSiteForm(
			multiport('/api/mobile/trips/1/poster', 'https://evil.example', 'Bearer tok'),
			url
		)
	).toBe(false);
	// Cookie-session form-style multipart without Bearer remains blocked
	expect(isForbiddenCrossSiteForm(multiport('/api/mobile/trips/1/poster'), url)).toBe(true);
});

test('blocks cross-site application/json unsafe requests (mismatched Origin or Sec-Fetch-Site)', () => {
	const json = (method: string, headers: Record<string, string>) =>
		new Request('https://roamarr.example/api/cards', {
			method,
			headers: { 'content-type': 'application/json', ...headers }
		});
	const url = new URL('https://roamarr.example/api/cards');
	for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
		// Mismatched Origin
		expect(
			isForbiddenCrossSiteForm(json(method, { origin: 'https://evil.example' }), url)
		).toBe(true);
		// Sec-Fetch-Site: cross-site (no Origin)
		expect(
			isForbiddenCrossSiteForm(json(method, { 'sec-fetch-site': 'cross-site' }), url)
		).toBe(true);
	}
});

test('allows same-origin application/json POST and JSON POST without Origin/Sec-Fetch-Site', () => {
	const json = (headers: Record<string, string>) =>
		new Request('https://roamarr.example/api/cards', {
			method: 'POST',
			headers: { 'content-type': 'application/json', ...headers }
		});
	const url = new URL('https://roamarr.example/api/cards');
	expect(isForbiddenCrossSiteForm(json({ origin: 'https://roamarr.example' }), url)).toBe(false);
	expect(isForbiddenCrossSiteForm(json({}), url)).toBe(false);
});

test('allows Bearer- and X-Api-Token-authenticated JSON POSTs with cross-site headers', () => {
	const json = (headers: Record<string, string>) =>
		new Request('https://roamarr.example/api/cards', {
			method: 'POST',
			headers: { 'content-type': 'application/json', ...headers }
		});
	const url = new URL('https://roamarr.example/api/cards');
	const cases: Array<Record<string, string>> = [
		{ authorization: 'Bearer tok', origin: 'https://evil.example' },
		{ authorization: 'Bearer tok', 'sec-fetch-site': 'cross-site' },
		{ 'x-api-token': 'rk_x', origin: 'https://evil.example' },
		{ 'x-api-token': 'rk_x', 'sec-fetch-site': 'cross-site' }
	];
	for (const headers of cases) {
		expect(isForbiddenCrossSiteForm(json(headers), url)).toBe(false);
	}
});

test('allows POST /oauth/register with cross-origin Origin and application/json', () => {
	const request = new Request('https://roamarr.example/oauth/register', {
		method: 'POST',
		headers: { 'content-type': 'application/json', origin: 'https://evil.example' }
	});
	expect(
		isForbiddenCrossSiteForm(request, new URL('https://roamarr.example/oauth/register'))
	).toBe(false);
});

test('maps mobile API methods to least-privilege scopes', () => {
	expect(requiredApiScope('/api/admin1', 'GET')).toBe('places:read');
	expect(requiredApiScope('/api/admin1/US', 'GET')).toBe('places:read');
	expect(requiredApiScope('/api/cards', 'GET')).toBe('cards:read');
	expect(requiredApiScope('/api/cards/3', 'DELETE')).toBe('cards:write');
	expect(requiredApiScope('/api/travel-documents/3', 'PATCH')).toBe('travel-docs:write');
	expect(requiredApiScope('/api/groups', 'GET')).toBe('sharing:read');
	expect(requiredApiScope('/api/fare-watches', 'POST')).toBe('fares:write');
	expect(requiredApiScope('/api/fare-providers', 'PATCH')).toBe('fares:write');
	expect(requiredApiScope('/api/mobile-admin', 'GET')).toBe('admin:read');
	expect(requiredApiScope('/api/mobile/trips/1/poster', 'POST')).toBe('trips:write');
	expect(requiredApiScope('/api/mobile/trips/1/documents', 'GET')).toBe('trips:read');
	expect(requiredApiScope('/api/mobile/trips/1/documents', 'POST')).toBe('trips:write');
	expect(requiredApiScope('/api/mobile/trips/1/documents/3', 'DELETE')).toBe('trips:write');
	expect(requiredApiScope('/api/mobile/trips/1/sharing', 'GET')).toBe('sharing:read');
	expect(requiredApiScope('/api/mobile/trips/1/sharing', 'POST')).toBe('sharing:write');
	expect(requiredApiScope('/api/mobile/segments/1', 'PATCH')).toBe('segments:write');
	expect(requiredApiScope('/api/mobile/trip-transfer', 'GET')).toBe('trips:read');
	expect(requiredApiScope('/api/mobile/trip-merge', 'POST')).toBe('trips:write');
	expect(requiredApiScope('/api/mobile/email-processing', 'PATCH')).toBe('profile-prefs:write');
	expect(requiredApiScope('/api/mobile/admin-backup', 'GET')).toBe('admin:read');
	expect(requiredApiScope('/api/mobile/admin-maps', 'POST')).toBe('admin:write');
	expect(requiredApiScope('/api/mobile/expenses/1/attachments', 'GET')).toBe('expenses:read');
	expect(requiredApiScope('/api/mobile/notifications', 'PATCH')).toBe('notifications:write');
	expect(requiredApiScope('/api/mobile/security', 'POST')).toBe('security:write');
	expect(requiredApiScope('/api/mobile/calendar', 'POST')).toBe('calendar:write');
	expect(requiredApiScope('/api/places/search', 'GET')).toBe('saved-places:read');
	expect(requiredApiScope('/api/mobile/places/3/gallery', 'POST')).toBe('saved-places:write');
	expect(requiredApiScope('/api/mobile/trips/1/gallery', 'POST')).toBe('trips:write');
	expect(requiredApiScope('/api/audit-logs', 'GET')).toBe('admin:read');
	expect(requiredApiScope('/api/jobs', 'GET')).toBe('admin:read');
	expect(requiredApiScope('/api/webauthn/register/options', 'POST')).toBe('security:write');
	expect(requiredApiScope('/api/events', 'GET')).toBe('trips:read');
});

test('rejects invalid bearer tokens with JSON instead of login redirect', async () => {
	updateSettings({ setupComplete: true });
	const event = ev('/api/cards');
	event.request = new Request(event.url, { headers: { authorization: 'Bearer invalid' } });
	const res = await handle({ event: event as any, resolve: async () => new Response('ok') }) as Response;
	expect(res.status).toBe(401);
	expect(await res.json()).toEqual({ error: 'Invalid or expired access token' });
});

async function createCardsAccessToken(userId: number): Promise<string> {
	const { client, plaintextSecret } = createClient(userId, {
		clientName: 'Mobile test', redirectUris: ['https://app.example/cb'], scopes: ['cards:read']
	});
	const verifier = randomBytes(32).toString('base64url');
	const { code } = createAuthorizationCode({
		userId, clientId: client.clientId, scopes: ['cards:read'],
		codeChallenge: createHash('sha256').update(verifier).digest('base64url'), redirectUri: client.redirectUris[0]
	});
	const tokenResponse = await tokenPost({
		request: new Request('http://x/oauth/token', { method: 'POST', body: new URLSearchParams({
			grant_type: 'authorization_code', code, client_id: client.clientId,
			client_secret: plaintextSecret!, code_verifier: verifier
		}) }), getClientAddress: () => '127.0.0.1'
	} as any);
	expect(tokenResponse.status).toBe(200);
	const { access_token } = await tokenResponse.json();
	return access_token;
}

test('authenticates scoped bearer tokens on the API and rejects them on browser routes', async () => {
	updateSettings({ setupComplete: true });
	const user = makeKitUser({ email: 'mobile@x.c', password_hash: 'x', display_name: 'Mobile', role: 'admin' });
	const access_token = await createCardsAccessToken(Number(user.id));
	const event = ev('/api/cards');
	event.request = new Request(event.url, { headers: { authorization: `Bearer ${access_token}` } });
	const response = await handle({ event: event as any, resolve: async ({ locals }) => {
		expect(locals.user?.id).toBe(Number(user.id));
		expect(locals.oauth?.scopes).toEqual(['cards:read']);
		return new Response('ok');
	} }) as Response;
	expect(response.status).toBe(200);
	const writeEvent = ev('/api/cards/1');
	writeEvent.request = new Request(writeEvent.url, { method: 'DELETE', headers: { authorization: `Bearer ${access_token}` } });
	const denied = await handle({ event: writeEvent as any, resolve: async () => new Response('should not run') }) as Response;
	expect(denied.status).toBe(403);
	expect(await denied.json()).toEqual({ error: 'Missing required scope: cards:write' });

	const resolve = vi.fn(async () => new Response('should not run'));
	for (const path of ['/trips', '/backup', '/admin/users', '/oauth/authorize']) {
		const browserEvent = ev(path);
		browserEvent.request = new Request(browserEvent.url, { headers: { authorization: `Bearer ${access_token}` } });
		const rejected = await handle({ event: browserEvent as any, resolve }) as Response;
		expect(rejected.status, path).toBe(401);
		expect(await rejected.json()).toEqual({ error: 'Bearer tokens are only allowed on /api and /mcp endpoints' });
		expect(browserEvent.locals.user).toBeUndefined();
		expect(browserEvent.locals.oauth).toBeUndefined();
	}
	expect(resolve).not.toHaveBeenCalled();
});

test.each(['Authorization', 'X-Api-Token'])('%s authentication leaves the browser session untouched', async (header) => {
	updateSettings({ setupComplete: true });
	const user = makeKitUser({ email: `session-${header}@x.c`, password_hash: 'x', display_name: 'Session' });
	const userId = Number(user.id);
	const credential = header === 'Authorization'
		? `Bearer ${await createCardsAccessToken(userId)}`
		: createApiKey(userId, { name: 'script', scopes: ['cards:read'] }).token;
	const session = createSession(userId, '192.0.2.2', 'Browser');
	const tokenHash = createHash('sha256').update(session).digest('hex');
	const original = updateSessionByTokenHash(tokenHash, {
		expires_at: new Date(Date.now() + 60_000).toISOString()
	});
	expect(original).not.toBeNull();
	const cookies = { get: (name: string) => name === 'session' ? session : undefined, set: vi.fn() };
	const event = { ...ev('/api/cards'), cookies, getClientAddress: () => '192.0.2.3' };
	event.request = new Request(event.url, { headers: { [header]: credential, 'user-agent': 'Script' } });
	const response = await handle({ event: event as any, resolve: async ({ locals }) => {
		expect(locals.oauth?.userId).toBe(userId);
		return new Response('ok');
	} }) as Response;
	expect(response.status).toBe(200);
	expect(getSessionByTokenHash(tokenHash)).toEqual(original);
	expect(cookies.set).not.toHaveBeenCalled();
});

test.each(['/api/cards', '/mcp'])('rate-limits invalid Bearer credentials on %s only', async (path) => {
	updateSettings({ setupComplete: true });
	resetRateLimit();
	try {
		const attempt = (requestPath: string) => {
			const event = { ...ev(requestPath), getClientAddress: () => '192.0.2.4' };
			event.request = new Request(event.url, { headers: { authorization: 'Bearer invalid' } });
			return handle({ event: event as any, resolve: async () => { throw new Error('must not dispatch'); } });
		};
		for (let i = 0; i < DEFAULT_MAX_ATTEMPTS; i++) {
			expect((await attempt('/trips')).status).toBe(401);
			expect((await attempt(path)).status).toBe(401);
		}
		const limited = await attempt(path);
		expect(limited.status).toBe(429);
		expect(await limited.json()).toEqual({ error: 'Too many requests' });
		if (path === '/mcp') expect(limited.headers.get('Access-Control-Allow-Origin')).toBe('*');
		expect((await attempt('/trips')).status).toBe(401);
	} finally {
		resetRateLimit();
	}
});

test.each([
	['Authorization', 'Bearer invalid', 'Invalid or expired access token'],
	['X-Api-Token', 'rk_' + '0'.repeat(64), 'Invalid or expired API key']
])('exposes the MCP challenge when %s is invalid', async (header, credential, message) => {
	updateSettings({ setupComplete: true });
	vi.stubEnv('ORIGIN', 'https://public.example/');
	try {
		const event = { ...ev('/mcp'), getClientAddress: () => '192.0.2.5' };
		event.request = new Request(event.url, { headers: { [header]: credential, origin: 'https://client.example' } });
		const res = await handle({ event: event as any, resolve: async () => { throw new Error('must not dispatch'); } });
		expect(res.status).toBe(401);
		expect(await res.json()).toEqual({ error: message });
		expect(res.headers.get('WWW-Authenticate')).toBe(
			'Bearer resource_metadata="https://public.example/.well-known/oauth-protected-resource/mcp"'
		);
		expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
		expect(res.headers.get('Access-Control-Expose-Headers')).toContain('WWW-Authenticate');
		expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
	} finally {
		vi.unstubAllEnvs();
	}
});

test('passes Bearer authentication for POST /oauth/revoke to the route handler', async () => {
	updateSettings({ setupComplete: true });
	const event = ev('/oauth/revoke');
	event.request = new Request(event.url, {
		method: 'POST',
		headers: { authorization: 'Bearer route-handled-token' },
		body: new URLSearchParams({ token: 'token-to-revoke' })
	});
	const resolve = vi.fn(async () => new Response('ok'));
	const response = await handle({ event: event as any, resolve }) as Response;
	expect(response.status).toBe(200);
	expect(resolve).toHaveBeenCalledOnce();
	expect(event.locals.user).toBeNull();
	expect(event.locals.oauth).toBeUndefined();
});

test('accepts X-Api-Token on /api routes and enforces its scopes', async () => {
	updateSettings({ setupComplete: true });
	const user = makeKitUser({ email: 'key@x.c', password_hash: 'x', display_name: 'Key' });
	const { token } = createApiKey(Number(user.id), { name: 'script', scopes: ['cards:read'] });

	const event = ev('/api/cards');
	event.request = new Request(event.url, { headers: { 'x-api-token': token } });
	const response = await handle({
		event: event as any,
		resolve: async ({ locals }) => {
			expect(locals.user?.id).toBe(Number(user.id));
			expect(locals.oauth?.scopes).toEqual(['cards:read']);
			expect(locals.oauth?.clientId).toBe('api-key');
			return new Response('ok');
		}
	}) as Response;
	expect(response.status).toBe(200);

	// Scope denial propagates through the same guard OAuth tokens use.
	const write = ev('/api/cards/1');
	write.request = new Request(write.url, {
		method: 'DELETE',
		headers: { 'x-api-token': token }
	});
	const denied = await handle({
		event: write as any,
		resolve: async () => new Response('should not run')
	}) as Response;
	expect(denied.status).toBe(403);
	expect(await denied.json()).toEqual({ error: 'Missing required scope: cards:write' });
});

test('accepts an rk_-prefixed Bearer token as an API key', async () => {
	updateSettings({ setupComplete: true });
	const user = makeKitUser({ email: 'key2@x.c', password_hash: 'x', display_name: 'Key2' });
	const { token } = createApiKey(Number(user.id), { name: 'script', scopes: ['trips:read'] });
	const event = ev('/api/trips');
	event.request = new Request(event.url, { headers: { authorization: `Bearer ${token}` } });
	const response = await handle({
		event: event as any,
		resolve: async ({ locals }) => {
			expect(locals.user?.id).toBe(Number(user.id));
			expect(locals.oauth?.clientId).toBe('api-key');
			return new Response('ok');
		}
	}) as Response;
	expect(response.status).toBe(200);
});

test('rejects invalid API keys with 401 and rate-limits repeated failures', async () => {
	updateSettings({ setupComplete: true });
	resetRateLimit();
	try {
		const attempt = () => {
			const event = ev('/api/cards');
			event.request = new Request(event.url, {
				headers: { 'x-api-token': 'rk_' + '0'.repeat(64) }
			});
			return handle({
				event: event as any,
				resolve: async () => new Response('should not run')
			}) as Promise<Response>;
		};
		for (let i = 0; i < 10; i++) {
			const res = await attempt();
			expect(res.status).toBe(401);
			expect(await res.json()).toEqual({ error: 'Invalid or expired API key' });
		}
		const limited = await attempt();
		expect(limited.status).toBe(429);
	} finally {
		resetRateLimit();
	}
});

test('API keys never authenticate browser page routes', async () => {
	updateSettings({ setupComplete: true });
	const user = makeKitUser({ email: 'key3@x.c', password_hash: 'x', display_name: 'Key3' });
	const { token } = createApiKey(Number(user.id), { name: 'script', scopes: ['trips:read'] });

	// X-Api-Token on a page route is ignored: no session, plain /login redirect.
	const headerEvent = ev('/trips');
	headerEvent.request = new Request(headerEvent.url, { headers: { 'x-api-token': token } });
	const res = (await handle({
		event: headerEvent as any,
		resolve: async () => new Response('should not run')
	})) as Response;
	expect(res.status).toBe(302);
	expect(res.headers.get('location')).toBe('/login');

	// The Bearer header is rejected on page routes, including for rk_ tokens.
	const bearerEvent = ev('/trips');
	bearerEvent.request = new Request(bearerEvent.url, {
		headers: { authorization: `Bearer ${token}` }
	});
	const bearerRes = (await handle({
		event: bearerEvent as any,
		resolve: async () => new Response('should not run')
	})) as Response;
	expect(bearerRes.status).toBe(401);
});

test('allows X-Api-Token-authenticated form posts without matching Origin', () => {
	const request = new Request('https://roamarr.example/api/mobile/trips/1/poster', {
		method: 'POST',
		headers: { 'content-type': 'multipart/form-data; boundary=----x', 'x-api-token': 'rk_x' }
	});
	expect(
		isForbiddenCrossSiteForm(request, new URL('https://roamarr.example/api/mobile/trips/1/poster'))
	).toBe(false);
});

function parseCsp(header: string | null) {
	const map = new Map<string, string[]>();
	if (!header) return map;
	for (const part of header.split(';')) {
		const trimmed = part.trim();
		if (!trimmed) continue;
		const [key, ...values] = trimmed.split(/\s+/);
		map.set(key, values);
	}
	return map;
}

test('sets baseline security and CSP headers on a public response', async () => {
	updateSettings({ setupComplete: true });
	const res = (await run('/login')) as Response;
	expect(res.status).toBe(200);
	expect(res.headers.get('X-Frame-Options')).toBe('DENY');
	expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
	expect(res.headers.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin');
	expect(res.headers.get('Strict-Transport-Security')).toBe(
		'max-age=63072000; includeSubDomains; preload'
	);

	const csp = res.headers.get('Content-Security-Policy');
	expect(csp).toBeTruthy();
	const parsed = parseCsp(csp);
	expect(parsed.get('default-src')).toContain("'self'");
	expect(parsed.get('script-src')).toEqual(["'self'"]);
	expect(parsed.get('style-src')).toContain("'unsafe-inline'");
	expect(parsed.get('style-src')).toContain('https://fonts.googleapis.com');
	expect(parsed.get('font-src')).toContain('https://fonts.gstatic.com');
	expect(parsed.get('form-action')).toEqual(["'self'"]);
	expect(parsed.get('frame-ancestors')).toEqual(["'none'"]);
	expect(parsed.get('object-src')).toEqual(["'none'"]);
	// MapLibre needs a blob worker and the configured tile origin (default: OpenStreetMap).
	expect(parsed.get('worker-src')).toContain('blob:');
	expect(parsed.get('img-src')).toContain('blob:');
	expect(parsed.get('connect-src')).toContain('https://tile.openstreetmap.org');
});

test('preserves SvelteKit script nonces while keeping Roamarr CSP directives', async () => {
	updateSettings({ setupComplete: true });
	const res = (await handle({
		event: ev('/login') as any,
		resolve: async () => new Response('ok', {
			headers: { 'Content-Security-Policy': "script-src 'self' 'nonce-abc123=='" }
		})
	})) as Response;
	expect(res.status).toBe(200);
	const parsed = parseCsp(res.headers.get('Content-Security-Policy'));
	// The per-request nonce is preserved (and 'unsafe-inline' is not added).
	expect(parsed.get('script-src')).toEqual(["'self'", "'nonce-abc123=='"]);
	// All Roamarr directives are still applied.
	expect(parsed.get('default-src')).toEqual(["'self'"]);
	expect(parsed.get('connect-src')).toContain('https://tile.openstreetmap.org');
	expect(parsed.get('img-src')).toContain('https://tile.openstreetmap.org');
	expect(parsed.get('frame-ancestors')).toEqual(["'none'"]);
	expect(parsed.get('object-src')).toEqual(["'none'"]);
	expect(parsed.get('form-action')).toEqual(["'self'"]);
	expect(parsed.get('style-src')).toContain("'unsafe-inline'");
});

test('extractCspScriptTokens keeps only valid cryptographic nonce/hash tokens', () => {
	// No header, no script-src, empty header: all yield no tokens.
	expect(extractCspScriptTokens(null)).toEqual([]);
	expect(extractCspScriptTokens('')).toEqual([]);
	expect(extractCspScriptTokens("default-src 'self'")).toEqual([]);

	// Valid nonce and hash tokens are kept, deduplicated, in order.
	expect(
		extractCspScriptTokens("script-src 'self' 'nonce-abc123==' 'sha256-deadbeef' 'nonce-abc123=='")
	).toEqual(["'nonce-abc123=='", "'sha256-deadbeef'"]);
	expect(
		extractCspScriptTokens("script-src 'sha384-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==' 'sha512-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=='")
	).toEqual([
		"'sha384-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=='",
		"'sha512-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=='"
	]);

	// Directive name matching is case-insensitive; tokens before/after it are ignored.
	expect(
		extractCspScriptTokens("default-src 'self'; SCRIPT-SRC 'nonce-xyz=='")
	).toEqual(["'nonce-xyz=='"]);

	// Untrusted and non-crypto tokens are dropped: unsafe-inline, origins,
	// unquoted hashes, malformed quotes, and empty tokens.
	expect(
		extractCspScriptTokens(
			"script-src 'self' 'unsafe-inline' https://evil.example nonce-abc123== 'nonce-abc123"
		)
	).toEqual([]);
	expect(
		extractCspScriptTokens(
			"script-src 'nonce-abc123==' https://evil.example 'self' 'nonce-abc123=='"
		)
	).toEqual(["'nonce-abc123=='"]);
});

test('allows OAuth consent to redirect to the validated client callback', async () => {
	updateSettings({ setupComplete: true });
	const event = ev('/oauth/authorize');
	event.locals = { user: { id: 1 } } as any;
	const response = await handle({
		event: event as any,
		resolve: async () => new Response('consent')
	}) as Response;
	expect(parseCsp(response.headers.get('Content-Security-Policy')).has('form-action')).toBe(false);
});

test('sets CSP headers on a public share link', async () => {
	updateSettings({ setupComplete: true });
	const res = (await run('/share/abc123')) as Response;
	expect(res.status).toBe(200);
	expect(res.headers.get('Content-Security-Policy')).toBeTruthy();
});

test('sets security headers on redirect responses', async () => {
	updateSettings({ setupComplete: true });
	const res = (await run('/trips')) as Response;
	expect(res.status).toBe(302);
	expect(res.headers.get('location')).toBe('/login');
	expect(res.headers.get('X-Frame-Options')).toBe('DENY');
	expect(res.headers.get('Strict-Transport-Security')).toBeTruthy();
	expect(res.headers.get('Content-Security-Policy')).toBeTruthy();
});

test('resolves anonymous account calendar feed requests with security headers', async () => {
	updateSettings({ setupComplete: true });
	const res = await run('/calendar/feed?token=abc');
	expect(res.status).toBe(200);
	expect(await res.text()).toBe('ok');
	expect(res.headers.get('X-Frame-Options')).toBe('DENY');
	expect(res.headers.get('Strict-Transport-Security')).toBeTruthy();
	expect(res.headers.get('Content-Security-Policy')).toBeTruthy();
});

test('sets security headers on error responses rendered by the app', async () => {
	updateSettings({ setupComplete: true });
	const res = (await handle({
		event: ev('/login') as any,
		resolve: async () => new Response('not found', { status: 404 })
	})) as Response;
	expect(res.status).toBe(404);
	expect(res.headers.get('X-Frame-Options')).toBe('DENY');
	expect(res.headers.get('Strict-Transport-Security')).toBeTruthy();
	expect(res.headers.get('Content-Security-Policy')).toBeTruthy();
});

test('/health is public and not redirected before setup', async () => {
	const res = (await run('/health')) as Response;
	expect(res.status).toBe(200);
});

test('/health is public and not redirected after setup', async () => {
	updateSettings({ setupComplete: true });
	const res = (await run('/health')) as Response;
	expect(res.status).toBe(200);
});

test('/health/deep is public and not redirected before setup', async () => {
	const res = (await run('/health/deep')) as Response;
	expect(res.status).toBe(200);
});

test('/health/deep is public and not redirected after setup', async () => {
	updateSettings({ setupComplete: true });
	const res = (await run('/health/deep')) as Response;
	expect(res.status).toBe(200);
});

test('reads a flash cookie into locals and clears it', async () => {
	updateSettings({ setupComplete: true });
	const cookies = {
		get: (name: string) => (name === 'flash' ? 'Saved.' : undefined),
		set: vi.fn()
	};
	const ev = (path: string) => ({
		url: new URL('http://x' + path),
		cookies,
		locals: {} as App.Locals,
		request: new Request('http://x' + path)
	});
	const res = (await handle({
		event: ev('/login') as any,
		resolve: async (e: any) => {
			expect(e.locals.flash).toBe('Saved.');
			return new Response('ok');
		}
	})) as Response;
	expect(res.status).toBe(200);
	expect(cookies.set).toHaveBeenCalledWith('flash', '', { path: '/', maxAge: 0 });
});

test('parses a JSON flash cookie with a variant', async () => {
	updateSettings({ setupComplete: true });
	const flashPayload = JSON.stringify({ message: 'Failed.', variant: 'error' });
	const cookies = {
		get: (name: string) => (name === 'flash' ? flashPayload : undefined),
		set: vi.fn()
	};
	const ev = (path: string) => ({
		url: new URL('http://x' + path),
		cookies,
		locals: {} as App.Locals,
		request: new Request('http://x' + path)
	});
	const res = (await handle({
		event: ev('/login') as any,
		resolve: async (e: any) => {
			expect(e.locals.flash).toEqual({ message: 'Failed.', variant: 'error' });
			return new Response('ok');
		}
	})) as Response;
	expect(res.status).toBe(200);
	expect(cookies.set).toHaveBeenCalledWith('flash', '', { path: '/', maxAge: 0 });
});

test('redirects users who must reset password', async () => {
	updateSettings({ setupComplete: true });
	const u = makeKitUser({
		email: 'reset@x.c',
		password_hash: 'x',
		display_name: 'Reset',
		must_reset_password: true
	});
	expect(u.must_reset_password).toBe(true);
	const token = createSession(Number(u.id));
	expect(await validateSession(token)).toBeTruthy();
	const res: any = await Promise.resolve(
		handle({
			event: {
				url: new URL('http://x/trips'),
				cookies: { get: (name: string) => (name === 'session' ? token : undefined) },
				locals: {} as App.Locals,
				request: new Request('http://x/trips')
			} as any,
			resolve: async () => new Response('ok')
		})
	).catch((e: any) => e);
	expect(res.status).toBe(302);
	expect(res.headers.get('location')).toBe('/profile/change-password');
});

test.each(['/api/cards', '/mcp'])('requires a password change with JSON on %s', async (path) => {
	updateSettings({ setupComplete: true });
	const user = makeKitUser({
		email: `${path.replaceAll('/', '-')}-reset@x.c`,
		password_hash: 'x',
		display_name: 'Reset',
		must_reset_password: true
	});
	const userId = Number(user.id);
	const bearer = await createCardsAccessToken(userId);
	const session = createSession(userId);
	const cookieEvent = {
		...ev(path),
		cookies: { get: (name: string) => name === 'session' ? session : undefined }
	};
	const bearerEvent = ev(path);
	bearerEvent.request = new Request(bearerEvent.url, { headers: { authorization: `Bearer ${bearer}` } });
	for (const event of [cookieEvent, bearerEvent]) {
		const res = await handle({ event: event as any, resolve: async () => { throw new Error('must not dispatch'); } });
		expect(res.status).toBe(403);
		expect(res.headers.get('content-type')).toBe('application/json');
		expect(await res.json()).toEqual({ error: 'Password change required' });
		if (path === '/mcp') expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
	}
});

test('security invariant: boot error on a CONFIGURED instance never redirects to /setup', async () => {
	updateSettings({ setupComplete: true });
	bootMock.bootError = 'migration 99 failed: boom';
	try {
		const res: any = await run('/');
		expect(res.status).toBe(307);
		expect(res.headers.get('location')).toBe('/boot-error');

		// Even hitting /setup directly must not stay there — fall through to
		// /boot-error so the admin-creation wizard cannot be re-exposed.
		const setupRes: any = await run('/setup');
		expect(setupRes.headers.get('location')).toBe('/boot-error');
	} finally {
		bootMock.bootError = undefined;
	}
});

test('security invariant: boot error on a fresh (unconfigured) instance still uses /setup', async () => {
	updateSettings({ setupComplete: false });
	bootMock.bootError = 'migration failed during first boot';
	try {
		const res: any = await run('/');
		expect(res.status).toBe(307);
		expect(res.headers.get('location')).toBe('/setup');
	} finally {
		bootMock.bootError = undefined;
	}
});

test('security invariant: missing secret on a configured instance uses /boot-error', async () => {
	updateSettings({ setupComplete: true });
	bootMock.missingSecret = true;
	try {
		const res: any = await run('/');
		expect(res.headers.get('location')).toBe('/boot-error');
	} finally {
		bootMock.missingSecret = false;
	}
});


test('error hook preserves safe app errors and hides unexpected error details', () => {
	const event = ev('/') as any;
	expect(handleError({ kind: 'app', error: { status: 404, message: 'Trip not found' }, event })).toBeUndefined();
	expect(handleError({ kind: 'framework', error: { status: 404, message: 'Not found' }, event })).toBeUndefined();
	const log = vi.spyOn(console, 'error').mockImplementation(() => {});
	try {
		expect(handleError({ kind: 'unknown', error: new Error('Private database details'), event }))
			.toEqual({ message: 'Something went wrong. Please try again.' });
		expect(log).toHaveBeenCalledOnce();
	} finally {
		log.mockRestore();
	}
});

test.each([[undefined], ['de-DE,de;q=0.9']])('fills <html lang> with "en" (Accept-Language: %s)', async (acceptLanguage) => {
	updateSettings({ setupComplete: true });
	const event = ev('/login');
	if (acceptLanguage) event.request = new Request(event.url, { headers: { 'accept-language': acceptLanguage } });
	let transform: ((input: { html: string; done: boolean }) => unknown) | undefined;
	await handle({
		event: event as any,
		resolve: async (_ev: unknown, opts?: { transformPageChunk?: typeof transform }) => {
			transform = opts?.transformPageChunk;
			return new Response('ok');
		}
	} as any);
	expect(transform).toBeDefined();
	expect(await transform!({ html: '<html lang="%lang%">', done: true })).toBe('<html lang="en">');
});

test('passes the original request on without cloning (teeing) its body', async () => {
	updateSettings({ setupComplete: true });
	const event = ev('/login');
	event.request = new Request(event.url, { method: 'POST', body: 'email=a%40x.c', headers: { origin: 'http://x', 'content-type': 'application/x-www-form-urlencoded' } });
	const clone = vi.spyOn(event.request, 'clone');
	let seen: Request | undefined;
	await handle({
		event: event as any,
		resolve: async (e: { request: Request }) => {
			seen = e.request;
			return new Response('ok');
		}
	} as any);
	expect(clone).not.toHaveBeenCalled();
	expect(seen).toBe(event.request);
	expect(await seen!.text()).toBe('email=a%40x.c');
});
