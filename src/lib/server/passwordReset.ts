import { randomBytes, createHash } from 'node:crypto';
import * as usersRepo from './repositories/usersRepo';
import { hashPassword, invalidateAllSessions } from './auth';
import { revokeTokensForUser } from './oauth';
import { revokeApiKeysForUser } from './apiKeys';
import { nowIso, utcIsoAfter } from './tz';

const th = (t: string) => createHash('sha256').update(t).digest('hex');
const TOKEN_TTL_MINUTES = 60;

export function createPasswordResetToken(userId: number) {
	const token = randomBytes(32).toString('base64url');
	const expiresAt = utcIsoAfter({ minutes: TOKEN_TTL_MINUTES });
	usersRepo.createPasswordResetToken({
		token_hash: th(token),
		user_id: BigInt(userId),
		expires_at: expiresAt
	});
	return token;
}

export function validatePasswordResetToken(token: string) {
	const row = usersRepo.getPasswordResetByTokenHash(th(token));
	if (!row) return null;
	if (row.expires_at < nowIso()) {
		usersRepo.deletePasswordResetToken(Number(row.id));
		return null;
	}
	const user = usersRepo.getUserById(Number(row.user_id));
	if (!user || user.disabled) return null;
	return row;
}

export function purgeExpiredPasswordResetTokens(): number {
	return Number(usersRepo.deleteExpiredPasswordResetTokens(nowIso()));
}

export async function consumePasswordResetToken(token: string, newPassword: string) {
	if (newPassword.length < 8 || Buffer.byteLength(newPassword, 'utf8') > 1024)
		throw new Error('password must be 8–1024 bytes');
	const row = validatePasswordResetToken(token);
	if (!row) return false;
	if (usersRepo.deletePasswordResetToken(Number(row.id)) !== 1) return false;
	const userId = Number(row.user_id);
	const passwordHash = await hashPassword(newPassword);
	const user = usersRepo.getUserById(userId);
	if (!user || user.disabled) return false;
	usersRepo.updateUser(userId, {
		password_hash: passwordHash,
		must_reset_password: false
	});
	usersRepo.deletePasswordResetTokensByUserId(userId);
	invalidateAllSessions(userId);
	revokeTokensForUser(userId);
	revokeApiKeysForUser(userId);
	return true;
}
