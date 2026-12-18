import { error, fail, redirect, type Actions } from '@sveltejs/kit';
import { requireUser } from '$lib/server/auth';
import { checkRateLimit } from '$lib/server/rateLimit';
import { logAudit } from '$lib/server/audit';
import { Validator } from '$lib/server/validation';
import { DateTime } from 'luxon';
import {
	getReminderById,
	updateReminderUserFields
} from '$lib/server/repositories/remindersRepo';
import * as tripsRepo from '$lib/server/repositories/tripsRepo';
import { getTravelDocumentById } from '$lib/server/repositories/profileRepo';
import { getSegmentById } from '$lib/server/repositories/segmentsRepo';
import { getMailHoldById } from '$lib/server/repositories/tripMiscRepo';
import { canView } from '$lib/server/sharing';
import { assertAuthorizedReminderRef } from '$lib/server/reminders';
import { m } from '$lib/paraglide/messages';
import type { PageServerLoad } from './$types';
import { requirePositiveId } from '$lib/server/params';

const DOCUMENT_TYPE_LABELS: Record<string, string> = {
	passport: 'Passport',
	national_id: 'National ID card',
	drivers_license: "Driver's license",
	global_entry: 'Global Entry',
	visa: 'Visa'
};

function documentTypeLabel(type: string): string {
	return DOCUMENT_TYPE_LABELS[type] ?? type;
}

function resolveLinkedName(refType: string, refId: number, userId: number): string | null {
	if (!refId) return null;
	if (refType === 'trip') {
		const trip = tripsRepo.getTripById(refId);
		return trip && canView(userId, trip) ? trip.name : null;
	}
	if (refType === 'document') {
		const d = getTravelDocumentById(refId, userId);
		return d ? documentTypeLabel(d.type) : null;
	}
	if (refType === 'segment') {
		const seg = getSegmentById(refId);
		if (!seg) return null;
		const trip = tripsRepo.getTripById(seg.tripId);
		if (!trip || !canView(userId, trip)) return null;
		return seg.title ? `${seg.title} (${trip.name})` : seg.title;
	}
	if (refType === 'mail_hold') {
		const hold = getMailHoldById(refId);
		if (!hold) return null;
		const trip = tripsRepo.getTripById(hold.tripId);
		return trip && canView(userId, trip) ? trip.name : null;
	}
	return null;
}

export const load: PageServerLoad = ({ params, locals }) => {
	const u = requireUser(locals);
	const id = requirePositiveId(params.id);
	const reminder = getReminderById(id);
	if (!reminder || reminder.userId !== u.id) throw error(404, 'Not found');
	return {
		timezone: u.timezone,
		reminder,
		linkedName: resolveLinkedName(reminder.refType, reminder.refId, u.id)
	};
};

export const actions: Actions = {
	update: async ({ params, request, locals, getClientAddress }) => {
		const u = requireUser(locals);
		const id = requirePositiveId(params.id);
		const existing = getReminderById(id);
		if (!existing || existing.userId !== u.id) throw error(404, 'Not found');

		const limit = checkRateLimit(getClientAddress(), 'reminders:update');
		if (!limit.allowed) {
			return fail(429, { error: m.common_error_rate_limited(), retryAfter: limit.retryAfter });
		}

		const f = await request.formData();
		const v = new Validator();
		// Name is optional on edit — system-generated reminders may stay unnamed.
		const name = v.optionalString(f.get('name'), 'name', { max: 200 });
		const description = v.optionalString(f.get('description'), 'description', { max: 2000 });

		const fireAtLocal = String(f.get('fireAt') ?? '').trim();
		let fireAtIso: string | undefined;
		if (!fireAtLocal) {
			v.addError('fireAt', m.reminders_error_fire_at_required());
		} else {
			const dt = DateTime.fromISO(fireAtLocal, { zone: u.timezone });
			if (!dt.isValid) {
				v.addError('fireAt', m.reminders_error_fire_at_invalid());
			} else {
				fireAtIso = dt.toUTC().toISO()!;
			}
		}

		const isSystem = existing.kind !== 'custom';
		let refId = existing.refId;
		const refIdRaw = f.get('refId');
		const refBlank = refIdRaw == null || String(refIdRaw).trim() === '';
		const segmentLike = existing.refType === 'segment' || existing.refType === 'mail_hold';
		if (!isSystem) {
			if (segmentLike) {
				if (!refBlank) {
					const parsed = v.positiveId(refIdRaw, 'refId');
					if (parsed != null) refId = parsed;
				}
			} else if (refBlank) {
				refId = 0;
			} else {
				const parsed = v.positiveId(refIdRaw, 'refId');
				if (parsed != null) refId = parsed;
			}
		}

		if (!v.ok()) {
			return fail(400, {
				error: v.formMessage(),
				errors: v.formErrors(),
				values: {
					name: String(f.get('name') || '').trim(),
					description: String(f.get('description') || '').trim(),
					fireAt: String(f.get('fireAt') || ''),
					refId: String(f.get('refId') || '')
				}
			});
		}

		if (!isSystem) {
			if (segmentLike && !refBlank) {
				assertAuthorizedReminderRef(u.id, existing.refType, refId);
			} else if (existing.refType === 'trip' || existing.refType === 'document') {
				assertAuthorizedReminderRef(u.id, existing.refType, refId, { allowZero: true });
			}
		}

		// Safe update: never touches status / sent_at / attempts, so a fired
		// reminder cannot re-arm through edits. The scheduler solely manages
		// those fields; the only way to re-fire is delete + recreate.
		updateReminderUserFields(id, {
			name,
			description,
			fireAt: fireAtIso!,
			refId
		});
		logAudit(u.id, 'reminder_update', 'reminder', id);
		throw redirect(303, '/profile/reminders');
	}
};
