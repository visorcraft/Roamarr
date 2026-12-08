import { fail, redirect, type Actions } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { requireUser } from '$lib/server/auth';
import { parseTripId } from '$lib/server/params';
import { Validator } from '$lib/server/validation';
import { deleteSegment, deleteSegments, updateSegment } from '$lib/server/segments';
import { SEGMENT_PAYMENT_STATUSES } from '$lib/server/db/mongrelSchema';
import { resolveCitySelection } from '$lib/server/cities';
import { localToUtc } from '$lib/server/tz';

export const load: PageServerLoad = ({ params }) => {
	throw redirect(308, `/trips/${params.id}`);
};

export const actions: Actions = {
	delete: async ({ request, locals, params }) => {
		const u = requireUser(locals);
		const f = await request.formData();
		const v = new Validator();
		const segmentId = v.positiveId(f.get('segmentId'), 'segmentId');
		if (!v.ok()) return fail(400, { error: v.failMessage(), errors: v.errors });
		deleteSegment(u.id, parseTripId(params), segmentId!);
		throw redirect(303, `/trips/${params.id}`);
	},
	deleteMany: async ({ request, locals, params }) => {
		const u = requireUser(locals);
		const f = await request.formData();
		const v = new Validator();
		const ids = f.getAll('segmentId').map((raw) => v.positiveId(raw, 'segmentId')).filter((id): id is number => id != null);
		if (!v.ok() || ids.length === 0) {
			return fail(400, { error: 'Select at least one segment to delete', errors: v.errors });
		}
		deleteSegments(u.id, parseTripId(params), ids);
		throw redirect(303, `/trips/${params.id}`);
	},
	update: async ({ request, locals, params }) => {
		const u = requireUser(locals);
		const f = await request.formData();
		let details: object | undefined;
		const detailsRaw = String(f.get('detailsJson') || '');
		const v = new Validator();
		if (detailsRaw) {
			try {
				details = JSON.parse(detailsRaw);
			} catch {
				v.addError('detailsJson', 'Invalid details JSON');
			}
		}
		const segmentId = v.positiveId(f.get('segmentId'), 'segmentId');
		const title = v.requiredString(f.get('title'), 'title', { max: 200 });
		const localStart = v.requiredDateTime(f.get('localStart'), 'localStart');
		const startTz = v.timezone(f.get('startTz') || u.timezone, 'startTz');
		const endAt = v.dateTime(f.get('endAt'), 'endAt');
		const endTz = v.timezone(f.get('endTz') || startTz, 'endTz');
		const location = !f.has('location')
			? undefined
			: (v.optionalString(f.get('location'), 'location', { max: 200 }) ?? null);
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

		const confirmationNumber = v.optionalString(
			f.get('confirmationNumber'),
			'confirmationNumber',
			{ max: 100 }
		);
		const meetingPoint = v.optionalString(f.get('meetingPoint'), 'meetingPoint', { max: 200 });
		const meetingAt = v.dateTime(f.get('meetingAt'), 'meetingAt');
		const cardId = f.get('cardId') ? v.positiveId(f.get('cardId'), 'cardId') : undefined;
		const paymentStatusRaw = f.get('paymentStatus');
		const paymentStatus =
			paymentStatusRaw == null
				? undefined
				: String(paymentStatusRaw).trim()
					? v.enumValue(
							String(paymentStatusRaw).trim(),
							SEGMENT_PAYMENT_STATUSES as readonly string[],
							'paymentStatus'
						)
					: null;
		const paymentDueDate = v.date(f.get('paymentDueDate'), 'paymentDueDate');
		if (f.get('detail_booked_present') === '1') {
			const booked = f.get('detail_booked') === 'on';
			const base =
				details && typeof details === 'object' && !Array.isArray(details)
					? { ...(details as Record<string, unknown>) }
					: {};
			if (booked) base.booked = true;
			else delete base.booked;
			details = Object.keys(base).length ? base : undefined;
		}
		if (localStart && endAt && startTz && !v.errors.localStart && !v.errors.endAt) {
			try {
				const startUtc = localToUtc(localStart, startTz);
				const endUtc = localToUtc(endAt, endTz || startTz);
				if (endUtc < startUtc) v.addError('endAt', 'End must not be before the start');
			} catch {
				// Invalid zone or datetime is already recorded by the field validators.
			}
		}

		if (!v.ok()) return fail(400, { error: v.failMessage(), errors: v.errors });

		updateSegment(u.id, parseTripId(params), segmentId!, {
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
			details,
			paymentStatus,
			paymentDueDate
		});
		throw redirect(303, `/trips/${params.id}`);
	}
};
