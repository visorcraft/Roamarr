import { error } from '@sveltejs/kit';
import { safeNextPath } from '$lib/safeNextPath';

export { safeNextPath };

export function safeTripRedirect(redirectTo: string | null | undefined, tripId: number): string {
	const base = `/trips/${tripId}`;
	const safe = safeNextPath(redirectTo);
	if (!safe || /\s/.test(safe)) return base;

	// Check for dot segments before URL parsing removes them.
	const [pathname = ''] = safe.split(/[?#]/, 1);
	if (/(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(pathname)) return base;

	const origin = 'http://roamarr.invalid';
	const url = new URL(safe, origin);
	if (url.origin !== origin || (url.pathname !== base && !url.pathname.startsWith(base + '/'))) {
		return base;
	}
	return url.pathname + url.search + url.hash;
}

export function parsePositiveId(value: unknown): number | null {
	const text = typeof value === 'string' ? value : '';
	if (!/^\d+$/.test(text)) return null;
	const id = Number(text);
	return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export function requirePositiveId(value: unknown, status = 404, message = 'Not found'): number {
	const id = parsePositiveId(value);
	if (id === null) throw error(status, message);
	return id;
}

export function parseTripId(params: Record<string, string>) {
	return requirePositiveId(params.id);
}
