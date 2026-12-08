import { DateTime } from 'luxon';
import { effectiveZone, hasExplicitOffset } from '$lib/wallTime';

export function isExpired(expiresAt: string | null | undefined, timeZone?: string | null) {
	if (expiresAt == null || expiresAt.trim() === '') return false;
	const trimmed = expiresAt.trim();
	// Legacy datetime-local rows have no offset. Read them as wall time in the
	// owner's zone when we know it, so the deadline matches what was typed.
	if (timeZone && trimmed.includes('T') && !hasExplicitOffset(trimmed)) {
		const instant = DateTime.fromISO(trimmed, { zone: effectiveZone(timeZone) });
		if (!instant.isValid) return true;
		return instant.toMillis() <= DateTime.now().toMillis();
	}
	const expires = new Date(trimmed);
	// An unparseable stored deadline fails closed: public token routes must never serve it.
	return Number.isNaN(expires.getTime()) || expires <= new Date();
}
