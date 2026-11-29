import { fail, redirect, type Actions } from '@sveltejs/kit';
import { requireUser } from '$lib/server/auth';
import { requireOwnedTrip, requireEditableTrip } from '$lib/server/ownership';
import { logAudit } from '$lib/server/audit';
import { cancelRemindersFor } from '$lib/server/reminders';
import * as tripsRepo from '$lib/server/repositories/tripsRepo';
import { listSegmentsForTrip } from '$lib/server/repositories/segmentsRepo';
import { nowIso } from '$lib/server/tz';
import { parseTripId } from '$lib/server/params';
import { Validator } from '$lib/server/validation';
import { TRIP_STATUSES, VISIBILITIES, canViewDetails } from '$lib/server/sharing';
import { effectiveTripStatus, todayForUser } from '$lib/server/tripLifecycle';
import { serializeTags } from '$lib/tags';
import { resolveCitySelection } from '$lib/server/cities';
import { setFlash } from '$lib/server/flash';
import { redactEditableTripFor } from '../../shared';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals, params }) => {
	const u = requireUser(locals);
	const tripId = parseTripId(params);
	const rawTrip = requireEditableTrip(u.id, tripId);
	const canEditNotes = canViewDetails(u.id, rawTrip);
	const trip = redactEditableTripFor(u.id, rawTrip, canEditNotes);
	return {
		trip,
		owner: rawTrip.ownerId === u.id,
		canEditNotes,
		// Shown next to the dropdown so a date-derived badge is not saved by accident.
		displayStatus: effectiveTripStatus(rawTrip, todayForUser(u.id))
	};
};

export async function _deleteTrip(userId: number, tripId: number) {
	requireOwnedTrip(userId, tripId);
	cancelRemindersFor('trip', tripId);
	const segs = listSegmentsForTrip(tripId);
	for (const s of segs) cancelRemindersFor('segment', s.id);
	// gallery_images.owner_id is polymorphic and cannot cascade via FK, so
	// remove gallery rows and their attachments explicitly.
	const { deleteGalleryForOwner } = await import('$lib/server/gallery');
	await deleteGalleryForOwner('trip', tripId);
	tripsRepo.deleteTrip(tripId);
	logAudit(userId, 'trip_delete', 'trip', tripId);
}

export const actions: Actions = {
	save: async ({ request, locals, params, cookies }) => {
		const u = requireUser(locals);
		const tripId = parseTripId(params);
		const existingTrip = requireEditableTrip(u.id, tripId);
		const f = await request.formData();
		const v = new Validator();

		const name = v.requiredString(f.get('name'), 'name', { max: 200 });

		const hasCountry = f.has('destinationCountryCode');
		const hasAdmin1 = f.has('destinationAdmin1Code');
		const hasCity = f.has('destinationCityName');
		const hasLat = f.has('destinationCityLat');
		const hasLng = f.has('destinationCityLng');
		const hasAnyDestination = hasCountry || hasAdmin1 || hasCity || hasLat || hasLng;

		let destinationCountryCode: string | undefined;
		if (hasCountry) {
			const destinationCountryCodeRaw = v.optionalString(
				f.get('destinationCountryCode'),
				'destinationCountryCode',
				{ max: 2 }
			);
			destinationCountryCode =
				destinationCountryCodeRaw && /^[A-Za-z]{2}$/.test(destinationCountryCodeRaw)
					? destinationCountryCodeRaw.toUpperCase()
					: undefined;
			if (destinationCountryCodeRaw && !destinationCountryCode) {
				v.addError('destinationCountryCode', 'Destination country must be a 2-letter code');
			}
		}

		let destinationAdmin1CodeRaw: string | undefined;
		if (hasAdmin1) {
			destinationAdmin1CodeRaw = v.optionalString(
				f.get('destinationAdmin1Code'),
				'destinationAdmin1Code',
				{ max: 20 }
			);
		}

		let destinationCityNameRaw: string | undefined;
		if (hasCity) {
			destinationCityNameRaw = v.optionalString(
				f.get('destinationCityName'),
				'destinationCityName',
				{ max: 200 }
			);
		}

		// Blank coordinates stay undefined. Validator.latitude('') is 0, which is a real latitude.
		let destinationCityLat: number | undefined;
		if (hasLat) {
			const entry = f.get('destinationCityLat');
			if (typeof entry === 'string' && entry.trim() !== '') {
				destinationCityLat = v.latitude(entry, 'destinationCityLat');
			}
		}
		let destinationCityLng: number | undefined;
		if (hasLng) {
			const entry = f.get('destinationCityLng');
			if (typeof entry === 'string' && entry.trim() !== '') {
				destinationCityLng = v.longitude(entry, 'destinationCityLng');
			}
		}

		const destinationPatch: {
			destinationCountryCode?: string | null;
			destinationAdmin1Code?: string | null;
			destinationCityName?: string | null;
			destinationCityLat?: number | null;
			destinationCityLng?: number | null;
		} = {};
		if (hasAnyDestination) {
			const effectiveCountry = hasCountry
				? (destinationCountryCode ?? null)
				: existingTrip.destinationCountryCode;
			const countryChanged = hasCountry && effectiveCountry !== existingTrip.destinationCountryCode;
			const effectiveCity = hasCity ? (destinationCityNameRaw ?? null) : existingTrip.destinationCityName;
			const cityChanged = hasCity && effectiveCity !== existingTrip.destinationCityName;
			if (hasCountry) destinationPatch.destinationCountryCode = effectiveCountry;
			if (hasCity) destinationPatch.destinationCityName = effectiveCity;

			if (
				effectiveCountry &&
				effectiveCity &&
				(hasCity || hasLat || hasLng || (hasAdmin1 && destinationAdmin1CodeRaw))
			) {
				const admin1ForResolve = hasAdmin1
					? destinationAdmin1CodeRaw
					: countryChanged || cityChanged
						? undefined
						: existingTrip.destinationAdmin1Code;
				const latForResolve = hasLat
					? destinationCityLat
					: countryChanged || cityChanged
						? undefined
						: existingTrip.destinationCityLat;
				const lngForResolve = hasLng
					? destinationCityLng
					: countryChanged || cityChanged
						? undefined
						: existingTrip.destinationCityLng;
				const resolved = resolveCitySelection(
					effectiveCountry,
					effectiveCity,
					latForResolve,
					lngForResolve,
					admin1ForResolve
				);
				if (!resolved.ok) {
					v.addError('destinationCityName', resolved.error);
				} else {
					if (hasCity) destinationPatch.destinationCityName = resolved.city.name;
					destinationPatch.destinationAdmin1Code = resolved.city.admin1Code;
					destinationPatch.destinationCityLat = resolved.city.lat;
					destinationPatch.destinationCityLng = resolved.city.lng;
				}
			} else {
				if (!effectiveCountry) {
					destinationPatch.destinationAdmin1Code = null;
					if (countryChanged || !effectiveCity) {
						destinationPatch.destinationCityLat = null;
						destinationPatch.destinationCityLng = null;
					}
				} else if (hasAdmin1) {
					destinationPatch.destinationAdmin1Code = destinationAdmin1CodeRaw ?? null;
				} else if (countryChanged) {
					destinationPatch.destinationAdmin1Code = null;
				}

				if (!effectiveCity) {
					destinationPatch.destinationCityLat = null;
					destinationPatch.destinationCityLng = null;
				} else if (countryChanged && effectiveCity) {
					destinationPatch.destinationCityLat = null;
					destinationPatch.destinationCityLng = null;
				} else {
					if (hasLat) destinationPatch.destinationCityLat = destinationCityLat ?? null;
					if (hasLng) destinationPatch.destinationCityLng = destinationCityLng ?? null;
				}
			}
		}

		const hasStartDate = f.has('startDate');
		const hasEndDate = f.has('endDate');
		const startDate = hasStartDate ? v.date(f.get('startDate'), 'startDate') : undefined;
		const endDate = hasEndDate ? v.date(f.get('endDate'), 'endDate') : undefined;
		if (hasStartDate || hasEndDate) {
			const effectiveStartDate = hasStartDate ? startDate : (existingTrip.startDate ?? undefined);
			const effectiveEndDate = hasEndDate ? endDate : (existingTrip.endDate ?? undefined);
			v.dateRange(effectiveStartDate, effectiveEndDate);
		}

		const canEditNotes = canViewDetails(u.id, existingTrip);
		const hasNotes = canEditNotes && f.has('notes');
		const notes = hasNotes ? v.optionalString(f.get('notes'), 'notes', { max: 5000 }) : undefined;
		const hasTags = f.has('tags');
		const tags = hasTags ? v.optionalString(f.get('tags'), 'tags', { max: 200 }) : undefined;
		const statusRaw = f.get('status');
		const status =
			typeof statusRaw === 'string' && statusRaw
				? v.enumValue(statusRaw, TRIP_STATUSES, 'status')
				: undefined;
		const defaultVisibilityRaw = String(f.get('defaultVisibility') || '').trim();
		const defaultVisibility =
			defaultVisibilityRaw && VISIBILITIES.includes(defaultVisibilityRaw as never)
				? (defaultVisibilityRaw as tripsRepo.Visibility)
				: undefined;
		const hasBaseCurrency = f.has('baseCurrency');
		let baseCurrency: string | undefined;
		if (hasBaseCurrency) {
			const baseCurrencyRaw = String(f.get('baseCurrency') || 'USD').trim().toUpperCase();
			if (!baseCurrencyRaw || baseCurrencyRaw.length > 3) {
				v.addError('baseCurrency', 'Base currency must be 1-3 letters');
			} else {
				baseCurrency = baseCurrencyRaw;
			}
		}

		if (!v.ok()) return fail(400, { error: v.failMessage(), errors: v.errors });

		tripsRepo.updateTrip(tripId, {
			name: name!,
			destination: null,
			...destinationPatch,
			...(hasStartDate ? { startDate: startDate ?? null } : {}),
			...(hasEndDate ? { endDate: endDate ?? null } : {}),
			...(hasNotes ? { notes: notes ?? null } : {}),
			...(hasTags ? { tags: serializeTags(tags) } : {}),
			...(baseCurrency !== undefined ? { baseCurrency } : {}),
			...(status && { status }),
			...(defaultVisibility && { defaultVisibility }),
			updatedAt: nowIso()
		});
		logAudit(u.id, 'trip_update', 'trip', tripId, { status, defaultVisibility });
		setFlash(cookies, 'Trip updated.');
		throw redirect(303, `/trips/${params.id}`);
	},
	delete: async ({ locals, params }) => {
		const u = requireUser(locals);
		await _deleteTrip(u.id, parseTripId(params));
		throw redirect(303, '/trips');
	}
};
