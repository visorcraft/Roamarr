import { hashPassword, invalidateOtherSessions, verifyPassword } from './auth';
import { requireOwnedUser } from './ownership';
import * as usersRepo from './repositories/usersRepo';
import { logAudit } from './audit';
import { normalizeEmail } from './users';
import { randomBytes } from 'node:crypto';
import { DateTime } from 'luxon';
import { isThemeId } from '$lib/themes';
import { hasExplicitOffset, normalizeWallTime } from '$lib/wallTime';

export function _updateTheme(userId: number, themeId: string) {
	requireOwnedUser(userId);
	if (!isThemeId(themeId)) throw new Error('Invalid theme');
	usersRepo.updateUser(userId, { theme_id: themeId });
	logAudit(userId, 'theme_change', 'user', userId, { themeId });
}

export async function _updatePassword(
	userId: number,
	currentToken: string,
	i: { oldPassword: string; newPassword: string; confirmPassword: string }
) {
	const u = requireOwnedUser(userId);
	if (!(await verifyPassword(u.password_hash, i.oldPassword)))
		throw new Error('Current password is incorrect');
	if (i.newPassword !== i.confirmPassword) throw new Error('New passwords do not match');
	usersRepo.updateUser(userId, { password_hash: await hashPassword(i.newPassword) });
	invalidateOtherSessions(userId, currentToken);
	logAudit(userId, 'password_change', 'user', userId);
}

export async function _changeEmail(
	userId: number,
	i: { currentPassword: string; newEmail: string; confirmEmail?: string }
) {
	const u = requireOwnedUser(userId);
	if (!(await verifyPassword(u.password_hash, i.currentPassword)))
		throw new Error('Current password is incorrect');

	const email = normalizeEmail(i.newEmail);
	if (!email || !email.includes('@')) throw new Error('A valid email is required.');

	if (i.confirmEmail !== undefined && email !== normalizeEmail(i.confirmEmail)) {
		throw new Error('Email addresses do not match.');
	}

	const duplicate = usersRepo.getUserByEmail(email);
	if (duplicate && Number(duplicate.id) !== userId) throw new Error('That email is already in use.');

	const oldEmail = u.email;
	usersRepo.updateUser(userId, { email });
	logAudit(userId, 'email_change', 'user', userId, { oldEmail });
}

export class CalendarExpiryError extends Error {}

const CALENDAR_EXPIRY_SHAPE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

function validateCalendarExpiry(expiresAt: unknown, timezone?: string | null): string | null {
	if (expiresAt === undefined || expiresAt === null) return null;
	if (typeof expiresAt !== 'string') {
		throw new CalendarExpiryError('Calendar feed expiry must be a valid date.');
	}
	const trimmed = expiresAt.trim();
	if (!trimmed) return null;
	if (!CALENDAR_EXPIRY_SHAPE.test(trimmed)) {
		throw new CalendarExpiryError('Calendar feed expiry must be a valid date.');
	}
	// Date-only stays date-only: isExpired() reads it as UTC midnight.
	// datetime-local has no offset, so interpret that wall time in the user's zone.
	const stored =
		trimmed.includes('T') && !hasExplicitOffset(trimmed) ? normalizeWallTime(trimmed, timezone) : trimmed;
	const instant = stored.includes('T')
		? DateTime.fromISO(stored, { setZone: true })
		: DateTime.fromISO(stored, { zone: 'utc' });
	if (!instant.isValid) {
		throw new CalendarExpiryError('Calendar feed expiry must be a valid date.');
	}
	if (instant.toMillis() <= DateTime.now().toMillis()) {
		throw new CalendarExpiryError('Calendar feed expiry must be in the future.');
	}
	return stored;
}

export function _regenerateUserCalendarToken(userId: number, expiresAt?: unknown) {
	const user = requireOwnedUser(userId);
	const validated = validateCalendarExpiry(expiresAt, user.timezone);
	const token = randomBytes(24).toString('base64url');
	usersRepo.updateUser(userId, { calendar_token: token, calendar_token_expires_at: validated });
	logAudit(userId, 'calendar_token_regenerate', 'user', userId, {
		expiresAt: validated
	});
	return token;
}

export function _revokeUserCalendarToken(userId: number) {
	requireOwnedUser(userId);
	usersRepo.updateUser(userId, { calendar_token: null, calendar_token_expires_at: null });
	logAudit(userId, 'calendar_token_revoke', 'user', userId);
}
