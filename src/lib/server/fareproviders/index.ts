import { error } from '@sveltejs/kit';
import {
	createFareProvider,
	updateFareProvider,
	deleteFareProvider,
	getFareProviderById,
	getFareProviderByIdAndUser,
	getFareWatchById,
	getFareWatchByTripAndProvider,
	createFareWatch,
	updateFareWatch,
	deleteFareWatch,
	listActiveFareWatches,
	type FareWatch,
	type FareProviderAccount
} from '../repositories/travelDataRepo';
import { deliver } from '../notify';
import { requireOwnedTrip, assertOwnedRefs } from '../ownership';
import { publishTripChanged } from '../eventBus';
import { stub } from './stub';
import { nowIso } from '../tz';
import { getSegmentById } from '../repositories/segmentsRepo';

type FareResult = { ok: boolean; summary: string; raw?: unknown };

export interface FareProvider {
	key: string;
	label: string;
	check(watch: FareWatch, apiKey: string, signal?: AbortSignal): Promise<FareResult>;
}

export const registry: Record<string, FareProvider> = { [stub.key]: stub };

export { getFareProviderByIdAndUser };

function validateLabel(label: string): string {
	const trimmed = label.trim();
	if (!trimmed || trimmed.length > 200) {
		throw new Error('Label is required and must be 200 characters or fewer.');
	}
	return trimmed;
}

export function createProvider(
	userId: number,
	providerKey: string,
	label: string,
	apiKey: string,
	enabled: boolean
) {
	if (!registry[providerKey]) throw error(400, 'Unknown provider');
	return createFareProvider({
		userId,
		providerKey,
		label: validateLabel(label),
		apiKey: apiKey || null,
		enabled
	});
}

function requireOwnedProvider(userId: number, providerId: number): FareProviderAccount {
	const p = getFareProviderByIdAndUser(providerId, userId);
	if (!p) throw error(404, 'Not found');
	return p;
}

/**
 * `label: null` keeps the stored label and `enabled: undefined` keeps the stored
 * flag, so callers can send a partial update. A blank `apiKey` keeps the stored key
 * (see `updateFareProvider`).
 */
export function updateProvider(
	userId: number,
	providerId: number,
	label: string | null,
	apiKey: string,
	enabled?: boolean
) {
	const existing = requireOwnedProvider(userId, providerId);
	const updated = updateFareProvider(providerId, {
		label: validateLabel(label ?? existing.label),
		apiKey,
		enabled: enabled ?? existing.enabled
	});
	if (!updated) throw error(404, 'Not found');
	return updated;
}

export function deleteProvider(userId: number, providerId: number) {
	requireOwnedProvider(userId, providerId);
	deleteFareProvider(providerId);
}

const CHECK_TIMEOUT_MS = 10_000;

export async function testProvider(userId: number, providerId: number): Promise<FareResult> {
	const p = requireOwnedProvider(userId, providerId);
	const provider = registry[p.providerKey];
	if (!provider) throw error(400, 'Unknown provider');
	const dummyWatch: FareWatch = {
		id: 0,
		tripId: 0,
		segmentId: null,
		providerId: p.id,
		status: 'active',
		lastCheckedAt: null,
		lastResultJson: null,
		createdAt: nowIso()
	};
	return provider.check(dummyWatch, p.apiKey ?? '', AbortSignal.timeout(CHECK_TIMEOUT_MS));
}

export function toggleWatch(
	userId: number,
	tripId: number,
	providerId: number,
	segmentId?: number
) {
	requireOwnedTrip(userId, tripId);
	assertOwnedRefs(userId, { providerId, segmentId: segmentId ?? null });
	if (segmentId != null && getSegmentById(segmentId)?.tripId !== tripId) throw error(400, 'Segment must belong to the selected trip');
	const sid = segmentId ?? null;
	// Idempotent: re-enabling an already-watched (trip, provider, segment) returns the
	// existing row instead of stacking duplicate watches (and duplicate provider calls).
	const existing = getFareWatchByTripAndProvider(tripId, providerId, sid);
	if (existing) return existing;
	const provider = getFareProviderById(providerId);
	if (!provider || !provider.enabled) throw error(400, 'Provider not found or disabled');
	const created = createFareWatch({ tripId, providerId, segmentId: sid, status: 'active' });
	publishTripChanged(tripId);
	return created;
}

function requireOwnedWatch(userId: number, watchId: number): FareWatch {
	const w = getFareWatchById(watchId);
	if (!w) throw error(404, 'Not found');
	requireOwnedTrip(userId, w.tripId);
	assertOwnedRefs(userId, { providerId: w.providerId });
	return w;
}

export function pauseWatch(userId: number, watchId: number) {
	const w = requireOwnedWatch(userId, watchId);
	if (w.status === 'paused') return w;
	const updated = updateFareWatch(watchId, { status: 'paused' });
	if (!updated) throw error(404, 'Not found');
	publishTripChanged(w.tripId);
	return updated;
}

export function resumeWatch(userId: number, watchId: number) {
	const w = requireOwnedWatch(userId, watchId);
	if (w.status === 'active') return w;
	const updated = updateFareWatch(watchId, { status: 'active' });
	if (!updated) throw error(404, 'Not found');
	publishTripChanged(w.tripId);
	return updated;
}

export function deleteWatch(userId: number, watchId: number) {
	const w = requireOwnedWatch(userId, watchId);
	const tripId = w.tripId;
	const deleted = deleteFareWatch(watchId);
	if (deleted) publishTripChanged(tripId);
}

function priorGoodSummary(watch: FareWatch): string | null {
	if (!watch.lastResultJson) return null;
	try {
		const parsed = JSON.parse(watch.lastResultJson) as {
			ok?: boolean;
			summary?: unknown;
			lastGoodSummary?: unknown;
		};
		if (typeof parsed.lastGoodSummary === 'string') return parsed.lastGoodSummary;
		if (parsed.ok !== false && typeof parsed.summary === 'string') return parsed.summary;
		return null;
	} catch {
		return null;
	}
}

async function applyResult(
	watch: FareWatch,
	providerRow: FareProviderAccount,
	result: FareResult,
	now: Date
) {
	const prior = priorGoodSummary(watch);
	const stored = result.ok
		? { ...result, lastGoodSummary: result.summary }
		: { ok: false, summary: result.summary, lastGoodSummary: prior };
	updateFareWatch(watch.id, {
		lastResultJson: JSON.stringify(stored),
		lastCheckedAt: now.toISOString()
	});
	publishTripChanged(watch.tripId);
	if (result.ok && prior !== null && result.summary !== prior) {
		await deliver(providerRow.userId, {
			title: 'Fare watch update',
			body: 'A fare watch result changed.',
			link: `/trips/${watch.tripId}`
		});
	}
}

export async function checkWatch(userId: number, watchId: number): Promise<FareResult> {
	const w = requireOwnedWatch(userId, watchId);
	const p = getFareProviderById(w.providerId);
	if (!p || !p.enabled) throw error(400, 'Provider not found or disabled');
	const provider = registry[p.providerKey];
	if (!provider) throw error(400, 'Unknown provider');
	const now = new Date();
	let res: FareResult;
	try {
		res = await provider.check(w, p.apiKey ?? '', AbortSignal.timeout(CHECK_TIMEOUT_MS));
	} catch (e) {
		res = { ok: false, summary: String(e) };
	}
	await applyResult(w, p, res, now);
	return res;
}

/**
 * Max fare watches evaluated in a single scheduler tick, oldest-checked first.
 * Bounds per-tick work and rotates through watches so none is starved.
 */
export const MAX_FARE_CHECKS_PER_TICK = 50;

export async function runFareChecks(now: Date): Promise<{ checked: number }> {
	const rows = listActiveFareWatches({ limit: MAX_FARE_CHECKS_PER_TICK, now });
	for (const row of rows) {
		const w = row;
		const p = row.provider;
		const provider = registry[p.providerKey];
		if (!provider) continue;
		try {
			const res = await provider.check(w, p.apiKey ?? '', AbortSignal.timeout(CHECK_TIMEOUT_MS));
			await applyResult(w, p, res, now);
		} catch (e) {
			const res = { ok: false, summary: String(e) };
			await applyResult(w, p, res, now);
		}
	}
	return { checked: rows.length };
}
