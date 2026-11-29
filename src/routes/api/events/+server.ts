import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireUser, validateOAuthUser, validateSession } from '$lib/server/auth';
import { checkRateLimit } from '$lib/server/rateLimit';
import { HEARTBEAT_MS, subscribeUser, type LiveEvent } from '$lib/server/eventBus';
import { listViewableTripIdsForUser } from '$lib/server/repositories/tripsRepo';
import { API_KEY_CLIENT_ID, extractApiKeyToken, verifyApiKey } from '$lib/server/apiKeys';
import { verifyAccessToken } from '$lib/server/oauth';

export const _MAX_STREAM_DURATION_MS = 6 * 60 * 60_000;

/**
 * Live invalidation stream (Server-Sent Events). Emits `{type:'trip', id,
 * rev, origin}` events for trips the subscriber can view, plus a `shares`
 * hint when the subscriber's share graph changes. Live-only: nothing is
 * replayed; clients that reconnect simply refetch on the next event.
 *
 * The stream is bound to the credential selected for the request (personal
 * API key, OAuth bearer, or browser session — the same precedence as the
 * request hook). Revoking that credential closes the socket. Revocation
 * hints and credential material are never written on the wire.
 *
 * Privacy: a subscriber only ever learns trip ids they could already load —
 * each connection caches the user's viewable-trip id set at subscribe time
 * and drops events outside it. The set is recomputed in place when a share
 * mutation publishes a `shares` user event, so no per-event DB reads happen
 * and revoked access stops delivery within one event.
 */
export const GET: RequestHandler = async ({ locals, request, getClientAddress, cookies }) => {
	const user = requireUser(locals);
	let ip = 'unknown';
	try {
		ip = getClientAddress();
	} catch {
		// best-effort; getClientAddress may throw in some environments
	}
	const limit = checkRateLimit(ip, 'api:events', { maxAttempts: 30 });
	if (!limit.allowed) throw error(429, 'Too many requests');

	// Recheck the exact credential that authenticated this request. Default
	// callers update last_used_at; this path must not, or a heartbeat would
	// look like activity. A thrown check fails closed.
	const isAuthValid = (): boolean => {
		const oauth = locals.oauth;
		if (oauth?.clientId === API_KEY_CLIENT_ID) {
			const apiKeyToken = extractApiKeyToken(request);
			if (!apiKeyToken) return false;
			const verified = verifyApiKey(apiKeyToken, { touchLastUsed: false });
			if (!verified || verified.userId !== user.id || !verified.scopes.includes('trips:read')) return false;
			const current = validateOAuthUser(verified.userId);
			return Boolean(current && !current.mustResetPassword);
		}
		if (oauth && oauth.clientId !== API_KEY_CLIENT_ID) {
			const bearer = request.headers.get('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1] ?? null;
			if (!bearer) return false;
			const expectedClientId = oauth.clientId;
			const verified = verifyAccessToken(bearer, { touchLastUsed: false });
			if (
				!verified ||
				verified.userId !== user.id ||
				verified.clientId !== expectedClientId ||
				!verified.scopes.includes('trips:read')
			) {
				return false;
			}
			const current = validateOAuthUser(verified.userId);
			return Boolean(current && !current.mustResetPassword);
		}
		const sessionToken = cookies?.get?.('session');
		if (!oauth && sessionToken) {
			const current = validateSession(sessionToken);
			return Boolean(current && current.id === user.id && !current.mustResetPassword);
		}
		if (!oauth) {
			const current = validateOAuthUser(user.id);
			return Boolean(current && !current.mustResetPassword);
		}
		return false;
	};

	let initiallyValid = false;
	try {
		initiallyValid = isAuthValid();
	} catch {
		initiallyValid = false;
	}
	if (!initiallyValid) throw error(401, 'Not signed in');

	let viewable = new Set(listViewableTripIdsForUser(user.id));
	// Assigned in start(); events can't fire synchronously before that because
	// publishers run on request/scheduler ticks after this handler returned.
	let send: (chunk: string) => void = () => {};
	let closeStream: () => void = () => {};

	const unsubscribe = subscribeUser(user.id, (event: LiveEvent) => {
		if (event.type === 'user') {
			if (event.kind === 'auth-revoked') {
				// Another session or key for this user must not take this stream down.
				// Nothing about the revocation is written to the client.
				let valid = false;
				try {
					valid = isAuthValid();
				} catch {
					valid = false;
				}
				if (!valid) closeStream();
				return;
			}
			if (event.kind === 'shares') {
				try {
					viewable = new Set(listViewableTripIdsForUser(user.id));
				} catch {
					// Keep the previous set on a transient DB error.
				}
				send(`event: shares\ndata: {"type":"shares"}\n\n`);
			}
			return;
		}
		if (!viewable.has(event.id)) return;
		send(`event: trip\ndata: ${JSON.stringify(event)}\n\n`);
	});
	if (!unsubscribe) throw error(429, 'Too many open event streams');

	let heartbeat: ReturnType<typeof setInterval> | null = null;
	let maxDurationTimer: ReturnType<typeof setTimeout> | null = null;
	let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
	let cleanedUp = false;
	const cleanup = () => {
		if (cleanedUp) return;
		cleanedUp = true;
		if (heartbeat) clearInterval(heartbeat);
		if (maxDurationTimer) clearTimeout(maxDurationTimer);
		unsubscribe();
		request.signal.removeEventListener('abort', cleanup);
	};
	closeStream = () => {
		cleanup();
		if (!streamController) return;
		try {
			streamController.close();
		} catch {
			/* already closed */
		}
	};

	const encoder = new TextEncoder();
	request.signal.addEventListener('abort', cleanup);
	if (request.signal.aborted) cleanup();
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			streamController = controller;
			// cleanup can run before start when the request is already aborted.
			if (cleanedUp) {
				try {
					controller.close();
				} catch {
					/* already closed */
				}
				return;
			}
			send = (chunk: string) => {
				try {
					controller.enqueue(encoder.encode(chunk));
				} catch {
					cleanup();
				}
			};
			// Heartbeat comment keeps proxies and browsers from idling the socket out.
			heartbeat = setInterval(() => {
				if (controller.desiredSize !== null && controller.desiredSize < -16) {
					closeStream();
					return;
				}
				let valid = false;
				try {
					valid = isAuthValid();
				} catch {
					valid = false;
				}
				if (!valid) {
					closeStream();
					return;
				}
				send(': hb\n\n');
			}, HEARTBEAT_MS);
			// Lifetime backstop so a wedged stream cannot live forever.
			maxDurationTimer = setTimeout(() => {
				closeStream();
			}, _MAX_STREAM_DURATION_MS);
			// Hint the browser's reconnect delay for dropped connections.
			send('retry: 3000\n\n');
		},
		cancel() {
			cleanup();
		}
	});

	return new Response(stream, {
		headers: {
			'content-type': 'text/event-stream',
			'cache-control': 'no-cache',
			connection: 'keep-alive',
			'x-accel-buffering': 'no'
		}
	});
};
