import { randomBytes } from 'node:crypto';
import { DateTime } from 'luxon';
import { SEGMENT_TYPES, type SegmentType } from '$lib/server/db/mongrelSchema';
import * as tripsRepo from '$lib/server/repositories/tripsRepo';
import { Validator } from '$lib/server/validation';
import { localToUtc } from '$lib/server/tz';
import { cancelRemindersFor, upsertRemindersForSegment } from '$lib/server/reminders';
import { logAudit } from '$lib/server/audit';
import { createSegment, listSegmentsForTrip } from '$lib/server/repositories/segmentsRepo';
import { addMailHold, parseMailHold } from '$lib/server/tripMailHolds';
import { resolveCitySelection } from '$lib/server/cities';

function isObjectLike(value: unknown): boolean {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface ImportSegment {
	type: SegmentType;
	title: string;
	localStart: string;
	startTz: string;
	endAt?: string;
	location?: string;
	confirmationNumber?: string;
	details?: unknown;
}

interface ImportTrip {
	name: string;
	destinationCountryCode?: string;
	destinationAdmin1Code?: string;
	destinationCityName?: string;
	destinationCityLat?: number;
	destinationCityLng?: number;
	startDate?: string;
	endDate?: string;
	notes?: string;
	tags?: string[];
	defaultVisibility?: string;
	segments?: ImportSegment[];
	mailHolds?: ImportMailHold[];
}

interface ImportMailHold {
	carrier?: string;
	startDate?: string;
	endDate?: string;
	confirmationNumber?: string;
	addressLabel?: string;
	notes?: string;
	status?: string;
}

interface ImportError {
	row: number;
	field: string;
	message: string;
}

interface ImportPreviewTrip {
	name: string;
	destinationCountryCode?: string;
	destinationAdmin1Code?: string;
	destinationCityName?: string;
	destinationCityLat?: number;
	destinationCityLng?: number;
	startDate?: string;
	endDate?: string;
	tags?: string[];
	segments: { type: SegmentType; title: string; localStart: string; startTz: string }[];
}

interface ImportResult {
	imported: number;
	segmentCount: number;
	errors: ImportError[];
	preview?: ImportPreviewTrip[];
}

export function parseJson(text: string): { trips: ImportTrip[] } {
	const parsed = JSON.parse(text);
	if (!parsed || typeof parsed !== 'object') throw new Error('JSON must be an object');
	if (!Array.isArray(parsed.trips)) throw new Error('JSON must have a trips array');
	return parsed as { trips: ImportTrip[] };
}

// Strict RFC 4180 reader. Quoted commas, doubled quotes, and line breaks are
// data. A quote that does not open or close a field is an error.
function parseCsvTable(text: string): string[][] {
	const rows: string[][] = [];
	let field = '';
	let row: string[] = [];
	let inQuotes = false;
	let justClosed = false;
	let quotedAny = false;
	let sawComma = false;
	let i = 0;

	const finishRow = () => {
		row.push(field);
		const blank = !quotedAny && !sawComma && row.every((cell) => cell.trim() === '');
		if (!blank) rows.push(row);
		field = '';
		row = [];
		justClosed = false;
		quotedAny = false;
		sawComma = false;
	};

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
				justClosed = true;
				i += 1;
				continue;
			}
			field += c;
			i += 1;
			continue;
		}

		if (c === '"') {
			if (justClosed) throw new Error('Malformed CSV: unexpected character after closing quote');
			if (field.length > 0) throw new Error('Malformed CSV: unexpected quote in unquoted field');
			inQuotes = true;
			quotedAny = true;
			i += 1;
			continue;
		}

		if (c === ',') {
			justClosed = false;
			row.push(field);
			field = '';
			sawComma = true;
			i += 1;
			continue;
		}

		if (c === '\n' || c === '\r') {
			if (c === '\r' && text[i + 1] === '\n') i += 1;
			i += 1;
			finishRow();
			continue;
		}

		if (justClosed) throw new Error('Malformed CSV: unexpected character after closing quote');
		field += c;
		i += 1;
	}

	if (inQuotes) throw new Error('Malformed CSV: unterminated quoted field');
	if (quotedAny || sawComma || field.length > 0 || row.length > 0) finishRow();
	return rows;
}

function parseCsvTags(raw: string): string[] | undefined {
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	if (trimmed.startsWith('[')) {
		try {
			const parsed = JSON.parse(trimmed);
			if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'string')) return parsed;
		} catch {
			// Not a JSON array of strings; fall through to the legacy list.
		}
	}
	const tags = trimmed
		.split(',')
		.map((tag) => tag.trim())
		.filter((tag) => tag.length > 0);
	return tags.length ? tags : undefined;
}

// Inverse of the export guard in export.ts: drop one leading apostrophe only
// when 1+ leading apostrophes precede a formula trigger, preserving plain text
// like "''quoted" verbatim.
const GUARDED_FORMULA_LEAD = /^'+[=+\-@\t]/;
function unguardFormula(value: string): string {
	return GUARDED_FORMULA_LEAD.test(value) ? value.slice(1) : value;
}

export function parseCsv(text: string): { trips: ImportTrip[] } {
	const clean = text.startsWith('\uFEFF') ? text.slice(1) : text;
	const table = parseCsvTable(clean);
	if (table.length < 2) throw new Error('CSV must have a header and at least one data row');
	const headers = table[0]!;
	const groups = new Map<string, ImportTrip>();
	for (let i = 1; i < table.length; i++) {
		const row = table[i]!;
		const obj: Record<string, string> = {};
		for (let j = 0; j < headers.length; j++) {
			obj[headers[j]!] = unguardFormula(row[j] ?? '');
		}
		const key = `${obj.name}|${obj.startDate}|${obj.endDate}`;
		const tags = parseCsvTags(obj.tags ?? '');
		let trip = groups.get(key);
		if (!trip) {
			trip = {
				name: obj.name || '',
				destinationCountryCode: obj.destinationCountryCode || undefined,
				destinationAdmin1Code: obj.destinationAdmin1Code || undefined,
				destinationCityName: obj.destinationCityName || undefined,
				destinationCityLat: obj.destinationCityLat ? Number(obj.destinationCityLat) : undefined,
				destinationCityLng: obj.destinationCityLng ? Number(obj.destinationCityLng) : undefined,
				startDate: obj.startDate || undefined,
				endDate: obj.endDate || undefined,
				notes: obj.notes || undefined,
				...(tags?.length ? { tags } : {}),
				defaultVisibility: obj.defaultVisibility || 'private'
			};
			groups.set(key, trip);
		} else if (tags?.length && !trip.tags?.length) {
			trip.tags = tags;
		}
		if (obj.segmentType) {
			if (!trip.segments) trip.segments = [];
			trip.segments.push({
				type: obj.segmentType as SegmentType,
				title: obj.segmentTitle || obj.segmentType,
				localStart: obj.segmentLocalStart || '',
				startTz: obj.segmentStartTz || 'UTC',
				endAt: obj.segmentEndAt || undefined,
				location: obj.segmentLocation || undefined,
				confirmationNumber: obj.segmentConfirmationNumber || undefined
			});
		}
	}
	return { trips: Array.from(groups.values()) };
}

interface ResolvedImportDestination {
	destinationCountryCode?: string;
	destinationAdmin1Code?: string | null;
	destinationCityName?: string;
	destinationCityLat?: number | null;
	destinationCityLng?: number | null;
}

function normalizedTags(input: ImportTrip, v: Validator): string[] {
	const rawTags: unknown = input.tags;
	if (rawTags == null) return [];
	if (!Array.isArray(rawTags) || rawTags.some((tag) => typeof tag !== 'string')) {
		v.addError('tags', 'tags must be an array of strings');
		return [];
	}
	const trimmed = rawTags.map((tag) => tag.trim()).filter((tag) => tag.length > 0);
	if (trimmed.some((tag) => tag.length > 100)) {
		v.addError('tags', 'each tag must be at most 100 characters');
	} else if (trimmed.length > 50) {
		v.addError('tags', 'at most 50 tags are allowed');
	}
	return [...new Set(trimmed)];
}

function validateTrip(
	input: ImportTrip
): {
	errors: ImportError[];
	destination: ResolvedImportDestination;
	startDate: string | undefined;
	endDate: string | undefined;
	tags: string[];
} {
	const v = new Validator();
	v.requiredString(input.name, 'name', { max: 200 });
	const countryCode = input.destinationCountryCode
		? v.countryCode(input.destinationCountryCode, 'destinationCountryCode')
		: undefined;
	const admin1CodeRaw = v.optionalString(
		input.destinationAdmin1Code,
		'destinationAdmin1Code',
		{ max: 20 }
	);
	const cityNameRaw = v.optionalString(input.destinationCityName, 'destinationCityName', { max: 200 });
	const cityLat =
		input.destinationCityLat != null ? v.latitude(input.destinationCityLat, 'destinationCityLat') : undefined;
	const cityLng =
		input.destinationCityLng != null ? v.longitude(input.destinationCityLng, 'destinationCityLng') : undefined;

	let destinationCityName = cityNameRaw;
	let destinationCityLat = cityLat ?? null;
	let destinationCityLng = cityLng ?? null;
	let destinationAdmin1Code = admin1CodeRaw ?? null;

	if (countryCode && cityNameRaw) {
		// Same contract as trip create/edit: exact GeoNames matches fill missing coords
		// when maps are enabled; free-text cities are allowed when maps are off.
		const resolved = resolveCitySelection(
			countryCode,
			cityNameRaw,
			cityLat,
			cityLng,
			admin1CodeRaw
		);
		if (!resolved.ok) {
			v.addError('destinationCityName', resolved.error);
		} else {
			destinationCityName = resolved.city.name;
			destinationCityLat = resolved.city.lat;
			destinationCityLng = resolved.city.lng;
			destinationAdmin1Code = resolved.city.admin1Code;
		}
	} else if (countryCode && !cityNameRaw) {
		v.addError('destinationCityName', 'City name is required when a country is provided');
	}

	const startDate = v.date(input.startDate, 'startDate');
	const endDate = v.date(input.endDate, 'endDate');
	v.optionalString(input.notes, 'notes', { max: 5000 });
	const tags = normalizedTags(input, v);
	v.enumValue(input.defaultVisibility || 'private', ['private', 'groups', 'public'] as const, 'defaultVisibility');
	v.dateRange(startDate, endDate);
	return {
		errors: Object.entries(v.errors).map(([field, message]) => ({ row: 0, field, message })),
		destination: {
			destinationCountryCode: countryCode,
			destinationAdmin1Code,
			destinationCityName,
			destinationCityLat,
			destinationCityLng
		},
		startDate,
		endDate,
		tags
	};
}

const EXPLICIT_ZONE = /(?:[Zz]|[+-]\d{2}(?::?\d{2})?)$/;

function segmentEndInstant(endAt: string, startTz: string): DateTime {
	const raw = endAt.trim();
	if (EXPLICIT_ZONE.test(raw)) return DateTime.fromISO(raw, { setZone: true }).toUTC();
	return DateTime.fromISO(localToUtc(raw, startTz), { zone: 'utc' });
}

function persistedEndAt(endAt: string | undefined, startTz: string): string | null {
	const raw = endAt?.trim() ?? '';
	if (!raw) return null;
	const instant = segmentEndInstant(raw, startTz);
	return instant.isValid ? instant.toISO() : null;
}

function validateSegment(input: ImportSegment, index: number): ImportError[] {
	const v = new Validator();
	v.enumValue(input.type, SEGMENT_TYPES, 'type');
	v.requiredString(input.title, 'title', { max: 200 });
	const localStart = v.requiredDateTime(input.localStart, 'localStart');
	const startTz = v.timezone(input.startTz || 'UTC', 'startTz');
	const endAt = v.dateTime(input.endAt, 'endAt');
	v.optionalString(input.location, 'location', { max: 200 });
	v.optionalString(input.confirmationNumber, 'confirmationNumber', { max: 100 });
	if (input.details !== undefined && input.details !== null && !isObjectLike(input.details)) {
		v.addError('details', 'details must be an object');
	}
	if (localStart && startTz) {
		try {
			const startInstant = DateTime.fromISO(localToUtc(localStart, startTz), { zone: 'utc' });
			if (!startInstant.isValid) {
				v.addError('localStart', 'localStart must be a valid datetime');
			} else if (endAt) {
				try {
					const endInstant = segmentEndInstant(endAt, startTz);
					if (!endInstant.isValid) {
						v.addError('endAt', 'endAt must be a valid datetime');
					} else if (endInstant.toMillis() < startInstant.toMillis()) {
						v.addError('endAt', 'endAt must be on or after localStart');
					}
				} catch {
					v.addError('endAt', 'endAt must be a valid datetime');
				}
			}
		} catch (e) {
			v.addError(
				'localStart',
				e instanceof Error && e.message ? e.message : 'localStart must be a valid datetime'
			);
		}
	}
	return Object.entries(v.errors).map(([field, message]) => ({
		row: 0,
		field: `segment.${index}.${field}`,
		message
	}));
}

function mailHoldErrorMessage(e: unknown): string {
	const body =
		typeof e === 'object' && e && 'body' in e ? (e as { body?: { message?: unknown } }).body : undefined;
	if (typeof body?.message === 'string' && body.message) return body.message;
	if (e instanceof Error && e.message) return e.message;
	return 'Invalid mail hold';
}

export function importTrips(userId: number, input: { trips: ImportTrip[] }, dryRun = false): ImportResult {
	const result: ImportResult = { imported: 0, segmentCount: 0, errors: [] };
	if (dryRun) result.preview = [];

	for (let i = 0; i < input.trips.length; i++) {
		const tripInput = input.trips[i]!;
		const row = i + 1;
		if (!isObjectLike(tripInput)) {
			result.errors.push({ row, field: 'trip', message: 'Trip must be an object' });
			continue;
		}
		const { errors: tripErrorsRaw, destination, startDate, endDate, tags } = validateTrip(tripInput);
		const tripErrors = tripErrorsRaw.map((e) => ({ ...e, row }));
		if (tripErrors.length) {
			result.errors.push(...tripErrors);
			continue;
		}

		const validSegments: ImportSegment[] = [];

		if (tripInput.segments != null) {
			if (!Array.isArray(tripInput.segments)) {
				result.errors.push({ row, field: 'segments', message: 'Segments must be an array' });
			} else {
				for (let j = 0; j < tripInput.segments.length; j++) {
					const segInput = tripInput.segments[j]!;
					if (!isObjectLike(segInput)) {
						result.errors.push({ row, field: `segment.${j}`, message: 'Segment must be an object' });
						continue;
					}
					const segErrors = validateSegment(segInput, j).map((e) => ({ ...e, row }));
					if (segErrors.length) {
						result.errors.push(...segErrors);
						continue;
					}
					validSegments.push(segInput);
				}
			}
		}

		const validMailHolds: Array<{ index: number; hold: ImportMailHold }> = [];
		if (tripInput.mailHolds != null && !Array.isArray(tripInput.mailHolds)) {
			result.errors.push({ row, field: 'mailHolds', message: 'Mail holds must be an array' });
		} else if (Array.isArray(tripInput.mailHolds)) {
			for (let j = 0; j < tripInput.mailHolds.length; j++) {
				const hold = tripInput.mailHolds[j]!;
				if (!isObjectLike(hold)) {
					result.errors.push({ row, field: 'mailHold.' + j, message: 'Invalid mail hold' });
					continue;
				}
				try {
					parseMailHold({
						carrier: hold.carrier,
						startDate: hold.startDate,
						endDate: hold.endDate,
						confirmationNumber: hold.confirmationNumber,
						addressLabel: hold.addressLabel,
						notes: hold.notes,
						status: hold.status
					});
					validMailHolds.push({ index: j, hold });
				} catch (e) {
					result.errors.push({ row, field: 'mailHold.' + j, message: mailHoldErrorMessage(e) });
				}
			}
		}

		if (dryRun) {
			result.preview!.push({
				name: tripInput.name.trim(),
				destinationCountryCode: destination.destinationCountryCode,
				destinationAdmin1Code: destination.destinationAdmin1Code ?? undefined,
				destinationCityName: destination.destinationCityName,
				destinationCityLat: destination.destinationCityLat ?? undefined,
				destinationCityLng: destination.destinationCityLng ?? undefined,
				startDate,
				endDate,
				tags,
				segments: validSegments.map((s) => ({
					type: s.type,
					title: s.title.trim(),
					localStart: s.localStart,
					startTz: s.startTz || 'UTC'
				}))
			});
			result.imported++;
			result.segmentCount += validSegments.length;
			continue;
		}

		const publicToken =
			tripInput.defaultVisibility === 'public'
				? randomBytes(24).toString('base64url')
				: null;
		let trip: ReturnType<typeof tripsRepo.createTrip> | null = null;
		try {
			trip = tripsRepo.createTrip(userId, {
				name: tripInput.name.trim(),
				destinationCountryCode: destination.destinationCountryCode ?? null,
				destinationAdmin1Code: destination.destinationAdmin1Code ?? null,
				destinationCityName: destination.destinationCityName ?? null,
				destinationCityLat: destination.destinationCityLat ?? null,
				destinationCityLng: destination.destinationCityLng ?? null,
				startDate,
				endDate,
				notes: tripInput.notes,
				tags: JSON.stringify(tags),
				defaultVisibility: (tripInput.defaultVisibility || 'private') as 'private' | 'groups' | 'public',
				publicToken
			});

			let createdSegs = 0;
			for (const segInput of validSegments) {
				const seg = createSegment({
					trip_id: BigInt(trip.id),
					type: segInput.type,
					title: segInput.title.trim(),
					start_at: localToUtc(segInput.localStart, segInput.startTz || 'UTC'),
					start_tz: segInput.startTz || 'UTC',
					end_at: persistedEndAt(segInput.endAt, segInput.startTz || 'UTC'),
					location: segInput.location ?? null,
					confirmation_number: segInput.confirmationNumber ?? null,
					details_json: segInput.details ? JSON.stringify(segInput.details) : null,
					card_id: null
				});
				upsertRemindersForSegment(seg);
				createdSegs++;
			}

			result.imported++;
			result.segmentCount += createdSegs;
		} catch (e) {
			if (trip !== null) {
				try {
					cancelRemindersFor('trip', trip.id);
					for (const s of listSegmentsForTrip(trip.id)) cancelRemindersFor('segment', s.id);
					tripsRepo.deleteTrip(trip.id);
				} catch { /* best-effort rollback */ }
			}
			result.errors.push({
				row,
				field: 'segments',
				message: e instanceof Error && e.message ? e.message : 'Failed to import segments'
			});
			continue;
		}

		for (const { index, hold } of validMailHolds) {
			try {
				addMailHold(userId, trip.id, {
					carrier: hold.carrier,
					startDate: hold.startDate,
					endDate: hold.endDate,
					confirmationNumber: hold.confirmationNumber,
					addressLabel: hold.addressLabel,
					notes: hold.notes,
					status: hold.status
				});
			} catch (e) {
				result.errors.push({ row, field: 'mailHold.' + index, message: mailHoldErrorMessage(e) });
			}
		}
	}

	if (result.imported > 0 && !dryRun) {
		logAudit(userId, 'bulk_import', 'trips', 0, {
			imported: result.imported,
			segmentCount: result.segmentCount,
			errorCount: result.errors.length
		});
	}

	return result;
}
