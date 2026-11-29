import type { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';

export interface McpSessionOwner { userId: number; clientId: string; scopesKey: string; }

// Session/transport registry for the MCP streamable-HTTP endpoint. Lives outside
// +server.ts because SvelteKit route modules may only export request handlers.
const transports = new Map<string, { transport: WebStandardStreamableHTTPServerTransport; owner?: McpSessionOwner }>();
const transportLastUsed = new Map<string, number>();
const MAX_MCP_SESSIONS = 1_000;
export const MCP_SESSION_TTL_MS = 60 * 60 * 1000; // 1 hour

function recordTransportUse(sessionId: string, now: number = Date.now()) {
	transportLastUsed.delete(sessionId);
	transportLastUsed.set(sessionId, now);
}

function evictTransport(sessionId: string): void {
	const entry = transports.get(sessionId);
	// Drop map entries before close so an onclose callback cannot re-enter.
	transports.delete(sessionId);
	transportLastUsed.delete(sessionId);
	try {
		void Promise.resolve(entry?.transport.close?.()).catch(() => {});
	} catch {
		// close() may throw synchronously; the session is already gone.
	}
}

export function pruneStaleTransports(now: number = Date.now()): void {
	const cutoff = now - MCP_SESSION_TTL_MS;
	for (const [sessionId, lastUsed] of transportLastUsed) {
		if (lastUsed < cutoff) evictTransport(sessionId);
	}
}

export function registerTransport(
	sessionId: string,
	transport: WebStandardStreamableHTTPServerTransport,
	nowOrOwner: number | McpSessionOwner = Date.now(),
	nowOverride?: number
) {
	const owner = typeof nowOrOwner === 'object' ? nowOrOwner : undefined;
	const now = typeof nowOrOwner === 'number' ? nowOrOwner : (nowOverride ?? Date.now());
	pruneStaleTransports(now);
	while (transports.size >= MAX_MCP_SESSIONS) {
		const oldest = transportLastUsed.keys().next().value;
		if (!oldest) break;
		evictTransport(oldest);
	}
	transports.set(sessionId, { transport, owner });
	recordTransportUse(sessionId, now);
}

export function getTransport(
	sessionId: string,
	owner?: McpSessionOwner
): WebStandardStreamableHTTPServerTransport | undefined {
	// Reap idle sessions on every request, not only when a new session initializes,
	// so a long quiet stretch cannot keep up to MAX_MCP_SESSIONS stale transports
	// (each holding a server + stream state) resident until the process restarts.
	pruneStaleTransports();
	const entry = transports.get(sessionId);
	if (!entry) return undefined;
	if (entry.owner) {
		if (!owner) return undefined;
		if (
			entry.owner.userId !== owner.userId ||
			entry.owner.clientId !== owner.clientId ||
			entry.owner.scopesKey !== owner.scopesKey
		) {
			return undefined;
		}
	}
	recordTransportUse(sessionId);
	return entry.transport;
}

export function deleteTransport(sessionId: string): void {
	transports.delete(sessionId);
	transportLastUsed.delete(sessionId);
}

/** Current number of live MCP transports. Exported for tests/diagnostics. */
export function getMcpTransportCount(): number {
	return transports.size;
}

/** Test/diagnostic helper: drop every tracked transport. */
export function resetMcpTransports(): void {
	transports.clear();
	transportLastUsed.clear();
}
