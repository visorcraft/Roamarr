import { json, error } from '@sveltejs/kit';
import { checkRateLimit } from '$lib/server/rateLimit';
import { exchangeAuthorizationCode, refreshAccessToken } from '$lib/server/oauth';
import type { RequestHandler } from '@sveltejs/kit';

const TOKEN_HEADERS = {
	'cache-control': 'no-store',
	pragma: 'no-cache'
};

const BASIC_B64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

// Wire format per RFC 6749 §5.1: snake_case keys. Internal TokenResult stays
// camelCase; only the HTTP boundary is normalized.
function toWire(result: {
	accessToken: string;
	refreshToken: string;
	tokenType: 'Bearer';
	expiresIn: number;
	scope: string;
}) {
	return {
		access_token: result.accessToken,
		refresh_token: result.refreshToken,
		token_type: result.tokenType,
		expires_in: result.expiresIn,
		scope: result.scope
	};
}

function tokenJson(data: object, status = 200) {
	return json(data, { status, headers: TOKEN_HEADERS });
}

function decodeBasicPart(part: string): string | null {
	try {
		return decodeURIComponent(part.replace(/\+/g, ' '));
	} catch (e) {
		if (e instanceof URIError) return null;
		throw e;
	}
}

function readClientAuth(request: Request, body: FormData): { clientId: string; clientSecret: string | null } | Response {
	const authorization = request.headers.get('authorization') ?? '';
	if (/^Basic(?:\s|$)/i.test(authorization)) {
		const encoded = authorization.replace(/^Basic\s+/i, '').trim();
		if (!encoded || !BASIC_B64.test(encoded)) return tokenJson({ error: 'invalid_request' }, 400);
		const decoded = Buffer.from(encoded, 'base64').toString('utf8');
		const colon = decoded.indexOf(':');
		if (colon < 0) return tokenJson({ error: 'invalid_request' }, 400);
		const clientId = decodeBasicPart(decoded.slice(0, colon));
		const clientSecret = decodeBasicPart(decoded.slice(colon + 1));
		if (clientId == null || clientSecret == null || !clientId) return tokenJson({ error: 'invalid_request' }, 400);
		const bodySecret = body.get('client_secret');
		if (typeof bodySecret === 'string' && bodySecret !== '') return tokenJson({ error: 'invalid_request' }, 400);
		const bodyClientId = body.get('client_id');
		if (typeof bodyClientId === 'string' && bodyClientId !== '' && bodyClientId !== clientId) {
			return tokenJson({ error: 'invalid_request' }, 400);
		}
		return { clientId, clientSecret: clientSecret || null };
	}
	return {
		clientId: String(body.get('client_id') ?? ''),
		clientSecret: body.get('client_secret') ? String(body.get('client_secret')) : null
	};
}

export const POST: RequestHandler = async ({ request, getClientAddress }) => {
	const limit = checkRateLimit(getClientAddress(), 'oauth_token');
	if (!limit.allowed) throw error(429, 'Too many requests');

	let body: FormData;
	try {
		body = await request.formData();
	} catch {
		return tokenJson({ error: 'invalid_request' }, 400);
	}

	const clientAuth = readClientAuth(request, body);
	if (clientAuth instanceof Response) return clientAuth;

	const grantType = String(body.get('grant_type') ?? '');

	if (grantType === 'authorization_code') {
		const result = exchangeAuthorizationCode({
			code: String(body.get('code') ?? ''),
			clientId: clientAuth.clientId,
			clientSecret: clientAuth.clientSecret,
			codeVerifier: String(body.get('code_verifier') ?? ''),
			redirectUri: body.get('redirect_uri') ? String(body.get('redirect_uri')) : undefined
		});
		if ('error' in result) return tokenJson({ error: result.error }, 400);
		return tokenJson(toWire(result));
	}

	if (grantType === 'refresh_token') {
		const result = refreshAccessToken({
			refreshToken: String(body.get('refresh_token') ?? ''),
			clientId: clientAuth.clientId,
			clientSecret: clientAuth.clientSecret
		});
		if ('error' in result) return tokenJson({ error: result.error }, 400);
		return tokenJson(toWire(result));
	}

	return tokenJson({ error: 'unsupported_grant_type' }, 400);
};
