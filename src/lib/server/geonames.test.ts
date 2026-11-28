import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { afterEach, test, expect, vi } from 'vitest';
import { eq } from '@visorcraft/mongreldb-kit';
import unzipper from 'unzipper';

const ctx = vi.hoisted(() => ({ kit: null as never }));
vi.mock('./db', async () => {
	const { freshDb } = await import('../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

import {
	bulkInsertCities,
	importCitiesFromReadable,
	importCitiesFromUrl,
	parseAdmin1Line,
	parseCities1000Line
} from './geonames';
import { geonamesCities } from './db/mongrelSchema';
import { getCityByGeoNameId, listAdmin1ForCountry } from './repositories/travelDataRepo';

// GeoNames fields: id,name,ascii,alt,lat,lng,fclass,fcode,cc,cc2,admin1,admin2,...
const SAMPLE_LINE =
	'2988507\tParis\tParis\t\t48.8534\t2.3488\tP\tPPLC\tFR\t\t11\t75\t\t\t2161000\t\t\tEurope/Paris\t2024-01-01';

// Single-entry ZIP containing SAMPLE_LINE as cities1000.txt.
const SAMPLE_ZIP = Buffer.from(
	'UEsDBBQAAAAIAAAAIQBPV0e6TAAAAFgAAAAOAAAAY2l0aWVzMTAwMC50eHQtyyEOgDAMBVD9D7PRdi0rmoBCNNwAgUBBRrg/AsxzTwZ3o4rY2nH/Qj27FYXkou4IRCwj5hVgRjUAwj0TEYDpaee1d98UEk3EifgFUEsBAhQDFAAAAAgAAAAhAE9XR7pMAAAAWAAAAA4AAAAAAAAAAAAAAIABAAAAAGNpdGllczEwMDAudHh0UEsFBgAAAAABAAEAPAAAAHgAAAAAAA==',
	'base64'
);

async function geonamesTempDirs() {
	return (await readdir(tmpdir())).filter((name) => name.startsWith('roamarr-geonames-')).sort();
}

afterEach(() => vi.restoreAllMocks());

test('parseCities1000Line extracts required fields including admin1', () => {
	const row = parseCities1000Line(SAMPLE_LINE);
	expect(row).not.toBeNull();
	expect(row!.geonameId).toBe(2988507);
	expect(row!.name).toBe('Paris');
	expect(row!.asciiName).toBe('Paris');
	expect(row!.countryCode).toBe('FR');
	expect(row!.admin1Code).toBe('11');
	expect(row!.lat).toBe(48.8534);
	expect(row!.lng).toBe(2.3488);
	expect(row!.population).toBe(2161000);
	expect(row!.timezone).toBe('Europe/Paris');
});

test('parseCities1000Line returns null for malformed lines', () => {
	expect(parseCities1000Line('')).toBeNull();
	expect(parseCities1000Line('# comment')).toBeNull();
	expect(parseCities1000Line('1\tOnlyName')).toBeNull();
});

test('parseAdmin1Line extracts country.admin1 labels', () => {
	const row = parseAdmin1Line('US.TX\tTexas\tTexas\t4736286');
	expect(row).toEqual({
		countryCode: 'US',
		admin1Code: 'TX',
		name: 'Texas',
		asciiName: 'Texas'
	});
	expect(parseAdmin1Line('# comment')).toBeNull();
	expect(parseAdmin1Line('badline')).toBeNull();
});

test('parseCities1000Line rejects invalid numbers', () => {
	expect(parseCities1000Line('1\tX\tX\t\tx\t2.0\tP\tPPLC\tFR\t\t\t11\t\t\t100\t\t\tEurope/Paris')).toBeNull();
	expect(parseCities1000Line('1\tX\tX\t\t1.0\ty\tP\tPPLC\tFR\t\t\t11\t\t\t100\t\t\tEurope/Paris')).toBeNull();
	expect(parseCities1000Line('1\tX\tX\t\t1.0\t2.0\tP\tPPLC\tFR\t\t\t11\t\t\tbadpop\t\t\tEurope/Paris')).toBeNull();
});

test('bulkInsertCities replaces existing data and inserts rows', () => {
	const kit = (ctx as { kit: import('@visorcraft/mongreldb-kit').KitDatabase }).kit;
	kit
		.insertInto(geonamesCities)
		.values({ geoname_id: BigInt(1), name: 'Old', ascii_name: 'Old', country_code: 'XX', lat: 0, lng: 0 })
		.executeSync();

	const imported = bulkInsertCities([
		{
			geonameId: 2988507,
			name: 'Paris',
			asciiName: 'Paris',
			countryCode: 'FR',
			lat: 48.8534,
			lng: 2.3488,
			population: 2161000,
			timezone: 'Europe/Paris'
		}
	]);

	expect(imported).toBe(1);
	const count = kit.selectFrom(geonamesCities).selectCount().executeSync();
	expect(count).toBe(1n);
	const row = kit.selectFrom(geonamesCities).where(eq(geonamesCities.geoname_id, BigInt(2988507))).executeSync()[0];
	expect(row?.name).toBe('Paris');
});


test('city import preserves alternate names', () => {
	const row = parseCities1000Line(SAMPLE_LINE.replace('Paris\tParis\t\t', 'Paris\tParis\tParís,Parigi,巴黎\t'))!;
	expect(row.alternateNames).toBe('París,Parigi,巴黎');
	bulkInsertCities([row]);
	const stored = (ctx as { kit: import('@visorcraft/mongreldb-kit').KitDatabase }).kit
		.selectFrom(geonamesCities).where(eq(geonamesCities.geoname_id, BigInt(row.geonameId))).executeSync()[0];
	expect(stored.alternate_names).toBe(row.alternateNames);
});

test.each([
	{ description: 'declared size exceeds the limit', declaredSize: SAMPLE_LINE.length, streamsEntry: false },
	{ description: 'stream exceeds the declared size', declaredSize: 16, streamsEntry: true }
])('rejects oversized city text and removes temp directories when $description', async ({
	declaredSize,
	streamsEntry
}) => {
	const before = await geonamesTempDirs();
	const openArchive = unzipper.Open.custom;
	const archiveStreams: Readable[] = [];
	let entryStream: ReturnType<typeof vi.spyOn> | undefined;
	vi.spyOn(unzipper.Open, 'custom').mockImplementation(async (source) => {
		const directory = await openArchive({
			...source,
			stream(start, length) {
				const stream = source.stream(start, length);
				archiveStreams.push(stream);
				return stream;
			}
		});
		const [entry] = directory.files;
		entry.uncompressedSize = declaredSize;
		entryStream = vi.spyOn(entry, 'stream');
		return directory;
	});
	const fetchMock = vi.spyOn(globalThis, 'fetch');

	await expect(
		importCitiesFromReadable(Readable.from([SAMPLE_ZIP]), { maxTxtBytes: 16 })
	).rejects.toThrow('cities1000.txt exceeds the 16-byte limit');
	expect(entryStream?.mock.calls).toHaveLength(streamsEntry ? 1 : 0);
	expect(archiveStreams.every((stream) => stream.closed)).toBe(true);
	expect(await geonamesTempDirs()).toEqual(before);
	expect(fetchMock).not.toHaveBeenCalled();
});

test('rejects an oversized zip stream and removes its temp directory', async () => {
	const before = await geonamesTempDirs();
	const openArchive = vi.spyOn(unzipper.Open, 'custom');
	const zip = Readable.from([SAMPLE_ZIP.subarray(0, 16), SAMPLE_ZIP.subarray(16)]);

	await expect(importCitiesFromReadable(zip, { maxZipBytes: 16 })).rejects.toThrow(
		'cities1000.zip exceeds the 16-byte limit'
	);
	expect(zip.destroyed).toBe(true);
	expect(openArchive).not.toHaveBeenCalled();
	expect(await geonamesTempDirs()).toEqual(before);
});

test.each([
	{ contentLength: '100', expectedReads: 0 },
	{ contentLength: undefined, expectedReads: 2 },
	{ contentLength: '32', expectedReads: 2 }
])('cancels oversized admin1 responses and still imports cities ($contentLength)', async ({
	contentLength,
	expectedReads
}) => {
	const cancel = vi.fn();
	const chunks = ['US.TX\tTexas\tTexas\t4736286\n', '# This chunk puts the response over the limit\n'];
	const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
		const chunk = chunks.shift();
		if (chunk === undefined) controller.close();
		else controller.enqueue(Buffer.from(chunk));
	});
	const body = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
	const headers = contentLength === undefined ? undefined : { 'content-length': contentLength };
	vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, { headers }));

	await expect(
		importCitiesFromReadable(Readable.from([SAMPLE_ZIP]), { maxAdmin1Bytes: 32 })
	).resolves.toEqual({ imported: 1 });
	expect(pull).toHaveBeenCalledTimes(expectedReads);
	expect(cancel).toHaveBeenCalledOnce();
	expect(listAdmin1ForCountry('US')).toEqual([]);
	expect(getCityByGeoNameId(2988507)?.name).toBe('Paris');
});

test('imports valid GeoNames city and admin1 downloads', async () => {
	vi.spyOn(globalThis, 'fetch')
		.mockResolvedValueOnce(new Response(new Uint8Array(SAMPLE_ZIP)))
		.mockResolvedValueOnce(new Response('FR.11\tÎle-de-France\tIle-de-France\t3012874\n'));

	await expect(importCitiesFromUrl()).resolves.toEqual({ imported: 1 });
	expect(getCityByGeoNameId(2988507)?.name).toBe('Paris');
	expect(listAdmin1ForCountry('FR')).toEqual([
		{ countryCode: 'FR', admin1Code: '11', name: 'Île-de-France', asciiName: 'Ile-de-France' }
	]);
});
