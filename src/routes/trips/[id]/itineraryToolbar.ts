import type { IconName } from '$lib/icons';

/** Accessible name and icon for the itinerary sort toggle. `ascending` matches
 * the second argument of `groupSegmentsByDay` in `+page.svelte`. */
export function sortToggleState(ascending: boolean): { label: string; icon: IconName; rotate: boolean } {
	return ascending
		? { label: 'Sort: earliest first', icon: 'chevron-down', rotate: true }
		: { label: 'Sort: latest first', icon: 'chevron-down', rotate: false };
}
