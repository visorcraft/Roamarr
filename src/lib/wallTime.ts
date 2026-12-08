import { DateTime } from 'luxon';

/**
 * Trailing Z or numeric offset on a datetime. A date-only value ends in `-DD`,
 * which must not be read as an offset.
 */
const EXPLICIT_OFFSET = /T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[zZ]|[+-]\d{2}(?::?\d{2})?)$/;

export function hasExplicitOffset(value: string): boolean {
	return EXPLICIT_OFFSET.test(value.trim());
}

export function effectiveZone(timezone?: string | null): string {
	if (timezone && DateTime.now().setZone(timezone).isValid) return timezone;
	return 'UTC';
}

/**
 * Wall-clock datetime-local values have no offset. Keep explicit Z/offset instants
 * and blank input. A valid wall time is stored as a UTC instant.
 */
export function normalizeWallTime(raw: string, zone?: string | null): string {
	const trimmed = raw.trim();
	if (!trimmed || hasExplicitOffset(trimmed)) return trimmed;
	const dt = DateTime.fromISO(trimmed, { zone: effectiveZone(zone) });
	if (!dt.isValid) return trimmed;
	return dt.toUTC().toISO() ?? trimmed;
}

/**
 * Display parse. Values with an offset are instants converted into `timeZone`.
 * Values without one are wall time already in that zone, so the clock does not shift.
 */
export function parseForDisplay(iso: string, timeZone?: string | null): DateTime {
	const zone = effectiveZone(timeZone);
	const trimmed = iso.trim();
	if (hasExplicitOffset(trimmed)) {
		return DateTime.fromISO(trimmed, { setZone: true }).setZone(zone);
	}
	return DateTime.fromISO(trimmed, { zone });
}
