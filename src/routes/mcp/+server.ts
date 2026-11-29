import { randomBytes } from 'node:crypto';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { verifyAccessToken, type AuthenticatedToken } from '$lib/server/oauth';
import { resolveOrigin } from '$lib/server/oidc';
import { API_KEY_CLIENT_ID, extractApiKeyToken, verifyApiKey } from '$lib/server/apiKeys';
import { createMcpServer } from '$lib/server/mcpServer';
import { checkRateLimit } from '$lib/server/rateLimit';
import type { RequestHandler } from '@sveltejs/kit';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { deleteTransport, getTransport, registerTransport } from './transport';
import type { McpSessionOwner } from './transport';

/**
 * The MCP SDK caps request bodies at 4 MiB by default, which silently capped
 * base64 attachment uploads. Attachments have no size limit, so lift it to the
 * largest value the SDK accepts; adapter-node `BODY_SIZE_LIMIT` and any reverse
 * proxy still apply in front of the app.
 */
const MCP_MAX_REQUEST_BODY_BYTES = Number.MAX_SAFE_INTEGER;

function randomSessionId(): string {
	return randomBytes(16).toString('base64url');
}

function extractBearer(request: Request): string | null {
	const match = (request.headers.get('authorization') ?? '').match(/^Bearer\s+(.+)$/i);
	return match?.[1]?.trim() || null;
}

function sessionOwner(token: AuthenticatedToken): McpSessionOwner {
	return {
		userId: token.userId,
		clientId: token.clientId,
		scopesKey: [...token.scopes].sort().join(' ')
	};
}

/**
 * Resolve the request credential: a personal API key (X-Api-Token header or an
 * rk_-prefixed Bearer token) or a standard OAuth access token. API keys are
 * checked first; the rk_ prefix guarantees real OAuth tokens are never
 * shadowed. Keys carry the user's own scopes, so no client registry or consent
 * checks apply — scope enforcement stays inside the MCP server.
 */
function resolveCredential(request: Request): { auth: AuthenticatedToken; raw: string } | { error: string } {
	const apiKeyToken = extractApiKeyToken(request);
	if (apiKeyToken) {
		const verified = verifyApiKey(apiKeyToken);
		if (!verified) return { error: 'Invalid or expired API key' };
		return {
			auth: { userId: verified.userId, scopes: verified.scopes, clientId: API_KEY_CLIENT_ID },
			raw: apiKeyToken
		};
	}
	const bearer = extractBearer(request);
	if (!bearer) return { error: 'Bearer token required' };
	const auth = verifyAccessToken(bearer);
	if (!auth) return { error: 'Invalid or expired token' };
	return { auth, raw: bearer };
}

function unauthorizedJson(message: string, request: Request, url?: URL): Response {
	const origin = resolveOrigin(url?.origin ?? new URL(request.url).origin);
	return new Response(JSON.stringify({ error: message }), {
		status: 401,
		headers: {
			'Content-Type': 'application/json',
			'WWW-Authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`
		}
	});
}

function jsonRpcError(message: string, status: number, code = -32000): Response {
	return new Response(
		JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }),
		{ status, headers: { 'Content-Type': 'application/json' } }
	);
}

export const POST: RequestHandler = async ({ request, url, getClientAddress }) => {
	const limit = checkRateLimit(getClientAddress(), 'mcp', { maxAttempts: 120 });
	if (!limit.allowed) {
		return new Response(JSON.stringify({ error: 'Too many requests' }), {
			status: 429,
			headers: { 'Content-Type': 'application/json' }
		});
	}

	const credential = resolveCredential(request);
	if ('error' in credential) return unauthorizedJson(credential.error, request, url);
	const { auth: token, raw } = credential;

	const authInfo: AuthInfo = {
		token: raw,
		clientId: token.clientId,
		scopes: token.scopes
	};

	const owner = sessionOwner(token);

	const sessionId = request.headers.get('mcp-session-id');
	if (sessionId) {
		const transport = getTransport(sessionId, owner);
		if (!transport) {
			return jsonRpcError('Session not found', 404);
		}
		return transport.handleRequest(request, { authInfo });
	}

	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return jsonRpcError('Invalid JSON', 400, -32700);
	}

	if (!isInitializeRequest(body)) {
		return jsonRpcError('Bad Request: initialize request required', 400);
	}

	const transport = new WebStandardStreamableHTTPServerTransport({
		sessionIdGenerator: randomSessionId,
		// Return direct JSON responses for POST requests; GET remains available
		// for clients that prefer an SSE stream.
		enableJsonResponse: true,
		maxRequestBodySize: MCP_MAX_REQUEST_BODY_BYTES,
		// Store the transport by session ID once initialization completes so
		// subsequent POST/GET/DELETE requests can reuse it.
		onsessioninitialized: (sid) => {
			registerTransport(sid, transport, owner);
		}
	});

	transport.onclose = () => {
		const sid = transport.sessionId;
		if (sid) deleteTransport(sid);
	};

	const server = createMcpServer(token.userId, token.scopes);
	await server.connect(transport);
	return transport.handleRequest(request, { authInfo, parsedBody: body });
};

export const GET: RequestHandler = async ({ request, url, getClientAddress }) => {
	const limit = checkRateLimit(getClientAddress(), 'mcp', { maxAttempts: 120 });
	if (!limit.allowed) {
		return new Response(JSON.stringify({ error: 'Too many requests' }), {
			status: 429,
			headers: { 'Content-Type': 'application/json' }
		});
	}

	const credential = resolveCredential(request);
	if ('error' in credential) return unauthorizedJson(credential.error, request, url);
	const { auth: token, raw } = credential;

	const authInfo: AuthInfo = {
		token: raw,
		clientId: token.clientId,
		scopes: token.scopes
	};

	const sessionId = request.headers.get('mcp-session-id');
	if (!sessionId) {
		return jsonRpcError('Bad Request: mcp-session-id header required', 400);
	}
	const transport = getTransport(sessionId, sessionOwner(token));
	if (!transport) {
		return jsonRpcError('Session not found', 404);
	}
	return transport.handleRequest(request, { authInfo });
};

export const DELETE: RequestHandler = async ({ request, url, getClientAddress }) => {
	const limit = checkRateLimit(getClientAddress(), 'mcp', { maxAttempts: 120 });
	if (!limit.allowed) {
		return new Response(JSON.stringify({ error: 'Too many requests' }), {
			status: 429,
			headers: { 'Content-Type': 'application/json' }
		});
	}

	const credential = resolveCredential(request);
	if ('error' in credential) return unauthorizedJson(credential.error, request, url);
	const { auth: token, raw } = credential;

	const authInfo: AuthInfo = {
		token: raw,
		clientId: token.clientId,
		scopes: token.scopes
	};

	const sessionId = request.headers.get('mcp-session-id');
	if (!sessionId) {
		return jsonRpcError('Bad Request: mcp-session-id header required', 400);
	}
	const transport = getTransport(sessionId, sessionOwner(token));
	if (!transport) {
		return jsonRpcError('Session not found', 404);
	}
	return transport.handleRequest(request, { authInfo });
};
