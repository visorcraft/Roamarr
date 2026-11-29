import * as tripsRepo from './repositories/tripsRepo';
import { listSegmentsForTrip } from './repositories/segmentsRepo';
import { listMailHoldsForTrip } from './repositories/tripMiscRepo';
import { utcToLocal } from './tz';
import { tripTags } from './sharing';
import type { SegmentType } from './db/mongrelSchema';

interface ExportedSegment {
	type: SegmentType;
	title: string;
	localStart: string;
	startTz: string;
	endAt?: string;
	location?: string;
	confirmationNumber?: string;
	details?: Record<string, unknown>;
}

interface ExportedTrip {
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
	segments?: ExportedSegment[];
	mailHolds?: ExportedMailHold[];
}

interface ExportedMailHold {
	carrier: string;
	startDate: string;
	endDate: string;
	confirmationNumber?: string;
	addressLabel?: string;
	notes?: string;
	status: string;
}

export interface ExportTripsOptions {
	includePrivateDetails?: boolean;
	includeMailHolds?: boolean;
}

function resolvedExportOptions(options?: ExportTripsOptions) {
	return {
		includePrivateDetails: options?.includePrivateDetails !== false,
		includeMailHolds: options?.includeMailHolds !== false
	};
}

export function exportTrips(userId: number, options?: ExportTripsOptions): ExportedTrip[] {
	const { includePrivateDetails, includeMailHolds } = resolvedExportOptions(options);
	const owned = tripsRepo.listTripsForUser(userId);
	return owned.map((t) => {
		const segs = listSegmentsForTrip(t.id);
		const holds = includeMailHolds ? listMailHoldsForTrip(t.id) : [];
		return {
			name: t.name,
			destinationCountryCode: t.destinationCountryCode ?? undefined,
			destinationAdmin1Code: t.destinationAdmin1Code ?? undefined,
			destinationCityName: t.destinationCityName ?? undefined,
			destinationCityLat: t.destinationCityLat ?? undefined,
			destinationCityLng: t.destinationCityLng ?? undefined,
			startDate: t.startDate ?? undefined,
			endDate: t.endDate ?? undefined,
			notes: includePrivateDetails ? (t.notes ?? undefined) : undefined,
			tags: tripTags(t),
			defaultVisibility: t.defaultVisibility,
			segments: segs.map((s) => ({
				type: s.type as SegmentType,
				title: s.title,
				localStart: utcToLocal(s.startAt, s.startTz || 'UTC'),
				startTz: s.startTz || 'UTC',
				endAt: s.endAt ?? undefined,
				location: s.location ?? undefined,
				confirmationNumber: includePrivateDetails ? (s.confirmationNumber ?? undefined) : undefined,
				details:
					includePrivateDetails && s.detailsJson
						? (JSON.parse(s.detailsJson) as Record<string, unknown>)
						: undefined
			})),
			mailHolds: includeMailHolds
				? holds.map((hold) => ({
						carrier: hold.carrier,
						startDate: hold.startDate,
						endDate: hold.endDate,
						confirmationNumber: includePrivateDetails ? (hold.confirmationNumber ?? undefined) : undefined,
						addressLabel: includePrivateDetails ? (hold.addressLabel ?? undefined) : undefined,
						notes: includePrivateDetails ? (hold.notes ?? undefined) : undefined,
						status: hold.status
					}))
				: undefined
		};
	});
}

export function exportTripsJson(userId: number, options?: ExportTripsOptions): string {
	return JSON.stringify({ trips: exportTrips(userId, options) }, null, 2);
}

// Spreadsheet programs evaluate a cell that starts with one of these as a
// formula, so user text could run =HYPERLINK(...) or a DDE payload when the
// export is opened. Prefixing an apostrophe on any 0+ leading apostrophes
// followed by a trigger makes the export/import pair a lossless bijection.
const FORMULA_LEAD = /^'*[=+\-@\t]/;

function csvEscape(value: string | number | undefined): string {
	if (value == null) return '';
	const s = String(value);
	const cell = FORMULA_LEAD.test(s) ? `'${s}` : s;
	// A carriage return is a record break for common CSV readers, so it must be quoted even without a line feed.
	if (cell.includes(',') || cell.includes('"') || cell.includes('\n') || cell.includes('\r')) {
		return '"' + cell.replace(/"/g, '""') + '"';
	}
	return cell;
}

export function exportTripsCsv(userId: number, options?: ExportTripsOptions): string {
	const rows = exportTrips(userId, options);
	const headers = [
		'name',
		'destinationCountryCode',
		'destinationAdmin1Code',
		'destinationCityName',
		'startDate',
		'endDate',
		'notes',
		'tags',
		'defaultVisibility',
		'segmentType',
		'segmentTitle',
		'segmentLocalStart',
		'segmentStartTz',
		'segmentEndAt',
		'segmentLocation',
		'segmentConfirmationNumber'
	];
	const lines: string[][] = [headers];
	for (const t of rows) {
		const segs = t.segments?.length ? t.segments : [undefined];
		for (const s of segs) {
			lines.push([
				csvEscape(t.name),
				csvEscape(t.destinationCountryCode),
				csvEscape(t.destinationAdmin1Code),
				csvEscape(t.destinationCityName),
				csvEscape(t.startDate),
				csvEscape(t.endDate),
				csvEscape(t.notes),
				csvEscape(t.tags?.length ? JSON.stringify(t.tags) : ''),
				csvEscape(t.defaultVisibility),
				csvEscape(s?.type),
				csvEscape(s?.title),
				csvEscape(s?.localStart),
				csvEscape(s?.startTz),
				csvEscape(s?.endAt),
				csvEscape(s?.location),
				csvEscape(s?.confirmationNumber)
			]);
		}
	}
	return lines.map((r) => r.join(',')).join('\n') + '\n';
}
