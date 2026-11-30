import { json, type RequestHandler } from '@sveltejs/kit';
import { createClient, getAvailableScopes, getOAuthClientAllowList, isValidRedirectUri, MAX_REDIRECT_URIS, type Scope } from '$lib/server/oauth';
import { checkRateLimit } from '$lib/server/rateLimit';
import { getSettings } from '$lib/server/settings';

const failure = (error: string, error_description: string, status = 400) => json({ error, error_description }, { status });

export const POST: RequestHandler = async ({ request, getClientAddress }) => {
	const limit = checkRateLimit(getClientAddress(), 'oauth_register', { maxAttempts: 5, windowMs: 60 * 60_000 });
	if (!limit.allowed) return failure('temporarily_unavailable', 'Too many registration attempts', 429);
	if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json'))
		return failure('invalid_client_metadata', 'Content-Type must be application/json');

	const raw = await request.text();
	if (raw.length > 16_384) return failure('invalid_client_metadata', 'Registration request is too large');
	let parsed: unknown;
	try { parsed = JSON.parse(raw); } catch { return failure('invalid_client_metadata', 'Invalid JSON'); }
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return failure('invalid_client_metadata', 'Request body must be a JSON object');
	const body = parsed as Record<string, unknown>;

	if ((getOAuthClientAllowList()?.length ?? 0) > 0)
		return failure('invalid_client_metadata', 'Dynamic registration is disabled while the client allow-list is configured');
	if (!getSettings().allowUserMcpClients)
		return failure('invalid_client_metadata', 'User MCP client setup is disabled by the administrator', 403);
	const clientName = typeof body.client_name === 'string' ? body.client_name.trim() : 'Dynamically registered MCP client';
	if (!clientName || clientName.length > 200) return failure('invalid_client_metadata', 'client_name must be 1 to 200 characters');
	const authMethod = body.token_endpoint_auth_method == null ? 'none' : body.token_endpoint_auth_method;
	if (authMethod !== 'none' && authMethod !== 'client_secret_post' && authMethod !== 'client_secret_basic')
		return failure('invalid_client_metadata', 'token_endpoint_auth_method must be none, client_secret_post, or client_secret_basic');
	// Custom URL schemes (RFC 8252 native clients) are permitted only for public
	// PKCE clients. Confidential clients must use HTTPS or loopback HTTP.
	const allowsCustomScheme = authMethod === 'none';
	if (!Array.isArray(body.redirect_uris) || body.redirect_uris.length < 1 || body.redirect_uris.length > MAX_REDIRECT_URIS || !body.redirect_uris.every((uri) => isValidRedirectUri(uri, allowsCustomScheme)))
		return failure('invalid_redirect_uri', allowsCustomScheme
			? 'Provide 1 to 10 HTTPS callback URLs; loopback HTTP URLs are also allowed; public PKCE clients may also use a reverse-DNS custom scheme (e.g. com.example.app:/oauth)'
			: 'Provide 1 to 10 HTTPS callback URLs; loopback HTTP URLs are also allowed');

	const grantTypes = body.grant_types ?? ['authorization_code', 'refresh_token'];
	if (!Array.isArray(grantTypes) || grantTypes.some((value) => value !== 'authorization_code' && value !== 'refresh_token') || !grantTypes.includes('authorization_code'))
		return failure('invalid_client_metadata', 'Only authorization_code and refresh_token grants are supported');
	const responseTypes = body.response_types ?? ['code'];
	if (!Array.isArray(responseTypes) || responseTypes.length !== 1 || responseTypes[0] !== 'code')
		return failure('invalid_client_metadata', 'Only response_type code is supported');

	const availableScopes = getAvailableScopes();
	const defaultScopes = availableScopes.filter((scope) => !scope.startsWith('admin:'));
	const requestedScopes = typeof body.scope === 'string' ? body.scope.split(/\s+/).filter(Boolean) : defaultScopes;
	if (requestedScopes.length === 0 || requestedScopes.some((scope) => !availableScopes.includes(scope as Scope)))
		return failure('invalid_client_metadata', 'scope contains an unsupported value');

	let result: ReturnType<typeof createClient>;
	try {
		result = createClient(null, {
			clientName,
			redirectUris: body.redirect_uris as string[],
			scopes: requestedScopes as Scope[],
			isPublic: authMethod === 'none'
		});
	} catch (e) {
		return failure('invalid_client_metadata', e instanceof Error ? e.message : 'Failed to register client');
	}
	return json({
		client_id: result.client.clientId,
		...(result.plaintextSecret ? { client_secret: result.plaintextSecret } : {}),
		client_id_issued_at: Math.floor(Date.now() / 1000),
		client_name: clientName,
		redirect_uris: result.client.redirectUris,
		grant_types: grantTypes,
		response_types: responseTypes,
		token_endpoint_auth_method: authMethod,
		scope: result.client.scopes.join(' ')
	}, { status: 201 });
};
