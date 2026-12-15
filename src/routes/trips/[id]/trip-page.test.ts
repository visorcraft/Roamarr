// @vitest-environment jsdom
import { afterEach, expect, test, vi } from 'vitest';
// @ts-ignore: internal Svelte client runtime, used by the inline DOM mount harness
import { mount, unmount } from '../../../../node_modules/svelte/src/internal/client/render.js';
// @ts-ignore: internal Svelte client runtime
import { flushSync } from '../../../../node_modules/svelte/src/internal/client/reactivity/batch.js';

// Force the bare `svelte` specifier to its client build. Vitest runs under the
// node condition, which otherwise resolves `svelte` to index-server.js and makes
// lifecycle functions throw during this jsdom mount harness.
// @ts-ignore: internal Svelte client runtime
vi.mock('svelte', async () => await import('../../../../node_modules/svelte/src/index-client.js'));

vi.mock('$app/forms', () => ({
	enhance: () => ({ destroy() {} }),
	applyAction: async () => {}
}));
vi.mock('$app/navigation', () => ({
	invalidateAll: async () => {},
	replaceState: () => {}
}));
vi.mock('$app/env', () => ({ browser: true, dev: false, building: false, version: '0.0.0' }));

import TripPage from './+page.svelte';

const mounted: unknown[] = [];

afterEach(() => {
	for (const app of mounted) unmount(app);
	mounted.length = 0;
	document.body.innerHTML = '';
});

function tripData() {
	return {
		owner: true,
		editor: true,
		initialTab: 'itinerary',
		viewerTimezone: 'UTC',
		trip: {
			id: 9,
			name: 'Paris',
			destinationCityName: 'Paris',
			destinationCountryCode: 'FR',
			startDate: '2026-07-01',
			endDate: '2026-07-03',
			notes: null,
			archived: false,
			favorite: false,
			defaultVisibility: 'private',
			baseCurrency: 'USD',
			status: 'booked',
			posterAttachmentId: null
		},
		segments: [
			{
				id: 1,
				type: 'poi',
				title: 'Museum',
				startAt: '2026-07-01T15:00:00.000Z',
				endAt: null,
				startTz: 'UTC',
				location: 'Louvre',
				cityName: 'Paris',
				countryCode: 'FR',
				cardId: 7,
				status: 'planned'
			}
		],
		cards: [{ id: 7, nickname: 'Chase', network: 'visa', last4: '4242' }],
		cardBenefitsByCard: [
			{
				id: 11,
				cardId: 7,
				benefitType: 'trip_delay',
				coverageAmount: 15000,
				currency: 'USD',
				notes: 'per person'
			}
		]
	};
}

test('card travel benefits keep the spaces before the separators', () => {
	const app = mount(TripPage, {
		target: document.body,
		props: { data: tripData(), form: undefined } as any
	});
	flushSync();
	mounted.push(app);

	const card = document.querySelector('button.trip-modern-segment') as HTMLButtonElement | null;
	expect(card).toBeTruthy();
	card!.click();
	flushSync();

	// Svelte 5 trims whitespace at the start of an {#if} block, so the space must be explicit.
	const text = document.body.textContent ?? '';
	expect(text).toContain('Trip delay · USD 150.00 · per person');
	expect(text).not.toContain('Trip delay·');
	expect(text).not.toContain('150.00·');
});
