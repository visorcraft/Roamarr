import { error, isHttpError, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { hashPassword, invalidateAllSessions, requireUser, verifyPassword } from '$lib/server/auth';
import * as usersRepo from '$lib/server/repositories/usersRepo';
import { deletePasskey, listPasskeys, passkeyCount, renamePasskey } from '$lib/server/passkeys';
import { disableTwoFactor, enableTwoFactor, generateSecret, getTwoFactorState, regenerateBackupCodes, verifyTwoFactor } from '$lib/server/twoFactor';
import { deleteClient, listClients, listUserTokens, revokeTokenByIdForUser, type Scope } from '$lib/server/oauth';
import { createApiKey, listApiKeys, MAX_API_KEY_NAME_LENGTH, renameApiKey, revokeApiKey } from '$lib/server/apiKeys';
import { logAudit } from '$lib/server/audit';
import { nowIso } from '$lib/server/tz';
import { _changeEmail } from '$lib/server/profileActions';
import { checkRateLimit } from '$lib/server/rateLimit';

const NO_STORE = { 'Cache-Control': 'no-store' };

function jsonNoStore(data: unknown, status = 200) {
	return json(data, { status, headers: NO_STORE });
}

function emptyNoStore() {
	return new Response(null, { status: 204, headers: NO_STORE });
}

export const GET: RequestHandler = ({ locals }) => {
	const user = requireUser(locals);
	const twoFactor = getTwoFactorState(user.id);
	return jsonNoStore({
		twoFactor,
		...(twoFactor.enabled ? {} : { setup: generateSecret(user.email) }),
		apiKeys: listApiKeys(user.id),
		passkeys: listPasskeys(user.id),
		clients: listClients(user.id),
		tokens: listUserTokens(user.id),
		sessions: usersRepo.listSessionsForUser(user.id).filter((session) => session.expires_at >= nowIso()).map((session) => ({ id: Number(session.id), createdAt: session.created_at, expiresAt: session.expires_at, lastIp: session.last_ip, userAgent: session.user_agent }))
	});
};

export const POST: RequestHandler = async ({ request, locals, getClientAddress }) => {
	const user = requireUser(locals);
	const parsed = await request.json().catch(() => {
		throw error(400, 'Invalid JSON');
	});
	if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw error(400, 'Invalid JSON');
	const body = parsed as Record<string, unknown>;
	const action = String(body.action ?? '');
	let ip = 'unknown'; try { ip = getClientAddress?.() ?? 'unknown'; } catch { /* ignore */ }
	if (['password', 'email', 'enable-2fa', 'disable-2fa', 'regenerate-codes', 'create-api-key'].includes(action)) {
		const limit = checkRateLimit(ip, `mobile-security:${action}`);
		if (!limit.allowed) throw error(429, 'Too many requests');
	}
	if (action === 'password') {
		if (!(await verifyPassword(user.passwordHash, String(body.oldPassword ?? '')))) throw error(401, 'Current password is incorrect');
		const next = String(body.newPassword ?? ''); if (next !== String(body.confirmPassword ?? '')) throw error(400, 'New passwords do not match');
		if (next.length < 8) throw error(400, 'Password must be at least 8 characters');
		if (Buffer.byteLength(next, 'utf8') > 1024) throw error(400, 'Password is too long');
		usersRepo.updateUser(user.id, { password_hash: await hashPassword(next) }); invalidateAllSessions(user.id); logAudit(user.id, 'password_change', 'user', user.id); return jsonNoStore({ ok: true });
	}
	if (action === 'email') {
		try {
			await _changeEmail(user.id, { currentPassword: String(body.currentPassword ?? ''), newEmail: String(body.newEmail ?? ''), confirmEmail: String(body.confirmEmail ?? '') });
		} catch (e) {
			if (isHttpError(e)) throw e;
			const message = e instanceof Error ? e.message : 'Invalid email';
			if (message.includes('Current password is incorrect')) throw error(401, message);
			if (message.includes('already in use')) throw error(409, message);
			throw error(400, message);
		}
		return jsonNoStore({ ok: true });
	}
	if (action === 'enable-2fa') { const result = enableTwoFactor(user.id, String(body.secret ?? ''), String(body.token ?? '')); if (!result.ok) throw error(400, result.error); return jsonNoStore(result); }
	if (action === 'disable-2fa') { if (!(await verifyPassword(user.passwordHash, String(body.password ?? ''))) || !verifyTwoFactor(user.id, String(body.token ?? ''))) throw error(401, 'Invalid password or code'); disableTwoFactor(user.id); return jsonNoStore({ ok: true }); }
	if (action === 'regenerate-codes') { const result = regenerateBackupCodes(user.id, String(body.token ?? '')); if (!result.ok) throw error(400, result.error); return jsonNoStore(result); }
	if (action === 'create-api-key') {
		const name = String(body.name ?? '');
		if (!Array.isArray(body.scopes)) throw error(400, 'At least one scope is required');
		const scopes = body.scopes.map((scope) => String(scope)) as Scope[];
		let expiresAt: string | null;
		if (body.expiresAt === undefined || body.expiresAt === null || body.expiresAt === '') expiresAt = null;
		else if (typeof body.expiresAt === 'string') expiresAt = body.expiresAt.trim() || null;
		else throw error(400, 'Invalid expiry date');
		try {
			const created = createApiKey(user.id, { name, scopes, expiresAt });
			return jsonNoStore({ key: created.key, token: created.token }, 201);
		} catch (e) {
			if (isHttpError(e)) throw e;
			const msg = e instanceof Error ? e.message : 'Invalid API key';
			throw error(400, msg);
		}
	}
	if (action === 'delete-client') { if (!deleteClient(user.id, String(body.clientId ?? ''))) throw error(404, 'Client not found'); return emptyNoStore(); }
	const id = Number(body.id); if (!Number.isSafeInteger(id) || id < 1) throw error(400, 'Invalid id');
	if (action === 'revoke-session') usersRepo.deleteSessionByIdAndUserId(id, user.id);
	else if (action === 'rename-passkey') { if (!renamePasskey(user.id, id, String(body.name ?? ''))) throw error(404, 'Passkey not found'); }
	else if (action === 'delete-passkey') { if (passkeyCount(user.id) <= 1 && !user.passwordHash) throw error(400, 'Cannot delete your last credential'); if (!deletePasskey(user.id, id)) throw error(404, 'Passkey not found'); }
	else if (action === 'revoke-token') { if (!revokeTokenByIdForUser(user.id, id)) throw error(404, 'Token not found'); }
	else if (action === 'rename-api-key') {
		const name = String(body.name ?? '').trim();
		if (!name || name.length > MAX_API_KEY_NAME_LENGTH) throw error(400, 'Invalid name');
		if (!renameApiKey(user.id, id, name)) throw error(404, 'API key not found');
	}
	else if (action === 'revoke-api-key') { if (!revokeApiKey(user.id, id)) throw error(404, 'API key not found'); }
	else throw error(400, 'Unknown action');
	return emptyNoStore();
};
