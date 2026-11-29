import { hash, verify } from '@node-rs/argon2';
import { randomBytes, createHash } from 'node:crypto';
import { error } from '@sveltejs/kit';
import { dev } from '$app/env';
import * as usersRepo from './repositories/usersRepo';
import type { KitUser } from './repositories/usersRepo';
import { getSettings } from './settings';
import { SESSION_COOKIE_SAME_SITE_VALUES } from './db/mongrelSchema';
import type { SessionCookieSameSite } from './db/mongrelSchema';
import { nowIso, utcIsoAfter } from './tz';
import { publishUserChanged } from './eventBus';

const ARGON = { memoryCost: 19456, timeCost: 2, parallelism: 1 };
export const MAX_PASSWORD_BYTES = 1024;
// Real Argon2id (same ARGON parameters) so unknown emails still pay verify cost.
export const DUMMY_PASSWORD_HASH =
	'$argon2id$v=19$m=19456,t=2,p=1$EipyneJgLnKHNiXh5SOcVg$zZq07MzfY6DgGmHJRpQii+jZQJAmZRRsC8JVnDzOv9U';
const th = (t: string) => createHash('sha256').update(t).digest('hex');

export const SESSION_DURATION_DAYS = 30;
export const SESSION_RENEWAL_THRESHOLD_MS = 15 * 24 * 60 * 60 * 1000;

export interface AppUser {
	id: number;
	email: string;
	passwordHash: string;
	displayName: string | null;
	role: 'admin' | 'user';
	disabled: boolean;
	mustResetPassword: boolean;
	timezone: string;
	flightCheckinLeadHours: number;
	documentExpiryLeadDays: number;
	mailHoldLeadDays: number;
	emailNotifications: boolean;
	webhookNotifications: boolean;
	ntfyNotifications: boolean;
	autoMarkVisited: boolean;
	themeId: string | null;
	defaultCurrency: string | null;
	temperatureUnit: 'c' | 'f';
	timeFormat: '12h' | '24h';
	calendarToken: string | null;
	calendarTokenExpiresAt: string | null;
	createdAt: string;
}

function toAppUser(u: KitUser): AppUser {
	return {
		id: Number(u.id),
		email: u.email,
		passwordHash: u.password_hash,
		displayName: u.display_name ?? '',
		role: u.role as 'admin' | 'user',
		disabled: u.disabled,
		mustResetPassword: u.must_reset_password,
		timezone: u.timezone,
		flightCheckinLeadHours: Number(u.flight_checkin_lead_hours),
		documentExpiryLeadDays: Number(u.document_expiry_lead_days),
		mailHoldLeadDays: Number(u.mail_hold_lead_days ?? 3),
		emailNotifications: u.email_notifications,
		webhookNotifications: u.webhook_notifications,
		ntfyNotifications: u.ntfy_notifications ?? true,
		autoMarkVisited: u.auto_mark_visited,
		themeId: u.theme_id,
		defaultCurrency: u.default_currency,
		temperatureUnit: u.temperature_unit === 'f' ? 'f' : 'c',
		timeFormat: u.time_format === '12h' ? '12h' : '24h',
		calendarToken: u.calendar_token,
		calendarTokenExpiresAt: u.calendar_token_expires_at,
		createdAt: u.created_at
	};
}

export function validateOAuthUser(userId: number) {
	const user = usersRepo.getUserById(userId);
	return user && !user.disabled ? toAppUser(user) : null;
}

export async function hashPassword(pw: string) {
	if (pw.length < 8 || Buffer.byteLength(pw, 'utf8') > MAX_PASSWORD_BYTES)
		throw new Error('password must be 8–1024 bytes');
	return hash(pw, ARGON);
}

export async function verifyPassword(h: string, pw: string) {
	if (Buffer.byteLength(pw, 'utf8') > MAX_PASSWORD_BYTES) return false;
	return verify(h, pw, ARGON).catch(() => false);
}

export function createSession(userId: number, ip?: string, userAgent?: string) {
	const token = randomBytes(32).toString('base64url');
	const expiresAt = utcIsoAfter({ days: SESSION_DURATION_DAYS });
	const tokenHash = th(token);
	usersRepo.createSession({
		token_hash: tokenHash,
		user_id: BigInt(userId),
		expires_at: expiresAt,
		last_ip: ip ?? null,
		user_agent: userAgent ?? null
	});
	return token;
}

export function validateSession(token?: string) {
	if (!token) return null;
	const s = usersRepo.getSessionByTokenHash(th(token));
	if (!s || s.expires_at < nowIso()) return null;
	const u = usersRepo.getUserById(Number(s.user_id));
	if (!u || u.disabled) return null;
	return toAppUser(u);
}

export function updateSessionMetadata(token: string, ip?: string, userAgent?: string): boolean {
	const tokenHash = th(token);
	const existing = usersRepo.getSessionByTokenHash(tokenHash);
	if (!existing) return false;
	const nextIp = ip !== undefined ? ip : existing.last_ip;
	const nextUa = userAgent !== undefined ? userAgent : existing.user_agent;
	const metadataChanged =
		(existing.last_ip ?? null) !== (nextIp ?? null) ||
		(existing.user_agent ?? null) !== (nextUa ?? null);
	const expiresMs = Date.parse(existing.expires_at);
	const needsRenewal = Number.isFinite(expiresMs) && expiresMs - Date.now() < SESSION_RENEWAL_THRESHOLD_MS;
	if (!metadataChanged && !needsRenewal) return false;
	const patch: { last_ip?: string | null; user_agent?: string | null; expires_at?: string } = {};
	if (metadataChanged) {
		patch.last_ip = nextIp ?? null;
		patch.user_agent = nextUa ?? null;
	}
	if (needsRenewal) {
		patch.expires_at = utcIsoAfter({ days: SESSION_DURATION_DAYS });
	}
	usersRepo.updateSessionByTokenHash(tokenHash, patch);
	return needsRenewal;
}

export function invalidateSession(token: string) {
	const tokenHash = th(token);
	// The row has to be read first: the bus hint names a user, never the token.
	const existing = usersRepo.getSessionByTokenHash(tokenHash);
	usersRepo.deleteSessionByTokenHash(tokenHash);
	if (existing) publishUserChanged(Number(existing.user_id), 'auth-revoked');
}

export function invalidateAllSessions(userId: number) {
	usersRepo.deleteSessionsByUserId(userId);
	publishUserChanged(userId, 'auth-revoked');
}

export function invalidateOtherSessions(userId: number, token: string) {
	const tokenHash = th(token);
	usersRepo.deleteSessionsByUserIdExceptTokenHash(userId, tokenHash);
	publishUserChanged(userId, 'auth-revoked');
}

export function purgeExpiredSessions(): number {
	const now = nowIso();
	return Number(usersRepo.deleteExpiredSessions(now));
}

export function requireUser(locals: App.Locals) {
	if (!locals.user) throw error(401, 'Not signed in');
	return locals.user;
}

export function requireAdmin(locals: App.Locals) {
	const u = requireUser(locals);
	if (u.role !== 'admin') throw error(403, 'Admin only');
	return u;
}

/**
 * Session cookie attributes. `secure` follows the deployment's real transport:
 * never set in dev; in production set unless ORIGIN is explicitly `http://` (e.g. the
 * documented local-trial quickstart). A blanket `secure: true` would make the cookie
 * unsendable over HTTP, silently breaking login behind any non-TLS origin.
 */
export function sessionCookieOptions() {
	const origin = process.env.ORIGIN;
	const secure = dev ? false : !(origin && origin.startsWith('http://'));
	const raw = getSettings().sessionCookieSameSite;
	const sameSite: SessionCookieSameSite = SESSION_COOKIE_SAME_SITE_VALUES.includes(raw)
		? raw
		: 'lax';
	return {
		path: '/',
		httpOnly: true,
		secure,
		sameSite,
		maxAge: SESSION_DURATION_DAYS * 24 * 60 * 60
	};
}
