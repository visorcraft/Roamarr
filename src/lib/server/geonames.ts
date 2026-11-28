import { createReadStream, createWriteStream, type ReadStream } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createInterface } from 'node:readline';
import unzipper from 'unzipper';
import {
	importAdmin1Batch,
	importCitiesBatch,
	ensureAdmin1LabelsFromCities,
	type GeonamesAdmin1Row,
	type GeonamesCityRow
} from './repositories/travelDataRepo';
import { updateSettings } from './settings';
import { nowIso } from './tz';

export type { GeonamesCityRow };
export const GEONAMES_DOWNLOAD_URL = 'https://download.geonames.org/export/dump/cities1000.zip';
export const GEONAMES_ADMIN1_URL = 'https://download.geonames.org/export/dump/admin1CodesASCII.txt';
export const MAX_CITIES_ZIP_BYTES = 64 * 1024 * 1024;
export const MAX_CITIES_TXT_BYTES = 128 * 1024 * 1024;
export const MAX_ADMIN1_BYTES = 10 * 1024 * 1024;
const IMPORT_TIMEOUT_MS = 5 * 60 * 1000;

interface GeonamesImportLimits {
	maxZipBytes?: number;
	maxTxtBytes?: number;
	maxAdmin1Bytes?: number;
}

function limitBytes(maxBytes: number, message: string): Transform {
	let total = 0;
	return new Transform({
		transform(chunk: Buffer, _encoding, callback) {
			total += chunk.byteLength;
			if (total > maxBytes) return callback(new Error(message));
			callback(null, chunk);
		}
	});
}

export function parseCities1000Line(line: string): GeonamesCityRow | null {
	const trimmed = line.trim();
	if (!trimmed || trimmed.startsWith('#')) return null;
	const parts = trimmed.split('\t');
	if (parts.length < 5) return null;
	const geonameId = Number(parts[0]);
	const name = parts[1];
	const asciiName = parts[2];
	const countryCode = parts[8];
	// admin1 code is field 10 (0-based index 10) in the GeoNames dump
	const admin1Code = (parts[10] ?? '').trim() || null;
	const lat = Number(parts[4]);
	const lng = Number(parts[5]);
	const populationRaw = parts[14];
	const population = populationRaw ? Number(populationRaw) : null;
	const timezone = parts[17] || null;
	if (
		!Number.isFinite(geonameId) ||
		!name ||
		!asciiName ||
		!countryCode ||
		!Number.isFinite(lat) ||
		!Number.isFinite(lng) ||
		(population !== null && !Number.isFinite(population))
	) {
		return null;
	}
	return { geonameId, name, asciiName, alternateNames: parts[3] || null, countryCode, admin1Code, lat, lng, population, timezone };
}

/** Parse admin1CodesASCII.txt lines: `US.TX\tTexas\tTexas\tgeonameId` */
export function parseAdmin1Line(line: string): GeonamesAdmin1Row | null {
	const trimmed = line.trim();
	if (!trimmed || trimmed.startsWith('#')) return null;
	const parts = trimmed.split('\t');
	if (parts.length < 2) return null;
	const compound = parts[0]!;
	const dot = compound.indexOf('.');
	if (dot <= 0) return null;
	const countryCode = compound.slice(0, dot).toUpperCase();
	const admin1Code = compound.slice(dot + 1);
	const name = parts[1]!;
	const asciiName = parts[2] || name;
	if (!countryCode || !admin1Code || !name) return null;
	return { countryCode, admin1Code, name, asciiName };
}

export function bulkInsertCities(cities: GeonamesCityRow[]): number {
	const n = importCitiesBatch(cities);
	ensureAdmin1LabelsFromCities();
	return n;
}

async function importCitiesFromTextFile(txtPath: string): Promise<{ imported: number }> {
	const cities: GeonamesCityRow[] = [];
	const rl = createInterface({
		input: createReadStream(txtPath),
		crlfDelay: Infinity
	});

	try {
		for await (const line of rl) {
			const city = parseCities1000Line(line);
			if (city) cities.push(city);
		}
	} finally {
		rl.close();
	}

	return { imported: bulkInsertCities(cities) };
}

async function importAdmin1FromText(text: string): Promise<number> {
	const rows: GeonamesAdmin1Row[] = [];
	for (const line of text.split(/\r?\n/)) {
		const row = parseAdmin1Line(line);
		if (row) rows.push(row);
	}
	return importAdmin1Batch(rows);
}

async function importAdmin1LabelsFromUrl(maxBytes = MAX_ADMIN1_BYTES): Promise<number> {
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), IMPORT_TIMEOUT_MS);
	try {
		const res = await fetch(GEONAMES_ADMIN1_URL, { redirect: 'follow', signal: controller.signal });
		if (!res.body) return 0;
		if (!res.ok || Number(res.headers.get('content-length')) > maxBytes) {
			await res.body.cancel();
			return 0;
		}

		const reader = res.body.getReader();
		const decoder = new TextDecoder();
		let total = 0;
		let text = '';
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				total += value.byteLength;
				if (total > maxBytes) {
					await reader.cancel();
					return 0;
				}
				text += decoder.decode(value, { stream: true });
			}
		} finally {
			reader.releaseLock();
		}
		return await importAdmin1FromText(text + decoder.decode());
	} catch {
		return 0;
	} finally {
		clearTimeout(timeout);
	}
}

async function importCitiesFromZipFile(
	zipPath: string,
	maxTxtBytes = MAX_CITIES_TXT_BYTES
): Promise<{ imported: number }> {
	const extractDir = await mkdtemp(path.join(tmpdir(), 'roamarr-geonames-extract-'));
	const archiveStreams = new Set<ReadStream>();
	try {
		// Stopping the entry stream early does not close unzipper's archive readers.
		const directory = await unzipper.Open.custom({
			size: async () => (await stat(zipPath)).size,
			stream(start, length) {
				const stream = createReadStream(zipPath, { start, end: length ? start + length : undefined });
				archiveStreams.add(stream);
				stream.once('close', () => archiveStreams.delete(stream));
				return stream;
			}
		});
		const entry = directory.files.find((f) => f.path === 'cities1000.txt');
		if (!entry) {
			throw new Error('cities1000.txt not found in archive');
		}

		const sizeError = `cities1000.txt exceeds the ${maxTxtBytes}-byte limit`;
		if (Number.isFinite(entry.uncompressedSize) && entry.uncompressedSize > maxTxtBytes) {
			throw new Error(sizeError);
		}
		const txtPath = path.join(extractDir, 'cities1000.txt');
		await pipeline(entry.stream(), limitBytes(maxTxtBytes, sizeError), createWriteStream(txtPath));
		return await importCitiesFromTextFile(txtPath);
	} finally {
		await Promise.all(
			[...archiveStreams].map((stream) => new Promise<void>((resolve) => stream.close(() => resolve())))
		);
		await rm(extractDir, { recursive: true, force: true });
	}
}

export async function importCitiesFromReadable(
	readable: Readable,
	limits?: GeonamesImportLimits
): Promise<{ imported: number }> {
	const maxZipBytes = limits?.maxZipBytes ?? MAX_CITIES_ZIP_BYTES;
	const tempDir = await mkdtemp(path.join(tmpdir(), 'roamarr-geonames-'));
	try {
		const zipPath = path.join(tempDir, 'cities1000.zip');
		await pipeline(
			readable,
			limitBytes(maxZipBytes, `cities1000.zip exceeds the ${maxZipBytes}-byte limit`),
			createWriteStream(zipPath)
		);
		const result = await importCitiesFromZipFile(zipPath, limits?.maxTxtBytes);
		// Best-effort labels (network may be unavailable for offline zip upload)
		await importAdmin1LabelsFromUrl(limits?.maxAdmin1Bytes);
		ensureAdmin1LabelsFromCities();
		return result;
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
}

export async function importCitiesFromUrl(
	url = GEONAMES_DOWNLOAD_URL,
	limits?: GeonamesImportLimits
): Promise<{ imported: number }> {
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), IMPORT_TIMEOUT_MS);
	try {
		const res = await fetch(url, { redirect: 'follow', signal: controller.signal });
		if (!res.ok) throw new Error(`GeoNames download failed: ${res.status} ${res.statusText}`);
		if (!res.body) throw new Error('GeoNames download returned no body');
		const result = await importCitiesFromReadable(
			// Node/DOM ReadableStream types differ; cast is required.
			Readable.fromWeb(res.body as unknown as import('node:stream/web').ReadableStream),
			limits
		);
		updateSettings({ mapsEnabled: true, mapsGeonamesImportedAt: nowIso() });
		return result;
	} finally {
		clearTimeout(timeout);
	}
}
