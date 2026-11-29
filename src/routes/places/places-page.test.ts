import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { test, expect, vi } from 'vitest';
import Page from './+page.svelte';

vi.mock('$app/state', () => ({ page: { url: new URL('http://x/') } }));
vi.mock('$app/forms', () => ({ enhance: () => {} }));

function fixture(filters: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
	return {
		filters: { q: '', status: '', favorite: false, categoryId: null, ...filters },
		categories: [],
		places: [],
		markers: [],
		gpxTracks: [],
		galleries: {},
		linksByPlace: {},
		map: null,
		...extra
	};
}

function placeFixture(overrides: Record<string, unknown> = {}) {
	return {
		id: 1,
		name: 'Eiffel Tower',
		favorite: false,
		status: 'planned',
		categoryId: null,
		address: null,
		description: null,
		gpxAttachmentId: null,
		...overrides
	};
}

test('no filters and no places renders the empty state with an Add place button', () => {
	const { body } = render(Page, { props: { data: fixture() } as any });
	expect(body).toContain('empty-icon');
	expect(body).toContain('No saved places yet.');
	expect(body).toMatch(/<button[^>]*class="btn btn-primary mt-1"[^>]*>[\s\S]{0,40}?Add place<\/button>/);
	expect(body).not.toContain('Clear filters');
	expect(body).not.toContain('No places match these filters.');
	expect(body).not.toContain('Add your first place');
});

test('q filter with no places renders the empty state with a Clear filters link', () => {
	const { body } = render(Page, { props: { data: fixture({ q: 'Paris' }) } as any });
	expect(body).toContain('empty-icon');
	expect(body).toContain('No places match these filters.');
	expect(body).toMatch(/<a[^>]*href="\/places"[^>]*class="btn btn-primary mt-1"[^>]*>[\s\S]{0,40}?Clear filters<\/a>/);
	expect(body).not.toContain('No saved places yet.');
	expect(body).not.toMatch(/<button[^>]*class="btn btn-primary mt-1"/);
});

test.each([
	{ status: 'visited' },
	{ favorite: true },
	{ categoryId: 7 }
])('active filter %o renders the empty state with a Clear filters link', (filters) => {
	const { body } = render(Page, { props: { data: fixture(filters) } as any });
	expect(body).toContain('No places match these filters.');
	expect(body).toContain('Clear filters');
	expect(body).not.toContain('No saved places yet.');
});

test('favorite place renders a filled themed star with a screen-reader label', () => {
	const { body } = render(Page, {
		props: { data: fixture({}, { places: [placeFixture({ favorite: true })] }) } as any
	});
	expect(body).toContain('class="shrink-0 h-4 w-4 fill-current text-[var(--theme-readable-warning)]"');
	expect(body).toMatch(/<span class="sr-only">Favorite<\/span>/);
	expect(body).not.toContain('text-amber-500');
});

test('non-favorite place renders no favorite label', () => {
	const { body } = render(Page, {
		props: { data: fixture({}, { places: [placeFixture({ favorite: false })] }) } as any
	});
	expect(body).not.toContain('<span class="sr-only">Favorite</span>');
	expect(body).not.toContain('text-amber-500');
});

test('uncategorized place exposes the colour dot with an accessible name', () => {
	const { body } = render(Page, {
		props: { data: fixture({}, { places: [placeFixture({ categoryId: null })], categories: [] }) } as any
	});
	expect(body).toMatch(/<span[^>]*role="img"[^>]*aria-label="Uncategorized"[^>]*><\/span>/);
	expect(body).not.toMatch(/<span[^>]*role="img"[^>]*aria-hidden/);
});

test('categorized place hides the duplicate dot and keeps the badge', () => {
	const { body } = render(Page, {
		props: {
			data: fixture({}, {
				places: [placeFixture({ categoryId: 7 })],
				categories: [{ id: 7, name: 'Museums', color: '#ff0000' }]
			})
		} as any
	});
	expect(body).toMatch(/<span[^>]*title="Museums"[^>]*aria-hidden="true"[^>]*><\/span>/);
	expect(body).not.toContain('aria-label="Uncategorized"');
	expect(body).not.toMatch(/<span[^>]*role="img"/);
	expect(body).toContain('Museums');
});

test('photos and links buttons carry accessible names with counts', () => {
	const { body } = render(Page, {
		props: {
			data: fixture({}, {
				places: [placeFixture()],
				galleries: { 1: [{}, {}] },
				linksByPlace: { 1: [{}] }
			})
		} as any
	});
	expect(body).toMatch(/<button(?=[^>]*aria-label="Photos \(2\) for Eiffel Tower")(?=[^>]*aria-expanded="false")[^>]*>/);
	expect(body).toMatch(/<button(?=[^>]*aria-label="Links \(1\) for Eiffel Tower")(?=[^>]*aria-expanded="false")[^>]*>/);
});

test('photos and links buttons carry accessible names with zero counts', () => {
	const { body } = render(Page, {
		props: { data: fixture({}, { places: [placeFixture()] }) } as any
	});
	expect(body).toMatch(/<button(?=[^>]*aria-label="Photos \(0\) for Eiffel Tower")(?=[^>]*aria-expanded="false")[^>]*>/);
	expect(body).toMatch(/<button(?=[^>]*aria-label="Links \(0\) for Eiffel Tower")(?=[^>]*aria-expanded="false")[^>]*>/);
});

test('favourite and visited toggles expose state via aria-pressed', () => {
	const { body } = render(Page, {
		props: {
			data: fixture({}, { places: [placeFixture({ favorite: true, status: 'visited' })] })
		} as any
	});
	expect(body).toMatch(/<button(?=[^>]*aria-label="Favorite Eiffel Tower")(?=[^>]*aria-pressed="true")[^>]*>/);
	expect(body).toMatch(/<button(?=[^>]*aria-label="Visited Eiffel Tower")(?=[^>]*aria-pressed="true")[^>]*>/);
});

test('favourite and visited toggles expose false state by default', () => {
	const { body } = render(Page, {
		props: { data: fixture({}, { places: [placeFixture()] }) } as any
	});
	expect(body).toMatch(/<button(?=[^>]*aria-label="Favorite Eiffel Tower")(?=[^>]*aria-pressed="false")[^>]*>/);
	expect(body).toMatch(/<button(?=[^>]*aria-label="Visited Eiffel Tower")(?=[^>]*aria-pressed="false")[^>]*>/);
});

test('edit and delete controls carry accessible names', () => {
	const { body } = render(Page, {
		props: { data: fixture({}, { places: [placeFixture()] }) } as any
	});
	expect(body).toMatch(/<button(?=[^>]*aria-label="Edit Eiffel Tower")[^>]*>/);
	expect(body).toMatch(/<button(?=[^>]*aria-label="Delete Eiffel Tower")[^>]*>/);
});

test('gpx track branch exposes download link and remove control', () => {
	const { body } = render(Page, {
		props: { data: fixture({}, { places: [placeFixture({ gpxAttachmentId: 9 })] }) } as any
	});
	expect(body).toMatch(/<a(?=[^>]*href="\/places\/1\/gpx")(?=[^>]*aria-label="Download GPX track for Eiffel Tower")[^>]*>/);
	expect(body).toMatch(/<button(?=[^>]*aria-label="Remove GPX track for Eiffel Tower")[^>]*>/);
	expect(body).not.toContain('Attach GPX track');
});

test('attach gpx label names the file input and shows a focus ring', () => {
	const { body } = render(Page, {
		props: { data: fixture({}, { places: [placeFixture()] }) } as any
	});
	expect(body).toMatch(/<label(?=[^>]*focus-within:ring-2)(?=[^>]*focus-within:ring-\(--theme-brand\))(?=[^>]*focus-within:ring-offset-canvas)[^>]*>[\s\S]{0,400}?<span class="sr-only">Attach GPX track<\/span>[\s\S]{0,200}?<input(?=[^>]*type="file")(?=[^>]*name="file")[^>]*>/);
});

test('delete category button carries an accessible name', () => {
	const { body } = render(Page, {
		props: {
			data: fixture({}, {
				places: [placeFixture()],
				categories: [{ id: 7, name: 'Museums', color: '#ff0000' }]
			})
		} as any
	});
	expect(body).toMatch(/<button(?=[^>]*aria-label="Delete category Museums")[^>]*>/);
	expect(body).toMatch(/<button(?=[^>]*aria-label="Edit category Museums")[^>]*>/);
});

test('search label follows the place search provider', () => {
	const osm = render(Page, { props: { data: fixture() } as any }).body;
	expect(osm).toContain('Find on OpenStreetMap (optional prefill)');
	expect(osm).not.toContain('Find on Google Places (optional prefill)');
	const google = render(Page, {
		props: { data: fixture({}, { placeSearchProvider: 'google' }) } as any
	}).body;
	expect(google).toContain('Find on Google Places (optional prefill)');
});

test('search result buttons use the theme hover token', () => {
	const source = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
	expect(source).toContain('hover:bg-[var(--theme-subtle-hover)]');
	expect(source).not.toContain('hover:bg-muted/40');
	const { body } = render(Page, { props: { data: fixture() } as any });
	expect(body).not.toContain('hover:bg-muted/40');
});

test('place rows show duration, price, and an external map link only when present', () => {
	const { body } = render(Page, {
		props: {
			data: fixture({}, {
				placeSearchProvider: 'nominatim',
				places: [
					placeFixture({ durationMin: 90, priceCents: 1250, lat: 48.8583, lng: 2.2945 }),
					placeFixture({ id: 2, name: 'Free Park', durationMin: 15, priceCents: 0, lat: 1, lng: 2 }),
					placeFixture({ id: 3, name: 'Bare Place', durationMin: null, priceCents: null, lat: null, lng: null })
				]
			})
		} as any
	});
	expect(body).toContain('90 min');
	expect(body).toContain('12.50');
	expect(body).toContain('>Free<');
	expect(body).toContain('https://www.openstreetmap.org/?mlat=48.8583&amp;mlon=2.2945#map=15/48.8583/2.2945');
	expect(body).toContain('https://www.openstreetmap.org/?mlat=1&amp;mlon=2#map=15/1/2');
	expect(body).toMatch(/<a(?=[^>]*aria-label="Open Eiffel Tower on map")(?=[^>]*title="Open on map")(?=[^>]*target="_blank")(?=[^>]*rel="noopener noreferrer")[^>]*>/);
	expect(body).not.toMatch(/<span[^>]*role="img"[^>]*>[^<]*min/);
	const bare = body.split('Bare Place')[1]?.split('</li>')[0] ?? '';
	expect(bare).not.toContain(' min');
	expect(bare).not.toContain('>Free<');
	expect(bare).not.toContain('openstreetmap.org');
	expect(bare).not.toContain('google.com/maps');
	expect(bare).not.toContain('Open Bare Place on map');
});

test('place rows link to Google Maps when that provider is selected', () => {
	const { body } = render(Page, {
		props: {
			data: fixture({}, {
				placeSearchProvider: 'google',
				places: [placeFixture({ lat: 48.8583, lng: 2.2945 })]
			})
		} as any
	});
	expect(body).toContain('https://www.google.com/maps/search/?api=1&amp;query=48.8583%2C2.2945');
	expect(body).not.toContain('openstreetmap.org');
	expect(body).not.toContain('90 min');
	expect(body).not.toContain('>Free<');
});

function formMarkup(body: string, action: string): string {
	const needle = `action="${action}"`;
	const start = body.indexOf(needle);
	expect(start, action).toBeGreaterThanOrEqual(0);
	const formStart = body.lastIndexOf('<form', start);
	const formEnd = body.indexOf('</form>', start);
	return body.slice(formStart, formEnd);
}

test('active filters populate hidden returnTo inputs on place forms and the save modal', () => {
	const { body } = render(Page, {
		props: {
			data: fixture(
				{ q: 'tower', status: 'visited', favorite: true, categoryId: 7 },
				{
					places: [placeFixture()],
					categories: [{ id: 7, name: 'Museums', color: '#ff0000' }]
				}
			)
		} as any
	});
	const returnTo = 'name="returnTo" value="/places?category=7&amp;status=visited&amp;favorite=1&amp;q=tower"';
	for (const action of ['?/toggleFavorite', '?/toggleVisited', '?/deletePlace', '?/uploadGpx', '?/savePlace', '?/createCategory', '?/deleteCategory']) {
		expect(formMarkup(body, action)).toContain(returnTo);
	}
});

test('a savePlace validation failure reopens the edit modal with submitted values', () => {
	const { body } = render(Page, {
		props: {
			data: fixture({}, {
				places: [placeFixture({ id: 1, cityId: 42, name: 'Eiffel Tower' })],
				citiesById: { 42: { countryCode: 'FR', name: 'Paris', lat: 48.85, lng: 2.35 } }
			}),
			form: {
				action: 'savePlace',
				error: 'Please fix the highlighted fields.',
				errors: { lat: 'Latitude and longitude must be set together' },
				values: {
					id: 1,
					name: 'Edited Tower',
					categoryId: '',
					address: 'Champ de Mars',
					countryCode: 'FR',
					cityName: 'Paris',
					cityLat: '48.85',
					cityLng: '2.35',
					clearCity: '',
					lat: '999',
					lng: '',
					durationMin: '90',
					price: '12.50',
					description: 'Evening visit',
					status: 'planned',
					favorite: 'on'
				}
			}
		} as any
	});
	expect(body).toContain('Edit place');
	expect(body).toContain('Please fix the highlighted fields.');
	expect(body).toContain('Latitude and longitude must be set together');
	expect(body).toContain('value="Edited Tower"');
	expect(body).toContain('value="999"');
	expect(body).toContain('value="Champ de Mars"');
	expect(body).toContain('Clear linked city');
	expect(body).toMatch(/<input[^>]*name="clearCity"[^>]*value="1"/);
	const outside = body.split('<dialog')[0] ?? '';
	expect(outside).not.toContain('Please fix the highlighted fields.');
	expect(outside).not.toContain('Latitude and longitude must be set together');
});

test('a createCategory failure does not paint its field errors inside the place modal', () => {
	const { body } = render(Page, {
		props: {
			data: fixture({}, { places: [placeFixture()] }),
			form: {
				error: 'Please fix the highlighted fields.',
				errors: { name: 'Category name is taken' }
			}
		} as any
	});
	const outside = body.split('<dialog')[0] ?? '';
	const dialog = body.slice(body.indexOf('<dialog'));
	expect(outside).toContain('Please fix the highlighted fields.');
	expect(dialog).not.toContain('Category name is taken');
	expect(dialog).not.toContain('Please fix the highlighted fields.');
});

test('a saveLink failure does not paint its field errors inside the place modal', () => {
	const { body } = render(Page, {
		props: {
			data: fixture({}, { places: [placeFixture()] }),
			form: {
				error: 'Please fix the highlighted fields.',
				errors: { url: 'Enter a valid http(s) URL', label: 'Label is required' }
			}
		} as any
	});
	const dialog = body.slice(body.indexOf('<dialog'));
	expect(dialog).not.toContain('Enter a valid http(s) URL');
	expect(dialog).not.toContain('Label is required');
	expect(body.split('<dialog')[0] ?? '').toContain('Please fix the highlighted fields.');
});

test('a savePlace rate-limit failure shows the notice inside the modal and not in the page banner', () => {
	const { body } = render(Page, {
		props: {
			data: fixture({}, {
				places: [placeFixture({ id: 1, name: 'Eiffel Tower' })]
			}),
			form: {
				action: 'savePlace',
				error: 'Too many attempts. Try again later.',
				retryAfter: 30
			}
		} as any
	});
	const outside = body.split('<dialog')[0] ?? '';
	const dialog = body.slice(body.indexOf('<dialog'));
	expect(dialog).toContain('Too many attempts. Try again later.');
	expect(dialog).toContain('Add place');
	expect(dialog).not.toContain('Edit place');
	expect(outside).not.toContain('Too many attempts. Try again later.');
});
