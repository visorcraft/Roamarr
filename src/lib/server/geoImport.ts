// Geo import: parse external saved-place formats (Google Takeout "Saved" CSV,
// KML, KMZ, GeoJSON, pasted Google Maps links) into normalized candidates,
// flag duplicates against the user's places library, and batch-create places.
//
// Deviation from the original plan: resolving shared Google Maps list URLs
// server-side means fetching and parsing Google's obfuscated page JS, which
// is too fragile to ship. Instead the import accepts a pasted list of Google
// Maps place links (one per line), parsed locally without any network access.
// Short maps.app.goo.gl links carry no coordinates; they still import as a
// named row with a source link.

import { error } from '@sveltejs/kit';
import unzipper from 'unzipper';
import { createPlace, listPlaces, listPlaceCategories, type Place } from '$lib/server/places';
import { createPlaceLink } from '$lib/server/placeLinks';
import { logAudit } from '$lib/server/audit';

export const GEO_IMPORT_MAX_BYTES = 20 * 1024 * 1024;
export const GEO_IMPORT_MAX_ROWS = 10_000;
const KMZ_MAX_ENTRIES = 100;
/** Coords within this distance of an existing place count as duplicates. */
const DUPLICATE_RADIUS_M = 50;
const EARTH_RADIUS_M = 6_371_000;
const RAD = Math.PI / 180;
const GRID_DEG = 0.001;
const LNG_CELLS = 360_000;

export interface GeoImportCandidate {
	name: string;
	lat: number | null;
	lng: number | null;
	address?: string | null;
	description?: string | null;
	sourceUrl?: string | null;
	categoryGuess?: string | null;
}

export interface GeoImportRow extends GeoImportCandidate {
	index: number;
	duplicate: boolean;
	duplicateReason: string | null;
	warnings: string[];
}

export interface GeoImportParseResult {
	format: 'takeout-csv' | 'kml' | 'kmz' | 'geojson' | 'url-list';
	candidates: GeoImportCandidate[];
	warnings: string[];
}

export interface GeoImportResult {
	created: number;
	skippedDuplicates: number;
	errors: { index: number; name: string; message: string }[];
	createdIds: number[];
}

// ============================================================================
// Format detection
// ============================================================================

function detectFormat(fileName: string, text: string, buffer: Buffer): GeoImportParseResult['format'] {
	const ext = fileName.toLowerCase().split('.').pop() ?? '';
	if (ext === 'kmz' || (buffer.length > 4 && buffer[0] === 0x50 && buffer[1] === 0x4b)) return 'kmz';
	if (ext === 'kml') return 'kml';
	if (ext === 'geojson' || ext === 'json') return 'geojson';
	if (ext === 'txt') return 'url-list';
	if (ext === 'csv') return 'takeout-csv';
	// Content sniffing for extensionless or mislabeled uploads.
	const head = text.trimStart().slice(0, 200).toLowerCase();
	if (head.startsWith('{')) return 'geojson';
	if (head.startsWith('<?xml') || head.startsWith('<kml')) return 'kml';
	if (/^https?:\/\//m.test(text.trim())) return 'url-list';
	return 'takeout-csv';
}

// ============================================================================
// Coordinates in Google Maps URLs
// ============================================================================

function parseCoordPair(raw: string): { lat: number; lng: number } | null {
	const m = raw.match(/^(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)$/);
	if (!m) return null;
	const lat = Number(m[1]);
	const lng = Number(m[2]);
	if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
	if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
	return { lat, lng };
}

/** Extract coordinates from a Google Maps URL (`!3d..!4d..`, `/@lat,lng`, `?q=`/`query=`/`ll=`). */
export function coordsFromMapsUrl(url: string): { lat: number; lng: number } | null {
	const bang = url.match(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/);
	if (bang) return parseCoordPair(`${bang[1]},${bang[2]}`);
	const at = url.match(/@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/);
	if (at) return parseCoordPair(`${at[1]},${at[2]}`);
	try {
		const u = new URL(url);
		for (const key of ['q', 'query', 'll']) {
			const v = u.searchParams.get(key);
			if (v) {
				const pair = parseCoordPair(v);
				if (pair) return pair;
			}
		}
	} catch {
		// Not a parseable URL; no coords.
	}
	return null;
}

/** Derive a display name from a Google Maps `/place/<slug>/` URL. */
function nameFromMapsUrl(url: string): string | null {
	const m = url.match(/\/place\/([^/@?]+)/);
	if (!m) return null;
	try {
		const decoded = decodeURIComponent(m[1]!).replace(/\+/g, ' ').trim();
		return decoded || null;
	} catch {
		return null;
	}
}

// ============================================================================
// CSV (Google Takeout "Saved": Title,Note,URL,Comment)
// ============================================================================

// Quote-aware CSV parser: iterates the full text, honors quoted fields with
// embedded newlines and `""` escapes, treats \r\n / \n / \r outside quotes as
// record separators, and drops completely blank rows.
function parseCsvRecords(text: string): string[][] {
	const records: string[][] = [];
	let record: string[] = [];
	let field = '';
	let inQuotes = false;
	let i = 0;
	while (i < text.length) {
		const c = text[i]!;
		if (inQuotes) {
			if (c === '"') {
				if (text[i + 1] === '"') {
					field += '"';
					i += 2;
					continue;
				}
				inQuotes = false;
				i++;
				continue;
			}
			field += c;
			i++;
			continue;
		}
		if (c === '"') {
			inQuotes = true;
			i++;
			continue;
		}
		if (c === ',') {
			record.push(field);
			field = '';
			i++;
			continue;
		}
		if (c === '\r' || c === '\n') {
			if (c === '\r' && text[i + 1] === '\n') i++;
			record.push(field);
			field = '';
			records.push(record);
			record = [];
			i++;
			continue;
		}
		field += c;
		i++;
	}
	if (field.length > 0 || record.length > 0) {
		record.push(field);
		records.push(record);
	}
	return records.filter((r) => !(r.length === 1 && r[0]!.trim() === ''));
}

function parseTakeoutCsv(text: string): GeoImportParseResult {
	const rows = parseCsvRecords(text);
	if (rows.length < 2) {
		throw error(400, 'CSV must have a header row and at least one data row');
	}
	const headers = rows[0]!.map((h) => h.trim().toLowerCase());
	const idx = (names: string[]) => headers.findIndex((h) => names.includes(h));
	const titleIdx = idx(['title', 'name']);
	const noteIdx = idx(['note']);
	const urlIdx = idx(['url', 'link']);
	const commentIdx = idx(['comment']);
	if (titleIdx < 0) {
		throw error(400, 'CSV must have a Title column (Google Takeout "Saved" export)');
	}

	const candidates: GeoImportCandidate[] = [];
	const warnings: string[] = [];
	for (let i = 1; i < rows.length; i++) {
		const row = rows[i]!;
		const name = (titleIdx >= 0 ? row[titleIdx] : '')?.trim() ?? '';
		const note = noteIdx >= 0 ? row[noteIdx]?.trim() : '';
		const comment = commentIdx >= 0 ? row[commentIdx]?.trim() : '';
		const url = urlIdx >= 0 ? row[urlIdx]?.trim() : '';
		if (!name) {
			warnings.push(`Row ${i + 1}: skipped — no title`);
			continue;
		}
		const coords = url ? coordsFromMapsUrl(url) : null;
		const description = [note, comment].filter(Boolean).join('\n') || null;
		candidates.push({
			name,
			lat: coords?.lat ?? null,
			lng: coords?.lng ?? null,
			address: null,
			description,
			sourceUrl: url && /^https?:\/\//i.test(url) ? url : null
		});
	}
	return { format: 'takeout-csv', candidates, warnings };
}

// ============================================================================
// KML (minimal tag scanner — no XML dependency on the server)
// ============================================================================

const XML_ENTITIES: Record<string, string> = {
	lt: '<',
	gt: '>',
	quot: '"',
	apos: "'",
	amp: '&'
};

function decodeXmlEntities(s: string): string {
	return s.replace(
		/<!\[CDATA\[([\s\S]*?)\]\]>|&(lt|gt|quot|apos|amp|#\d+|#x[\da-fA-F]+);/g,
		(match, literal: string | undefined, entity: string | undefined) => {
			if (literal !== undefined) return literal;
			if (!entity?.startsWith('#')) return XML_ENTITIES[entity!]!;
			const code = Number(entity.replace(/^#x/, '0x').replace(/^#/, ''));
			const valid =
				code === 9 || code === 10 || code === 13 ||
				(code >= 0x20 && code <= 0xd7ff) ||
				(code >= 0xe000 && code <= 0xfffd) ||
				(code >= 0x10000 && code <= 0x10ffff);
			return valid ? String.fromCodePoint(code) : match;
		}
	);
}

function tagText(block: string, tag: string): string | null {
	const re = new RegExp(
		`<(?:\\w+:)?${tag}(?:\\s[^>]*)?>((?:<!\\[CDATA\\[[\\s\\S]*?\\]\\]>|[^<]|<(?!!\\[CDATA\\[|/(?:\\w+:)?${tag}\\s*>))*)</(?:\\w+:)?${tag}\\s*>`,
		'i'
	);
	const m = block.match(re);
	if (!m) return null;
	const text = decodeXmlEntities(m[1]!).trim();
	return text || null;
}

function parseKml(text: string): GeoImportCandidate[] {
	type Folder = { depth: number; name: string | null; parent: Folder | undefined };
	const folders: Folder[] = [];
	const folderStack: Folder[] = [];
	const candidates: { candidate: GeoImportCandidate; folder: Folder | undefined }[] = [];
	const tags = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<(\/?)(?:\w+:)?([\w.-]+)(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>/g;
	let depth = 0;
	let placemarkStart: number | undefined;
	let folderNameStart: number | undefined;
	for (const token of text.matchAll(tags)) {
		const [markup, closing, tag] = token;
		if (!tag || markup.endsWith('/>')) continue;
		const name = tag.toLowerCase();
		const end = token.index + markup.length;
		if (closing) depth--;
		else depth++;

		if (placemarkStart === undefined) {
			const folder = folderStack.at(-1);
			if (name === 'folder') {
				if (closing) folderStack.pop();
				else {
					const next = { depth, name: null, parent: folder };
					folders.push(next);
					folderStack.push(next);
				}
			} else if (name === 'name' && folder) {
				if (!closing && depth === folder.depth + 1) folderNameStart = end;
				if (closing && depth === folder.depth && folderNameStart !== undefined) {
					folder.name ??= decodeXmlEntities(text.slice(folderNameStart, token.index)).trim() || null;
					folderNameStart = undefined;
				}
			} else if (name === 'placemark' && !closing) placemarkStart = end;
			continue;
		}
		if (name !== 'placemark' || !closing) continue;
		const block = text.slice(placemarkStart, token.index);
		placemarkStart = undefined;
		const placeName = tagText(block, 'name');
		if (!placeName) continue;
		const description = tagText(block, 'description');
		const address = tagText(block, 'address');
		const coordText = tagText(block, 'coordinates');
		let lat: number | null = null;
		let lng: number | null = null;
		if (coordText) {
			// KML coordinates are lng,lat[,alt] tuples; take the first.
			const first = coordText.trim().split(/\s+/)[0]!;
			const parts = first.split(',');
			const plng = Number(parts[0]);
			const plat = Number(parts[1]);
			if (Number.isFinite(plat) && Number.isFinite(plng) && plat >= -90 && plat <= 90 && plng >= -180 && plng <= 180) {
				lat = plat;
				lng = plng;
			}
		}
		candidates.push({
			candidate: { name: placeName, lat, lng, address, description, sourceUrl: null },
			folder: folderStack.at(-1)
		});
	}
	for (const folder of folders) folder.name ??= folder.parent?.name ?? null;
	return candidates.map(({ candidate, folder }) => ({ ...candidate, categoryGuess: folder?.name ?? null }));
}

async function readEntryBounded(
	entry: { uncompressedSize?: number; stream: () => NodeJS.ReadableStream },
	maxBytes: number
): Promise<Buffer> {
	if (typeof entry.uncompressedSize === 'number' && entry.uncompressedSize > maxBytes) {
		throw error(400, 'The KML inside the KMZ archive is too large');
	}
	const stream = entry.stream();
	const chunks: Buffer[] = [];
	let total = 0;
	await new Promise<void>((resolve, reject) => {
		stream.on('data', (chunk: Buffer | string) => {
			const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
			total += buf.length;
			if (total > maxBytes) {
				(stream as { destroy?: () => void }).destroy?.();
				reject(error(400, 'The KML inside the KMZ archive is too large'));
				return;
			}
			chunks.push(buf);
		});
		stream.on('end', () => resolve());
		stream.on('error', (err: Error) => reject(err));
	});
	return Buffer.concat(chunks, total);
}

async function parseKmlOrKmz(
	format: 'kml' | 'kmz',
	text: string,
	buffer: Buffer
): Promise<GeoImportParseResult> {
	if (format === 'kml') {
		const candidates = parseKml(text);
		if (candidates.length === 0) throw error(400, 'No Placemark entries with a name found in the KML file');
		return { format, candidates, warnings: [] };
	}
	let directory;
	try {
		directory = await unzipper.Open.buffer(buffer);
	} catch {
		throw error(400, 'Could not read the KMZ archive (invalid ZIP file)');
	}
	if (directory.files.length > KMZ_MAX_ENTRIES) {
		throw error(400, `KMZ archives may contain at most ${KMZ_MAX_ENTRIES} entries`);
	}
	const entry = directory.files.find((f) => f.path.toLowerCase().endsWith('.kml'));
	if (!entry) throw error(400, 'No .kml file found inside the KMZ archive');
	const content = await readEntryBounded(entry, GEO_IMPORT_MAX_BYTES);
	const candidates = parseKml(content.toString('utf8'));
	if (candidates.length === 0) throw error(400, 'No Placemark entries with a name found inside the KMZ archive');
	return { format, candidates, warnings: [] };
}

// ============================================================================
// GeoJSON
// ============================================================================

function parseGeoJson(text: string): GeoImportParseResult {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
	} catch {
		throw error(400, 'Invalid GeoJSON: not valid JSON');
	}
	const root = parsed as { type?: string; features?: unknown };
	if (root?.type !== 'FeatureCollection' || !Array.isArray(root.features)) {
		throw error(400, 'GeoJSON must be a FeatureCollection');
	}
	const candidates: GeoImportCandidate[] = [];
	const warnings: string[] = [];
	root.features.forEach((feature, i) => {
		const f = feature as {
			type?: string;
			geometry?: { type?: string; coordinates?: unknown };
			properties?: Record<string, unknown> | null;
		};
		if (f?.type !== 'Feature') return;
		if (f.geometry?.type !== 'Point' || !Array.isArray(f.geometry.coordinates)) {
			warnings.push(`Feature ${i + 1}: skipped — only Point geometries are importable`);
			return;
		}
		const [lngRaw, latRaw] = f.geometry.coordinates as unknown[];
		const lng = Number(lngRaw);
		const lat = Number(latRaw);
		if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
			warnings.push(`Feature ${i + 1}: skipped — invalid coordinates`);
			return;
		}
		const props = f.properties ?? {};
		const name =
			(typeof props.name === 'string' && props.name.trim()) ||
			(typeof props.title === 'string' && props.title.trim()) ||
			'';
		if (!name) {
			warnings.push(`Feature ${i + 1}: skipped — no name/title property`);
			return;
		}
		candidates.push({
			name,
			lat,
			lng,
			address: typeof props.address === 'string' ? props.address : null,
			description: typeof props.description === 'string' ? props.description : null,
			categoryGuess: typeof props.category === 'string' ? props.category : null,
			sourceUrl: null
		});
	});
	if (candidates.length === 0 && warnings.length === 0) {
		throw error(400, 'The GeoJSON FeatureCollection has no features');
	}
	return { format: 'geojson', candidates, warnings };
}

// ============================================================================
// Pasted Google Maps links (one per line)
// ============================================================================

export function parseMapsUrlList(text: string): GeoImportParseResult {
	const candidates: GeoImportCandidate[] = [];
	const warnings: string[] = [];
	const lines = text.split(/\r?\n/);
	lines.forEach((line, i) => {
		const trimmed = line.trim();
		if (!trimmed) return;
		if (!/^https?:\/\//i.test(trimmed)) {
			warnings.push(`Line ${i + 1}: skipped — not an http(s) URL`);
			return;
		}
		const coords = coordsFromMapsUrl(trimmed);
		const name = nameFromMapsUrl(trimmed) ?? coordsToLabel(coords) ?? hostLabel(trimmed);
		if (!name) {
			warnings.push(`Line ${i + 1}: skipped — could not derive a name from the URL`);
			return;
		}
		candidates.push({
			name,
			lat: coords?.lat ?? null,
			lng: coords?.lng ?? null,
			address: null,
			description: null,
			sourceUrl: trimmed
		});
	});
	if (candidates.length === 0) {
		throw error(400, 'No usable Google Maps links found — paste one http(s) link per line');
	}
	return { format: 'url-list', candidates, warnings };
}

function coordsToLabel(coords: { lat: number; lng: number } | null): string | null {
	if (!coords) return null;
	return `Dropped pin (${coords.lat.toFixed(5)}, ${coords.lng.toFixed(5)})`;
}

function hostLabel(url: string): string | null {
	try {
		return new URL(url).hostname || null;
	} catch {
		return null;
	}
}

// ============================================================================
// Pipeline
// ============================================================================

/** Parse an uploaded file into normalized candidates. Enforces size and row caps. */
export async function parseGeoImport(fileName: string, buffer: Buffer): Promise<GeoImportParseResult> {
	if (buffer.length > GEO_IMPORT_MAX_BYTES) {
		throw error(400, 'Import file must be 20 MB or smaller');
	}
	if (buffer.length === 0) {
		throw error(400, 'The file is empty');
	}
	const text = buffer.toString('utf8').replace(/^\uFEFF/, '');
	const format = detectFormat(fileName, text, buffer);
	const result =
		format === 'kml' || format === 'kmz'
			? await parseKmlOrKmz(format, text, buffer)
			: format === 'geojson'
				? parseGeoJson(text)
				: format === 'url-list'
					? parseMapsUrlList(text)
					: parseTakeoutCsv(text);
	if (result.candidates.length > GEO_IMPORT_MAX_ROWS) {
		throw error(400, `Imports are limited to ${GEO_IMPORT_MAX_ROWS.toLocaleString()} rows per file`);
	}
	return result;
}

export function haversineM(lat1: number, lng1: number, lat2: number, lng2: number): number {
	const dLat = (lat2 - lat1) * RAD;
	const dLng = (lng2 - lng1) * RAD;
	const a =
		Math.sin(dLat / 2) ** 2 +
		Math.cos(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.sin(dLng / 2) ** 2;
	return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(Math.max(0, a))));
}

function normalizeName(name: string): string {
	return name.trim().toLowerCase();
}

type Coordinates = { lat: number | null; lng: number | null };
type GridEntry<T> = { value: T; lat: number; lng: number; index: number };
type SpatialGrid<T> = Map<number, Map<number, GridEntry<T>[]>>;

function hasCoordinates(point: Coordinates): point is { lat: number; lng: number } {
	const { lat, lng } = point;
	return lat != null && lng != null && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
}

function wrapLngCell(cell: number): number {
	return ((cell % LNG_CELLS) + LNG_CELLS) % LNG_CELLS;
}

function addToGrid<T extends Coordinates>(grid: SpatialGrid<T>, value: T, index: number) {
	if (!hasCoordinates(value)) return;
	const { lat, lng } = value;
	const latCell = Math.floor(lat / GRID_DEG);
	const lngCell = wrapLngCell(Math.floor(lng / GRID_DEG));
	let cells = grid.get(latCell);
	if (!cells) grid.set(latCell, (cells = new Map()));
	let entries = cells.get(lngCell);
	if (!entries) cells.set(lngCell, (entries = []));
	entries.push({ value, lat, lng, index });
}

function firstNearby<T>(grid: SpatialGrid<T>, point: Coordinates): GridEntry<T> | undefined {
	if (!hasCoordinates(point)) return;
	const { lat, lng } = point;
	const latCell = Math.floor(lat / GRID_DEG);
	const lngCell = wrapLngCell(Math.floor(lng / GRID_DEG));
	const angularRadius = DUPLICATE_RADIUS_M / EARTH_RADIUS_M;
	const polarDistance = (90 - Math.abs(lat)) * RAD;
	// A radius that reaches a pole can include every longitude.
	const lngSpan = polarDistance <= angularRadius
		? LNG_CELLS / 2
		: Math.ceil(Math.asin(Math.sin(angularRadius) / Math.sin(polarDistance)) / (RAD * GRID_DEG));
	let first: GridEntry<T> | undefined;
	function check(entries: GridEntry<T>[] | undefined) {
		for (const entry of entries ?? []) {
			if (first && entry.index >= first.index) break;
			if (haversineM(lat, lng, entry.lat, entry.lng) <= DUPLICATE_RADIUS_M) {
				first = entry;
				break;
			}
		}
	}
	for (let cell = latCell - 1; cell <= latCell + 1; cell++) {
		const cells = grid.get(cell);
		if (!cells) continue;
		if (cells.size < 2 * lngSpan + 1) {
			for (const [candidateCell, entries] of cells) {
				const delta = Math.abs(candidateCell - lngCell);
				if (Math.min(delta, LNG_CELLS - delta) <= lngSpan) check(entries);
			}
		} else {
			for (let offset = -lngSpan; offset <= lngSpan; offset++) {
				check(cells.get(wrapLngCell(lngCell + offset)));
			}
		}
	}
	return first;
}

/** Flag candidates that duplicate an existing place or an earlier candidate in the same batch. */
export function previewGeoImport(userId: number, candidates: GeoImportCandidate[]): GeoImportRow[] {
	const existingByName = new Map<string, Place>();
	const existingGrid: SpatialGrid<Place> = new Map();
	listPlaces(userId).forEach((place, index) => {
		const name = normalizeName(place.name);
		if (!existingByName.has(name)) existingByName.set(name, place);
		addToGrid(existingGrid, place, index);
	});
	const seenByName = new Map<string, GeoImportRow>();
	const seenGrid: SpatialGrid<GeoImportRow> = new Map();
	const rows: GeoImportRow[] = candidates.map((c, index) => ({
		...c,
		index,
		duplicate: false,
		duplicateReason: null,
		warnings: c.lat == null ? ['No coordinates — imports without a map position'] : []
	}));

	for (const row of rows) {
		const name = normalizeName(row.name);
		const match = existingByName.get(name);
		if (match) {
			row.duplicate = true;
			row.duplicateReason = `Matches existing place "${match.name}"`;
			continue;
		}
		const nearby = firstNearby(existingGrid, row);
		if (nearby) {
			row.duplicate = true;
			row.duplicateReason = `Within ${DUPLICATE_RADIUS_M} m of existing place "${nearby.value.name}"`;
			continue;
		}
		const byName = seenByName.get(name);
		const byDistance = firstNearby(seenGrid, row)?.value;
		const earlier = byDistance && (!byName || byDistance.index < byName.index) ? byDistance : byName;
		if (earlier) {
			row.duplicate = true;
			row.duplicateReason = `Duplicates row ${earlier.index + 1} ("${earlier.name}") in this import`;
		} else {
			seenByName.set(name, row);
			addToGrid(seenGrid, row, row.index);
		}
	}
	return rows;
}

/**
 * Batch-create places from candidate rows. Duplicate detection is recomputed
 * here (never trust caller-supplied flags); `skipDuplicates` drops flagged
 * rows, otherwise everything is created. Per-row failures are collected, not
 * fatal.
 */
export function executeGeoImport(
	userId: number,
	candidates: GeoImportCandidate[],
	opts: { categoryId?: number | null; skipDuplicates?: boolean } = {}
): GeoImportResult {
	if (candidates.length > GEO_IMPORT_MAX_ROWS) {
		throw error(400, `Imports are limited to ${GEO_IMPORT_MAX_ROWS.toLocaleString()} rows per call`);
	}
	const skipDuplicates = opts.skipDuplicates ?? true;
	const rows = previewGeoImport(userId, candidates);
	const categoriesByName = new Map<string, number>();
	if (opts.categoryId == null) {
		for (const category of listPlaceCategories(userId)) {
			const name = normalizeName(category.name);
			if (!categoriesByName.has(name)) categoriesByName.set(name, category.id);
		}
	}
	const result: GeoImportResult = { created: 0, skippedDuplicates: 0, errors: [], createdIds: [] };

	for (const row of rows) {
		if (row.duplicate && skipDuplicates) {
			result.skippedDuplicates++;
			continue;
		}
		try {
			const place = createPlace(userId, {
				name: row.name,
				categoryId: opts.categoryId ?? (row.categoryGuess
					? categoriesByName.get(normalizeName(row.categoryGuess)) ?? null
					: null),
				address: row.address ?? null,
				lat: row.lat,
				lng: row.lng,
				description: row.description ?? null
			});
			result.created++;
			result.createdIds.push(place.id);
			if (row.sourceUrl) {
				try {
					createPlaceLink(userId, place.id, { label: 'Source link', url: row.sourceUrl, notes: null });
				} catch {
					// A bad source URL never blocks the place itself.
				}
			}
		} catch (e) {
			const message =
				(e as { body?: { message?: string } })?.body?.message ??
				(e as Error)?.message ??
				'Unknown error';
			result.errors.push({ index: row.index, name: row.name, message });
		}
	}

	if (result.created > 0) {
		logAudit(userId, 'places_import', 'place', 0, {
			created: result.created,
			skippedDuplicates: result.skippedDuplicates,
			errors: result.errors.length
		});
	}
	return result;
}
