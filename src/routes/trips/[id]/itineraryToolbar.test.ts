import { expect, test } from 'vitest';
import { sortToggleState } from './itineraryToolbar';

test('sortToggleState pairs the earliest-first label with the up-chevron icon', () => {
	expect(sortToggleState(true)).toEqual({ label: 'Sort: earliest first', icon: 'chevron-down', rotate: true });
});

test('sortToggleState pairs the latest-first label with the down-chevron icon', () => {
	expect(sortToggleState(false)).toEqual({ label: 'Sort: latest first', icon: 'chevron-down', rotate: false });
});
