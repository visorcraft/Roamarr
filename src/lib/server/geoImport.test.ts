import { test, expect, vi, beforeEach } from 'vitest';
import { deflateRawSync, crc32 } from 'node:zlib';
import { render } from 'svelte/server';

const ctx = vi.hoisted(() => ({ kit: null as never }));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

import {
	parseGeoImport,
	parseMapsUrlList,
	previewGeoImport,
	executeGeoImport,
	coordsFromMapsUrl,
	haversineM,
	GEO_IMPORT_MAX_ROWS,
	GEO_IMPORT_MAX_BYTES
} from '$lib/server/geoImport';
import { createPlace, listPlaces, createPlaceCategory } from '$lib/server/places';
import * as placesModule from '$lib/server/places';
import { resetRateLimit } from '$lib/server/rateLimit';
import { actions } from '../../routes/places/import/+page.server';
import ImportPage from '../../routes/places/import/+page.svelte';
import { places, placeCategories, placeLinks, auditLogs, users } from '$lib/server/db/mongrelSchema';
import type { KitDatabase } from '@visorcraft/mongreldb-kit';
import { makeUser } from '../../../tests/helpers';

function kitDb(): KitDatabase {
	return (ctx as { kit: KitDatabase }).kit;
}

let userId: number;

beforeEach(() => {
	const kit = kitDb();
	kit.deleteFrom(placeLinks).executeSync();
	kit.deleteFrom(places).executeSync();
	kit.deleteFrom(placeCategories).executeSync();
	kit.deleteFrom(auditLogs).executeSync();
	kit.deleteFrom(users).executeSync();
	userId = makeUser(kit).id;
});

/** Minimal ZIP writer (single deflated entry) for KMZ fixtures. */
function buildZip(entryName: string, content: string): Buffer {
	const nameBytes = Buffer.from(entryName, 'utf8');
	const data = Buffer.from(content, 'utf8');
	const compressed = deflateRawSync(data);
	const crc = crc32(data);

	const local = Buffer.alloc(30);
	local.writeUInt32LE(0x04034b50, 0);
	local.writeUInt16LE(20, 4); // version needed
	local.writeUInt16LE(0, 6); // flags
	local.writeUInt16LE(8, 8); // deflate
	local.writeUInt16LE(0, 10); // time
	local.writeUInt16LE(0, 12); // date
	local.writeUInt32LE(Number(crc), 14);
	local.writeUInt32LE(compressed.length, 18);
	local.writeUInt32LE(data.length, 22);
	local.writeUInt16LE(nameBytes.length, 26);
	local.writeUInt16LE(0, 28); // extra len

	const central = Buffer.alloc(46);
	central.writeUInt32LE(0x02014b50, 0);
	central.writeUInt16LE(20, 4); // version made by
	central.writeUInt16LE(20, 6); // version needed
	central.writeUInt16LE(0, 8); // flags
	central.writeUInt16LE(8, 10); // deflate
	central.writeUInt16LE(0, 12); // time
	central.writeUInt16LE(0, 14); // date
	central.writeUInt32LE(Number(crc), 16);
	central.writeUInt32LE(compressed.length, 20);
	central.writeUInt32LE(data.length, 24);
	central.writeUInt16LE(nameBytes.length, 28);
	// extra/comment/disk/attrs all zero (30..41)
	central.writeUInt32LE(0, 42); // local header offset

	const cdOffset = local.length + nameBytes.length + compressed.length;
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(1, 8); // entries on this disk
	eocd.writeUInt16LE(1, 10); // total entries
	eocd.writeUInt32LE(central.length + nameBytes.length, 12);
	eocd.writeUInt32LE(cdOffset, 16);

	return Buffer.concat([local, nameBytes, compressed, central, nameBytes, eocd]);
}

// ============================================================================
// Coordinate extraction from Google Maps URLs
// ============================================================================

test('coordsFromMapsUrl handles !3d/!4d, @lat,lng, and ?q= forms', () => {
	expect(
		coordsFromMapsUrl('https://www.google.com/maps/place/X/data=!3m1!4b1!4m2!3m1!1s0x0:0x0!3d48.8583!4d2.2945')
	).toEqual({ lat: 48.8583, lng: 2.2945 });
	expect(coordsFromMapsUrl('https://www.google.com/maps/@41.9028,12.4964,15z')).toEqual({
		lat: 41.9028,
		lng: 12.4964
	});
	expect(coordsFromMapsUrl('https://maps.google.com/?q=35.6812,139.7671')).toEqual({
		lat: 35.6812,
		lng: 139.7671
	});
	expect(coordsFromMapsUrl('https://maps.app.goo.gl/abc123')).toBeNull();
	expect(coordsFromMapsUrl('not a url')).toBeNull();
});

// ============================================================================
// Google Takeout CSV
// ============================================================================

test('parses a Takeout Saved CSV with quoted fields and coords in the URL', async () => {
	const csv = [
		'Title,Note,URL,Comment',
		'"Eiffel Tower","Iconic, tall","https://www.google.com/maps/place/Eiffel+Tower/data=!3d48.8583!4d2.2945","go at sunset"',
		'"Colosseum",,"https://www.google.com/maps/@41.8902,12.4922,17z",',
		'"No Coords Place","only a note","https://maps.app.goo.gl/xyz",'
	].join('\n');
	const result = await parseGeoImport('Saved.csv', Buffer.from(csv));
	expect(result.format).toBe('takeout-csv');
	expect(result.candidates).toHaveLength(3);
	expect(result.candidates[0]).toMatchObject({
		name: 'Eiffel Tower',
		lat: 48.8583,
		lng: 2.2945,
		description: 'Iconic, tall\ngo at sunset'
	});
	expect(result.candidates[1]).toMatchObject({ name: 'Colosseum', lat: 41.8902, lng: 12.4922 });
	// Rows without coords are still importable.
	expect(result.candidates[2]).toMatchObject({ name: 'No Coords Place', lat: null, lng: null });
	expect(result.candidates[2]!.sourceUrl).toBe('https://maps.app.goo.gl/xyz');
});

test('Takeout CSV tolerates missing optional columns and nameless rows', async () => {
	const csv = ['Title,URL', '"Solo",https://www.google.com/maps/@10,20,12z', ',https://x.example'].join(
		'\n'
	);
	const result = await parseGeoImport('saved.csv', Buffer.from(csv));
	expect(result.candidates).toHaveLength(1);
	expect(result.warnings).toHaveLength(1);
	expect(result.warnings[0]).toContain('no title');
});

test('Takeout CSV without a Title column is rejected', async () => {
	await expect(parseGeoImport('x.csv', Buffer.from('A,B\n1,2'))).rejects.toMatchObject({
		status: 400
	});
});

// ============================================================================
// KML / KMZ
// ============================================================================

const KML = `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2">
  <Document>
    <Placemark>
      <name>Shibuya Crossing</name>
      <description><![CDATA[Busy <b>scramble</b> & lights]]></description>
      <address>Shibuya, Tokyo</address>
      <Point><coordinates>139.7005,35.6595,0</coordinates></Point>
    </Placemark>
    <Placemark>
      <name>Mount Fuji</name>
      <Point><coordinates>138.7274,35.3606</coordinates></Point>
    </Placemark>
    <Placemark><Point><coordinates>1,2</coordinates></Point></Placemark>
  </Document>
</kml>`;

test('parses KML placemarks with CDATA and lng,lat[,alt] coordinates', async () => {
	const result = await parseGeoImport('places.kml', Buffer.from(KML));
	expect(result.format).toBe('kml');
	expect(result.candidates).toHaveLength(2);
	expect(result.candidates[0]).toMatchObject({
		name: 'Shibuya Crossing',
		lat: 35.6595,
		lng: 139.7005,
		address: 'Shibuya, Tokyo',
		description: 'Busy <b>scramble</b> & lights'
	});
	expect(result.candidates[1]).toMatchObject({ name: 'Mount Fuji', lat: 35.3606, lng: 138.7274 });
});

test('assigns the nearest named KML folder, including when the folder name follows a placemark', async () => {
	const kml = `<kml><Document><name>Trip</name>
		<Placemark><name>Arrival</name></Placemark>
		<Folder><name>Coffee &amp; Tea</name>
			<Placemark><name>Cafe</name></Placemark>
			<Folder><Placemark><name>Museum</name></Placemark><name>Culture</name></Folder>
			<Folder><Document><name>Ignored</name><Placemark><name>Bakery</name></Placemark></Document></Folder>
		</Folder>
		<Folder><name>Parks</name><Placemark><name>Garden</name></Placemark></Folder>
		<Placemark><name>Departure</name></Placemark>
	</Document></kml>`;
	const { candidates } = await parseGeoImport('places.kml', Buffer.from(kml));
	expect(candidates.map(({ name, categoryGuess }) => [name, categoryGuess])).toEqual([
		['Arrival', null],
		['Cafe', 'Coffee & Tea'],
		['Museum', 'Culture'],
		['Bakery', 'Coffee & Tea'],
		['Garden', 'Parks'],
		['Departure', null]
	]);

	const category = createPlaceCategory(userId, { name: 'Coffee & Tea', color: '#6f4e37' });
	const lookup = vi.spyOn(placesModule, 'listPlaceCategories');
	try {
		expect(executeGeoImport(userId, candidates).created).toBe(6);
		expect(lookup).toHaveBeenCalledExactlyOnceWith(userId);
		const assigned = listPlaces(userId).filter((place) => place.categoryId === category.id);
		expect(assigned.map((place) => place.name).sort()).toEqual(['Bakery', 'Cafe']);
	} finally {
		lookup.mockRestore();
	}
});

test('decodes KML XML entities once and preserves CDATA and invalid references literally', async () => {
	const kml = `<kml><Placemark>
		<name>L&#x27;Espa&#233;ce &#8217; &amp; &apos; &quot; &lt; &gt; &amp;lt; &#39; &#xE9;</name>
		<description><![CDATA[&amp; &#39; </description> </Placemark>]]> &#xD800; &#1114112; &#0;</description>
	</Placemark></kml>`;
	const { candidates } = await parseGeoImport('entities.kml', Buffer.from(kml));
	expect(candidates[0]).toMatchObject({
		name: `L'Espaéce ’ & ' " < > &lt; ' é`,
		description: '&amp; &#39; </description> </Placemark> &#xD800; &#1114112; &#0;'
	});
});

test('parses KMZ archives (zipped KML)', async () => {
	const kmz = buildZip('doc.kml', KML);
	const result = await parseGeoImport('places.kmz', kmz);
	expect(result.format).toBe('kmz');
	expect(result.candidates).toHaveLength(2);
	expect(result.candidates[0]!.name).toBe('Shibuya Crossing');
});

test('rejects a KMZ with no KML entry and corrupt archives', async () => {
	const noKml = buildZip('readme.txt', 'hello');
	await expect(parseGeoImport('x.kmz', noKml)).rejects.toMatchObject({ status: 400 });
	await expect(parseGeoImport('x.kmz', Buffer.from('not a zip at all'))).rejects.toMatchObject({
		status: 400
	});
});

test('rejects KML without named placemarks', async () => {
	await expect(
		parseGeoImport('x.kml', Buffer.from('<?xml version="1.0"?><kml><Document/></kml>'))
	).rejects.toMatchObject({ status: 400 });
});

// ============================================================================
// GeoJSON
// ============================================================================

test.each(['places.geojson', 'places'])('parses BOM-prefixed GeoJSON from %s', async (fileName) => {
	const geojson = JSON.stringify({
		type: 'FeatureCollection',
		features: [
			{
				type: 'Feature',
				geometry: { type: 'Point', coordinates: [2.2945, 48.8583] },
				properties: { name: 'Eiffel Tower', description: 'Iron lady', category: 'Culture' }
			},
			{
				type: 'Feature',
				geometry: { type: 'Point', coordinates: [12.4922, 41.8902] },
				properties: { title: 'Colosseo' }
			},
			{
				type: 'Feature',
				geometry: { type: 'LineString', coordinates: [[0, 0], [1, 1]] },
				properties: { name: 'A line' }
			},
			{
				type: 'Feature',
				geometry: { type: 'Point', coordinates: [0, 0] },
				properties: {}
			}
		]
	});
	const result = await parseGeoImport(fileName, Buffer.from(`\uFEFF${geojson}`));
	expect(result.format).toBe('geojson');
	expect(result.candidates).toHaveLength(2);
	expect(result.candidates[0]).toMatchObject({
		name: 'Eiffel Tower',
		lat: 48.8583,
		lng: 2.2945,
		categoryGuess: 'Culture'
	});
	expect(result.candidates[1]).toMatchObject({ name: 'Colosseo', lat: 41.8902 });
	expect(result.warnings).toHaveLength(2);
});

test('rejects malformed GeoJSON and non-FeatureCollection JSON', async () => {
	await expect(parseGeoImport('x.geojson', Buffer.from('not json'))).rejects.toMatchObject({
		status: 400
	});
	await expect(
		parseGeoImport('x.geojson', Buffer.from('{"type":"Feature","geometry":null}'))
	).rejects.toMatchObject({ status: 400 });
});

// ============================================================================
// URL list
// ============================================================================

test('parses pasted Google Maps links, one per line', () => {
	const text = [
		'https://www.google.com/maps/place/Eiffel+Tower/@48.8583,2.2945,17z',
		'https://maps.app.goo.gl/shortlink',
		'not a url'
	].join('\n');
	const result = parseMapsUrlList(text);
	expect(result.candidates).toHaveLength(2);
	expect(result.candidates[0]).toMatchObject({ name: 'Eiffel Tower', lat: 48.8583, lng: 2.2945 });
	// Short links carry no coords and no name slug; still importable via hostname label.
	expect(result.candidates[1]).toMatchObject({
		name: 'maps.app.goo.gl',
		lat: null,
		sourceUrl: 'https://maps.app.goo.gl/shortlink'
	});
	expect(result.warnings).toHaveLength(1);
});

// ============================================================================
// Caps
// ============================================================================

test('enforces the 20 MB file cap', async () => {
	const big = Buffer.alloc(20 * 1024 * 1024 + 1, 0x61);
	await expect(parseGeoImport('big.csv', big)).rejects.toMatchObject({ status: 400 });
});

test('enforces the 10k row cap', async () => {
	const header = 'Title,URL\n';
	const row = '"Place",https://www.google.com/maps/@10,20,12z\n';
	const csv = header + row.repeat(GEO_IMPORT_MAX_ROWS + 1);
	await expect(parseGeoImport('many.csv', Buffer.from(csv))).rejects.toMatchObject({
		status: 400
	});
});

// ============================================================================
// Duplicate detection
// ============================================================================

test('preview flags duplicates by exact name and by 50 m proximity', () => {
	createPlace(userId, { name: 'Eiffel Tower', lat: 48.8583, lng: 2.2945 });
	createPlace(userId, { name: 'Far Away', lat: 0, lng: 0 });

	const rows = previewGeoImport(userId, [
		{ name: 'eiffel tower', lat: null, lng: null }, // name match (case-insensitive)
		{ name: 'Tour Eiffel', lat: 48.85835, lng: 2.29455 }, // ~7 m away
		{ name: 'Fresh Place', lat: 40.4168, lng: -3.7038 },
		{ name: 'Fresh Place', lat: 40.4168, lng: -3.7038 } // in-file duplicate
	]);
	expect(rows[0]!.duplicate).toBe(true);
	expect(rows[0]!.duplicateReason).toContain('Eiffel Tower');
	expect(rows[1]!.duplicate).toBe(true);
	expect(rows[1]!.duplicateReason).toContain('Within 50 m');
	expect(rows[2]!.duplicate).toBe(false);
	expect(rows[3]!.duplicate).toBe(true);
	expect(rows[3]!.duplicateReason).toContain('row 3');
});

test('preview does not match places owned by other users', () => {
	const otherId = makeUser(kitDb()).id;
	createPlace(otherId, { name: 'Their Place', lat: 48.8583, lng: 2.2945 });
	const rows = previewGeoImport(userId, [{ name: 'Their Place', lat: 48.8583, lng: 2.2945 }]);
	expect(rows[0]!.duplicate).toBe(false);
});

test('preview prioritizes existing names and chooses the earliest accepted batch match', () => {
	createPlace(userId, { name: 'A close place', lat: 0, lng: 0 });
	createPlace(userId, { name: 'B exact place' });
	createPlace(userId, { name: 'b exact place' });
	const firstExact = listPlaces(userId).find((place) => place.name.toLowerCase() === 'b exact place')!;
	const rows = previewGeoImport(userId, [
		{ name: 'B EXACT PLACE', lat: 0, lng: 0 },
		{ name: 'Early coordinates', lat: 1, lng: 1 },
		{ name: 'Shared name', lat: 2, lng: 2 },
		{ name: 'Shared name', lat: 1, lng: 1 },
		{ name: 'Early coordinates', lat: 2, lng: 2 },
		{ name: 'Rejected name', lat: 1, lng: 1 },
		{ name: 'Rejected name', lat: 3, lng: 3 }
	]);
	expect(rows.map((row) => row.duplicateReason)).toEqual([
		`Matches existing place "${firstExact.name}"`,
		null,
		null,
		'Duplicates row 2 ("Early coordinates") in this import',
		'Duplicates row 2 ("Early coordinates") in this import',
		'Duplicates row 2 ("Early coordinates") in this import',
		null
	]);
});

test('haversine distance stays finite for antipodal coordinates', () => {
	expect(haversineM(37.3, 0, -37.3, 180)).toBeCloseTo(Math.PI * 6_371_000, 0);
});

test('preview finds nearby places across widened longitude cells, the antimeridian, and the pole', () => {
	createPlace(userId, { name: 'Reykjavik', lat: 64.15, lng: -21.99999 });
	createPlace(userId, { name: 'Date Line', lat: 0, lng: 179.9998 });
	const rows = previewGeoImport(userId, [
		{ name: 'Iceland', lat: 64.15, lng: -22.00101 },
		{ name: 'Across Date Line', lat: 0, lng: -179.9998 },
		{ name: 'Polar point', lat: 89.9999, lng: 0 },
		{ name: 'Across the pole', lat: 89.9999, lng: 180 },
		{ name: 'Outside radius', lat: 64.15, lng: -22.0012 }
	]);
	expect(rows.map((row) => row.duplicateReason)).toEqual([
		'Within 50 m of existing place "Reykjavik"',
		'Within 50 m of existing place "Date Line"',
		null,
		'Duplicates row 3 ("Polar point") in this import',
		null
	]);
});

test('previews 5,000 candidates against 5,000 existing places in under one second', () => {
	const base = createPlace(userId, { name: 'Base place', lat: 0, lng: 0 });
	const existing = Array.from({ length: 5_000 }, (_, i) => ({
		...base, id: i + 1, name: `Existing ${i}`, lng: i * 0.002
	}));
	const candidates = existing.map(({ lng }, i) => ({
		name: `Candidate ${i}`,
		lat: i % 2,
		lng
	}));
	const lookup = vi.spyOn(placesModule, 'listPlaces').mockReturnValue(existing);
	try {
		const start = performance.now();
		const rows = previewGeoImport(userId, candidates);
		expect(performance.now() - start).toBeLessThan(1_000);
		expect(rows.map((row) => row.duplicateReason)).toEqual(
			existing.map((place, i) => i % 2 ? null : `Within 50 m of existing place "${place.name}"`)
		);
	} finally {
		lookup.mockRestore();
	}
});

// ============================================================================
// Execute
// ============================================================================

test('executeGeoImport creates places, skips duplicates, and writes an audit row', () => {
	createPlace(userId, { name: 'Existing', lat: 48.8583, lng: 2.2945 });
	const result = executeGeoImport(
		userId,
		[
			{ name: 'Existing', lat: null, lng: null },
			{ name: 'Brand New', lat: 40.4168, lng: -3.7038, address: 'Madrid', sourceUrl: 'https://www.google.com/maps/@40.4168,-3.7038,15z' }
		],
		{ skipDuplicates: true }
	);
	expect(result.created).toBe(1);
	expect(result.skippedDuplicates).toBe(1);
	expect(result.errors).toHaveLength(0);

	const all = listPlaces(userId);
	expect(all).toHaveLength(2);
	const created = all.find((p) => p.name === 'Brand New')!;
	expect(created.lat).toBeCloseTo(40.4168);
	// The source URL became a place link.
	const links = kitDb()
		.selectFrom(placeLinks)
		.executeSync()
		.filter((l) => Number(l.place_id) === created.id);
	expect(links).toHaveLength(1);
	expect(links[0]!.url).toContain('google.com/maps');

	const logs = kitDb().selectFrom(auditLogs).executeSync();
	const importLog = logs.filter((l) => l.action === 'places_import');
	expect(importLog).toHaveLength(1);
});

test('executeGeoImport with skipDuplicates off imports duplicates too', () => {
	createPlace(userId, { name: 'Existing', lat: 48.8583, lng: 2.2945 });
	const result = executeGeoImport(userId, [{ name: 'Existing', lat: 1, lng: 1 }], {
		skipDuplicates: false
	});
	expect(result.created).toBe(1);
	expect(result.skippedDuplicates).toBe(0);
	expect(listPlaces(userId)).toHaveLength(2);
});

test('executeGeoImport applies a bulk category and resolves category guesses', () => {
	const cat = createPlaceCategory(userId, { name: 'Coffee', color: '#6f4e37' });
	const bulk = createPlaceCategory(userId, { name: 'Bulk', color: '#000000' });

	const guessed = executeGeoImport(userId, [{ name: 'Cafe A', lat: 1, lng: 1, categoryGuess: 'coffee' }]);
	const forced = executeGeoImport(
		userId,
		[{ name: 'Cafe B', lat: 2, lng: 2, categoryGuess: 'coffee' }],
		{ categoryId: bulk.id }
	);
	expect(guessed.created).toBe(1);
	expect(forced.created).toBe(1);
	const all = listPlaces(userId);
	expect(all.find((p) => p.name === 'Cafe A')!.categoryId).toBe(cat.id);
	expect(all.find((p) => p.name === 'Cafe B')!.categoryId).toBe(bulk.id);
});

test('executeGeoImport collects per-row errors without aborting the batch', () => {
	const result = executeGeoImport(userId, [
		{ name: 'Good', lat: 1, lng: 1 },
		{ name: 'Bad coords', lat: 200, lng: 1 } // invalid latitude
	]);
	expect(result.created).toBe(1);
	expect(result.errors).toHaveLength(1);
	expect(result.errors[0]!.name).toBe('Bad coords');
});

test('parseGeoImport preserves embedded newlines inside quoted Takeout CSV notes and comments', async () => {
	const csv = [
		'Title,Note,URL,Comment',
		'"Cafe ""Lumiere""","Line one\nLine two","https://www.google.com/maps/place/@48.8566,2.3522","Comment A\nComment B"',
		'"Second Place",,"https://www.google.com/maps/place/@35.6762,139.6503",'
	].join('\n');
	const result = await parseGeoImport('Saved.csv', Buffer.from(csv));
	expect(result.format).toBe('takeout-csv');
	expect(result.candidates).toHaveLength(2);
	expect(result.warnings).toHaveLength(0);
	expect(result.candidates[0]!.name).toBe('Cafe "Lumiere"');
	expect(result.candidates[0]!.description).toContain('Line one\nLine two');
	expect(result.candidates[0]!.description).toContain('Comment A\nComment B');
});

test('parseGeoImport rejects KMZ archives whose KML entry exceeds GEO_IMPORT_MAX_BYTES without loading unbounded memory', async () => {
	const kmz = buildZip('doc.kml', ' '.repeat(GEO_IMPORT_MAX_BYTES + 1024));
	await expect(parseGeoImport('bomb.kmz', kmz)).rejects.toMatchObject({ status: 400 });
});

test('preview and confirm consume the same places import rate limit', async () => {
	const ip = '192.0.2.19';
	resetRateLimit(ip, 'places:import');
	const event = () => ({
		request: new Request('http://localhost/places/import', { method: 'POST', body: new FormData() }),
		locals: { user: { id: userId } },
		getClientAddress: () => ip
	}) as Parameters<typeof actions.confirm>[0];

	try {
		for (let i = 0; i < 9; i++) {
			await expect(actions.preview!(event())).resolves.toMatchObject({ status: 400 });
		}
		await expect(actions.confirm!(event())).resolves.toMatchObject({ status: 400 });
		const response = {
			status: 429,
			data: { error: 'Too many attempts. Try again later.', retryAfter: expect.any(Number) }
		};
		await expect(actions.confirm!(event())).resolves.toMatchObject(response);
		await expect(actions.preview!(event())).resolves.toMatchObject(response);
	} finally {
		resetRateLimit(ip, 'places:import');
	}
});

test('preview SSR renders selection and duplicate details with an empty confirm payload', () => {
	const { body } = render(ImportPage, {
		props: {
			data: { categories: [] } as unknown as Parameters<typeof ImportPage>[1]['data'],
			form: {
				sourceName: 'Test file',
				format: 'kml',
				parseWarnings: [],
				preview: [{
					index: 0,
					name: 'Duplicate place',
					lat: null,
					lng: null,
					duplicate: true,
					duplicateReason: 'Within 50 m of an existing place',
					warnings: []
				}]
			}
		}
	});
	expect(body).toMatch(/<th>\s*<input\b[^>]*type="checkbox"[^>]*aria-label="Select all places"/);
	expect(body).toMatch(/<span[^>]*>Within 50 m of an existing place<\/span>/);
	expect(body).toMatch(/<input\b[^>]*type="hidden"[^>]*name="rows"[^>]*value="\[\]"/);
});
