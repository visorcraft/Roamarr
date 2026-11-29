import { DateTime } from 'luxon';
import * as tripsRepo from './repositories/tripsRepo';
import * as usersRepo from './repositories/usersRepo';
import * as segmentsRepo from './repositories/segmentsRepo';
import * as profileRepo from './repositories/profileRepo';
import {
	upsertReminderBySource,
	deleteReminder,
	deleteRemindersForRef,
	deleteRemindersForRefByKind,
	listPendingRemindersBefore,
	markReminderSent,
	updateReminder,
	updateReminderUserFields,
	getReminderById,
	listRemindersForUser as listRemindersForUserFromRepo,
	type ReminderRow
} from './repositories/remindersRepo';
import { requireViewableTrip } from './ownership';
import { canView } from './sharing';
import { deliver } from './notify';
import { error } from '@sveltejs/kit';
import { nowIso } from './tz';
import { getMailHoldById } from './repositories/tripMiscRepo';
import { DEFAULT_MAIL_HOLD_LEAD_DAYS } from './mailHoldCoverage';

type Segment = ReturnType<typeof segmentsRepo.toSegmentRow>;
type Doc = profileRepo.TravelDocument;
type Reminder = ReminderRow;
type ReminderKind = 'flight_checkin' | 'document_expiry' | 'custom' | 'mail_hold';
type ReminderRef = 'segment' | 'document' | 'trip' | 'mail_hold';

export function computeFireAt(
	kind: ReminderKind,
	ref: string,
	opts: {
		tz?: string;
		flightCheckinLeadHours?: number;
		documentExpiryLeadDays?: number;
		mailHoldLeadDays?: number;
		customOffsetMinutes?: number;
	} = {}
): string | null {
	if (kind === 'custom') {
		const offset = opts.customOffsetMinutes ?? 0;
		const base = DateTime.fromISO(ref, { zone: 'utc' });
		if (!base.isValid) return null;
		const fire = base.minus({ minutes: offset });
		return fire.isValid ? fire.toUTC().toISO() : null;
	}
	const { tz = 'UTC', flightCheckinLeadHours = 24, documentExpiryLeadDays = 90, mailHoldLeadDays = DEFAULT_MAIL_HOLD_LEAD_DAYS } = opts;
	if (kind === 'flight_checkin') {
		const base = DateTime.fromISO(ref, { zone: 'utc' });
		if (!base.isValid) return null;
		const fire = base.minus({ hours: flightCheckinLeadHours });
		return fire.isValid ? fire.toUTC().toISO() : null;
	}
	const base = DateTime.fromISO(ref, { zone: tz });
	if (!base.isValid) return null;
	const leadDays = kind === 'mail_hold' ? mailHoldLeadDays : documentExpiryLeadDays;
	const fire = base
		.set({ hour: 9, minute: 0, second: 0, millisecond: 0 })
		.minus({ days: leadDays });
	return fire.isValid ? fire.toUTC().toISO() : null;
}

function arm(
	userId: number,
	kind: ReminderKind,
	refType: ReminderRef,
	refId: number,
	fireAt: string | null
) {
	if (fireAt == null) return;
	const now = nowIso();
	const status = fireAt > now ? 'pending' : 'sent';
	upsertReminderBySource({ userId, kind, refType, refId, fireAt, status, attempts: 0, sentAt: null });
}

export function upsertRemindersForSegment(seg: Segment) {
	if (seg.type !== 'flight') {
		deleteRemindersForRefByKind('segment', seg.id, 'flight_checkin');
		return;
	}
	const trip = tripsRepo.getTripById(seg.tripId);
	if (!trip) return;
	const user = usersRepo.getUserById(trip.ownerId);
	if (!user) return;
	arm(
		trip.ownerId,
		'flight_checkin',
		'segment',
		seg.id,
		computeFireAt('flight_checkin', seg.startAt, {
			flightCheckinLeadHours: Number(user.flight_checkin_lead_hours)
		})
	);
}

export function upsertCustomReminder(
	userId: number,
	refType: 'trip' | 'segment',
	refId: number,
	startAt: string,
	offsetMinutes: number
) {
	const fireAt = computeFireAt('custom', startAt, { customOffsetMinutes: offsetMinutes });
	arm(userId, 'custom', refType, refId, fireAt);
}

export function upsertRemindersForDocument(doc: Doc) {
	if (!doc.expiresOn) {
		cancelRemindersFor('document', doc.id);
		return;
	}
	const user = usersRepo.getUserById(doc.userId);
	const tz = user?.timezone ?? 'UTC';
	const leadDays = Number(user?.document_expiry_lead_days ?? 90);
	arm(
		doc.userId,
		'document_expiry',
		'document',
		doc.id,
		computeFireAt('document_expiry', doc.expiresOn, { tz, documentExpiryLeadDays: leadDays })
	);
}

export function rearmDocumentRemindersForUser(userId: number): void {
	for (const doc of profileRepo.listTravelDocuments(userId)) {
		if (doc.expiresOn) upsertRemindersForDocument(doc);
	}
}

export function cancelRemindersFor(refType: ReminderRef, refId: number) {
	deleteRemindersForRef(refType, refId);
}

export function upsertRemindersForMailHold(
	userId: number,
	holdId: number,
	endDate: string,
	tz: string,
	leadDays: number
) {
	arm(
		userId,
		'mail_hold',
		'mail_hold',
		holdId,
		computeFireAt('mail_hold', endDate, { tz, mailHoldLeadDays: leadDays })
	);
}

export function cancelMailHoldReminder(holdId: number) {
	deleteRemindersForRef('mail_hold', holdId);
}

export function listRemindersForUser(userId: number) {
	return listRemindersForUserFromRepo(userId);
}

// Narrow-surface reminder update for MCP clients. Only the three user-safe
// fields are accepted: title, customNote (stored in details), and offsetMinutes.
// The raw remindersRepo.updateReminder can touch scheduler-internal fields
// (status, last_fired_at, attempts, kind, source) which an AI client must
// never mutate.
export function safeUpdateCustomReminder(
	userId: number,
	reminderId: number,
	patch: {
		title?: string;
		customNote?: string;
		offsetMinutes?: number;
	}
) {
	const r = getReminderById(reminderId);
	if (!r || r.userId !== userId) throw error(404, 'Not found');
	if (r.kind !== 'custom') throw error(400, 'Only custom reminders are MCP-editable');
	if (patch.title !== undefined) {
		if (typeof patch.title !== 'string' || patch.title.length > 200) {
			throw error(400, 'title must be a string up to 200 chars');
		}
	}
	if (patch.customNote !== undefined) {
		if (typeof patch.customNote !== 'string' || patch.customNote.length > 1000) {
			throw error(400, 'customNote must be a string up to 1000 chars');
		}
	}
	let newOffset: number | null = null;
	if (patch.offsetMinutes !== undefined) {
		if (!Number.isInteger(patch.offsetMinutes) || patch.offsetMinutes < -10080 || patch.offsetMinutes > 10080) {
			throw error(400, 'offsetMinutes must be an integer between -10080 and 10080');
		}
		newOffset = patch.offsetMinutes;
	}
	// ReminderRow uses `name`, not `title`. The MCP-facing `title` arg
	// maps to the row's `name` column so the user-visible label is updated.
	const safePatch: { name?: string; description?: string | null; fireAt?: string } = {};
	if (patch.title !== undefined) safePatch.name = patch.title;
	if (patch.customNote !== undefined) {
		// customNote rides on the description column for custom reminders.
		safePatch.description = patch.customNote;
	}
	if (newOffset !== null && r.refId > 0) {
		const fireAt = fireAtForCustomOffset(userId, r, newOffset);
		if (fireAt) safePatch.fireAt = fireAt;
	}
	// Update this row by id. Do not re-arm through the source upsert: that
	// would reset scheduler state and could collide with another user's row.
	updateReminderUserFields(reminderId, safePatch);
}

function fireAtForCustomOffset(userId: number, r: Reminder, offsetMinutes: number): string | null {
	if (r.refId <= 0) return null;
	if (r.refType === 'trip') {
		const trip = tripsRepo.getTripById(r.refId);
		if (!trip || !canView(userId, trip) || !trip.startDate) return null;
		return computeFireAt('custom', `${trip.startDate}T09:00:00Z`, { customOffsetMinutes: offsetMinutes });
	}
	if (r.refType === 'segment') {
		const seg = segmentsRepo.getSegmentById(r.refId);
		if (!seg) return null;
		const trip = tripsRepo.getTripById(seg.tripId);
		if (!trip || !canView(userId, trip)) return null;
		return computeFireAt('custom', seg.startAt, { customOffsetMinutes: offsetMinutes });
	}
	return null;
}

// refId 0 is the web form's unlinked sentinel. MCP updates leave allowZero unset.
export function assertAuthorizedReminderRef(
	userId: number,
	refType: ReminderRef,
	refId: number,
	opts?: { allowZero?: boolean }
): void {
	if (opts?.allowZero && refId === 0) return;
	if (!Number.isSafeInteger(refId) || refId <= 0) {
		throw error(400, 'refId must be a positive integer');
	}
	if (refType === 'trip') {
		requireViewableTrip(userId, refId);
		return;
	}
	if (refType === 'segment') {
		const segment = segmentsRepo.getSegmentById(refId);
		if (!segment) throw error(404, 'Not found');
		requireViewableTrip(userId, segment.tripId);
		return;
	}
	if (refType === 'document') {
		if (!profileRepo.getTravelDocumentById(refId, userId)) throw error(404, 'Not found');
		return;
	}
	throw error(400, 'refId cannot be changed for this reminder type');
}

// Raw-field reminder update for MCP clients. Validates the shape of
// name/description/fireAt/refId and authorizes refId against the stored
// refType before writing; absent keys leave the stored value in place.
// Scheduler-internal fields (status, attempts, kind, refType) are never
// touched — the same raw repo write the MCP handler used directly, gated
// behind every check.
export function safeUpdateReminderFields(
	userId: number,
	reminderId: number,
	patch: {
		name?: string;
		description?: string;
		fireAt?: string;
		refId?: number;
	}
) {
	const r = getReminderById(reminderId);
	if (!r || r.userId !== userId) throw error(404, 'Not found');
	if (patch.name !== undefined && (typeof patch.name !== 'string' || patch.name.length > 200)) {
		throw error(400, 'name must be a string up to 200 chars');
	}
	if (patch.description !== undefined && (typeof patch.description !== 'string' || patch.description.length > 1000)) {
		throw error(400, 'description must be a string up to 1000 chars');
	}
	let normalizedFireAt: string | undefined;
	if (patch.fireAt !== undefined) {
		if (typeof patch.fireAt !== 'string') {
			throw error(400, 'fireAt must be a valid ISO date and time');
		}
		const trimmedFireAt = patch.fireAt.trim();
		const parsedFireAt = trimmedFireAt ? DateTime.fromISO(trimmedFireAt, { zone: 'utc' }) : null;
		const iso = parsedFireAt?.isValid ? parsedFireAt.toUTC().toISO() : null;
		if (!iso) {
			throw error(400, 'fireAt must be a valid ISO date and time');
		}
		normalizedFireAt = iso;
	}
	if (patch.refId !== undefined && r.kind === 'custom') {
		assertAuthorizedReminderRef(userId, r.refType, patch.refId);
	}
	updateReminderUserFields(reminderId, {
		name: patch.name == null ? r.name : patch.name.trim() || null,
		description: patch.description == null ? r.description : patch.description.trim() || null,
		fireAt: normalizedFireAt ?? r.fireAt,
		refId: r.kind === 'custom' ? (patch.refId == null ? r.refId : patch.refId) : r.refId
	});
}

export function cancelReminder(userId: number, reminderId: number) {
	const r = getReminderById(reminderId);
	if (!r || r.userId !== userId) throw error(404, 'Not found');
	deleteReminder(reminderId);
}

/**
 * Max due reminders delivered in a single scheduler tick. Bounding the batch
 * keeps any one tick short even after a backlog builds up (e.g. while SMTP was
 * down); the remainder stays 'pending' and drains across subsequent ticks.
 */
export const MAX_REMINDERS_PER_TICK = 100;

export async function runDueReminders(now: Date): Promise<{ processed: number; sent: number }> {
	// Claim both fresh 'pending' rows and any 'sending' rows orphaned by a prior crash.
	// Ticks never overlap (single process + scheduler running-guard), so any due
	// 'sending' row at tick start is stale and safe to re-grab — at-least-once delivery.
	const claimed = listPendingRemindersBefore(now.toISOString(), MAX_REMINDERS_PER_TICK).filter(
		(r) => r.status === 'pending' || r.status === 'sending'
	);
	let sent = 0;
	for (const r of claimed) {
		updateReminder(r.id, { status: 'sending' });
		try {
			await deliver(r.userId, messageFor(r));
			markReminderSent(r.id, now.toISOString());
			sent++;
		} catch {
			const next = r.attempts >= 5 ? 'sent' : 'pending';
			updateReminder(r.id, { status: next, attempts: r.attempts + 1 });
		}
	}
	return { processed: claimed.length, sent };
}

function reminderTargetPath(r: Reminder): string {
	if (r.refId <= 0) return '/trips';
	if (r.refType === 'trip') {
		const trip = tripsRepo.getTripById(r.refId);
		return trip && canView(r.userId, trip) ? `/trips/${trip.id}` : '/trips';
	}
	if (r.refType === 'segment') {
		const seg = segmentsRepo.getSegmentById(r.refId);
		const trip = seg ? tripsRepo.getTripById(seg.tripId) : null;
		return trip && canView(r.userId, trip) ? `/trips/${trip.id}` : '/trips';
	}
	if (r.refType === 'mail_hold') {
		const hold = getMailHoldById(r.refId);
		const trip = hold ? tripsRepo.getTripById(hold.tripId) : null;
		return trip && canView(r.userId, trip) ? `/trips/${trip.id}` : '/trips';
	}
	if (r.refType === 'document') {
		return profileRepo.getTravelDocumentById(r.refId, r.userId) ? '/profile/documents' : '/trips';
	}
	return '/trips';
}

function messageFor(r: Reminder): { title: string; body: string; link: string } {
	if (r.kind === 'flight_checkin') {
		return {
			title: 'Check-in reminder',
			body: 'A flight you track is departing soon.',
			link: reminderTargetPath(r)
		};
	}
	if (r.kind === 'document_expiry') {
		return {
			title: 'Document expiring',
			body: 'A travel document is expiring soon.',
			link: '/profile/documents'
		};
	}
	if (r.kind === 'mail_hold') {
		return {
			title: 'Mail hold ending',
			body: 'A mail hold ends soon. Renew it if you will still be away.',
			link: reminderTargetPath(r)
		};
	}
	return {
		title: 'Reminder',
		body: 'A scheduled reminder is due.',
		link: reminderTargetPath(r)
	};
}
