import {
	eq,
	and,
	or,
	isNull,
	inList,
	asc,
	type Row,
	type Insert,
	type Update
} from '@visorcraft/mongreldb-kit';
import { kit } from '$lib/server/db';
import { fareProviders, fareWatches } from '$lib/server/db/mongrelSchema';
import { encrypt, decrypt } from '$lib/server/crypto';
import { compareRows } from '$lib/server/sortUtils';

// ============================================================================
// Fare providers
// ============================================================================

export interface FareProviderAccount {
	id: number;
	userId: number;
	providerKey: string;
	label: string;
	apiKey: string | null;
	enabled: boolean;
}

export interface CreateFareProviderInput {
	userId: number;
	providerKey: string;
	label: string;
	apiKey: string | null;
	enabled: boolean;
}

export type UpdateFareProviderInput = Partial<
	Omit<CreateFareProviderInput, 'userId' | 'providerKey'>
>;

function toFareProviderAccount(row: Row<typeof fareProviders>): FareProviderAccount {
	return {
		id: Number(row.id),
		userId: Number(row.user_id),
		providerKey: row.provider_key,
		label: row.label,
		apiKey: row.api_key ? decrypt(row.api_key) : null,
		enabled: row.enabled
	};
}

function toKitFareProviderInput(input: CreateFareProviderInput): Record<string, unknown> {
	return {
		user_id: BigInt(input.userId),
		provider_key: input.providerKey,
		label: input.label.trim(),
		api_key: input.apiKey ? encrypt(input.apiKey) : null,
		enabled: input.enabled
	};
}

export function listFareProvidersForUser(userId: number): FareProviderAccount[] {
	const rows = kit
		.selectFrom(fareProviders)
		.where(eq(fareProviders.user_id, BigInt(userId)))
		.orderBy(asc(fareProviders.id))
		
		.executeSync();
	return rows.map(toFareProviderAccount);
}

export interface ListFareProvidersOptions {
	search?: string;
	sortBy?: 'providerKey' | 'label' | 'enabled';
	sortDir?: 'asc' | 'desc';
	limit?: number;
	offset?: number;
}

export function listFareProvidersForUserPaginated(
	userId: number,
	opts: ListFareProvidersOptions = {}
): FareProviderAccount[] {
	let rows = listFareProvidersForUser(userId);
	const q = opts.search?.trim().toLowerCase();
	if (q) {
		rows = rows.filter(
			(p) =>
				p.providerKey.toLowerCase().includes(q) ||
				p.label.toLowerCase().includes(q)
		);
	}
	const sortBy = opts.sortBy ?? 'label';
	const sortDir = opts.sortDir ?? 'asc';
	rows = rows.slice().sort((a, b) => compareRows(a, b, sortBy, sortDir));
	const offset = opts.offset ?? 0;
	const limit = opts.limit ?? rows.length;
	return rows.slice(offset, offset + limit);
}

export function countFareProvidersForUser(userId: number, search?: string): number {
	if (!search?.trim()) {
		return Number(
			kit
				.selectFrom(fareProviders)
				.where(eq(fareProviders.user_id, BigInt(userId)))
				.selectCount()
				.executeSync()
		);
	}
	const q = search.trim().toLowerCase();
	return listFareProvidersForUser(userId).filter(
		(p) =>
			p.providerKey.toLowerCase().includes(q) ||
			p.label.toLowerCase().includes(q)
	).length;
}

export function getFareProviderById(id: number): FareProviderAccount | null {
	const rows = kit
		.selectFrom(fareProviders)
		.where(eq(fareProviders.id, BigInt(id)))
		.executeSync();
	return rows[0] ? toFareProviderAccount(rows[0]) : null;
}

export function getFareProviderByIdAndUser(id: number, userId: number): FareProviderAccount | null {
	const rows = kit
		.selectFrom(fareProviders)
		.where(and(eq(fareProviders.id, BigInt(id)), eq(fareProviders.user_id, BigInt(userId))))
		.executeSync();
	return rows[0] ? toFareProviderAccount(rows[0]) : null;
}

export function createFareProvider(input: CreateFareProviderInput): FareProviderAccount {
	const row = kit
		.insertInto(fareProviders)
		.values(toKitFareProviderInput(input) as unknown as Insert<typeof fareProviders>)
		.executeSync();
	return toFareProviderAccount(row);
}

export function updateFareProvider(id: number, patch: UpdateFareProviderInput): FareProviderAccount | null {
	const set: Update<typeof fareProviders> = {};
	if (patch.label !== undefined) set.label = patch.label.trim();
	if (patch.enabled !== undefined) set.enabled = patch.enabled;
	if (patch.apiKey !== undefined && patch.apiKey !== null && patch.apiKey !== '') {
		set.api_key = encrypt(patch.apiKey);
	}

	const updated = kit.updateTable(fareProviders).set(set).where(eq(fareProviders.id, BigInt(id))).executeSync();
	const row = updated[0];
	if (!row) return getFareProviderById(id);
	return toFareProviderAccount(row);
}

export function deleteFareProvider(id: number): boolean {
	const existing = getFareProviderById(id);
	if (!existing) return false;
	kit.deleteFrom(fareProviders).where(eq(fareProviders.id, BigInt(id))).executeSync();
	return true;
}

// ============================================================================
// Fare watches
// ============================================================================

export type FareWatchStatus = 'active' | 'paused';

export interface FareWatch {
	id: number;
	tripId: number;
	segmentId: number | null;
	providerId: number;
	status: FareWatchStatus;
	lastCheckedAt: string | null;
	lastResultJson: string | null;
	createdAt: string;
}

export interface CreateFareWatchInput {
	tripId: number;
	segmentId?: number | null;
	providerId: number;
	status?: FareWatchStatus;
}

export type UpdateFareWatchInput = Partial<
	Omit<CreateFareWatchInput, 'tripId' | 'providerId'>
> & {
	lastCheckedAt?: string | null;
	lastResultJson?: string | null;
};

function nullableTimestamp(value: string | null | undefined): string | null {
	return value == null || value === '' ? null : value;
}

function nullableJson(value: unknown): string | null {
	return value == null || value === '' ? null : String(value);
}

function toFareWatch(row: Row<typeof fareWatches>): FareWatch {
	return {
		id: Number(row.id),
		tripId: Number(row.trip_id),
		segmentId: row.segment_id == null || row.segment_id === 0n ? null : Number(row.segment_id),
		providerId: Number(row.provider_id),
		status: row.status as FareWatchStatus,
		lastCheckedAt: nullableTimestamp(row.last_checked_at),
		lastResultJson: nullableJson(row.last_result_json),
		createdAt: row.created_at
	};
}

function toKitFareWatchInput(input: CreateFareWatchInput): Record<string, unknown> {
	return {
		trip_id: BigInt(input.tripId),
		segment_id: input.segmentId == null ? null : BigInt(input.segmentId),
		provider_id: BigInt(input.providerId),
		status: input.status ?? 'active',
		last_checked_at: null,
		last_result_json: null
	};
}

export function getFareWatchById(id: number): FareWatch | null {
	const rows = kit
		.selectFrom(fareWatches)
		.where(eq(fareWatches.id, BigInt(id)))
		.executeSync();
	return rows[0] ? toFareWatch(rows[0]) : null;
}

function nullIntPredicate(column: typeof fareWatches.segment_id) {
	// MongrelDB Kit stores nullable int nulls as 0n, so match both representations.
	return or(isNull(column), eq(column, 0n));
}

export function getFareWatchByTripAndProvider(
	tripId: number,
	providerId: number,
	segmentId?: number | null
): FareWatch | null {
	const segmentPredicate =
		segmentId == null
			? nullIntPredicate(fareWatches.segment_id)
			: eq(fareWatches.segment_id, BigInt(segmentId));
	const rows = kit
		.selectFrom(fareWatches)
		.where(
			and(
				eq(fareWatches.trip_id, BigInt(tripId)),
				eq(fareWatches.provider_id, BigInt(providerId)),
				segmentPredicate
			)
		)
		.executeSync();
	return rows[0] ? toFareWatch(rows[0]) : null;
}

export function listFareWatchesForUser(userId: number): FareWatch[] {
	const providers = listFareProvidersForUser(userId);
	if (providers.length === 0) return [];
	const providerIds = providers.map((p) => BigInt(p.id));
	const rows = kit
		.selectFrom(fareWatches)
		.where(inList(fareWatches.provider_id, providerIds))
		.orderBy(asc(fareWatches.id))
		
		.executeSync();
	return rows.map(toFareWatch);
}

export function countFareWatchesForUser(userId: number): number {
	const providerRows = kit
		.selectFrom(fareProviders)
		.where(eq(fareProviders.user_id, BigInt(userId)))
		.executeSync();
	const providerIds = providerRows.map((p) => p.id);
	if (providerIds.length === 0) return 0;
	return kit.selectFrom(fareWatches).where(inList(fareWatches.provider_id, providerIds)).executeSync()
		.length;
}

export interface FareWatchWithProvider extends FareWatch {
	provider: FareProviderAccount;
}

/** Minimum gap between scheduler checks of the same watch. */
export const DEFAULT_FARE_CHECK_COOLDOWN_MS = 60 * 60 * 1000;

export function listActiveFareWatches(
	opts: { limit?: number; now?: Date; cooldownMs?: number } = {}
): FareWatchWithProvider[] {
	const enabledProviders = kit
		.selectFrom(fareProviders)
		.where(eq(fareProviders.enabled, true))
		.executeSync();
	if (enabledProviders.length === 0) return [];

	const enabledProviderIds = enabledProviders.map((p) => p.id);
	const providerMap = new Map(
		enabledProviders.map((row) => {
			const account = toFareProviderAccount(row);
			return [account.id, account] as const;
		})
	);

	const watchRows = kit
		.selectFrom(fareWatches)
		.where(and(eq(fareWatches.status, 'active'), inList(fareWatches.provider_id, enabledProviderIds)))
		.orderBy(asc(fareWatches.last_checked_at))
		.executeSync();

	let watches = watchRows.map(toFareWatch);
	if (opts.now) {
		const cooldownMs = opts.cooldownMs ?? DEFAULT_FARE_CHECK_COOLDOWN_MS;
		if (cooldownMs > 0) {
			const nowMs = opts.now.getTime();
			watches = watches.filter((w) => {
				if (w.lastCheckedAt == null) return true;
				const checkedAt = Date.parse(w.lastCheckedAt);
				if (Number.isNaN(checkedAt)) return true;
				return nowMs - checkedAt >= cooldownMs;
			});
		}
	}
	if (opts.limit != null) watches = watches.slice(0, opts.limit);

	return watches
		.filter((w) => providerMap.has(w.providerId))
		.map((w) => ({ ...w, provider: providerMap.get(w.providerId)! }));
}

export function createFareWatch(input: CreateFareWatchInput): FareWatch {
	const row = kit
		.insertInto(fareWatches)
		.values(toKitFareWatchInput(input) as unknown as Insert<typeof fareWatches>)
		.executeSync();
	return toFareWatch(row);
}

export function updateFareWatch(id: number, patch: UpdateFareWatchInput): FareWatch | null {
	const set: Update<typeof fareWatches> = {};
	if (patch.segmentId !== undefined) {
		set.segment_id = patch.segmentId == null ? null : BigInt(patch.segmentId);
	}
	if (patch.status !== undefined) set.status = patch.status;
	if (patch.lastCheckedAt !== undefined) set.last_checked_at = patch.lastCheckedAt;
	if (patch.lastResultJson !== undefined) {
		set.last_result_json = patch.lastResultJson == null ? null : patch.lastResultJson;
	}

	const updated = kit.updateTable(fareWatches).set(set).where(eq(fareWatches.id, BigInt(id))).executeSync();
	const row = updated[0];
	if (!row) return getFareWatchById(id);
	return toFareWatch(row);
}

export function deleteFareWatch(id: number): boolean {
	const existing = getFareWatchById(id);
	if (!existing) return false;
	kit.deleteFrom(fareWatches).where(eq(fareWatches.id, BigInt(id))).executeSync();
	return true;
}
