import { error, fail, redirect, type Actions } from '@sveltejs/kit';
import { DateTime } from 'luxon';
import { randomBytes } from 'node:crypto';
import { requireUser } from '$lib/server/auth';
import { requireOwnedTrip } from '$lib/server/ownership';
import { logAudit } from '$lib/server/audit';
import { listGroupsForUser } from '$lib/server/sharing';
import * as tripsRepo from '$lib/server/repositories/tripsRepo';
import { parsePositiveId, parseTripId } from '$lib/server/params';
import { setFlash } from '$lib/server/flash';
import type { PageServerLoad } from './$types';
import * as usersRepo from '$lib/server/repositories/usersRepo';
import { regenerateCalendarToken, revokeCalendarToken } from '../../shared';
import { isExpired } from '$lib/server/dates';
import { localToUtc } from '$lib/server/tz';
import { Validator } from '$lib/server/validation';
import {
	emailTripShare,
	parseSharePermission,
	shareWithUserEmail,
	listTripInvitations,
	revokeTripInvitation,
	validateShareEmail,
	type SharePermission
} from '$lib/server/tripSharing';

const EXPLICIT_ZONE = /(?:[Zz]|[+-]\d{2}(?::?\d{2})?)$/;

function resolveOwnerTimezone(user: { id: number; timezone?: string | null }): string {
	const direct = typeof user.timezone === 'string' ? user.timezone.trim() : '';
	if (direct && DateTime.now().setZone(direct).isValid) return direct;
	const stored = usersRepo.getUserById(user.id)?.timezone?.trim();
	if (stored && DateTime.now().setZone(stored).isValid) return stored;
	return 'UTC';
}

function shareExpiryInstant(
	raw: unknown,
	field: string,
	ownerTimezone: string
): { ok: true; value: string | null } | { ok: false; error: string; errors: Record<string, string> } {
	const text = typeof raw === 'string' ? raw.trim() : '';
	if (!text) return { ok: true, value: null };
	const validator = new Validator();
	const valid = validator.dateTime(text, field);
	if (!valid) {
		const message = validator.formErrors()[field] ?? `${field} must be a valid datetime`;
		return { ok: false, error: message, errors: { [field]: message } };
	}
	try {
		if (EXPLICIT_ZONE.test(valid)) {
			const dt = DateTime.fromISO(valid, { setZone: true }).toUTC();
			const iso = dt.isValid ? dt.toISO() : null;
			if (!iso) throw new Error('invalid');
			return { ok: true, value: iso };
		}
		return { ok: true, value: localToUtc(valid, ownerTimezone) };
	} catch {
		const message = `${field} must be a valid datetime`;
		return { ok: false, error: message, errors: { [field]: message } };
	}
}

export function _shareWithUserEmail(
	ownerId: number,
	tripId: number,
	email: string,
	permission: SharePermission = 'read'
) {
	return shareWithUserEmail(ownerId, tripId, email, permission);
}

export function _shareWithGroup(
	ownerId: number,
	tripId: number,
	groupId: number,
	permission: SharePermission = 'read'
) {
	requireOwnedTrip(ownerId, tripId);
	// The group must be one the sharer owns or belongs to.
	const allowed = listGroupsForUser(ownerId).some((g) => g.id === groupId);
	if (!allowed) throw error(404, 'No such group');
	const existing = tripsRepo.getGroupShareByGroupForTrip(tripId, groupId);
	if (existing) tripsRepo.updateShare(existing.id, { permission });
	else tripsRepo.createShare({ tripId, sharedWithGroupId: groupId, permission });
	logAudit(ownerId, 'trip_share_group', 'trip', tripId, { sharedWithGroupId: groupId, permission });
}

export function _mintPublicToken(
	ownerId: number,
	tripId: number,
	_publicShowDetails = false,
	expiresAt?: string | null
) {
	requireOwnedTrip(ownerId, tripId);
	const token = randomBytes(24).toString('base64url');
	tripsRepo.updateTrip(tripId, {
		publicToken: token,
		publicTokenExpiresAt: expiresAt ?? null,
		publicShowDetails: false
	});
	logAudit(ownerId, 'trip_public_token_mint', 'trip', tripId, {
		expiresAt: expiresAt ?? null,
		publicShowDetails: false
	});
	return token;
}

export function _setPublicShowDetails(ownerId: number, tripId: number, _publicShowDetails: boolean) {
	requireOwnedTrip(ownerId, tripId);
	tripsRepo.updateTrip(tripId, { publicShowDetails: false });
	logAudit(ownerId, 'trip_public_set_show_details', 'trip', tripId, { publicShowDetails: false });
}

export function _unshareUser(ownerId: number, tripId: number, shareId: number) {
	requireOwnedTrip(ownerId, tripId);
	const share = tripsRepo.getShareById(shareId);
	if (!share || share.tripId !== tripId || share.sharedWithUserId == null) throw error(404, 'Share not found');
	tripsRepo.deleteShare(shareId);
	logAudit(ownerId, 'trip_unshare_user', 'trip', tripId, { shareId, sharedWithUserId: share.sharedWithUserId });
}

export function _unshareGroup(ownerId: number, tripId: number, shareId: number) {
	requireOwnedTrip(ownerId, tripId);
	const share = tripsRepo.getShareById(shareId);
	if (!share || share.tripId !== tripId || share.sharedWithGroupId == null) throw error(404, 'Share not found');
	tripsRepo.deleteShare(shareId);
	logAudit(ownerId, 'trip_unshare_group', 'trip', tripId, { shareId, sharedWithGroupId: share.sharedWithGroupId });
}

export function _setShowDetails(
	ownerId: number,
	tripId: number,
	shareId: number,
	showDetails: boolean
) {
	requireOwnedTrip(ownerId, tripId);
	const share = tripsRepo.getShareById(shareId);
	if (!share || share.tripId !== tripId) throw error(404, 'Share not found');
	tripsRepo.updateShare(shareId, { showDetails });
	logAudit(ownerId, 'trip_share_set_show_details', 'trip', tripId, { shareId, showDetails });
}

export function _setPermission(
	ownerId: number,
	tripId: number,
	shareId: number,
	permission: SharePermission
) {
	requireOwnedTrip(ownerId, tripId);
	const share = tripsRepo.getShareById(shareId);
	if (!share || share.tripId !== tripId) throw error(404, 'Share not found');
	tripsRepo.updateShare(shareId, { permission });
	logAudit(ownerId, 'trip_share_set_permission', 'trip', tripId, { shareId, permission });
}

export const load: PageServerLoad = ({ locals, params, url }) => {
	const u = requireUser(locals);
	const t = requireOwnedTrip(u.id, parseTripId(params));
	const ownerTimezone = resolveOwnerTimezone(u);
	const rawShares = tripsRepo.listSharesForTrip(t.id);
	const shares = rawShares.map((s) => {
		const user = s.sharedWithUserId ? usersRepo.getUserById(s.sharedWithUserId) : null;
		return {
			...s,
			email: user?.email ?? null,
			displayName: user?.display_name ?? null,
			groupName: s.sharedWithGroupId
				? (tripsRepo.getGroupById(s.sharedWithGroupId)?.name ?? null)
				: null
		};
	});
	const myGroups = listGroupsForUser(u.id);
	const publicShareUrl = t.publicToken
		? `${url.origin}/share/${encodeURIComponent(t.publicToken)}`
		: null;
	const feedUrl = t.calendarToken
		? `${url.origin}/trips/${t.id}/calendar/feed?token=${encodeURIComponent(t.calendarToken)}`
		: null;
	return {
		trip: t,
		shares,
		invitations: listTripInvitations(u.id, t.id),
		groups: myGroups,
		publicShareUrl,
		feedUrl,
		ownerTimezone,
		publicTokenExpired: Boolean(t.publicToken && isExpired(t.publicTokenExpiresAt, ownerTimezone)),
		calendarTokenExpired: Boolean(t.calendarToken && isExpired(t.calendarTokenExpiresAt, ownerTimezone))
	};
};

export const actions: Actions = {
	shareUser: async ({ request, locals, params, url, cookies }) => {
		const u = requireUser(locals);
		const f = await request.formData();
		const permission = parseSharePermission(f.get('permission'));
		if (!permission) return fail(400, { error: 'Invalid permission' });
		const email = validateShareEmail(String(f.get('email')));
		if (!email) return fail(400, { error: 'Enter a valid email address' });
		const result = await emailTripShare(
			u.id,
			parseTripId(params),
			email,
			permission,
			url.origin
		);
		setFlash(cookies, result.sent ? (result.pending ? 'Invitation sent.' : 'Trip shared and email sent.') : { message: result.pending ? 'Invitation created, but SMTP is not configured or delivery failed.' : 'Trip shared, but SMTP is not configured or delivery failed.', variant: 'warning' });
		throw redirect(303, `/trips/${params.id}/share`);
	},
	revokeInvitation: async ({ request, locals, params }) => {
		const user = requireUser(locals);
		const invitationId = parsePositiveId((await request.formData()).get('invitationId'));
		if (invitationId == null) return fail(400, { error: 'Invalid invitation' });
		revokeTripInvitation(user.id, parseTripId(params), invitationId);
		throw redirect(303, `/trips/${params.id}/share`);
	},
	shareGroup: async ({ request, locals, params }) => {
		const u = requireUser(locals);
		const f = await request.formData();
		const permission = parseSharePermission(f.get('permission'));
		if (!permission) return fail(400, { error: 'Invalid permission' });
		const groupId = parsePositiveId(f.get('groupId'));
		if (groupId == null) return fail(400, { error: 'Invalid group' });
		_shareWithGroup(u.id, parseTripId(params), groupId, permission);
		throw redirect(303, `/trips/${params.id}/share`);
	},
	makePublic: async ({ request, locals, params }) => {
		const u = requireUser(locals);
		const f = await request.formData();
		const expires = shareExpiryInstant(f.get('publicExpiresAt'), 'publicExpiresAt', resolveOwnerTimezone(u));
		if (!expires.ok) return fail(400, { error: expires.error, errors: expires.errors });
		_mintPublicToken(u.id, parseTripId(params), false, expires.value);
		throw redirect(303, `/trips/${params.id}/share`);
	},
	revokePublic: async ({ locals, params }) => {
		const u = requireUser(locals);
		const tripId = parseTripId(params);
		requireOwnedTrip(u.id, tripId);
		tripsRepo.updateTrip(tripId, {
			publicToken: null,
			publicTokenExpiresAt: null,
			publicShowDetails: false
		});
		logAudit(u.id, 'trip_public_token_revoke', 'trip', tripId);
		throw redirect(303, `/trips/${params.id}/share`);
	},
	unshareUser: async ({ request, locals, params }) => {
		const u = requireUser(locals);
		const shareId = parsePositiveId((await request.formData()).get('shareId'));
		if (shareId == null) return fail(400, { error: 'Invalid share' });
		_unshareUser(u.id, parseTripId(params), shareId);
		throw redirect(303, `/trips/${params.id}/share`);
	},
	unshareGroup: async ({ request, locals, params }) => {
		const u = requireUser(locals);
		const shareId = parsePositiveId((await request.formData()).get('shareId'));
		if (shareId == null) return fail(400, { error: 'Invalid share' });
		_unshareGroup(u.id, parseTripId(params), shareId);
		throw redirect(303, `/trips/${params.id}/share`);
	},
	setShowDetails: async ({ request, locals, params }) => {
		const u = requireUser(locals);
		const f = await request.formData();
		const shareId = parsePositiveId(f.get('shareId'));
		if (shareId == null) return fail(400, { error: 'Invalid share' });
		const showDetails = String(f.get('showDetails')) === '1';
		_setShowDetails(u.id, parseTripId(params), shareId, showDetails);
		throw redirect(303, `/trips/${params.id}/share`);
	},
	setPermission: async ({ request, locals, params }) => {
		const u = requireUser(locals);
		const f = await request.formData();
		const shareId = parsePositiveId(f.get('shareId'));
		if (shareId == null) return fail(400, { error: 'Invalid share' });
		const rawPermission = f.get('permission');
		if (typeof rawPermission !== 'string') return fail(400, { error: 'Invalid permission' });
		const permission = parseSharePermission(rawPermission);
		if (!permission) return fail(400, { error: 'Invalid permission' });
		_setPermission(u.id, parseTripId(params), shareId, permission);
		throw redirect(303, `/trips/${params.id}/share`);
	},
	regenerateCalendarFeed: async ({ request, locals, params, cookies }) => {
		const u = requireUser(locals);
		const tripId = parseTripId(params);
		const expires = shareExpiryInstant(
			(await request.formData()).get('calendarExpiresAt'),
			'calendarExpiresAt',
			resolveOwnerTimezone(u)
		);
		if (!expires.ok) return fail(400, { error: expires.error, errors: expires.errors });
		regenerateCalendarToken(u.id, tripId, expires.value);
		setFlash(cookies, 'Calendar feed URL generated.');
		throw redirect(303, `/trips/${tripId}/share`);
	},
	revokeCalendarFeed: async ({ locals, params, cookies }) => {
		const u = requireUser(locals);
		const tripId = parseTripId(params);
		revokeCalendarToken(u.id, tripId);
		setFlash(cookies, 'Calendar feed URL revoked.');
		throw redirect(303, `/trips/${tripId}/share`);
	}
};
