import { eq as kitEq, and as kitAnd, and, inList, asc } from '@visorcraft/mongreldb-kit';
import { kit } from '$lib/server/db';
import { compareRows } from '$lib/server/sortUtils';
import {
	users as usersTable,
	trips,
	tripComments,
	groups,
	groupMembers,
	tripShares,
	tripMailHolds,
	reminders,
	tripDocuments,
	tripExpenses,
	tripExpenseAttachments,
	galleryImages
} from '$lib/server/db/mongrelSchema';
import type { Row, Insert, Update } from '@visorcraft/mongreldb-kit';
import { publishSharesChanged, publishTripChanged, clearTripRev } from '$lib/server/eventBus';
import { deleteAttachment } from '$lib/server/attachments/attachmentService';
import { toBigInt as kitId, idFromBigInt as num } from './kitHelpers';

export type KitTrip = Row<typeof trips>;
export type KitTripComment = Row<typeof tripComments>;
export type KitGroup = Row<typeof groups>;
export type KitGroupMember = Row<typeof groupMembers>;
export type KitTripShare = Row<typeof tripShares>;

export type SharePermission = 'read' | 'edit';
export type Visibility = 'private' | 'groups' | 'public';
export type TripStatus = 'planning' | 'booked' | 'active' | 'completed';

export interface Trip {
	id: number;
	ownerId: number;
	name: string;
	destination: string | null;
	destinationCountryCode: string | null;
	destinationAdmin1Code: string | null;
	destinationCityName: string | null;
	destinationCityLat: number | null;
	destinationCityLng: number | null;
	startDate: string | null;
	endDate: string | null;
	notes: string | null;
	tags: string;
	archived: boolean;
	favorite: boolean;
	defaultVisibility: Visibility;
	publicToken: string | null;
	publicTokenExpiresAt: string | null;
	publicShowDetails: boolean;
	calendarToken: string | null;
	calendarTokenExpiresAt: string | null;
	baseCurrency: string;
	status: TripStatus;
	posterAttachmentId: number | null;
	createdAt: string;
	updatedAt: string;
}

export interface TripShare {
	id: number;
	tripId: number;
	sharedWithUserId: number | null;
	sharedWithGroupId: number | null;
	permission: SharePermission;
	showDetails: boolean;
	createdAt: string;
}

export interface TripComment {
	id: number;
	tripId: number;
	userId: number;
	body: string;
	createdAt: string;
}

export interface Group {
	id: number;
	ownerId: number;
	name: string;
	createdAt: string;
}

export interface GroupMember {
	groupId: number;
	userId: number;
}

export function toTrip(row: KitTrip): Trip {
	return {
		id: num(row.id),
		ownerId: num(row.owner_id),
		name: row.name,
		destination: row.destination,
		destinationCountryCode: row.destination_country_code,
		destinationAdmin1Code: row.destination_admin1_code ?? null,
		destinationCityName: row.destination_city_name,
		destinationCityLat: row.destination_city_lat,
		destinationCityLng: row.destination_city_lng,
		startDate: row.start_date,
		endDate: row.end_date,
		notes: row.notes,
		tags: row.tags as string,
		archived: row.archived,
		favorite: row.favorite,
		defaultVisibility: row.default_visibility as Visibility,
		publicToken: row.public_token,
		publicTokenExpiresAt: row.public_token_expires_at,
		publicShowDetails: row.public_show_details,
		calendarToken: row.calendar_token,
		calendarTokenExpiresAt: row.calendar_token_expires_at,
		baseCurrency: row.base_currency,
		status: row.status as TripStatus,
		posterAttachmentId: row.poster_attachment_id == null ? null : num(row.poster_attachment_id),
		createdAt: row.created_at,
		updatedAt: row.updated_at
	};
}

export function toTripShare(row: KitTripShare): TripShare {
	return {
		id: num(row.id),
		tripId: num(row.trip_id),
		sharedWithUserId: row.shared_with_user_id == null || row.shared_with_user_id === 0n
			? null
			: num(row.shared_with_user_id),
		sharedWithGroupId: row.shared_with_group_id == null || row.shared_with_group_id === 0n
			? null
			: num(row.shared_with_group_id),
		permission: row.permission as SharePermission,
		showDetails: row.show_details,
		createdAt: row.created_at
	};
}

export function toTripComment(row: KitTripComment): TripComment {
	return {
		id: num(row.id),
		tripId: num(row.trip_id),
		userId: num(row.user_id),
		body: row.body,
		createdAt: row.created_at
	};
}

export function toGroup(row: KitGroup): Group {
	return {
		id: num(row.id),
		ownerId: num(row.owner_id),
		name: row.name,
		createdAt: row.created_at
	};
}

export function toGroupMember(row: KitGroupMember): GroupMember {
	return {
		groupId: num(row.group_id),
		userId: num(row.user_id)
	};
}

export function getTripById(id: number): Trip | null {
	// Prefer primary-key lookup, but fall back to a full scan when the PK index
	// is desynced (observed on live MongrelDB: fullscan finds the row while
	// kitEq(trips.id, id) returns empty — same class of bug as segments_trip_idx).
	const rows = kit.selectFrom(trips).where(kitEq(trips.id, kitId(id))).executeSync();
	if (rows[0]) return toTrip(rows[0]);
	const fallback = kit
		.selectFrom(trips)
		.executeSync()
		.find((row) => Number(row.id) === id);
	return fallback ? toTrip(fallback) : null;
}

export function listTripsForUser(userId: number): Trip[] {
	// Full scan + filter (not RangeInt on trips_owner_idx).
	// Secondary-index queries have been observed to miss owned trips that still
	// exist by primary key / fullscan — dashboard and Trips page go empty for
	// those rows even though getTripById can still load them after a PK hit.
	// Trip counts per user are small; prefer complete results over an index shortcut.
	const rows = kit
		.selectFrom(trips)
		.orderBy(asc(trips.start_date))
		.executeSync()
		.filter((row) => Number(row.owner_id) === userId);
	return rows.map(toTrip);
}

export interface CreateTripInput {
	name: string;
	destination?: string | null;
	destinationCountryCode?: string | null;
	destinationAdmin1Code?: string | null;
	destinationCityName?: string | null;
	destinationCityLat?: number | null;
	destinationCityLng?: number | null;
	startDate?: string | null;
	endDate?: string | null;
	notes?: string | null;
	tags?: string | null;
	archived?: boolean;
	favorite?: boolean;
	defaultVisibility?: Visibility;
	publicToken?: string | null;
	publicTokenExpiresAt?: string | null;
	publicShowDetails?: boolean;
	calendarToken?: string | null;
	calendarTokenExpiresAt?: string | null;
	baseCurrency?: string;
	status?: TripStatus;
	posterAttachmentId?: number | null;
}

export type UpdateTripInput = Partial<Omit<CreateTripInput, 'name'>> & { name?: string; updatedAt?: string };

export function createTrip(ownerId: number, input: CreateTripInput): Trip {
	const row = kit
		.insertInto(trips)
		.values({
			owner_id: kitId(ownerId),
			name: input.name,
			destination: input.destination ?? null,
			destination_country_code: input.destinationCountryCode ?? null,
			destination_admin1_code: input.destinationAdmin1Code ?? null,
			destination_city_name: input.destinationCityName ?? null,
			destination_city_lat: input.destinationCityLat ?? null,
			destination_city_lng: input.destinationCityLng ?? null,
			start_date: input.startDate ?? null,
			end_date: input.endDate ?? null,
			notes: input.notes ?? null,
			tags: input.tags ?? '[]',
			archived: input.archived ?? false,
			favorite: input.favorite ?? false,
			default_visibility: input.defaultVisibility ?? 'private',
			public_token: input.publicToken ?? null,
			public_token_expires_at: input.publicTokenExpiresAt ?? null,
			public_show_details: input.publicShowDetails ?? false,
			calendar_token: input.calendarToken ?? null,
			calendar_token_expires_at: input.calendarTokenExpiresAt ?? null,
			base_currency: input.baseCurrency ?? kit.selectFrom(usersTable).where(kitEq(usersTable.id, kitId(ownerId))).executeSync()[0]?.default_currency ?? 'USD',
			status: input.status ?? 'booked',
			poster_attachment_id: input.posterAttachmentId != null ? kitId(input.posterAttachmentId) : null
		} as Insert<typeof trips>)
		.executeSync();
	const trip = toTrip(row);
	// Refresh the owner's cached viewable set before the trip event, so an
	// open stream delivers this create and later edits without reconnecting.
	// Only the owner is notified: other users must not learn a private trip exists.
	publishSharesChanged([ownerId]);
	publishTripChanged(trip.id);
	void import('$lib/server/embeddings/search')
		.then((m) => m.scheduleIndexTrip(trip.id))
		.catch(() => {});
	return trip;
}

export function updateTrip(id: number, patch: UpdateTripInput): Trip | null {
	const set: Update<typeof trips> = {};
	if (patch.name !== undefined) set.name = patch.name;
	if (patch.destination !== undefined) set.destination = patch.destination;
	if (patch.destinationCountryCode !== undefined) set.destination_country_code = patch.destinationCountryCode;
	if (patch.destinationAdmin1Code !== undefined) set.destination_admin1_code = patch.destinationAdmin1Code;
	if (patch.destinationCityName !== undefined) set.destination_city_name = patch.destinationCityName;
	if (patch.destinationCityLat !== undefined) set.destination_city_lat = patch.destinationCityLat;
	if (patch.destinationCityLng !== undefined) set.destination_city_lng = patch.destinationCityLng;
	if (patch.startDate !== undefined) set.start_date = patch.startDate;
	if (patch.endDate !== undefined) set.end_date = patch.endDate;
	if (patch.notes !== undefined) set.notes = patch.notes;
	if (patch.tags !== undefined) set.tags = patch.tags;
	if (patch.archived !== undefined) set.archived = patch.archived;
	if (patch.favorite !== undefined) set.favorite = patch.favorite;
	if (patch.defaultVisibility !== undefined) set.default_visibility = patch.defaultVisibility;
	if (patch.publicToken !== undefined) set.public_token = patch.publicToken;
	if (patch.publicTokenExpiresAt !== undefined) set.public_token_expires_at = patch.publicTokenExpiresAt;
	if (patch.publicShowDetails !== undefined) set.public_show_details = patch.publicShowDetails;
	if (patch.calendarToken !== undefined) set.calendar_token = patch.calendarToken;
	if (patch.calendarTokenExpiresAt !== undefined) set.calendar_token_expires_at = patch.calendarTokenExpiresAt;
	if (patch.baseCurrency !== undefined) set.base_currency = patch.baseCurrency;
	if (patch.status !== undefined) set.status = patch.status;
	if (patch.posterAttachmentId !== undefined) set.poster_attachment_id = patch.posterAttachmentId != null ? kitId(patch.posterAttachmentId) : null;
	if (patch.updatedAt !== undefined) set.updated_at = patch.updatedAt;

	const updated = kit.updateTable(trips).set(set).where(kitEq(trips.id, kitId(id))).executeSync();
	const row = updated[0];
	if (!row) return null;
	const trip = toTrip(row);
	void import('$lib/server/embeddings/search')
		.then((m) => m.scheduleIndexTrip(trip.id))
		.catch(() => {});
	publishTripChanged(trip.id);
	return trip;
}

/** Attachment ids referenced by a trip, collected before cascading deletion. */
export function collectTripAttachmentIds(tripId: number): number[] {
	const tripKey = kitId(tripId);
	const ids = new Set<number>();

	for (const row of kit.selectFrom(tripDocuments).where(kitEq(tripDocuments.trip_id, tripKey)).executeSync()) {
		if (row.attachment_id != null) ids.add(num(row.attachment_id));
	}

	for (const expense of kit.selectFrom(tripExpenses).where(kitEq(tripExpenses.trip_id, tripKey)).executeSync()) {
		for (const link of kit
			.selectFrom(tripExpenseAttachments)
			.where(kitEq(tripExpenseAttachments.expense_id, expense.id))
			.executeSync()) {
			if (link.attachment_id != null) ids.add(num(link.attachment_id));
		}
	}

	for (const row of kit
		.selectFrom(galleryImages)
		.where(kitAnd(kitEq(galleryImages.owner_type, 'trip'), kitEq(galleryImages.owner_id, tripKey)))
		.executeSync()) {
		if (row.attachment_id != null) ids.add(num(row.attachment_id));
	}

	const tripRow = kit.selectFrom(trips).where(kitEq(trips.id, tripKey)).executeSync()[0];
	const posterId = tripRow?.poster_attachment_id;
	if (posterId != null) {
		const shared = kit
			.selectFrom(trips)
			.where(kitEq(trips.poster_attachment_id, posterId))
			.executeSync()
			.some((row) => Number(row.id) !== tripId);
		if (!shared) ids.add(num(posterId));
	}

	return [...ids];
}

export function deleteTrip(id: number, opts?: { skipAttachmentCleanup?: boolean }): number {
	const tripKey = kitId(id);
	let attachmentIds: number[] = [];
	if (!opts?.skipAttachmentCleanup) {
		attachmentIds = collectTripAttachmentIds(id);
		kit.deleteFrom(galleryImages)
			.where(kitAnd(kitEq(galleryImages.owner_type, 'trip'), kitEq(galleryImages.owner_id, tripKey)))
			.executeSync();
	}
	const holds = kit.selectFrom(tripMailHolds).where(kitEq(tripMailHolds.trip_id, tripKey)).executeSync();
	for (const hold of holds) {
		kit.deleteFrom(reminders)
			.where(kitAnd(kitEq(reminders.ref_type, 'mail_hold'), kitEq(reminders.ref_id, hold.id)))
			.executeSync();
	}
	const deleted = kit.deleteFrom(trips).where(kitEq(trips.id, tripKey)).executeSync();
	if (Number(deleted) > 0) {
		if (!opts?.skipAttachmentCleanup && attachmentIds.length > 0) {
			for (const attachmentId of attachmentIds) {
				void deleteAttachment(attachmentId).catch((e) => {
					console.warn('Failed to delete trip attachment', { tripId: id, attachmentId, error: e });
				});
			}
		}
		publishTripChanged(id);
		clearTripRev(id);
		void import('$lib/server/embeddings/index')
			.then((m) => {
				m.removeTripSearchDocuments(id);
			})
			.catch(() => {});
	}
	return Number(deleted);
}

export function listEditableTripIdsForUser(userId: number): number[] {
	return listTripIdsForUser(userId, { editOnly: true });
}

export function listViewableTripIdsForUser(userId: number): number[] {
	return listTripIdsForUser(userId, { editOnly: false });
}

function listTripIdsForUser(userId: number, options: { editOnly: boolean }): number[] {
	const owned = listTripsForUser(userId).map((t) => t.id);

	const directWhere = options.editOnly
		? kitAnd(kitEq(tripShares.shared_with_user_id, kitId(userId)), kitEq(tripShares.permission, 'edit'))
		: kitEq(tripShares.shared_with_user_id, kitId(userId));
	const directIds = kit
		.selectFrom(tripShares)
		.where(directWhere)
		.executeSync()
		.map((s) => num(s.trip_id));

	const groupIds = kit
		.selectFrom(groupMembers)
		.where(kitEq(groupMembers.user_id, kitId(userId)))
		.executeSync()
		.map((m) => num(m.group_id));

	let groupIdsResult: number[] = [];
	if (groupIds.length) {
		const groupWhere = options.editOnly
			? kitAnd(
					inList(tripShares.shared_with_group_id, groupIds.map(kitId)),
					kitEq(tripShares.permission, 'edit')
				)
			: inList(tripShares.shared_with_group_id, groupIds.map(kitId));
		groupIdsResult = kit
			.selectFrom(tripShares)
			.where(groupWhere)
			.executeSync()
			.map((s) => num(s.trip_id));
	}

	return Array.from(new Set([...owned, ...directIds, ...groupIdsResult]));
}

export function listTripsSharedWithUser(userId: number): Trip[] {
	const directShares = kit
		.selectFrom(tripShares)
		.where(kitEq(tripShares.shared_with_user_id, kitId(userId)))
		.executeSync();
	const directTripIds = directShares.map((s) => num(s.trip_id));

	const memberships = kit
		.selectFrom(groupMembers)
		.where(kitEq(groupMembers.user_id, kitId(userId)))
		.executeSync();
	const groupIds = memberships.map((m) => m.group_id);

	let groupTripIds: number[] = [];
	if (groupIds.length) {
		const groupShares = kit
			.selectFrom(tripShares)
			.where(inList(tripShares.shared_with_group_id, groupIds))
			.executeSync();
		groupTripIds = groupShares.map((s) => num(s.trip_id));
	}

	const ids = Array.from(new Set([...directTripIds, ...groupTripIds]));
	if (ids.length === 0) return [];
	const rows = kit
		.selectFrom(trips)
		.where(inList(trips.id, ids.map(kitId)))
		.executeSync();
	return rows.map(toTrip);
}

export function getTripByPublicToken(token: string): Trip | null {
	const rows = kit.selectFrom(trips).where(kitEq(trips.public_token, token)).executeSync();
	const row = rows[0];
	if (!row) return null;
	return toTrip(row);
}

export function getTripByCalendarToken(token: string): Trip | null {
	const rows = kit.selectFrom(trips).where(kitEq(trips.calendar_token, token)).executeSync();
	const row = rows[0];
	if (!row) return null;
	return toTrip(row);
}

// Comments

export interface TripCommentWithAuthor extends TripComment {
	displayName: string;
}

export function listCommentsForTrip(tripId: number): TripCommentWithAuthor[] {
	const rows = kit
		.selectFrom(tripComments)
		.where(kitEq(tripComments.trip_id, kitId(tripId)))
		.orderBy(asc(tripComments.created_at))
		
		.executeSync();
	if (rows.length === 0) return [];

	const userIds = Array.from(new Set(rows.map((r) => r.user_id)));
	const users = userIds.length
		? kit.selectFrom(usersTable).where(inList(usersTable.id, userIds)).executeSync()
		: [];
	const userMap = new Map(users.map((u) => [u.id, u.display_name]));

	return rows.map((r) => ({
		...toTripComment(r),
		displayName: userMap.get(r.user_id) ?? ''
	}));
}

export function createComment(userId: number, tripId: number, body: string): TripComment {
	const text = body.trim();
	const row = kit
		.insertInto(tripComments)
		.values({
			trip_id: kitId(tripId),
			user_id: kitId(userId),
			body: text
		} as Insert<typeof tripComments>)
		.executeSync();
	publishTripChanged(tripId);
	return toTripComment(row);
}

export function getCommentById(commentId: number): TripComment | null {
	const row = kit.selectFrom(tripComments).where(kitEq(tripComments.id, kitId(commentId))).executeSync()[0];
	return row ? toTripComment(row) : null;
}

export function updateComment(userId: number, tripId: number, commentId: number, body: string): TripComment | null {
	const updated = kit
		.updateTable(tripComments)
		.set({ body } as Update<typeof tripComments>)
		.where(and(
			kitEq(tripComments.id, kitId(commentId)),
			kitEq(tripComments.trip_id, kitId(tripId)),
			kitEq(tripComments.user_id, kitId(userId))
		))
		.executeSync()[0];
	if (!updated) return null;
	publishTripChanged(num(updated.trip_id));
	return toTripComment(updated);
}

export function deleteComment(userId: number, tripId: number, commentId: number, opts?: { allowAnyAuthor?: boolean }): number {
	const tripComment = and(kitEq(tripComments.id, kitId(commentId)), kitEq(tripComments.trip_id, kitId(tripId)));
	const predicate = opts?.allowAnyAuthor ? tripComment : and(tripComment, kitEq(tripComments.user_id, kitId(userId)));
	const existing = kit.selectFrom(tripComments).where(predicate).executeSync()[0];
	const deleted = kit.deleteFrom(tripComments).where(predicate).executeSync();
	if (Number(deleted) > 0 && existing) publishTripChanged(num(existing.trip_id));
	return Number(deleted);
}

// Shares

export interface CreateTripShareInput {
	tripId: number;
	sharedWithUserId?: number | null;
	sharedWithGroupId?: number | null;
	permission?: SharePermission;
	showDetails?: boolean;
}

export type UpdateTripShareInput = Partial<
	Omit<CreateTripShareInput, 'tripId' | 'sharedWithUserId' | 'sharedWithGroupId'>
>;

export function listSharesForTrip(tripId: number): TripShare[] {
	const rows = kit
		.selectFrom(tripShares)
		.where(kitEq(tripShares.trip_id, kitId(tripId)))
		.executeSync();
	return rows.map(toTripShare);
}

export function getShareById(id: number): TripShare | null {
	const rows = kit.selectFrom(tripShares).where(kitEq(tripShares.id, kitId(id))).executeSync();
	return rows[0] ? toTripShare(rows[0]) : null;
}

export function getDirectShareForTrip(tripId: number, userId: number): TripShare | null {
	const rows = kit
		.selectFrom(tripShares)
		.where(
			kitAnd(
				kitEq(tripShares.trip_id, kitId(tripId)),
				kitEq(tripShares.shared_with_user_id, kitId(userId))
			)
		)
		.executeSync();
	return rows[0] ? toTripShare(rows[0]) : null;
}

export function listGroupSharesForTrip(tripId: number, userId: number): TripShare[] {
	const memberships = kit
		.selectFrom(groupMembers)
		.where(kitEq(groupMembers.user_id, kitId(userId)))
		.executeSync();
	const groupIds = memberships.map((m) => num(m.group_id));
	if (groupIds.length === 0) return [];
	const rows = kit
		.selectFrom(tripShares)
		.where(
			kitAnd(
				kitEq(tripShares.trip_id, kitId(tripId)),
				inList(tripShares.shared_with_group_id, groupIds.map(kitId))
			)
		)
		.executeSync();
	return rows.map(toTripShare);
}

export function getGroupShareForTrip(tripId: number, userId: number): TripShare | null {
	return listGroupSharesForTrip(tripId, userId)[0] ?? null;
}

export function getGroupShareByGroupForTrip(tripId: number, groupId: number): TripShare | null {
	const rows = kit
		.selectFrom(tripShares)
		.where(
			kitAnd(
				kitEq(tripShares.trip_id, kitId(tripId)),
				kitEq(tripShares.shared_with_group_id, kitId(groupId))
			)
		)
		.executeSync();
	return rows[0] ? toTripShare(rows[0]) : null;
}

export function createShare(input: CreateTripShareInput): TripShare {
	const sharedWithUserId = input.sharedWithUserId ?? null;
	const sharedWithGroupId = input.sharedWithGroupId ?? null;

	if (sharedWithUserId != null) {
		const existing = kit
			.selectFrom(tripShares)
			.where(
				kitAnd(
					kitEq(tripShares.trip_id, kitId(input.tripId)),
					kitEq(tripShares.shared_with_user_id, kitId(sharedWithUserId))
				)
			)
			.executeSync()[0];
		if (existing) return toTripShare(existing);
	}
	if (sharedWithGroupId != null) {
		const existing = kit
			.selectFrom(tripShares)
			.where(
				kitAnd(
					kitEq(tripShares.trip_id, kitId(input.tripId)),
					kitEq(tripShares.shared_with_group_id, kitId(sharedWithGroupId))
				)
			)
			.executeSync()[0];
		if (existing) return toTripShare(existing);
	}

	const row = kit
		.insertInto(tripShares)
		.values({
			trip_id: kitId(input.tripId),
			shared_with_user_id: sharedWithUserId != null ? kitId(sharedWithUserId) : null,
			shared_with_group_id: sharedWithGroupId != null ? kitId(sharedWithGroupId) : null,
			permission: input.permission ?? 'read',
			show_details: input.showDetails ?? false
		} as Insert<typeof tripShares>)
		.executeSync();
	const share = toTripShare(row);
	notifyShareGraphChange(share);
	return share;
}

export function updateShare(id: number, patch: UpdateTripShareInput): TripShare | null {
	const set: Update<typeof tripShares> = {};
	if (patch.permission !== undefined) set.permission = patch.permission;
	if (patch.showDetails !== undefined) set.show_details = patch.showDetails;

	if (Object.keys(set).length === 0) {
		return getShareById(id);
	}

	const rows = kit
		.updateTable(tripShares)
		.set(set)
		.where(kitEq(tripShares.id, kitId(id)))
		.executeSync();
	const row = rows[0];
	if (!row) return null;
	const share = toTripShare(row);
	notifyShareGraphChange(share);
	return share;
}

export function deleteShare(id: number): number {
	const existing = getShareById(id);
	const deleted = Number(kit.deleteFrom(tripShares).where(kitEq(tripShares.id, kitId(id))).executeSync());
	if (deleted > 0 && existing) notifyShareGraphChange(existing);
	return deleted;
}

/**
 * Live-sync: tell affected users their trip-share graph changed so open
 * `/api/events` streams recompute their viewable-trip set. Group shares fan
 * out to the group's current members.
 */
function notifyShareGraphChange(share: TripShare) {
	if (share.sharedWithUserId != null) {
		publishSharesChanged([share.sharedWithUserId]);
	} else if (share.sharedWithGroupId != null) {
		publishSharesChanged(
			kit
				.selectFrom(groupMembers)
				.where(kitEq(groupMembers.group_id, kitId(share.sharedWithGroupId)))
				.executeSync()
				.map((m) => num(m.user_id))
		);
	}
}

// Groups

export interface CreateGroupInput {
	ownerId: number;
	name: string;
}

export type UpdateGroupInput = Partial<Pick<Group, 'name'>>;

export function countTrips(): number {
	return Number(kit.selectFrom(trips).selectCount().executeSync());
}

export function countGroups(): number {
	return Number(kit.selectFrom(groups).selectCount().executeSync());
}

export function listGroupsForUser(userId: number): Group[] {
	const owned = kit.selectFrom(groups).where(kitEq(groups.owner_id, kitId(userId))).executeSync();
	const ownedIds = new Set(owned.map((g) => g.id));

	const memberships = kit
		.selectFrom(groupMembers)
		.where(kitEq(groupMembers.user_id, kitId(userId)))
		.executeSync();
	const memberIds = memberships.map((m) => m.group_id).filter((id) => !ownedIds.has(id));

	let memberGroups: KitGroup[] = [];
	if (memberIds.length) {
		memberGroups = kit.selectFrom(groups).where(inList(groups.id, memberIds)).executeSync();
	}

	return [...owned, ...memberGroups].map(toGroup);
}

export function listOwnedGroups(userId: number): Group[] {
	return kit.selectFrom(groups).where(kitEq(groups.owner_id, kitId(userId))).executeSync().map(toGroup);
}

export interface ListGroupsOptions {
	search?: string;
	sortBy?: 'name' | 'createdAt';
	sortDir?: 'asc' | 'desc';
	limit?: number;
	offset?: number;
	ownedOnly?: boolean;
}

export function listGroupsForUserPaginated(
	userId: number,
	opts: ListGroupsOptions = {}
): Group[] {
	let rows = opts.ownedOnly ? listOwnedGroups(userId) : listGroupsForUser(userId);
	const q = opts.search?.trim().toLowerCase();
	if (q) {
		rows = rows.filter((g) => g.name.toLowerCase().includes(q));
	}
	const sortBy = opts.sortBy ?? 'name';
	const sortDir = opts.sortDir ?? 'asc';
	rows = rows.slice().sort((a, b) => compareRows(a, b, sortBy, sortDir));
	const offset = opts.offset ?? 0;
	const limit = opts.limit ?? rows.length;
	return rows.slice(offset, offset + limit);
}

export function countGroupsForUser(userId: number, search?: string, ownedOnly?: boolean): number {
	if (ownedOnly) {
		if (!search?.trim()) {
			const owned = kit
				.selectFrom(groups)
				.where(kitEq(groups.owner_id, kitId(userId)))
				.selectCount()
				.executeSync();
			return Number(owned);
		}
		const q = search.trim().toLowerCase();
		return listOwnedGroups(userId).filter((g) => g.name.toLowerCase().includes(q)).length;
	}
	if (!search?.trim()) {
		const owned = kit
			.selectFrom(groups)
			.where(kitEq(groups.owner_id, kitId(userId)))
			.executeSync();
		const ownedIds = new Set(owned.map((g) => g.id));

		const memberships = kit
			.selectFrom(groupMembers)
			.where(kitEq(groupMembers.user_id, kitId(userId)))
			.executeSync();
		const memberIds = memberships.map((m) => m.group_id).filter((id) => !ownedIds.has(id));

		const memberCount =
			memberIds.length === 0
				? 0n
				: kit
						.selectFrom(groups)
						.where(inList(groups.id, memberIds))
						.selectCount()
						.executeSync();
		return ownedIds.size + Number(memberCount);
	}
	const q = search.trim().toLowerCase();
	return listGroupsForUser(userId).filter((g) => g.name.toLowerCase().includes(q)).length;
}

export function createGroup(input: CreateGroupInput): Group {
	const row = kit
		.insertInto(groups)
		.values({
			owner_id: kitId(input.ownerId),
			name: input.name.trim()
		} as Insert<typeof groups>)
		.executeSync();
	return toGroup(row);
}

export function getGroupById(id: number): Group | null {
	const rows = kit.selectFrom(groups).where(kitEq(groups.id, kitId(id))).executeSync();
	return rows[0] ? toGroup(rows[0]) : null;
}

export function updateGroup(id: number, patch: UpdateGroupInput): Group | null {
	const set: Update<typeof groups> = {};
	if (patch.name !== undefined) set.name = patch.name.trim();
	const updated = kit.updateTable(groups).set(set).where(kitEq(groups.id, kitId(id))).executeSync();
	const row = updated[0];
	if (!row) return null;
	return toGroup(row);
}

export function deleteGroup(id: number): number {
	const memberIds = kit
		.selectFrom(groupMembers)
		.where(kitEq(groupMembers.group_id, kitId(id)))
		.executeSync()
		.map((m) => num(m.user_id));
	const deleted = Number(kit.deleteFrom(groups).where(kitEq(groups.id, kitId(id))).executeSync());
	// Cascaded membership/share removal must be invalidated so open streams recompute.
	if (deleted > 0) publishSharesChanged(memberIds);
	return deleted;
}

// Group members

export interface GroupMemberWithEmail extends GroupMember {
	id: number;
	email: string;
	displayName: string;
}

export function listMembersForGroup(groupId: number): GroupMemberWithEmail[] {
	const rows = kit
		.selectFrom(groupMembers)
		.where(kitEq(groupMembers.group_id, kitId(groupId)))
		.executeSync();
	if (rows.length === 0) return [];

	const userIds = Array.from(new Set(rows.map((r) => r.user_id)));
	const users = userIds.length
		? kit.selectFrom(usersTable).where(inList(usersTable.id, userIds)).executeSync()
		: [];
	const userMap = new Map(
		users.map((u) => [u.id, { email: u.email, displayName: u.display_name }])
	);

	return rows.map((r) => ({
		...toGroupMember(r),
		id: num(r.user_id),
		email: userMap.get(r.user_id)?.email ?? '',
		displayName: userMap.get(r.user_id)?.displayName ?? ''
	}));
}

export function countMembersForGroupIds(groupIds: number[]): Map<number, number> {
	const counts = new Map<number, number>();
	if (groupIds.length === 0) return counts;
	const rows = kit
		.selectFrom(groupMembers)
		.where(inList(groupMembers.group_id, groupIds.map(kitId)))
		.executeSync();
	for (const row of rows) {
		const groupId = num(row.group_id);
		counts.set(groupId, (counts.get(groupId) ?? 0) + 1);
	}
	return counts;
}

export function addGroupMember(groupId: number, userId: number): { member: GroupMember; created: boolean } {
	const existing = kit
		.selectFrom(groupMembers)
		.where(
			kitAnd(
				kitEq(groupMembers.group_id, kitId(groupId)),
				kitEq(groupMembers.user_id, kitId(userId))
			)
		)
		.executeSync()[0];
	if (existing) return { member: toGroupMember(existing), created: false };

	const row = kit
		.insertInto(groupMembers)
		.values({
			group_id: kitId(groupId),
			user_id: kitId(userId)
		} as Insert<typeof groupMembers>)
		.executeSync();
	// Group membership can grant trip access via group shares.
	publishSharesChanged([userId]);
	return { member: toGroupMember(row), created: true };
}

export function removeGroupMember(groupId: number, userId: number): number {
	const deleted = Number(
		kit
			.deleteFrom(groupMembers)
			.where(
				kitAnd(
					kitEq(groupMembers.group_id, kitId(groupId)),
					kitEq(groupMembers.user_id, kitId(userId))
				)
			)
			.executeSync()
	);
	if (deleted > 0) publishSharesChanged([userId]);
	return deleted;
}
