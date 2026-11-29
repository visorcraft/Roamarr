import { inList } from '@visorcraft/mongreldb-kit';
import { kit } from './db';
import { segments } from './db/mongrelSchema';
import * as tripsRepo from './repositories/tripsRepo';
import type { Trip } from './repositories/tripsRepo';
import { effectiveTripStatus, todayForUser } from './tripLifecycle';

export { TRIP_STATUSES } from '../tripStatus';
import type { TripStatus } from '../tripStatus';

export { VISIBILITIES } from './db/mongrelSchema';

export { listGroupsForUser } from './repositories/tripsRepo';

type Segment = {
	id: number;
	type: string;
	title: string;
	startAt: string;
	endAt: string | null;
	status: string;
	location: string | null;
	cityName: string | null;
	countryCode: string | null;
	admin1Code?: string | null;
	venue: string | null;
	meetingPoint: string | null;
	meetingAt: string | null;
	startTz?: string | null;
	endTz?: string | null;
	daySortOrder?: number | null;
	confirmationNumber: string | null;
	detailsJson: string | null;
};

export function tripTags(trip: { tags: string }): string[] {
	try {
		const parsed = JSON.parse(trip.tags);
		if (Array.isArray(parsed)) return parsed.filter((t) => typeof t === 'string');
	} catch {
		// fall through
	}
	return [];
}

function tripHasTag(trip: ListedTrip, tag: string): boolean {
	const tags = 'isShared' in trip && trip.isShared ? trip.tags : tripTags(trip as Trip);
	return tags.some((t) => t.toLowerCase() === tag.toLowerCase());
}

export function canEdit(userId: number, trip: Trip) {
	if (trip.ownerId === userId) return true;
	const direct = tripsRepo.getDirectShareForTrip(trip.id, userId);
	if (direct?.permission === 'edit') return true;
	return tripsRepo.listGroupSharesForTrip(trip.id, userId).some((s) => s.permission === 'edit');
}

export function listEditableTripIds(userId: number): number[] {
	return tripsRepo.listEditableTripIdsForUser(userId);
}

export function canView(userId: number, trip: Trip) {
	if (trip.ownerId === userId) return true;
	const direct = tripsRepo.getDirectShareForTrip(trip.id, userId);
	if (direct) return true;
	return tripsRepo.listGroupSharesForTrip(trip.id, userId).length > 0;
}

export function canViewDetails(userId: number, trip: Trip) {
	if (trip.ownerId === userId) return true;
	const direct = tripsRepo.getDirectShareForTrip(trip.id, userId);
	if (direct?.showDetails) return true;
	return tripsRepo.listGroupSharesForTrip(trip.id, userId).some((s) => s.showDetails);
}

export function viewerProjection(trip: Trip, segs: Segment[], includeDetails = false) {
	return {
		id: trip.id,
		name: trip.name,
		destinationCountryCode: trip.destinationCountryCode,
		destinationAdmin1Code: trip.destinationAdmin1Code,
		destinationCityName: trip.destinationCityName,
		destinationCityLat: trip.destinationCityLat,
		destinationCityLng: trip.destinationCityLng,
		startDate: trip.startDate,
		endDate: trip.endDate,
		status: trip.status,
		posterAttachmentId: trip.posterAttachmentId,
		createdAt: trip.createdAt,
		archived: trip.archived,
		favorite: trip.favorite,
		tags: tripTags(trip),
		segments: segs.map((s) => ({
			id: s.id,
			type: s.type,
			title: s.title,
			startAt: s.startAt,
			endAt: s.endAt,
			status: s.status,
			location: s.location,
			cityName: s.cityName,
			countryCode: s.countryCode,
			admin1Code: s.admin1Code ?? null,
			venue: s.venue,
			meetingPoint: s.meetingPoint,
			meetingAt: s.meetingAt,
			startTz: s.startTz ?? 'UTC',
			endTz: s.endTz ?? null,
			daySortOrder: s.daySortOrder ?? null,
			...(includeDetails && {
				confirmationNumber: s.confirmationNumber,
				detailsJson: s.detailsJson
			})
		}))
	};
}

export const COMPANION_PRIVATE_FIELDS = [
	'notes', 'dietary', 'allergies', 'medicalNotes', 'needsCarSeat', 'needsStroller', 'needsCrib',
	'needsKidsMeal', 'childTicketDiscount', 'seatPreference', 'bedPreference', 'accessibilityNeeds',
	'roomNotes'
] as const;

/** Non-editors keep companion identity (id, name, category, ...) but never the private fields. */
export function companionViewerProjection<T extends object>(companion: T): T {
	const safe = { ...companion } as Record<string, unknown>;
	for (const field of COMPANION_PRIVATE_FIELDS) safe[field] = null;
	return safe as T;
}

type ListedTrip =
	| (Trip & { isShared: false })
	| (ReturnType<typeof viewerProjection> & { isShared: true });

type SortField = 'name' | 'startDate' | 'createdAt';
type SortOrder = 'asc' | 'desc';
type TripFilter = 'active' | 'archived' | 'favorites';

export function listViewableTrips(
	userId: number,
	options?: {
		startDateGte?: string;
		q?: string;
		tag?: string;
		sort?: SortField;
		order?: SortOrder;
		filter?: TripFilter;
		status?: TripStatus;
		/**
		 * Drop trips whose date-derived status is completed. The trips page uses
		 * this for the default Active list so past trips are not counted as planned.
		 * Search, favorites, archived, and an explicit status chip leave it off.
		 */
		excludeCompleted?: boolean;
		/** Freeze "today" (YYYY-MM-DD) for tests. Otherwise the viewer's profile timezone. */
		today?: string;
	}
): ListedTrip[] {
	const owned = tripsRepo
		.listTripsForUser(userId)
		.filter((t) => !options?.startDateGte || !t.startDate || t.startDate >= options.startDateGte);

	const shared = tripsRepo
		.listTripsSharedWithUser(userId)
		.filter((t) => !options?.startDateGte || !t.startDate || t.startDate >= options.startDateGte);

	const map = new Map<number, ListedTrip>();
	for (const t of owned) map.set(t.id, { ...t, isShared: false });
	for (const t of shared) {
		if (map.has(t.id)) continue;
		if (!canView(userId, t)) continue;
		map.set(t.id, { ...viewerProjection(t, []), isShared: true });
	}

	let result = Array.from(map.values());

	// Narrow the candidate set before touching segments. Tag, status, archive,
	// and favorite checks are in-memory; the segment scan is the expensive one.
	const tag = options?.tag?.trim();
	if (tag) {
		result = result.filter((t) => tripHasTag(t, tag));
	}

	// Derive the badge/API status from dates without touching the stored row.
	// "Active" in the filter below still means "not archived"; completion is separate.
	const today = options?.today ?? todayForUser(userId);
	result = result.map((t) => ({ ...t, status: effectiveTripStatus(t, today) }));

	const status = options?.status;
	if (status) {
		result = result.filter((t) => t.status === status);
	}

	const filter: TripFilter = options?.filter ?? 'active';
	if (filter === 'archived') {
		result = result.filter((t) => t.archived);
	} else if (filter === 'favorites') {
		result = result.filter((t) => t.favorite);
	} else {
		result = result.filter((t) => !t.archived);
	}

	if (options?.excludeCompleted) {
		result = result.filter((t) => t.status !== 'completed');
	}

	const q = options?.q?.trim();
	if (q) {
		const needle = q.toLowerCase();
		const nameMatchedIds = new Set<number>();
		for (const t of result) {
			const haystack = `${t.name ?? ''} ${t.destinationCityName ?? ''}`.toLowerCase();
			if (haystack.includes(needle)) nameMatchedIds.add(t.id);
		}
		const candidates = result.filter((t) => !nameMatchedIds.has(t.id));
		const candidateIds = candidates.map((t) => t.id);
		const ownedCandidateIds = new Set(candidates.filter((t) => !t.isShared).map((t) => t.id));
		const segmentTripIds = new Set<number>();
		if (candidateIds.length > 0) {
			const segmentQuery = kit
				.selectFrom(segments)
				.select([
					segments.trip_id,
					segments.title,
					segments.location,
					segments.venue,
					segments.city_name,
					segments.confirmation_number
				])
				.where(inList(segments.trip_id, candidateIds.map(BigInt)));
			// select() is typed as one projected row. executeSync returns the row array.
			const segmentRows = segmentQuery.executeSync() as unknown as {
				trip_id: bigint;
				title: string;
				location: string | null;
				venue: string | null;
				city_name: string | null;
				confirmation_number: string | null;
			}[];
			for (const s of segmentRows) {
				const tripId = Number(s.trip_id);
				const visible =
					`${s.title ?? ''} ${s.location ?? ''} ${s.venue ?? ''} ${s.city_name ?? ''}`.toLowerCase();
				const confirmationHit =
					ownedCandidateIds.has(tripId) && (s.confirmation_number ?? '').toLowerCase().includes(needle);
				if (visible.includes(needle) || confirmationHit) segmentTripIds.add(tripId);
			}
		}
		result = result.filter((t) => nameMatchedIds.has(t.id) || segmentTripIds.has(t.id));
	}

	const sort: SortField = options?.sort ?? 'startDate';
	const order: SortOrder = options?.order === 'desc' ? 'desc' : 'asc';
	const dir = order === 'desc' ? -1 : 1;
	result.sort((a, b) => {
		let va: string | null | undefined;
		let vb: string | null | undefined;
		if (sort === 'name') {
			va = a.name;
			vb = b.name;
		} else if (sort === 'createdAt') {
			va = a.createdAt;
			vb = b.createdAt;
		} else {
			va = a.startDate;
			vb = b.startDate;
		}
		if (va == null && vb == null) return 0;
		if (va == null) return 1;
		if (vb == null) return -1;
		return va.localeCompare(vb) * dir;
	});

	return result;
}
