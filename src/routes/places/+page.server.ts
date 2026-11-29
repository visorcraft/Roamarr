import { fail, redirect, type Actions } from '@sveltejs/kit';
import { requireUser } from '$lib/server/auth';
import { checkRateLimit } from '$lib/server/rateLimit';
import { logAudit } from '$lib/server/audit';
import { Validator, httpUrl } from '$lib/server/validation';
import { findCity, resolveCitySelection } from '$lib/server/cities';
import { safeNextPath } from '$lib/server/params';
import { getCityByGeoNameId } from '$lib/server/repositories/travelDataRepo';
import { getMapSettings } from '$lib/server/settings';
import { resolveTileConfig } from '$lib/server/mapTiles';
import {
	listPlaces,
	listPlaceCategories,
	getPlaceById,
	createPlace,
	updatePlace,
	deletePlace,
	setPlaceVisited,
	attachPlaceGpx,
	removePlaceGpx,
	createPlaceCategory,
	deletePlaceCategory,
	getPlaceCategoryById,
	updatePlaceCategory,
	type PlaceInput
} from '$lib/server/places';
import {
	listGalleriesForOwners,
	getGalleryImage,
	addGalleryImages,
	removeGalleryImage,
	moveGalleryImage,
	setGalleryCaption,
	collectGalleryFiles,
	MAX_CAPTION_LENGTH
} from '$lib/server/gallery';
import {
	listPlaceLinksForPlaces,
	createPlaceLink,
	updatePlaceLink,
	deletePlaceLink,
	getPlaceLinkById,
	PLACE_LINK_LABEL_MAX,
	PLACE_LINK_NOTES_MAX,
	type PlaceLink
} from '$lib/server/placeLinks';
import { PLACE_STATUSES } from '$lib/server/db/mongrelSchema';
import type { PlaceSearchProvider } from '$lib/server/placeSearch';
import type { PageServerLoad } from './$types';

const DEFAULT_CATEGORY_COLOR = '#64748b';
const PLACES_REDIRECT_ORIGIN = 'http://roamarr.local';
const DOT_SEGMENT = /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i;

type HydratedCity = { countryCode: string; name: string; lat: number; lng: number };

/** Same-origin `/places` target. Anything else, including dot segments, becomes `/places`. */
export function _safePlacesRedirect(raw: FormDataEntryValue | null | undefined): string {
	if (typeof raw !== 'string' || raw.length === 0 || /\s/.test(raw)) return '/places';
	const next = safeNextPath(raw);
	if (!next) return '/places';
	const rawPath = next.split(/[?#]/, 1)[0] ?? '';
	if (DOT_SEGMENT.test(rawPath)) return '/places';
	let url: URL;
	try {
		url = new URL(next, PLACES_REDIRECT_ORIGIN);
	} catch {
		return '/places';
	}
	if (url.origin !== PLACES_REDIRECT_ORIGIN) return '/places';
	if (DOT_SEGMENT.test(url.pathname) || url.pathname !== '/places') return '/places';
	return `${url.pathname}${url.search}${url.hash}`;
}

function placesReturnTarget(raw: FormDataEntryValue | null | undefined, dropCategoryId?: number): string {
	const target = _safePlacesRedirect(raw);
	if (dropCategoryId == null) return target;
	const url = new URL(target, PLACES_REDIRECT_ORIGIN);
	if (url.searchParams.get('category') !== String(dropCategoryId)) return target;
	url.searchParams.delete('category');
	return `${url.pathname}${url.search}${url.hash}`;
}

function formText(f: FormData, key: string): string {
	const raw = f.get(key);
	return typeof raw === 'string' ? raw : '';
}

function submittedPlaceValues(f: FormData) {
	return {
		id: formText(f, 'id'),
		name: formText(f, 'name'),
		categoryId: formText(f, 'categoryId'),
		address: formText(f, 'address'),
		countryCode: formText(f, 'countryCode'),
		cityName: formText(f, 'cityName'),
		cityLat: formText(f, 'cityLat'),
		cityLng: formText(f, 'cityLng'),
		clearCity: formText(f, 'clearCity'),
		lat: formText(f, 'lat'),
		lng: formText(f, 'lng'),
		durationMin: formText(f, 'durationMin'),
		price: formText(f, 'price'),
		description: formText(f, 'description'),
		status: formText(f, 'status'),
		favorite: formText(f, 'favorite')
	};
}

function savePlaceInvalid(v: Validator, f: FormData) {
	return fail(400, {
		action: 'savePlace' as const,
		error: v.failMessage(),
		errors: v.errors,
		values: submittedPlaceValues(f)
	});
}

function explicitClearCity(raw: FormDataEntryValue | null): boolean {
	return raw === '1' || raw === 'on' || raw === 'true';
}

function coordMatches(submitted: number | undefined, expected: number): boolean {
	return submitted == null || Math.abs(submitted - expected) <= 1e-6;
}

function postedPlaceId(raw: FormDataEntryValue | null): number | null {
	if (typeof raw !== 'string' || !raw.trim()) return null;
	const n = Number(raw);
	if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) return null;
	return n;
}

function parsePriceCents(v: Validator, raw: FormDataEntryValue | null): number | null | undefined {
	const s = typeof raw === 'string' ? raw.trim() : '';
	if (!s) return null;
	const n = Number(s);
	if (!Number.isFinite(n) || n < 0) {
		v.addError('price', 'price must be a non-negative number');
		return undefined;
	}
	return Math.round(n * 100);
}

function parseDurationMin(v: Validator, raw: FormDataEntryValue | null): number | null | undefined {
	const s = typeof raw === 'string' ? raw.trim() : '';
	if (!s) return null;
	const n = Number(s);
	if (!Number.isInteger(n) || n < 0) {
		v.addError('durationMin', 'duration must be a non-negative whole number of minutes');
		return undefined;
	}
	return n;
}

function parsePlaceForm(
	f: FormData,
	opts: { isUpdate: boolean; existingCity: HydratedCity | null }
): { v: Validator; input: PlaceInput } {
	const v = new Validator();
	const name = v.requiredString(f.get('name'), 'name', { max: 200 });
	const categoryId = f.get('categoryId') ? v.positiveId(f.get('categoryId'), 'categoryId') : null;
	const address = v.optionalString(f.get('address'), 'address', { max: 300 });
	const description = v.optionalString(f.get('description'), 'description', { max: 2000 });
	const status = f.get('status')
		? v.enumValue(String(f.get('status')).trim(), PLACE_STATUSES, 'status')
		: undefined;
	const favorite = f.get('favorite') === 'on';
	const durationMin = parseDurationMin(v, f.get('durationMin'));
	const priceCents = parsePriceCents(v, f.get('price'));

	const countryCode =
		f.get('countryCode') && String(f.get('countryCode')).trim()
			? v.countryCode(f.get('countryCode'), 'countryCode')
			: undefined;
	const cityNameRaw = v.optionalString(f.get('cityName'), 'cityName', { max: 200 });
	const cityLatRaw = f.get('cityLat') ? v.latitude(f.get('cityLat'), 'cityLat') : undefined;
	const cityLngRaw = f.get('cityLng') ? v.longitude(f.get('cityLng'), 'cityLng') : undefined;
	const latRaw = f.get('lat') ? v.latitude(f.get('lat'), 'lat') : undefined;
	const lngRaw = f.get('lng') ? v.longitude(f.get('lng'), 'lng') : undefined;

	// Updates omit cityId unless the caller explicitly clears or picks a different city.
	let cityId: number | null | undefined = opts.isUpdate ? undefined : null;
	let lat = latRaw ?? null;
	let lng = lngRaw ?? null;
	const cleared = explicitClearCity(f.get('clearCity'));
	if (opts.isUpdate && cleared) {
		cityId = null;
	} else if (opts.isUpdate && !countryCode && !cityNameRaw) {
		cityId = undefined;
	} else if (
		opts.isUpdate &&
		opts.existingCity &&
		countryCode === opts.existingCity.countryCode &&
		cityNameRaw === opts.existingCity.name &&
		coordMatches(cityLatRaw, opts.existingCity.lat) &&
		coordMatches(cityLngRaw, opts.existingCity.lng)
	) {
		cityId = undefined;
	} else if (countryCode && cityNameRaw) {
		const resolved = resolveCitySelection(countryCode, cityNameRaw, cityLatRaw, cityLngRaw);
		if (!resolved.ok) {
			v.addError('cityName', resolved.error);
		} else if (opts.isUpdate) {
			if (lat == null && lng == null && resolved.city.lat != null && resolved.city.lng != null) {
				lat = resolved.city.lat;
				lng = resolved.city.lng;
			}
			const foundId = findCity(countryCode, resolved.city.name, resolved.city.admin1Code)?.geonameId ?? null;
			if (foundId != null) cityId = foundId;
		} else {
			// Explicit lat/lng inputs win; otherwise fall back to the city's coords.
			if (lat == null || lng == null) {
				lat = resolved.city.lat;
				lng = resolved.city.lng;
			}
			cityId = findCity(countryCode, resolved.city.name, resolved.city.admin1Code)?.geonameId ?? null;
		}
	} else if (opts.isUpdate) {
		cityId = undefined;
	}

	if ((lat == null) !== (lng == null)) {
		const message = 'Latitude and longitude must be set together';
		if (lat == null && !v.errors.lat) v.addError('lat', message);
		if (lng == null && !v.errors.lng) v.addError('lng', message);
	}

	return {
		v,
		input: {
			name: name ?? '',
			categoryId: categoryId ?? null,
			address: address ?? null,
			cityId,
			lat,
			lng,
			durationMin: durationMin ?? null,
			priceCents: priceCents ?? null,
			description: description ?? null,
			status: status ?? 'planned',
			favorite
		}
	};
}

export const load: PageServerLoad = ({ locals, url }) => {
	const u = requireUser(locals);
	const categories = listPlaceCategories(u.id);

	const categoryParam = url.searchParams.get('category');
	const categoryId = categoryParam && Number.isFinite(Number(categoryParam)) ? Number(categoryParam) : null;
	const statusParam = url.searchParams.get('status');
	const status = statusParam === 'planned' || statusParam === 'visited' ? statusParam : null;
	const favorite = url.searchParams.get('favorite') === '1';
	const q = url.searchParams.get('q')?.trim() ?? '';

	const places = listPlaces(u.id, {
		categoryId,
		status: status ?? undefined,
		favorite: favorite || undefined,
		search: q || undefined
	});
	const citiesById: Record<number, HydratedCity> = {};
	for (const place of places) {
		if (place.cityId == null || citiesById[place.cityId]) continue;
		const city = getCityByGeoNameId(place.cityId);
		if (!city) continue;
		citiesById[place.cityId] = {
			countryCode: city.countryCode,
			name: city.name,
			lat: city.lat,
			lng: city.lng
		};
	}
	const colorByCategory = new Map(categories.map((c) => [c.id, c.color]));
	const placeColor = (p: (typeof places)[number]) =>
		(p.categoryId != null && colorByCategory.get(p.categoryId)) || DEFAULT_CATEGORY_COLOR;
	const markers = places
		.filter((p) => p.lat != null && p.lng != null)
		.map((p) => ({
			id: p.id,
			name: p.name,
			lat: p.lat!,
			lng: p.lng!,
			color: placeColor(p)
		}));
	const gpxTracks = places
		.filter((p) => p.gpxAttachmentId != null)
		.map((p) => ({
			url: `/places/${p.id}/gpx`,
			label: p.name,
			color: placeColor(p)
		}));

	const mapSettings = getMapSettings();
	const mapsEnabled = mapSettings.mapsEnabled;
	const placeSearchProvider: PlaceSearchProvider =
		mapSettings.placeSearchProvider === 'google' ? 'google' : 'nominatim';
	const galleryByPlace = listGalleriesForOwners(
		'place',
		places.map((p) => p.id)
	);
	const galleries: Record<number, { id: number; url: string; caption: string | null; filename: string }[]> = {};
	for (const [placeId, images] of galleryByPlace) {
		galleries[placeId] = images.map((image) => ({
			id: image.id,
			url: `/places/${placeId}/gallery/${image.id}`,
			caption: image.caption,
			filename: image.filename
		}));
	}
	const linksByPlace: Record<number, PlaceLink[]> = {};
	for (const [placeId, links] of listPlaceLinksForPlaces(places.map((p) => p.id))) {
		linksByPlace[placeId] = links;
	}
	return {
		places,
		categories,
		citiesById,
		filters: { categoryId, status, favorite, q },
		mapsEnabled,
		placeSearchProvider,
		map: mapsEnabled ? resolveTileConfig() : null,
		markers,
		gpxTracks: mapsEnabled ? gpxTracks : [],
		galleries,
		linksByPlace
	};
};

export const actions: Actions = {
	savePlace: async ({ request, locals, getClientAddress }) => {
		const u = requireUser(locals);
		const limit = checkRateLimit(getClientAddress(), 'places:save');
		if (!limit.allowed) {
			return fail(429, {
				action: 'savePlace' as const,
				error: 'Too many attempts. Try again later.',
				retryAfter: limit.retryAfter
			});
		}
		const f = await request.formData();
		const idRaw = f.get('id');
		const idText = idRaw == null ? '' : String(idRaw).trim();
		const isUpdate = idText.length > 0;
		const postedId = postedPlaceId(typeof idRaw === 'string' ? idRaw : idText);
		const existing = postedId != null ? getPlaceById(postedId, u.id) : null;
		const existingCityRow = existing?.cityId != null ? getCityByGeoNameId(existing.cityId) : null;
		const existingCity: HydratedCity | null = existingCityRow
			? {
					countryCode: existingCityRow.countryCode,
					name: existingCityRow.name,
					lat: existingCityRow.lat,
					lng: existingCityRow.lng
				}
			: null;
		const { v, input } = parsePlaceForm(f, { isUpdate, existingCity });
		if (!v.ok()) return savePlaceInvalid(v, f);
		if (isUpdate) {
			const id = v.positiveId(idRaw, 'id');
			if (!v.ok() || !id) return savePlaceInvalid(v, f);
			if (!existing || existing.id !== id) return fail(404, { error: 'Not found' });
			updatePlace(id, u.id, input);
			logAudit(u.id, 'place_update', 'place', id);
		} else {
			const place = createPlace(u.id, input);
			logAudit(u.id, 'place_create', 'place', place.id);
		}
		throw redirect(303, placesReturnTarget(f.get('returnTo')));
	},

	deletePlace: async ({ request, locals }) => {
		const u = requireUser(locals);
		const f = await request.formData();
		const v = new Validator();
		const id = v.positiveId(f.get('id'), 'id');
		if (!v.ok() || !id) return fail(400, { error: v.failMessage(), errors: v.errors });
		if (!getPlaceById(id, u.id)) return fail(404, { error: 'Not found' });
		await deletePlace(id, u.id);
		logAudit(u.id, 'place_delete', 'place', id);
		throw redirect(303, placesReturnTarget(f.get('returnTo')));
	},

	toggleVisited: async ({ request, locals }) => {
		const u = requireUser(locals);
		const f = await request.formData();
		const v = new Validator();
		const id = v.positiveId(f.get('id'), 'id');
		if (!v.ok() || !id) return fail(400, { error: v.failMessage(), errors: v.errors });
		const existing = getPlaceById(id, u.id);
		if (!existing) return fail(404, { error: 'Not found' });
		const place = setPlaceVisited(id, u.id, existing.status !== 'visited');
		logAudit(u.id, 'place_toggle_visited', 'place', id, { status: place.status });
		throw redirect(303, placesReturnTarget(f.get('returnTo')));
	},

	toggleFavorite: async ({ request, locals }) => {
		const u = requireUser(locals);
		const f = await request.formData();
		const v = new Validator();
		const id = v.positiveId(f.get('id'), 'id');
		if (!v.ok() || !id) return fail(400, { error: v.failMessage(), errors: v.errors });
		const existing = getPlaceById(id, u.id);
		if (!existing) return fail(404, { error: 'Not found' });
		updatePlace(id, u.id, { favorite: !existing.favorite });
		throw redirect(303, placesReturnTarget(f.get('returnTo')));
	},

	uploadGpx: async ({ request, locals, getClientAddress }) => {
		const u = requireUser(locals);
		const limit = checkRateLimit(getClientAddress(), 'places:gpx');
		if (!limit.allowed) {
			return fail(429, { error: 'Too many attempts. Try again later.', retryAfter: limit.retryAfter });
		}
		const f = await request.formData();
		const v = new Validator();
		const id = v.positiveId(f.get('id'), 'id');
		if (!v.ok() || !id) return fail(400, { error: v.failMessage(), errors: v.errors });
		if (!getPlaceById(id, u.id)) return fail(404, { error: 'Not found' });
		const file = f.get('file');
		if (!(file instanceof File) || file.size === 0) {
			return fail(400, { error: 'A GPX file is required' });
		}
		await attachPlaceGpx(u.id, id, file);
		throw redirect(303, placesReturnTarget(f.get('returnTo')));
	},

	removeGpx: async ({ request, locals }) => {
		const u = requireUser(locals);
		const f = await request.formData();
		const v = new Validator();
		const id = v.positiveId(f.get('id'), 'id');
		if (!v.ok() || !id) return fail(400, { error: v.failMessage(), errors: v.errors });
		if (!getPlaceById(id, u.id)) return fail(404, { error: 'Not found' });
		await removePlaceGpx(u.id, id);
		throw redirect(303, placesReturnTarget(f.get('returnTo')));
	},

	uploadGalleryImages: async ({ request, locals, getClientAddress }) => {
		const u = requireUser(locals);
		const limit = checkRateLimit(getClientAddress(), 'places:gallery');
		if (!limit.allowed) {
			return fail(429, { error: 'Too many attempts. Try again later.', retryAfter: limit.retryAfter });
		}
		const f = await request.formData();
		const v = new Validator();
		const id = v.positiveId(f.get('id'), 'id');
		if (!v.ok() || !id) return fail(400, { error: v.failMessage(), errors: v.errors });
		if (!getPlaceById(id, u.id)) return fail(404, { error: 'Not found' });
		const files = collectGalleryFiles(f);
		if (!files.length) return fail(400, { error: 'At least one image file is required' });
		await addGalleryImages(u.id, 'place', id, files);
		throw redirect(303, placesReturnTarget(f.get('returnTo')));
	},

	removeGalleryImage: async ({ request, locals }) => {
		const u = requireUser(locals);
		const f = await request.formData();
		const v = new Validator();
		const id = v.positiveId(f.get('id'), 'id');
		const imageId = v.positiveId(f.get('imageId'), 'imageId');
		if (!v.ok() || !id || !imageId) return fail(400, { error: v.failMessage(), errors: v.errors });
		if (!getPlaceById(id, u.id)) return fail(404, { error: 'Not found' });
		const image = getGalleryImage(imageId);
		if (!image || image.ownerType !== 'place' || image.ownerId !== id) {
			return fail(404, { error: 'Not found' });
		}
		await removeGalleryImage(u.id, imageId);
		throw redirect(303, placesReturnTarget(f.get('returnTo')));
	},

	moveGalleryImage: async ({ request, locals }) => {
		const u = requireUser(locals);
		const f = await request.formData();
		const v = new Validator();
		const id = v.positiveId(f.get('id'), 'id');
		const imageId = v.positiveId(f.get('imageId'), 'imageId');
		if (!v.ok() || !id || !imageId) return fail(400, { error: v.failMessage(), errors: v.errors });
		const direction = String(f.get('direction') || '');
		if (direction !== 'earlier' && direction !== 'later') {
			return fail(400, { error: 'direction must be earlier or later' });
		}
		if (!getPlaceById(id, u.id)) return fail(404, { error: 'Not found' });
		const image = getGalleryImage(imageId);
		if (!image || image.ownerType !== 'place' || image.ownerId !== id) {
			return fail(404, { error: 'Not found' });
		}
		moveGalleryImage(u.id, imageId, direction);
		throw redirect(303, placesReturnTarget(f.get('returnTo')));
	},

	setGalleryCaption: async ({ request, locals }) => {
		const u = requireUser(locals);
		const f = await request.formData();
		const v = new Validator();
		const id = v.positiveId(f.get('id'), 'id');
		const imageId = v.positiveId(f.get('imageId'), 'imageId');
		const caption = v.optionalString(f.get('caption'), 'caption', { max: MAX_CAPTION_LENGTH });
		if (!v.ok() || !id || !imageId) return fail(400, { error: v.failMessage(), errors: v.errors });
		if (!getPlaceById(id, u.id)) return fail(404, { error: 'Not found' });
		const image = getGalleryImage(imageId);
		if (!image || image.ownerType !== 'place' || image.ownerId !== id) {
			return fail(404, { error: 'Not found' });
		}
		setGalleryCaption(u.id, imageId, caption ?? null);
		throw redirect(303, placesReturnTarget(f.get('returnTo')));
	},

	saveLink: async ({ request, locals }) => {
		const u = requireUser(locals);
		const f = await request.formData();
		const v = new Validator();
		const id = v.positiveId(f.get('id'), 'id');
		const label = v.requiredString(f.get('label'), 'label', { max: PLACE_LINK_LABEL_MAX });
		const notes = v.optionalString(f.get('notes'), 'notes', { max: PLACE_LINK_NOTES_MAX });
		const urlResult = httpUrl(f.get('url'), 'url');
		if (!urlResult.ok) v.addError('url', urlResult.error);
		if (!v.ok() || !id || !label || !urlResult.ok) {
			return fail(400, { error: v.failMessage(), errors: v.errors });
		}
		if (!getPlaceById(id, u.id)) return fail(404, { error: 'Not found' });
		const linkIdRaw = f.get('linkId');
		if (linkIdRaw && String(linkIdRaw).trim()) {
			const linkId = v.positiveId(linkIdRaw, 'linkId');
			if (!v.ok() || !linkId) return fail(400, { error: v.failMessage(), errors: v.errors });
			const existing = getPlaceLinkById(linkId);
			if (!existing || existing.placeId !== id) return fail(404, { error: 'Not found' });
			updatePlaceLink(u.id, id, linkId, { label, url: urlResult.value, notes: notes ?? null });
		} else {
			createPlaceLink(u.id, id, { label, url: urlResult.value, notes: notes ?? null });
		}
		throw redirect(303, placesReturnTarget(f.get('returnTo')));
	},

	deleteLink: async ({ request, locals }) => {
		const u = requireUser(locals);
		const f = await request.formData();
		const v = new Validator();
		const id = v.positiveId(f.get('id'), 'id');
		const linkId = v.positiveId(f.get('linkId'), 'linkId');
		if (!v.ok() || !id || !linkId) return fail(400, { error: v.failMessage(), errors: v.errors });
		if (!getPlaceById(id, u.id)) return fail(404, { error: 'Not found' });
		const existing = getPlaceLinkById(linkId);
		if (!existing || existing.placeId !== id) return fail(404, { error: 'Not found' });
		deletePlaceLink(u.id, id, linkId);
		throw redirect(303, placesReturnTarget(f.get('returnTo')));
	},

	createCategory: async ({ request, locals, getClientAddress }) => {
		const u = requireUser(locals);
		const limit = checkRateLimit(getClientAddress(), 'places:category');
		if (!limit.allowed) {
			return fail(429, { error: 'Too many attempts. Try again later.', retryAfter: limit.retryAfter });
		}
		const f = await request.formData();
		const v = new Validator();
		const name = v.requiredString(f.get('name'), 'name', { max: 100 });
		const color = v.optionalString(f.get('color'), 'color', { max: 20 });
		if (!v.ok()) return fail(400, { error: v.failMessage(), errors: v.errors });
		const category = createPlaceCategory(u.id, { name: name!, color });
		logAudit(u.id, 'place_category_create', 'place_category', category.id);
		throw redirect(303, placesReturnTarget(f.get('returnTo')));
	},

	updateCategory: async ({ request, locals, getClientAddress }) => {
		const u = requireUser(locals);
		const limit = checkRateLimit(getClientAddress(), 'places:category');
		if (!limit.allowed) {
			return fail(429, { error: 'Too many attempts. Try again later.', retryAfter: limit.retryAfter });
		}
		const f = await request.formData();
		const v = new Validator();
		const id = v.positiveId(f.get('id'), 'id');
		const name = v.requiredString(f.get('name'), 'name', { max: 100 });
		const color = v.optionalString(f.get('color'), 'color', { max: 20 });
		if (color && !/^#[0-9a-fA-F]{6}$/.test(color)) {
			v.addError('color', 'color must be a hex color like #2f9e44');
		}
		if (!v.ok() || !id) return fail(400, { error: v.failMessage(), errors: v.errors });
		if (!getPlaceCategoryById(id, u.id)) return fail(404, { error: 'Not found' });
		updatePlaceCategory(id, u.id, { name: name!, color });
		logAudit(u.id, 'place_category_update', 'place_category', id);
		throw redirect(303, placesReturnTarget(f.get('returnTo')));
	},

	deleteCategory: async ({ request, locals }) => {
		const u = requireUser(locals);
		const f = await request.formData();
		const v = new Validator();
		const id = v.positiveId(f.get('id'), 'id');
		if (!v.ok() || !id) return fail(400, { error: v.failMessage(), errors: v.errors });
		deletePlaceCategory(id, u.id);
		logAudit(u.id, 'place_category_delete', 'place_category', id);
		throw redirect(303, placesReturnTarget(f.get('returnTo'), id));
	}
};
