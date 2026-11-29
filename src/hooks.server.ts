import type { Handle, HandleServerError } from '@sveltejs/kit/hooks';
import { redirect, error, isRedirect, type Redirect } from '@sveltejs/kit';
import { dev } from '$app/env';
import { validateOAuthUser, validateSession, updateSessionMetadata, sessionCookieOptions } from '$lib/server/auth';
import { verifyAccessToken, type Scope } from '$lib/server/oauth';
import { resolveOrigin } from '$lib/server/oidc';
import { API_KEY_CLIENT_ID, extractApiKeyToken, verifyApiKey } from '$lib/server/apiKeys';
import { checkRateLimit } from '$lib/server/rateLimit';
import { isSetupComplete } from '$lib/server/settings';
import { bootApp, isMissingSecret, getBootError } from '$lib/server/boot';
import { tileCspOrigins } from '$lib/server/mapTiles';
import type { ToastVariant } from '$lib/toast';
import { paraglideMiddleware } from '$lib/paraglide/server';

// Run one-time boot (secret guard → migrations → settings row → scheduler) at process
// start. A failed migration or missing ROAMARR_SECRET is recorded so the setup page
// can render diagnostics instead of crashing the process. The handle hook below blocks
// every other route and the setup action when boot did not complete.
// Idempotent; safe under Vite HMR (the `booted` flag short-circuits re-runs) and build
// (vite bundles without executing, and there are no prerender entries that would).
bootApp();

const PUBLIC = [/^\/setup/, /^\/login/, /^\/register/, /^\/invite\//, /^\/forgot-password/, /^\/reset-password\//, /^\/share\//, /^\/trips\/\d+\/calendar\/feed$/, /^\/calendar\/feed$/, /^\/api\/webauthn\/auth\//, /^\/auth\/oidc\//, /^\/oauth\/authorize/, /^\/oauth\/register$/, /^\/oauth\/token/, /^\/oauth\/revoke/, /^\/\.well-known\//, /^\/mcp/, /^\/health$/, /^\/health\/deep$/];
// OAuth/MCP CORS protocol endpoints are exempt from the cross-site check:
// browser-based MCP clients send cross-origin JSON POSTs to /oauth/register
// without Bearer tokens, and these endpoints are designed to be called cross-origin.
const OAUTH_CORS_ENDPOINTS = new Set(['/oauth/token', '/oauth/revoke', '/oauth/register', '/mcp']);
const FORM_CONTENT_TYPES = new Set([
	'application/x-www-form-urlencoded',
	'multipart/form-data',
	'text/plain'
]);
const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function isMachineAuthPath(path: string): boolean {
	return path === '/mcp' || path.startsWith('/api/');
}

export function isForbiddenCrossSiteRequest(request: Request, url: URL): boolean {
	if (!UNSAFE_METHODS.has(request.method)) return false;
	if (OAUTH_CORS_ENDPOINTS.has(url.pathname)) return false;
	if (isMachineAuthPath(url.pathname)) {
		// Native clients and scripts use explicit auth headers and may omit Origin.
		if (/^Bearer\s+\S+/i.test(request.headers.get('authorization') ?? '')) return false;
		if (request.headers.get('x-api-token')) return false;
	}
	const contentType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
	const origin = request.headers.get('origin');
	if (contentType && FORM_CONTENT_TYPES.has(contentType)) {
		// Strict rule for form posts: missing or mismatched Origin is forbidden.
		return origin !== url.origin;
	}
	// All other content types (e.g. application/json or empty/omitted Content-Type):
	// block browser cross-site requests via Sec-Fetch-Site or a mismatched Origin.
	if (request.headers.get('sec-fetch-site')?.toLowerCase() === 'cross-site') return true;
	return origin !== null && origin !== url.origin;
}

// Backwards-compatible alias; existing callers and tests use this name.
export const isForbiddenCrossSiteForm = isForbiddenCrossSiteRequest;

export function requiredApiScope(path: string, method: string): Scope | null {
	const access = method === 'GET' || method === 'HEAD' ? 'read' : 'write';
	const routes: Array<[RegExp, string]> = [
		[/^\/api\/mobile\/trips\/\d+\/sharing(?:\/|$)/, 'sharing'],
		[/^\/api\/trips(?:\/|$)/, 'trips'],
		[/^\/api\/events(?:\/|$)/, 'trips'],
		[/^\/api\/mobile\/trips(?:\/|$)/, 'trips'],
		[/^\/api\/mobile\/segments(?:\/|$)/, 'segments'],
		[/^\/api\/mobile\/trip-transfer(?:\/|$)/, 'trips'],
		[/^\/api\/mobile\/trip-merge(?:\/|$)/, 'trips'],
		[/^\/api\/mobile\/expenses(?:\/|$)/, 'expenses'],
		[/^\/api\/cards(?:\/|$)/, 'cards'],
		[/^\/api\/loyalty(?:\/|$)/, 'loyalty'],
		[/^\/api\/insurance(?:\/|$)/, 'insurance'],
		[/^\/api\/travel-documents(?:\/|$)/, 'travel-docs'],
		[/^\/api\/reminders(?:\/|$)/, 'reminders'],
		[/^\/api\/mobile\/notifications(?:\/|$)/, 'notifications'],
		[/^\/api\/mobile\/calendar(?:\/|$)/, 'calendar'],
		[/^\/api\/mobile\/places(?:\/|$)/, 'saved-places'],
		[/^\/api\/places(?:\/|$)/, 'saved-places'],
		[/^\/api\/fare-watches(?:\/|$)/, 'fares'],
		[/^\/api\/fare-providers(?:\/|$)/, 'fares'],
		[/^\/api\/groups(?:\/|$)/, 'sharing'],
		[/^\/api\/(?:admin1|cities|maps)(?:\/|$)/, 'places'],
		[/^\/api\/mobile-admin(?:\/|$)/, 'admin'],
		[/^\/api\/(?:audit-logs|jobs)(?:\/|$)/, 'admin'],
		[/^\/api\/mobile\/admin-backup(?:\/|$)/, 'admin'],
		[/^\/api\/mobile\/admin-maps(?:\/|$)/, 'admin'],
		[/^\/api\/mobile\/security(?:\/|$)/, 'security'],
		[/^\/api\/mobile\/email-processing(?:\/|$)/, 'profile-prefs'],
		[/^\/api\/webauthn\/register(?:\/|$)/, 'security']
	];
	const resource = routes.find(([pattern]) => pattern.test(path))?.[1];
	return resource ? `${resource}:${access}` as Scope : null;
}

function jsonError(status: number, message: string, extraHeaders?: Record<string, string>) {
	return applySecurityHeaders(new Response(JSON.stringify({ error: message }), {
		status,
		headers: { 'content-type': 'application/json', ...extraHeaders }
	}));
}

const CSP_NONCE_TOKEN = /^'(?:nonce|sha(?:256|384|512))-[A-Za-z0-9+/=_-]+'$/;

/**
 * Pull strict cryptographic nonce/hash tokens out of an existing CSP header
 * (e.g. the one SvelteKit sets on rendered HTML when csp mode is 'nonce').
 * Only nonce/sha256/384/512 tokens in single quotes survive; everything else
 * — 'unsafe-inline', origins, malformed quotes — is dropped. Order is kept,
 * duplicates are removed.
 */
export function extractCspScriptTokens(existingCsp: string | null): string[] {
	if (!existingCsp) return [];
	for (const part of existingCsp.split(';')) {
		const [directive, ...tokens] = part.trim().split(/\s+/);
		if (directive?.toLowerCase() !== 'script-src') continue;
		const seen = new Set<string>();
		const kept: string[] = [];
		for (const token of tokens) {
			if (!CSP_NONCE_TOKEN.test(token) || seen.has(token)) continue;
			seen.add(token);
			kept.push(token);
		}
		return kept;
	}
	return [];
}

function contentSecurityPolicy(path = '', scriptTokens: string[] = []) {
	// Allow the configured map tile provider (origin only) so MapLibre can fetch tiles,
	// and blob: workers since MapLibre runs its renderer in a blob-sourced Web Worker.
	const tiles = tileCspOrigins();
	const directives: Record<string, string[]> = {
		'default-src': ["'self'"],
		'script-src': ["'self'", ...scriptTokens],
		'style-src': ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
		'font-src': ["'self'", 'https://fonts.gstatic.com'],
		'img-src': ["'self'", 'data:', 'blob:', ...tiles],
		'connect-src': [...(dev ? ["'self'", 'ws:', 'wss:'] : ["'self'"]), ...tiles],
		'worker-src': ["'self'", 'blob:'],
		'base-uri': ["'self'"],
		'frame-ancestors': ["'none'"],
		'object-src': ["'none'"]
	};
	// OAuth consent redirects the form submission to the client's validated,
	// registered callback. form-action 'self' blocks that redirect in browsers.
	if (path !== '/oauth/authorize') directives['form-action'] = ["'self'"];
	return Object.entries(directives)
		.map(([directive, values]) => `${directive} ${values.join(' ')}`)
		.join('; ');
}

function isAllowedDuringSetupIssue(path: string) {
	return (
		path === '/setup' ||
		path === '/boot-error' ||
		path.startsWith('/_app/') ||
		path.startsWith('/static/') ||
		path.startsWith('/maps/') ||
		path === '/favicon.ico' ||
		path === '/manifest.json' ||
		path.startsWith('/icon-') ||
		path === '/apple-touch-icon.png' ||
		path === '/logo-transparent.png' ||
		path === '/alt-logo-transparent.png'
	);
}

function isAssetOrHealthPath(path: string) {
	return (
		path === '/boot-error' ||
		path === '/health' ||
		path === '/health/deep' ||
		path.startsWith('/_app/') ||
		path.startsWith('/static/') ||
		path.startsWith('/maps/') ||
		path === '/favicon.ico' ||
		path === '/manifest.json' ||
		path.startsWith('/icon-') ||
		path === '/apple-touch-icon.png' ||
		path === '/logo-transparent.png' ||
		path === '/alt-logo-transparent.png'
	);
}

/**
 * Best-effort check of whether setup has already been completed. Returns
 * `true` (i.e. assume configured) when the DB itself can't be probed — the
 * safer default when something is broken, since re-exposing /setup on a
 * configured instance is a security regression.
 */
function safeIsSetupComplete(): boolean {
	try {
		return isSetupComplete();
	} catch {
		return true;
	}
}

function applySecurityHeaders(response: Response, path = '') {
	// Preserve SvelteKit's per-request script nonces (rendered HTML carries them in
	// the Content-Security-Policy header SvelteKit set) before we overwrite it.
	const scriptTokens = extractCspScriptTokens(response.headers.get('Content-Security-Policy'));
	response.headers.set('X-Frame-Options', 'DENY');
	response.headers.set('X-Content-Type-Options', 'nosniff');
	response.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
	response.headers.set('Content-Security-Policy', contentSecurityPolicy(path, scriptTokens));
	// HSTS is ignored by browsers over plain HTTP, so it is safe to send in dev,
	// but only meaningful when the app is served over HTTPS.
	response.headers.set('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload');
	return response;
}

function isOAuthCorsPath(path: string) {
	return /^\/(?:oauth\/(?:register|token|revoke)|\.well-known\/(?:oauth-authorization-server|oauth-protected-resource\/mcp|mcp\.json)|mcp)$/.test(path);
}

function applyOAuthCors(response: Response, path: string) {
	if (!isOAuthCorsPath(path)) return response;
	response.headers.set('Access-Control-Allow-Origin', '*');
	response.headers.set('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
	response.headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, MCP-Protocol-Version, MCP-Session-Id, X-Api-Token');
	response.headers.set('Access-Control-Expose-Headers', 'MCP-Session-Id, WWW-Authenticate');
	return response;
}

function mcpBearerChallenge(requestOrigin: string) {
	return `Bearer resource_metadata="${resolveOrigin(requestOrigin)}/.well-known/oauth-protected-resource/mcp"`;
}

function rejectMachineCredential(
	event: Parameters<Handle>[0]['event'],
	bucket: 'api-key-auth' | 'oauth-bearer-auth',
	message: string
) {
	const path = event.url.pathname;
	let ip = 'unknown';
	try {
		ip = event.getClientAddress();
	} catch {
		// Best effort when the adapter has no client address.
	}
	const limit = checkRateLimit(ip, bucket);
	if (!limit.allowed) return applyOAuthCors(jsonError(429, 'Too many requests'), path);
	const headers = path === '/mcp' ? { 'WWW-Authenticate': mcpBearerChallenge(event.url.origin) } : undefined;
	return applyOAuthCors(jsonError(401, message, headers), path);
}

function redirectResponse(e: Redirect) {
	return new Response(null, { status: e.status, headers: { location: e.location } });
}

const appHandle: Handle = async ({ event, resolve }) => {
	try {
		const path = event.url.pathname;
		if (!dev && isForbiddenCrossSiteRequest(event.request, event.url)) {
			return applyOAuthCors(new Response(`Cross-site ${event.request.method} requests are forbidden`, {
				status: 403
			}), path);
		}
		const machineAuthPath = isMachineAuthPath(path);
		const bearer = event.request.headers.get('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1];
		// The revocation route handles its own Bearer authentication.
		if (bearer && !machineAuthPath && path !== '/oauth/revoke') {
			return applyOAuthCors(jsonError(401, 'Bearer tokens are only allowed on /api and /mcp endpoints'), path);
		}
		if (event.request.method === 'OPTIONS' && isOAuthCorsPath(path)) {
			return applyOAuthCors(applySecurityHeaders(new Response(null, { status: 204 }), path), path);
		}
		const bootError = getBootError();

		if (isMissingSecret() || bootError) {
			event.locals.user = null;
			event.locals.missingSecret = isMissingSecret();
			event.locals.bootError = bootError;

			// Security invariant: once setup has been completed, the /setup
			// wizard must NEVER be re-exposed — not even when migrations fail,
			// the secret disappears, or any other boot error occurs. A
			// configured instance shows a dedicated /boot-error page instead,
			// so the admin-creation form cannot be used to take over a deployed
			// instance that hit a transient (or permanent) boot problem.
			const setupComplete = safeIsSetupComplete();
			if (setupComplete) {
				if (path !== '/boot-error' && !isAssetOrHealthPath(path)) {
					throw redirect(307, '/boot-error');
				}
			} else {
				if (!isAllowedDuringSetupIssue(path)) {
					throw redirect(307, '/setup');
				}
			}
			return applyOAuthCors(applySecurityHeaders(await resolve(event), path), path);
		}

		const sessionToken = event.cookies.get('session');
		const apiKeyToken = machineAuthPath ? extractApiKeyToken(event.request) : null;
		if (apiKeyToken) {
			const verified = verifyApiKey(apiKeyToken);
			if (!verified) {
				return rejectMachineCredential(event, 'api-key-auth', 'Invalid or expired API key');
			}
			// Synthesize exactly the auth context the OAuth path produces; scope
			// enforcement below and in mcpServer applies unchanged. Disabled users
			// are already rejected inside verifyApiKey.
			event.locals.oauth = { userId: verified.userId, scopes: verified.scopes, clientId: API_KEY_CLIENT_ID };
		} else {
			event.locals.oauth = machineAuthPath && bearer ? verifyAccessToken(bearer) ?? undefined : undefined;
		}
		if (machineAuthPath && bearer && !apiKeyToken && !event.locals.oauth) {
			return rejectMachineCredential(event, 'oauth-bearer-auth', 'Invalid or expired access token');
		}
		event.locals.user = event.locals.oauth
			? validateOAuthUser(event.locals.oauth.userId)
			: await validateSession(sessionToken);
		if (event.locals.oauth && path.startsWith('/api/')) {
			const oauth = event.locals.oauth;
			const scope = requiredApiScope(path, event.request.method);
			if (!scope || !oauth.scopes.includes(scope)) {
				return jsonError(403, scope ? `Missing required scope: ${scope}` : 'OAuth access is not allowed for this endpoint');
			}
		}
		if (sessionToken && event.locals.user && !event.locals.oauth) {
			let ip: string | undefined;
			try {
				ip = event.getClientAddress();
			} catch {
				// best-effort; getClientAddress may throw in some environments
			}
			const renewed = updateSessionMetadata(
				sessionToken,
				ip,
				event.request.headers.get('user-agent') ?? undefined
			);
			if (renewed && typeof event.cookies.set === 'function') {
				event.cookies.set('session', sessionToken, sessionCookieOptions());
			}
		}

		const flashRaw = event.cookies.get('flash');
		if (flashRaw) {
			let flash: string | { message: string; variant?: ToastVariant } = flashRaw;
			try {
				const parsed = JSON.parse(flashRaw);
				if (parsed && typeof parsed.message === 'string') {
					const variant = ['success', 'error', 'info', 'warning'].includes(parsed.variant)
						? (parsed.variant as ToastVariant)
						: undefined;
					flash = { message: parsed.message, variant };
				}
			} catch {
				// keep plain string flash
			}
			event.locals.flash = flash;
			event.cookies.set('flash', '', { path: '/', maxAge: 0 });
		}

		if (!isSetupComplete() && path !== '/setup' && path !== '/health' && path !== '/health/deep') throw redirect(302, '/setup');
		if (isSetupComplete() && path === '/setup') throw redirect(302, '/login');

		const isPublic = PUBLIC.some((re) => re.test(path));
		if (!isPublic && !event.locals.user && isSetupComplete()) throw redirect(302, '/login');

		if (event.locals.user?.mustResetPassword) {
			if (machineAuthPath) return applyOAuthCors(jsonError(403, 'Password change required'), path);
			const allowed = path === '/profile/change-password' || path === '/logout';
			if (!allowed) throw redirect(302, '/profile/change-password');
		}

		return applyOAuthCors(applySecurityHeaders(await resolve(event), path), path);
	} catch (e) {
		if (isRedirect(e)) return applySecurityHeaders(redirectResponse(e), event.url.pathname);

		// Catch native engine errors (InvalidArgument, KitValidationError, NOT
		// NULL violations, type mismatches) that escape repo-level wrappers.
		// Convert to a clean 400 so the user sees a friendly error page, not
		// a raw stack trace or 500.
		const msg = e instanceof Error ? e.message : String(e);
		if (
			msg.includes('NOT NULL') ||
			msg.includes('must be a') ||
			msg.includes('InvalidArgument') ||
			msg.includes('cannot be null')
		) {
			console.error('[hooks] engine error on', event.url.pathname, ':', msg);
			throw error(400, 'The data couldn\'t be saved due to a validation issue. An administrator should check the server logs.');
		}
		throw e;
	}
};

type Resolve = Parameters<Handle>[0]['resolve'];

// Wraps `resolve` so the rendered page gets <html lang="{locale}">. Any transformPageChunk the
// caller passes still runs first (composed, not replaced).
export const localizedResolve =
	(resolve: Resolve, locale: string): Resolve =>
	(ev, opts) =>
		resolve(ev, {
			...opts,
			transformPageChunk: async (chunk) => {
				const html = (await opts?.transformPageChunk?.(chunk)) ?? chunk.html;
				return html.replace('lang="%lang%"', `lang="${locale}"`);
			}
		});

// Runs appHandle in the request's locale context and fills <html lang>. The middleware gets a
// body-less copy with the original URL, method and headers, because it clones and tees the
// request body (which would break backup restore). This wiring ignores the middleware's
// `request` argument and keeps using the original event; that is only correct while the
// strategies are ['preferredLanguage', 'baseLocale']. Revisit it if the `url` strategy is ever
// enabled, because that strategy relies on the de-localized request the middleware passes in.
export const handle: Handle = ({ event, resolve }) =>
	paraglideMiddleware(
		new Request(event.request.url, { method: event.request.method, headers: event.request.headers }),
		({ locale }) => appHandle({ event, resolve: localizedResolve(resolve, locale) })
	);

// Log unexpected errors server-side without exposing details to the client.
// SvelteKit renders src/error.svelte with the status + a safe message.
export const handleError: HandleServerError = ({ error, event, kind }) => {
	if (kind !== 'unknown') return;
	console.error('Unhandled server error:', error?.toString?.() ?? String(error), 'on', event.url.pathname);
	return {
		message: 'Something went wrong. Please try again.'
	};
};
