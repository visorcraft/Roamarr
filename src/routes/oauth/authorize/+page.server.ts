import { error, redirect, fail, type Actions } from '@sveltejs/kit';
import { requireUser } from '$lib/server/auth';
import {
	getClient,
	validateScopes,
	createAuthorizationCode,
	claimDynamicClient,
	getAvailableScopes,
	PRIVATE_DETAILS_SCOPE,
	isClientAllowed,
	type Scope
} from '$lib/server/oauth';
import { checkRateLimit } from '$lib/server/rateLimit';
import type { PageServerLoad } from './$types';

function consentScopes(requested: string[], allowed: Scope[], isAdmin: boolean): Scope[] {
	const available = getAvailableScopes();
	return validateScopes(requested, allowed).filter(
		(scope) => available.includes(scope) && (isAdmin || !scope.startsWith('admin:'))
	);
}

export const load: PageServerLoad = ({ locals, url, getClientAddress }) => {
	const limit = checkRateLimit(getClientAddress(), 'oauth_authorize');
	if (!limit.allowed) throw error(429, 'Too many requests');

	if (!locals.user) {
		throw redirect(302, `/login?next=${encodeURIComponent(url.pathname + url.search)}`);
	}
	const u = locals.user;

	const responseType = url.searchParams.get('response_type');
	const clientId = url.searchParams.get('client_id') ?? '';
	const redirectUri = url.searchParams.get('redirect_uri') ?? '';
	const scope = url.searchParams.get('scope') ?? '';
	const state = url.searchParams.get('state');
	const codeChallenge = url.searchParams.get('code_challenge') ?? '';
	const codeChallengeMethod = url.searchParams.get('code_challenge_method') ?? '';

	if (responseType !== 'code') throw error(400, 'Only response_type=code is supported');
	if (codeChallengeMethod !== 'S256') throw error(400, 'PKCE with S256 is required');

	const client = getClient(clientId);
	if (!client) throw error(400, 'Unknown client_id');
	if (!isClientAllowed(clientId)) throw error(400, 'client_id is not on the admin allow-list');
	if (!client.redirectUris.includes(redirectUri)) throw error(400, 'redirect_uri mismatch');
	if (!codeChallenge) throw error(400, 'code_challenge is required');

	const requestedScopes = scope.split(/\s+/).filter(Boolean);
	// Empty client.scopes = "no permission". Previously fell back to ALL_SCOPES,
	// which silently granted every newly-added scope on subsequent re-auth.
	// That fallback is gone: a client without explicit scopes can request
	// nothing, and the consent UI shows the empty list.
	const grantedScopes = consentScopes(requestedScopes, client.scopes, u.role === 'admin');

	return {
		client,
		scopes: grantedScopes.filter((grantedScope) => grantedScope !== PRIVATE_DETAILS_SCOPE),
		privateDetailsRequested: grantedScopes.includes(PRIVATE_DETAILS_SCOPE),
		state,
		redirectUri,
		codeChallenge,
		userEmail: u.email
	};
};

export const actions: Actions = {
	approve: async ({ locals, request, getClientAddress }) => {
		const u = requireUser(locals);
		const limit = checkRateLimit(getClientAddress(), 'oauth_authorize');
		if (!limit.allowed) return fail(429, { error: 'Too many requests' });

		const f = await request.formData();
		const clientId = String(f.get('client_id') ?? '');
		const redirectUri = String(f.get('redirect_uri') ?? '');
		const codeChallenge = f.get('code_challenge');
		const state = String(f.get('state') ?? '');
		// Authorize form posts scopes as repeated fields (one per requested scope).
		// A single get() returns only the first value, silently dropping the rest.
		const scopeStr = f.getAll('scopes').map(String).join(' ');

		const client = getClient(clientId);
		if (!client) throw error(400, 'Unknown client');
		if (!isClientAllowed(clientId)) throw error(400, 'client_id is not on the admin allow-list');
		// Never trust the posted redirect_uri/scopes: an attacker could tamper the
		// form to exfiltrate the code to an unregistered URL or escalate scopes.
		if (!client.redirectUris.includes(redirectUri)) throw error(400, 'redirect_uri mismatch');
		if (typeof codeChallenge !== 'string' || !codeChallenge) throw error(400, 'code_challenge is required');

		const requested = scopeStr.split(/\s+/).filter(Boolean);
		const scopes = consentScopes(requested, client.scopes, u.role === 'admin');
		if (scopes.length === 0) throw error(400, 'At least one valid scope is required');
		claimDynamicClient(clientId, u.id);
		const { code, redirectUri: ru } = createAuthorizationCode({
			userId: u.id,
			clientId,
			scopes,
			codeChallenge,
			redirectUri
		});

		const sep = ru.includes('?') ? '&' : '?';
		const location = `${ru}${sep}code=${encodeURIComponent(code)}${state ? `&state=${encodeURIComponent(state)}` : ''}`;
		throw redirect(302, location, { external: true });
	},

	deny: async ({ locals, request, getClientAddress }) => {
		requireUser(locals);
		const limit = checkRateLimit(getClientAddress(), 'oauth_authorize');
		if (!limit.allowed) return fail(429, { error: 'Too many requests' });

		const f = await request.formData();
		const clientId = String(f.get('client_id') ?? '');
		const redirectUri = String(f.get('redirect_uri') ?? '');
		const state = String(f.get('state') ?? '');
		const client = getClient(clientId);
		if (!client) throw error(400, 'Unknown client');
		if (!isClientAllowed(clientId)) throw error(400, 'client_id is not on the admin allow-list');
		// Only redirect back to a URI the client actually registered.
		if (!client.redirectUris.includes(redirectUri)) throw error(400, 'redirect_uri mismatch');
		const sep = redirectUri.includes('?') ? '&' : '?';
		throw redirect(302, `${redirectUri}${sep}error=access_denied${state ? `&state=${encodeURIComponent(state)}` : ''}`, { external: true });
	}
};
