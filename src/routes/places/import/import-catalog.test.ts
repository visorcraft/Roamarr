import { describe, it, expect, vi } from 'vitest';
import { render } from 'svelte/server';
import { m } from '$lib/paraglide/messages';
import Page from './+page.svelte';

vi.mock('$app/forms', () => ({ enhance: () => {} }));

const withoutComments = (html: string) => html.replace(/<!--[\s\S]*?-->/g, '');
/** Rendered text with tags dropped and whitespace collapsed, as a browser shows it. */
const text = (html: string) =>
	withoutComments(html)
		.replace(/<[^>]+>/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();

/** Markup with comments dropped, whitespace between tags removed and other runs collapsed. */
const tight = (html: string) =>
	withoutComments(html)
		.replace(/>\s+</g, '><')
		.replace(/\s+/g, ' ');

const data = { categories: [{ id: 1, name: 'Museums' }] };

function previewRow(index: number, extra: Record<string, unknown> = {}) {
	return {
		index,
		name: `Place ${index}`,
		lat: 48.8583,
		lng: 2.2945,
		address: null,
		description: null,
		sourceUrl: 'https://www.google.com/maps/place/x',
		categoryGuess: null,
		duplicate: false,
		duplicateReason: null,
		warnings: [],
		...extra
	};
}

describe('places import catalog', () => {
	const expectedMessages: Record<string, string> = {
		page_title_places_import: 'Import places',
		places_import_back: 'Back to places',
		places_import_subtitle:
			'Import saved places from Google Takeout (CSV), KML/KMZ, GeoJSON, or pasted Google Maps links.',
		places_import_file_label: 'File',
		places_import_file_help:
			'Google Takeout “Saved” CSV, KML/KMZ, or a GeoJSON FeatureCollection. Up to 20 MB and 10,000 rows.',
		places_import_urls_label: '…or paste Google Maps links',
		places_import_urls_placeholder: 'https://www.google.com/maps/place/… (one per line)',
		places_import_preview_submit: 'Preview import',
		places_import_select_all: 'Select all places',
		places_import_col_include: 'Include',
		places_import_col_name: 'Name',
		places_import_col_coordinates: 'Coordinates',
		places_import_col_notes: 'Notes',
		places_import_source_link: 'Source link',
		places_import_duplicate: 'Duplicate',
		places_import_category_label: 'Assign category',
		places_import_category_keep: 'Keep as parsed',
		places_import_skip_duplicates: 'Skip duplicates',
		places_import_start_over: 'Start over',
		places_import_go_to_places: 'Go to places',
		places_import_source_pasted: 'Pasted links',
		places_import_error_file_too_large: 'Import file must be 20 MB or smaller.',
		places_import_error_no_input: 'Choose a file or paste Google Maps links.',
		places_import_error_parse_failed: 'Could not parse the import.',
		common_error_rate_limited: 'Too many attempts. Try again later.'
	};

	it.each(Object.entries(expectedMessages))('catalog message %s matches the English string', (key, expected) => {
		const fn = (m as Record<string, (i?: unknown) => string>)[key];
		expect(typeof fn).toBe('function');
		expect(fn()).toBe(expected);
	});

	it.each([
		[1, 'Preview — 1 row from Saved.csv', '1 possible duplicate detected', 'Import 1 place', 'Imported 1 place', '— skipped 1 duplicate'],
		[2, 'Preview — 2 rows from Saved.csv', '2 possible duplicates detected', 'Import 2 places', 'Imported 2 places', '— skipped 2 duplicates']
	] as const)('plural messages for %i keep the English forms', (count, preview, duplicates, submit, imported, skipped) => {
		expect(m.places_import_preview_title({ count, source: 'Saved.csv' })).toBe(preview);
		expect(m.places_import_duplicates_found({ count })).toBe(
			`${duplicates} (exact name or within 50 m of an existing place).`
		);
		expect(m.places_import_submit({ count })).toBe(submit);
		expect(m.places_import_result_imported({ count })).toBe(imported);
		expect(m.places_import_result_skipped({ count })).toBe(skipped);
	});

	it('other parameterized messages keep the English wording', () => {
		expect(m.places_import_parse_warnings({ count: 3 })).toBe('3 parse warning(s):');
		expect(m.places_import_parse_warnings_more({ count: 5 })).toBe('…and 5 more');
		expect(m.places_import_include_row({ name: 'Louvre' })).toBe('Include Louvre');
		expect(m.places_import_result_failed({ count: 2 })).toBe('2 row(s) failed:');
		expect(m.places_import_result_row_error({ row: 3, name: 'Louvre', message: 'bad' })).toBe(
			'Row 3 (“Louvre”): bad'
		);
	});

	it('renders the upload form from the catalog', () => {
		const body = withoutComments(render(Page, { props: { data } as any }).body);
		expect(body).toContain('<h1 class="page-title">Import places</h1>');
		expect(body).toContain('placeholder="https://www.google.com/maps/place/… (one per line)"');
		expect(text(body)).toContain(
			'Google Takeout “Saved” CSV, KML/KMZ, or a GeoJSON FeatureCollection. Up to 20 MB and 10,000 rows.'
		);
		expect(text(body)).toContain('Back to places Import places');
		expect(text(body)).toContain('Preview import');
	});

	it('renders a preview from the catalog', () => {
		const form = {
			preview: [previewRow(0, { duplicate: true }), previewRow(1)],
			format: 'takeout-csv',
			parseWarnings: Array.from({ length: 21 }, (_, i) => `w${i}`),
			sourceName: 'Saved.csv'
		};
		const body = withoutComments(render(Page, { props: { data, form } as any }).body);
		const shown = text(body);
		expect(shown).toContain('Preview — 2 rows from Saved.csv');
		expect(shown).toContain('1 possible duplicate detected (exact name or within 50 m of an existing place).');
		expect(shown).toContain('21 parse warning(s):');
		expect(shown).toContain('…and 1 more');
		expect(body).toContain('aria-label="Select all places"');
		expect(body).toContain('aria-label="Include Place 1"');
		expect(shown).toContain('Include Name Coordinates Notes');
		expect(body).toContain('>Duplicate</span>');
		expect(body).toContain('>Source link</a>');
		expect(shown).toContain('Assign category Keep as parsed Museums');
		expect(shown).toContain('Skip duplicates');
		expect(shown).toContain('Start over');
		// The effect that pre-selects rows does not run on the server, so nothing is included yet.
		expect(shown).toContain('Import 0 places');
	});

	it('renders the import result from the catalog', () => {
		const form = {
			imported: { created: 2, skippedDuplicates: 1, errors: [{ index: 2, name: 'Louvre', message: 'bad' }] }
		};
		const body = render(Page, { props: { data, form } as any }).body;
		const shown = text(body);
		expect(tight(body)).toContain('<p>Imported 2 places — skipped 1 duplicate.</p>');
		expect(shown).toContain('1 row(s) failed:');
		expect(shown).toContain('Row 3 (“Louvre”): bad');
		expect(shown).toContain('Go to places');
	});

	it('puts the full stop right after the count when nothing was skipped', () => {
		const form = { imported: { created: 1, skippedDuplicates: 0, errors: [] } };
		const body = render(Page, { props: { data, form } as any }).body;
		expect(tight(body)).toContain('<p>Imported 1 place.</p>');
	});
});
