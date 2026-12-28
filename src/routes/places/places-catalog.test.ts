import { describe, it, expect, vi } from 'vitest';
import { render } from 'svelte/server';
import { m } from '$lib/paraglide/messages';
import Page from './+page.svelte';

vi.mock('$app/state', () => ({ page: { url: new URL('http://x/') } }));
vi.mock('$app/forms', () => ({ enhance: () => {} }));

const withoutComments = (html: string) => html.replace(/<!--[\s\S]*?-->/g, '');

function data(extra: Record<string, unknown> = {}) {
	return {
		filters: { q: '', status: '', favorite: false, categoryId: null },
		categories: [{ id: 3, name: 'Museums', color: '#2f9e44' }],
		places: [
			{
				id: 1,
				name: 'Louvre',
				favorite: true,
				status: 'visited',
				categoryId: null,
				address: null,
				description: null,
				gpxAttachmentId: 9,
				lat: 48.86,
				lng: 2.34,
				durationMin: 90,
				priceCents: 0
			}
		],
		markers: [],
		gpxTracks: [],
		galleries: { 1: [] },
		linksByPlace: { 1: [] },
		map: null,
		...extra
	};
}

describe('places page catalog', () => {
	const expectedMessages: Record<string, string> = {
		places_subtitle: 'Your saved places library — reuse them on trips later.',
		places_import: 'Import',
		places_add: 'Add place',
		places_filter_search_label: 'Search',
		places_filter_search_placeholder: 'Name, address, or notes',
		places_status_label: 'Status',
		places_status_all: 'All',
		places_status_planned: 'Planned',
		places_status_visited: 'Visited',
		places_favorites_only: 'Favorites only',
		places_filter_submit: 'Filter',
		places_all_categories: 'All categories',
		places_uncategorized: 'Uncategorized',
		places_favorite: 'Favorite',
		places_price_free: 'Free',
		places_open_on_map: 'Open on map',
		places_photos: 'Photos',
		places_links: 'Links',
		places_gpx_download: 'Download GPX track',
		places_gpx_remove: 'Remove GPX track',
		places_gpx_remove_confirm_label: 'Remove',
		places_gpx_attach: 'Attach GPX track',
		places_favorite_remove: 'Remove from favorites',
		places_favorite_add: 'Add to favorites',
		places_mark_planned: 'Mark as planned',
		places_mark_visited: 'Mark as visited',
		places_edit: 'Edit',
		places_delete_title: 'Delete place',
		places_delete: 'Delete',
		places_gallery_empty: 'No photos yet. Add the first one below.',
		places_link_edit: 'Edit link',
		places_link_delete: 'Delete link',
		places_links_empty: 'No links yet.',
		places_link_label_label: 'Label',
		places_link_label_placeholder: 'Official site',
		places_link_url_label: 'URL',
		places_notes_label: 'Notes',
		places_link_save: 'Save link',
		places_link_add: 'Add link',
		places_categories_title: 'Categories',
		places_category_save: 'Save',
		places_category_edit: 'Edit category',
		places_category_delete: 'Delete category',
		places_category_new: 'New category',
		places_category_name_placeholder: 'Category name',
		places_category_color: 'Color',
		places_category_add: 'Add category',
		places_edit_title: 'Edit place',
		places_lookup_placeholder: 'e.g. Eiffel Tower',
		places_lookup_searching: 'Searching…',
		places_lookup_search: 'Search',
		places_lookup_unavailable: 'Place search is unavailable',
		places_name_label: 'Name',
		places_name_placeholder: 'Eiffel Tower',
		places_category_label: 'Category',
		places_address_label: 'Address',
		places_address_placeholder: 'Street, area, or landmark',
		places_clear_city: 'Clear linked city',
		places_country_label: 'Country (for city lookup)',
		places_country_none: 'None',
		places_lat_label: 'Latitude',
		places_lng_label: 'Longitude',
		places_duration_label: 'Typical visit (minutes)',
		places_price_label: 'Price (e.g. 12.50)',
		places_notes_placeholder: 'Opening hours, tips, booking links…',
		places_notes_hint: 'Markdown supported',
		places_save_changes: 'Save changes',
		places_empty: 'No saved places yet.',
		places_empty_filtered: 'No places match these filters.',
		places_clear_filters: 'Clear filters',
		places_error_price: 'price must be a non-negative number',
		places_error_duration: 'duration must be a non-negative whole number of minutes',
		places_error_coords_pair: 'Latitude and longitude must be set together',
		places_error_color: 'color must be a hex color like #2f9e44',
		places_error_gpx_required: 'A GPX file is required',
		places_error_images_required: 'At least one image file is required',
		page_title_places: 'Places',
		common_cancel: 'Cancel',
		common_error_rate_limited: 'Too many attempts. Try again later.'
	};

	it.each(Object.entries(expectedMessages))('catalog message %s matches the English string', (key, expected) => {
		const fn = (m as Record<string, (i?: unknown) => string>)[key];
		expect(typeof fn).toBe('function');
		expect(fn()).toBe(expected);
	});

	it('parameterized messages keep the English wording', () => {
		expect(m.places_duration_badge({ minutes: 90 })).toBe('90 min');
		expect(m.places_open_on_map_named({ name: 'Louvre' })).toBe('Open Louvre on map');
		expect(m.places_photos_named({ count: 2, name: 'Louvre' })).toBe('Photos (2) for Louvre');
		expect(m.places_links_named({ count: 0, name: 'Louvre' })).toBe('Links (0) for Louvre');
		expect(m.places_gpx_download_named({ name: 'Louvre' })).toBe('Download GPX track for Louvre');
		expect(m.places_gpx_remove_named({ name: 'Louvre' })).toBe('Remove GPX track for Louvre');
		expect(m.places_gpx_remove_confirm({ name: 'Louvre' })).toBe('Remove the GPX track from Louvre?');
		expect(m.places_favorite_named({ name: 'Louvre' })).toBe('Favorite Louvre');
		expect(m.places_visited_named({ name: 'Louvre' })).toBe('Visited Louvre');
		expect(m.places_edit_named({ name: 'Louvre' })).toBe('Edit Louvre');
		expect(m.places_delete_named({ name: 'Louvre' })).toBe('Delete Louvre');
		expect(m.places_delete_confirm({ name: 'Louvre' })).toBe('Delete Louvre? This cannot be undone.');
		expect(m.places_link_edit_named({ label: 'Site' })).toBe('Edit link Site');
		expect(m.places_link_delete_named({ label: 'Site' })).toBe('Delete link Site');
		expect(m.places_link_delete_confirm({ label: 'Site' })).toBe('Delete link Site?');
		expect(m.places_category_name_named({ name: 'Museums' })).toBe('Category name for Museums');
		expect(m.places_category_color_named({ name: 'Museums' })).toBe('Category color for Museums');
		expect(m.places_category_edit_named({ name: 'Museums' })).toBe('Edit category Museums');
		expect(m.places_category_delete_named({ name: 'Museums' })).toBe('Delete category Museums');
		expect(m.places_category_delete_confirm({ name: 'Museums' })).toBe(
			'Delete category Museums? Places in it are kept but unlinked.'
		);
		expect(m.places_lookup_label({ provider: 'OpenStreetMap' })).toBe('Find on OpenStreetMap (optional prefill)');
	});

	it('renders a place row and the categories card from the catalog', () => {
		const body = withoutComments(render(Page, { props: { data: data() } as any }).body);
		expect(body).toContain('<h1 class="page-title">Places</h1>');
		expect(body).toContain('Your saved places library — reuse them on trips later.');
		expect(body).toContain('title="Uncategorized"');
		expect(body).toContain('<span class="sr-only">Favorite</span>');
		expect(body).toContain('>90 min</span>');
		expect(body).toContain('>Free</span>');
		expect(body).toMatch(/badge-green">\s*Visited\s*<\/span>/);
		expect(body).toContain('aria-label="Open Louvre on map"');
		expect(body).toContain('aria-label="Photos (0) for Louvre"');
		expect(body).toContain('aria-label="Links (0) for Louvre"');
		expect(body).toContain('aria-label="Download GPX track for Louvre"');
		expect(body).toContain('aria-label="Remove GPX track for Louvre"');
		expect(body).toContain('title="Remove from favorites"');
		expect(body).toContain('title="Mark as planned"');
		expect(body).toContain('aria-label="Edit Louvre"');
		expect(body).toContain('aria-label="Delete Louvre"');
		expect(body).toContain('aria-label="Edit category Museums"');
		expect(body).toContain('aria-label="Delete category Museums"');
		expect(body).toContain('placeholder="Category name"');
		expect(body).toContain('Add category');
	});

	it('renders the empty states from the catalog', () => {
		const empty = withoutComments(render(Page, { props: { data: data({ places: [] }) } as any }).body);
		expect(empty).toContain('No saved places yet.');
		const filtered = withoutComments(
			render(Page, {
				props: { data: { ...data({ places: [] }), filters: { q: 'x', status: '', favorite: false, categoryId: null } } } as any
			}).body
		);
		expect(filtered).toContain('No places match these filters.');
		expect(filtered).toContain('Clear filters');
	});
});
