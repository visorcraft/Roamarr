import { error, fail, redirect, type Actions } from '@sveltejs/kit';
import QRCode from 'qrcode';
import { requireUser, verifyPassword } from '$lib/server/auth';
import { checkRateLimit } from '$lib/server/rateLimit';
import { getSettings } from '$lib/server/settings';
import { setFlash } from '$lib/server/flash';
import {
	getTwoFactorState,
	enableTwoFactor,
	disableTwoFactor,
	regenerateBackupCodes,
	verifyTwoFactor,
	generateSecret
} from '$lib/server/twoFactor';
import { _updatePassword } from '$lib/server/profileActions';
import {
	listPasskeys,
	renamePasskey,
	deletePasskey,
	passkeyCount,
	isPasskeyAvailable,
	MAX_PASSKEY_NAME_LENGTH
} from '$lib/server/passkeys';
import {
	listClients,
	createClient,
	deleteClient,
	listUserTokens,
	revokeTokenByIdForUser,
	getAvailableScopes,
	type Scope
} from '$lib/server/oauth';
import { SCOPE_DESCRIPTIONS } from '$lib/oauthScopes';
import { m } from '$lib/paraglide/messages';
import type { PageServerLoad } from './$types';

function securityUrl(tab: string) {
	return `/profile/security?tab=${tab}`;
}

function clientIp(getClientAddress?: () => string): string {
	try {
		return getClientAddress?.() ?? 'unknown';
	} catch {
		return 'unknown';
	}
}

function rateLimited(limit: { retryAfter?: number }, errors?: Record<string, string>) {
	return fail(429, {
		error: m.common_error_rate_limited(),
		retryAfter: limit.retryAfter,
		...(errors ? { errors } : {})
	});
}

export const load: PageServerLoad = async ({ locals, url }) => {
	if (url.searchParams.get('tab') === 'api-clients') throw redirect(303, '/profile/mcp-clients');
	const u = requireUser(locals);
	const state = getTwoFactorState(u.id);
	const setup = generateSecret(u.email);
	const qr = await QRCode.toDataURL(setup.otpauthUri, { width: 200, margin: 1 });

	return {
		state,
		setup: { secret: setup.secret, otpauthUri: setup.otpauthUri, qr },
		passkeys: listPasskeys(u.id),
		available: isPasskeyAvailable(),
		clients: listClients(u.id),
		tokens: listUserTokens(u.id),
		allScopes: getAvailableScopes(),
		scopeDescriptions: SCOPE_DESCRIPTIONS,
		mcpUrl: `${url.origin}/mcp`
	};
};

export const actions: Actions = {
	updatePassword: async ({ cookies, request, locals, getClientAddress }) => {
		const u = requireUser(locals);
		const limit = checkRateLimit(clientIp(getClientAddress), 'profile_security:update_password');
		if (!limit.allowed) return rateLimited(limit, {});
		const f = await request.formData();
		const oldPassword = String(f.get('oldPassword') ?? '');
		const newPassword = String(f.get('newPassword') ?? '');
		const confirmPassword = String(f.get('confirmPassword') ?? '');
		const token = cookies.get('session');
		if (!token) throw redirect(302, '/login');
		const errors: Record<string, string> = {};
		if (!oldPassword) errors.oldPassword = m.security_password_error_current_required();
		const newPasswordBytes = Buffer.byteLength(newPassword, 'utf8');
		if (newPasswordBytes < 8) errors.newPassword = m.security_password_error_too_short();
		else if (newPasswordBytes > 1024) errors.newPassword = m.security_password_error_too_long();
		if (newPassword !== confirmPassword) errors.confirmPassword = m.security_password_error_mismatch();
		if (Object.keys(errors).length > 0) {
			return fail(400, { error: m.security_password_error_summary(), errors });
		}
		try {
			await _updatePassword(u.id, token, { oldPassword, newPassword, confirmPassword });
		} catch (e) {
			return fail(400, { error: e instanceof Error ? e.message : m.security_password_error_failed(), errors: {} });
		}
		setFlash(cookies, m.security_password_flash_changed());
		throw redirect(303, securityUrl('password'));
	},

	enable: async ({ request, locals, cookies, getClientAddress }) => {
		const u = requireUser(locals);
		const limit = checkRateLimit(clientIp(getClientAddress), 'profile_security:2fa_enable');
		if (!limit.allowed) return rateLimited(limit);
		const f = await request.formData();
		const secret = String(f.get('secret') ?? '');
		const token = String(f.get('token') ?? '').replace(/\s+/g, '');
		if (!secret || !/^\d{6}$/.test(token)) {
			return fail(400, { error: m.security_2fa_error_enable_code() });
		}
		const result = enableTwoFactor(u.id, secret, token);
		if (!result.ok) return fail(400, { error: result.error });
		setFlash(cookies, m.security_2fa_flash_enabled());
		return { backupCodes: result.backupCodes };
	},

	disable: async ({ request, locals, cookies, getClientAddress }) => {
		const u = requireUser(locals);
		const limit = checkRateLimit(clientIp(getClientAddress), 'profile_security:2fa_disable');
		if (!limit.allowed) return rateLimited(limit);
		const f = await request.formData();
		const password = String(f.get('password') ?? '');
		const totpCode = String(f.get('totpCode') ?? '').trim();
		if (!(await verifyPassword(u.passwordHash, password))) {
			return fail(401, { error: m.security_2fa_error_incorrect_password() });
		}
		if (!verifyTwoFactor(u.id, totpCode)) {
			return fail(401, { error: m.security_2fa_error_invalid_code() });
		}
		disableTwoFactor(u.id);
		setFlash(cookies, m.security_2fa_flash_disabled());
		throw redirect(303, securityUrl('2fa'));
	},

	regenerate: async ({ request, locals, cookies, getClientAddress }) => {
		const u = requireUser(locals);
		const limit = checkRateLimit(clientIp(getClientAddress), 'profile_security:2fa_regenerate');
		if (!limit.allowed) return rateLimited(limit);
		const f = await request.formData();
		const token = String(f.get('token') ?? '').replace(/\s+/g, '');
		if (!/^\d{6}$/.test(token)) {
			return fail(400, { error: m.security_2fa_error_regenerate_code() });
		}
		const result = regenerateBackupCodes(u.id, token);
		if (!result.ok) return fail(400, { error: result.error });
		setFlash(cookies, m.security_2fa_flash_regenerated());
		return { backupCodes: result.backupCodes };
	},

	renamePasskey: async ({ request, locals, cookies }) => {
		const u = requireUser(locals);
		const f = await request.formData();
		const id = Number(f.get('id'));
		const name = String(f.get('name') || '').trim();
		if (!Number.isFinite(id) || id <= 0) return fail(400, { error: m.security_passkey_error_invalid() });
		if (!name) return fail(400, { error: m.security_passkey_error_name_required() });
		if (name.length > MAX_PASSKEY_NAME_LENGTH) return fail(400, { error: m.security_passkey_error_name_too_long() });
		const ok = renamePasskey(u.id, id, name);
		if (!ok) return fail(400, { error: m.security_passkey_error_not_found() });
		setFlash(cookies, m.security_passkey_flash_renamed());
		throw redirect(303, securityUrl('passkeys'));
	},

	deletePasskey: async ({ request, locals, cookies }) => {
		const u = requireUser(locals);
		const f = await request.formData();
		const id = Number(f.get('id'));
		if (!Number.isFinite(id) || id <= 0) return fail(400, { error: m.security_passkey_error_invalid() });
		const count = passkeyCount(u.id);
		const hasPassword = Boolean(u.passwordHash);
		if (count <= 1 && !hasPassword) {
			return fail(400, { error: m.security_passkey_error_last_credential() });
		}
		const ok = deletePasskey(u.id, id);
		if (!ok) return fail(400, { error: m.security_passkey_error_not_found() });
		setFlash(cookies, m.security_passkey_flash_deleted());
		throw redirect(303, securityUrl('passkeys'));
	},

	createClient: async ({ request, locals, cookies }) => {
		const u = requireUser(locals);
		if (!getSettings().allowUserMcpClients) throw error(404, 'MCP Clients are disabled by the administrator.');
		const f = await request.formData();
		const clientName = String(f.get('clientName') ?? '').trim();
		const redirectUris = String(f.get('redirectUris') ?? '')
			.split('\n')
			.map((s) => s.trim())
			.filter(Boolean);
		const scopes = f.getAll('scopes').map(String) as Scope[];
		const isPublic = f.get('isPublic') === 'on';

		if (!clientName) return fail(400, { error: m.security_mcp_error_name_required() });
		if (redirectUris.length === 0) return fail(400, { error: m.security_mcp_error_redirect_required() });

		try {
			const result = createClient(u.id, { clientName, redirectUris, scopes, isPublic });
			setFlash(cookies, m.security_mcp_flash_created());
			return { clientSecret: result.plaintextSecret, clientId: result.client.clientId };
		} catch (e) {
			return fail(400, { error: e instanceof Error ? e.message : m.security_mcp_error_create_failed() });
		}
	},

	deleteClient: async ({ request, locals, cookies }) => {
		const u = requireUser(locals);
		if (!getSettings().allowUserMcpClients) throw error(404, 'MCP Clients are disabled by the administrator.');
		const f = await request.formData();
		const clientId = String(f.get('clientId') ?? '');
		deleteClient(u.id, clientId);
		setFlash(cookies, m.security_mcp_flash_deleted());
		throw redirect(303, '/profile/mcp-clients');
	},

	revokeToken: async ({ request, locals, cookies }) => {
		const u = requireUser(locals);
		if (!getSettings().allowUserMcpClients) throw error(404, 'MCP Clients are disabled by the administrator.');
		const f = await request.formData();
		const tokenId = Number(f.get('tokenId') ?? '');
		if (!Number.isFinite(tokenId) || tokenId <= 0) return fail(400, { error: m.security_mcp_error_token_id() });
		const revoked = revokeTokenByIdForUser(u.id, tokenId);
		if (!revoked) return fail(400, { error: m.security_mcp_error_token_not_found() });
		setFlash(cookies, m.security_mcp_flash_token_revoked());
		throw redirect(303, '/profile/mcp-clients');
	}
};
