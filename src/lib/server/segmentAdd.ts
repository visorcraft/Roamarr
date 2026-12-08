import { fail, redirect, type RequestEvent } from '@sveltejs/kit';
import { withTripAction } from '$lib/server/actions';
import { combineDateTime, optionalEndDateTime, parseSegmentDetails } from '$lib/server/segmentForm';
import { Validator } from '$lib/server/validation';
import type { SegmentType } from '$lib/server/db/mongrelSchema';
import { addSegment, hasOverlappingSegment } from '$lib/server/segments';
import { resolveCitySelection } from '$lib/server/cities';
import { localToUtc } from '$lib/server/tz';
import { setFlash } from '$lib/server/flash';
import { addTripDocument, collectDocumentFiles } from '$lib/server/tripDocuments';

function readLocalStart(v: Validator, f: FormData, optional = false): string | undefined {
	const direct = f.get('localStart');
	if (typeof direct === 'string' && direct.trim()) {
		return optional ? v.dateTime(direct, 'localStart') : v.requiredDateTime(direct, 'localStart');
	}

	const startDateRaw = f.get('startDate');
	const startDate = optional ? v.date(startDateRaw, 'startDate') : v.requiredDate(startDateRaw, 'startDate');
	const startTimeRaw = f.get('startTime');
	const startTime = typeof startTimeRaw === 'string' ? startTimeRaw.trim() : '';
	if (!startDate) return undefined;

	const combined = combineDateTime(startDate, startTime);
	return optional ? v.dateTime(combined, 'localStart') : v.requiredDateTime(combined!, 'localStart');
}

function readEndAt(v: Validator, f: FormData, startDate?: string): string | undefined {
	const direct = f.get('endAt');
	if (typeof direct === 'string' && direct.trim()) return v.dateTime(direct, 'endAt');

	const endDateRaw = f.get('endDate');
	const endDate = v.date(endDateRaw, 'endDate');
	const endTimeRaw = f.get('endTime');
	const endTime = typeof endTimeRaw === 'string' ? endTimeRaw.trim() : '';
	if (!endDate) return undefined;
	const combined = optionalEndDateTime(startDate, endDate, endTime);
	if (!combined) return undefined;
	return v.dateTime(combined, 'endAt');
}

function rejectEndBeforeStart(
	v: Validator,
	localStart: string | undefined,
	startTz: string | undefined,
	endAt: string | undefined,
	endTz: string | undefined
) {
	if (!localStart || !startTz || !endAt || v.errors.localStart || v.errors.startDate || v.errors.endAt || v.errors.endDate) {
		return;
	}
	try {
		const startUtc = localToUtc(localStart, startTz);
		const endUtc = localToUtc(endAt, endTz || startTz);
		if (endUtc < startUtc) {
			const message = 'End must not be before the start';
			v.addError('endAt', message);
			v.addError('endDate', message);
		}
	} catch {
		// Invalid zone or datetime is already recorded by the field validators.
	}
}

export async function submitAddSegment(event: RequestEvent, type: SegmentType) {
	const { user: u, tripId, formData: f } = await withTripAction(event);
	const v = new Validator();

	const title = v.requiredString(f.get('title'), 'title', { max: 200 });
	const startDateRaw = f.get('startDate');
	const startDate = typeof startDateRaw === 'string' ? startDateRaw.trim() : '';
	const localStart = readLocalStart(v, f);
	const startTz = v.timezone(f.get('startTz') || u.timezone, 'startTz');
	const endAt = readEndAt(v, f, /^\d{4}-\d{2}-\d{2}$/.test(startDate) ? startDate : undefined);
	const endTz = v.timezone(f.get('endTz') || startTz, 'endTz');
	const location = v.optionalString(f.get('location'), 'location', { max: 200 });
	const countryCode =
		f.get('countryCode') && String(f.get('countryCode')).trim()
			? v.countryCode(f.get('countryCode'), 'countryCode')
			: undefined;
	const admin1CodeRaw = v.optionalString(f.get('admin1Code'), 'admin1Code', { max: 20 });
	const cityNameRaw = v.optionalString(f.get('cityName'), 'cityName', { max: 200 });
	const cityLatRaw = f.get('cityLat') ? v.latitude(f.get('cityLat'), 'cityLat') : undefined;
	const cityLngRaw = f.get('cityLng') ? v.longitude(f.get('cityLng'), 'cityLng') : undefined;
	const venue = v.optionalString(f.get('venue'), 'venue', { max: 200 });

	let cityName = cityNameRaw;
	let cityLat = cityLatRaw;
	let cityLng = cityLngRaw;
	let admin1Code = admin1CodeRaw ?? null;
	if (countryCode && cityNameRaw) {
		const resolved = resolveCitySelection(
			countryCode,
			cityNameRaw,
			cityLatRaw,
			cityLngRaw,
			admin1CodeRaw
		);
		if (!resolved.ok) {
			v.addError('cityName', resolved.error);
		} else {
			cityName = resolved.city.name;
			cityLat = resolved.city.lat ?? undefined;
			cityLng = resolved.city.lng ?? undefined;
			admin1Code = resolved.city.admin1Code;
		}
	}

	const confirmationNumber = v.optionalString(f.get('confirmationNumber'), 'confirmationNumber', {
		max: 100
	});
	const meetingPoint = v.optionalString(f.get('meetingPoint'), 'meetingPoint', { max: 200 });
	const meetingAt = v.dateTime(f.get('meetingAt'), 'meetingAt');
	const cardId = f.get('cardId') ? v.positiveId(f.get('cardId'), 'cardId') : undefined;
	const paymentStatusRaw = f.get('paymentStatus');
	const paymentStatus =
		paymentStatusRaw && String(paymentStatusRaw).trim()
			? v.enumValue(
					String(paymentStatusRaw).trim(),
					['quoted', 'deposit_paid', 'fully_paid', 'refunded'] as readonly string[],
					'paymentStatus'
				)
			: undefined;
	const paymentDueDate = v.date(f.get('paymentDueDate'), 'paymentDueDate');
	const details = parseSegmentDetails(f);
	rejectEndBeforeStart(v, localStart, startTz, endAt, endTz);

	if (!v.ok()) {
		return fail(400, { error: v.failMessage(), errors: v.errors, type });
	}

	const effectiveEndTz = endTz ?? startTz!;
	const overlap = hasOverlappingSegment(
		tripId,
		undefined,
		localToUtc(localStart!, startTz!),
		endAt ? localToUtc(endAt, effectiveEndTz) : null
	);
	const documentFiles = collectDocumentFiles(f);
	const seg = addSegment(u.id, tripId, {
		type,
		title: title!,
		localStart: localStart!,
		startTz: startTz!,
		endAt: endAt ?? undefined,
		endTz: endTz ?? undefined,
		location,
		countryCode,
		admin1Code: admin1Code ?? undefined,
		cityName,
		cityLat,
		cityLng,
		venue,
		confirmationNumber,
		meetingPoint,
		meetingAt: meetingAt ?? undefined,
		cardId,
		paymentStatus: paymentStatus ?? undefined,
		paymentDueDate: paymentDueDate ?? undefined,
		details
	});
	let uploadWarning: string | null = null;
	for (const file of documentFiles) {
		try {
			await addTripDocument(u.id, tripId, { file, segmentId: Number(seg.id) });
		} catch (e) {
			// Segment is already saved; surface a soft warning rather than rolling back.
			const body =
				e && typeof e === 'object' && 'body' in e
					? (e as { body?: unknown }).body
					: undefined;
			const message =
				body && typeof body === 'object' && body !== null && 'message' in body
					? String((body as { message: unknown }).message)
					: e instanceof Error
						? e.message
						: '';
			uploadWarning = message
				? `Segment saved, but a document failed to upload: ${message}`
				: 'Segment saved, but one or more documents failed to upload.';
			break;
		}
	}
	const warnings: string[] = [];
	if (uploadWarning) warnings.push(uploadWarning);
	if (overlap) warnings.push('Warning: this segment overlaps an existing one.');
	if (warnings.length > 0) {
		setFlash(event.cookies, { message: warnings.join(' '), variant: 'warning' });
	}
	throw redirect(303, `/trips/${tripId}`);
}
