import { json } from '@sveltejs/kit';
import type { RequestHandler } from '@sveltejs/kit';
import { getAvailableScopes } from '$lib/server/oauth';
import { resolveOrigin } from '$lib/server/oidc';

export const GET: RequestHandler = ({ url }) => {
	const origin = resolveOrigin(url.origin);
	return json({
		resource: `${origin}/mcp`,
		authorization_servers: [origin],
		scopes_supported: getAvailableScopes(),
		bearer_methods_supported: ['header']
	});
};
