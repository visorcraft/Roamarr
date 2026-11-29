/**
 * Pure trip-detail helpers extracted from +page.svelte.
 *
 * These functions are deliberately free of Svelte runes, $state and $derived
 * so they can be unit-tested directly. Segment-shaped inputs use minimal
 * structural interfaces so the page's SegmentRow satisfies them without a
 * circular import.
 */
import { DateTime } from 'luxon';
import { compareSegmentsWithinDay, isUntimedSegment } from '$lib/segmentDay';
import { buildGoogleMapsDirectionsUrl } from '$lib/googleMaps';

export function tripDays(start: string | null | undefined, end: string | null | undefined): number | null {
	if (!start || !end) return null;
	const s = DateTime.fromISO(start);
	const e = DateTime.fromISO(end);
	if (!s.isValid || !e.isValid) return null;
	return Math.max(1, Math.ceil(e.diff(s, 'days').days) + 1);
}

function neutralizeFormula(value: string): string {
	return /^\s*[=+\-@\t\r]/.test(value) ? `'${value}` : value;
}

/** Quote one CSV cell. Null and undefined stay empty so they never become the words "null" or "undefined". */
function sanitizeCsvCell(value: unknown): string {
	if (value == null) return '""';
	const safe = neutralizeFormula(String(value));
	return `"${safe.replace(/"/g, '""')}"`;
}

function splitAmongLabel(
	splitAmong: ReadonlyArray<'owner' | number> | null | undefined,
	companionNameMap: ReadonlyMap<number, string>
): string {
	return (splitAmong ?? [])
		.map((id) => {
			const name = id === 'owner' ? 'You' : (companionNameMap.get(id) ?? 'Unknown');
			return neutralizeFormula(name);
		})
		.join('; ');
}

export function buildExpensesCsv(
	expenses: ReadonlyArray<{
		description: string;
		amount: number;
		currency: string;
		category: string | null;
		paidBy: 'owner' | number;
		createdAt?: string | null;
		baseAmount?: number | null;
		exchangeRate?: number | null;
		splitAmong?: ReadonlyArray<'owner' | number> | null;
	}>,
	companionNameMap: ReadonlyMap<number, string>
): string {
	const headers = ['Description', 'Amount', 'Currency', 'Base Amount', 'Exchange Rate', 'Category', 'Paid by', 'Split Among', 'Date'];
	const rows = expenses.map((e) => [
		e.description,
		(e.amount / 100).toFixed(2),
		e.currency,
		e.baseAmount != null ? (e.baseAmount / 100).toFixed(2) : '',
		e.exchangeRate != null ? String(e.exchangeRate / 10000) : '',
		e.category,
		e.paidBy === 'owner' ? 'You' : companionNameMap.get(e.paidBy) ?? 'Unknown',
		splitAmongLabel(e.splitAmong, companionNameMap),
		e.createdAt ?? ''
	]);
	return [headers, ...rows].map((row) => row.map((cell) => sanitizeCsvCell(cell)).join(',')).join('\n');
}

export function formatSegmentDuration(start: string | null | undefined, end: string | null | undefined): string | null {
	if (!start || !end) return null;
	const s = DateTime.fromISO(start, { zone: 'utc' });
	const e = DateTime.fromISO(end, { zone: 'utc' });
	if (!s.isValid || !e.isValid) return null;
	const mins = Math.max(0, Math.round(e.diff(s, 'minutes').minutes));
	if (mins < 60) return `${mins}m`;
	const hours = Math.floor(mins / 60);
	const remMins = mins % 60;
	if (hours < 24) return remMins ? `${hours}h ${remMins}m` : `${hours}h`;
	const days = Math.floor(hours / 24);
	const remHours = hours % 24;
	return remHours ? `${days}d ${remHours}h` : `${days}d`;
}

export function daysUntilStart(start: string | null | undefined, now: DateTime = DateTime.now()): number | null {
	if (!start) return null;
	const s = DateTime.fromISO(start).startOf('day');
	const nowStart = now.startOf('day');
	if (!s.isValid || s <= nowStart) return null;
	return Math.ceil(s.diff(nowStart, 'days').days);
}

export function posterInitials(name: string, cityName: string | null | undefined): string {
	const src = cityName?.trim() || name;
	return src
		.split(/[\s,]+/)
		.filter(Boolean)
		.slice(0, 2)
		.map((w) => w[0]?.toUpperCase() ?? '')
		.join('');
}

export function segmentLocalDateTime<T extends { startAt?: string | null; startTz?: string | null }>(
	segment: T
): DateTime | null {
	if (!segment.startAt) return null;
	const dt = DateTime.fromISO(segment.startAt, { zone: 'utc' }).setZone(segment.startTz ?? 'UTC');
	return dt.isValid ? dt : null;
}

export const MAX_EMPTY_TRIP_SPAN_DAYS = 90;

function isoDateKey(value: string | null | undefined): string | null {
	if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
	const dt = DateTime.fromISO(value, { zone: 'utc' });
	if (!dt.isValid || dt.toISODate() !== value) return null;
	return value;
}

export function groupSegmentsByDay<T extends { startAt?: string | null; startTz?: string | null; daySortOrder?: number | null }>(
	segments: readonly T[],
	ascending = true,
	options?: {
		tripRange?: { startDate?: string | null; endDate?: string | null } | null;
		extraDates?: Iterable<string>;
	}
): { key: string; label: string; segments: T[] }[] {
	const sorted = [...segments].sort((a, b) => {
		const aLocal = segmentLocalDateTime(a);
		const bLocal = segmentLocalDateTime(b);
		const aKey = aLocal?.toFormat("yyyy-MM-dd'T'HH:mm:ss.SSS") ?? (a.startAt ?? '');
		const bKey = bLocal?.toFormat("yyyy-MM-dd'T'HH:mm:ss.SSS") ?? (b.startAt ?? '');
		return ascending ? aKey.localeCompare(bKey) : bKey.localeCompare(aKey);
	});
	const groups: { key: string; label: string; segments: T[] }[] = [];
	const index = new Map<string, number>();
	for (const s of sorted) {
		let key = 'unscheduled';
		let label = 'Unscheduled';
		const dt = segmentLocalDateTime(s);
		if (dt) {
			key = dt.toISODate()!;
			label = dt.toFormat('LLLL d, yyyy');
		}
		const existing = index.get(key);
		if (existing != null) groups[existing].segments.push(s);
		else {
			index.set(key, groups.length);
			groups.push({ key, label, segments: [s] });
		}
	}
	const seeded = new Set<string>();
	for (const raw of options?.extraDates ?? []) {
		const key = isoDateKey(raw);
		if (key) seeded.add(key);
	}
	const start = isoDateKey(options?.tripRange?.startDate);
	const end = isoDateKey(options?.tripRange?.endDate);
	if (start && end && start <= end) {
		const startDt = DateTime.fromISO(start, { zone: 'utc' });
		const endDt = DateTime.fromISO(end, { zone: 'utc' });
		const count = Math.round(endDt.diff(startDt, 'days').days) + 1;
		if (count <= MAX_EMPTY_TRIP_SPAN_DAYS) {
			for (let i = 0; i < count; i++) seeded.add(startDt.plus({ days: i }).toISODate()!);
		}
	}
	for (const key of seeded) {
		if (index.has(key)) continue;
		index.set(key, groups.length);
		groups.push({
			key,
			label: DateTime.fromISO(key, { zone: 'utc' }).toFormat('LLLL d, yyyy'),
			segments: []
		});
	}
	// Within a day: untimed (local-midnight) segments first, ordered by
	// daySortOrder (set by "Optimize order"; nulls keep natural order),
	// then timed segments in local-time order. See $lib/segmentDay.ts.
	for (const group of groups) {
		if (group.key === 'unscheduled') continue;
		const ordered = group.segments
			.slice()
			.sort((a, b) =>
				compareSegmentsWithinDay({ ...a, startAt: a.startAt ?? null }, { ...b, startAt: b.startAt ?? null })
			);
		if (!ascending) ordered.reverse();
		group.segments = ordered;
	}
	const unscheduled = groups.filter((group) => group.key === 'unscheduled');
	const dated = groups
		.filter((group) => group.key !== 'unscheduled')
		.sort((a, b) => (ascending ? a.key.localeCompare(b.key) : b.key.localeCompare(a.key)));
	return ascending ? [...unscheduled, ...dated] : [...dated, ...unscheduled];
}

export function untimedCoordSegments<T extends { startAt?: string | null; startTz?: string | null; cityLat?: number | null; cityLng?: number | null }>(
	group: { key: string; segments: readonly T[] }
): T[] {
	if (group.key === 'unscheduled') return [];
	return group.segments.filter(
		(s) =>
			s.cityLat != null &&
			s.cityLng != null &&
			isUntimedSegment(s.startAt ?? null, s.startTz)
	);
}

export function dayCanOptimize<T extends { startAt?: string | null; startTz?: string | null; cityLat?: number | null; cityLng?: number | null }>(
	group: { key: string; segments: readonly T[] }
): boolean {
	return untimedCoordSegments(group).length >= 2;
}

export function dayDirectionsUrl<T extends { cityLat?: number | null; cityLng?: number | null }>(
	group: { key: string; segments: readonly T[] }
): string | null {
	if (group.key === 'unscheduled') return null;
	return buildGoogleMapsDirectionsUrl(
		group.segments
			.filter((s) => s.cityLat != null && s.cityLng != null)
			.map((s) => ({ lat: s.cityLat!, lng: s.cityLng! }))
	);
}
