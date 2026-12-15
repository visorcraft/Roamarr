import { DateTime } from 'luxon';
import {
	eq as kitEq,
	and as kitAnd,
	or as kitOr,
	gte as kitGte,
	lte as kitLte,
	lt as kitLt,
	isNotNull as kitIsNotNull
} from '@visorcraft/mongreldb-kit';
import { kit } from './db';
import { weatherCache, trips, segments } from './db/mongrelSchema';
import { getUserById } from './repositories/usersRepo';
import { loadTripFor } from '../../routes/trips/shared';
import { weatherCodeSummary } from '$lib/weatherCodes';
import { checkRateLimit } from './rateLimit';
import { nowIso } from './tz';

const OPEN_METEO_URL = 'https://api.open-meteo.com/v1/forecast';
const OPEN_METEO_ARCHIVE_URL = 'https://archive-api.open-meteo.com/v1/archive';
const FORECAST_DAYS = 14;
export const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
/** Climate (typical-weather) rows are stable; cache them far longer. */
export const CLIMATE_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Years of archive samples averaged for a typical-weather day. */
const CLIMATE_YEARS = 5;
/** How many days past the forecast horizon get typical-weather estimates. */
export const CLIMATE_MAX_DAYS = 14;

export type WeatherUnits = 'metric' | 'imperial';

// The forecast is always fetched + cached in metric (so the cache and the
// advisory thresholds stay uniform across users) and converted for display
// only, based on the per-user `temperature_unit` preference.
export function unitsForUser(temperatureUnit: string | null | undefined): WeatherUnits {
	return temperatureUnit === 'f' ? 'imperial' : 'metric';
}

const cToF = (c: number) => (c * 9) / 5 + 32;
const kmhToMph = (k: number) => k * 0.621371;

export interface DayForecast {
	date: string;
	locationLabel: string;
	tempMin: number | null;
	tempMax: number | null;
	precipProb: number | null;
	windMax: number | null;
	code: number | null;
	summary: string;
	degraded?: boolean;
	/** True when the day is a climatological average, not a live forecast. */
	typical?: boolean;
}

export interface TripWeatherOverview {
	headline: string;
	days: DayForecast[];
	advisory: string | null;
	tempUnit: '°C' | '°F';
	windUnit: 'km/h' | 'mph';
	degraded: boolean;
}

interface OpenMeteoDaily {
	time: string[];
	temperature_2m_max: number[];
	temperature_2m_min: number[];
	precipitation_probability_max: number[];
	wind_speed_10m_max: number[];
	weather_code: number[];
}

interface OpenMeteoResponse {
	daily?: OpenMeteoDaily;
	error?: string;
}

export function locationKey(lat: number, lng: number): string {
	return `${Math.round(lat * 100) / 100}|${Math.round(lng * 100) / 100}`;
}

export async function fetchForecast(lat: number, lng: number): Promise<OpenMeteoResponse> {
	const params = new URLSearchParams({
		latitude: String(lat),
		longitude: String(lng),
		daily: [
			'temperature_2m_max',
			'temperature_2m_min',
			'precipitation_probability_max',
			'wind_speed_10m_max',
			'weather_code'
		].join(','),
		temperature_unit: 'celsius',
		forecast_days: String(FORECAST_DAYS),
		timezone: 'auto'
	});
	const res = await fetch(`${OPEN_METEO_URL}?${params}`, { signal: AbortSignal.timeout(10_000) });
	if (!res.ok) throw new Error(`Open-Meteo returned ${res.status}`);
	return (await res.json()) as OpenMeteoResponse;
}

function getCachedRow(locationKeyStr: string, forDate: string) {
	return kit
		.selectFrom(weatherCache)
		.where(
			kitAnd(
				kitEq(weatherCache.location_key, locationKeyStr),
				kitEq(weatherCache.for_date, forDate)
			)
		)
		.executeSync()[0];
}

function parsePayload(value: unknown): OpenMeteoResponse | null {
	// `payload_json` is a `json()` column (migration 0010 converted any legacy
	// text rows in place). MongrelDB Kit stores json columns as UTF-8 bytes and
	// reads them back as strings, so the value is parsed here. The object branch
	// is kept so a future Kit that returns parsed json values needs no change.
	if (value == null) return null;
	if (typeof value === 'string') {
		try {
			return JSON.parse(value) as OpenMeteoResponse;
		} catch {
			return null;
		}
	}
	if (typeof value === 'object') return value as OpenMeteoResponse;
	return null;
}

function getFreshPayload(
	locationKeyStr: string,
	forDate: string,
	ttlMs: number = CACHE_TTL_MS
): OpenMeteoResponse | null {
	const row = getCachedRow(locationKeyStr, forDate);
	if (!row) return null;
	const fetchedAt = row.fetched_at as string;
	if (Date.now() - new Date(fetchedAt).getTime() > ttlMs) return null;
	return parsePayload(row.payload_json);
}

function getStalePayload(locationKeyStr: string, forDate: string): OpenMeteoResponse | null {
	const row = getCachedRow(locationKeyStr, forDate);
	return parsePayload(row?.payload_json);
}

function upsertCache(locationKeyStr: string, forDate: string, payload: string): void {
	const existing = kit
		.selectFrom(weatherCache)
		.where(
			kitAnd(
				kitEq(weatherCache.location_key, locationKeyStr),
				kitEq(weatherCache.for_date, forDate)
			)
		)
		.executeSync();
	const now = nowIso();
	if (existing.length > 0) {
		kit
			.updateTable(weatherCache)
			.set({ fetched_at: now, payload_json: payload })
			.where(kitEq(weatherCache.id, existing[0].id))
			.executeSync();
	} else {
		kit.insertInto(weatherCache).values({
			location_key: locationKeyStr,
			for_date: forDate,
			fetched_at: now,
			payload_json: payload
		} as any).executeSync();
	}
}

function singleDayPayload(daily: OpenMeteoDaily, i: number): string {
	return JSON.stringify({
		daily: {
			time: [daily.time[i]],
			temperature_2m_max: [daily.temperature_2m_max[i]],
			temperature_2m_min: [daily.temperature_2m_min[i]],
			precipitation_probability_max: [daily.precipitation_probability_max[i]],
			wind_speed_10m_max: [daily.wind_speed_10m_max[i]],
			weather_code: [daily.weather_code[i]]
		}
	});
}

/**
 * True when a trip's dates overlap [todayIso, horizonEndIso].
 * Upcoming trips may omit an end date. An in-progress trip must have started
 * before today and carry an explicit, parseable end date on or after today.
 * A past trip with no end date is not active.
 */
function tripOverlapsForecastHorizon(
	start: string | null,
	end: string | null,
	todayIso: string,
	horizonEndIso: string
): boolean {
	if (!start) return false;
	const startIso = DateTime.fromISO(start).toISODate();
	if (!startIso) return false;
	if (startIso >= todayIso && startIso <= horizonEndIso) return true;
	if (startIso >= todayIso || end == null) return false;
	const endIso = DateTime.fromISO(end).toISODate();
	return endIso != null && endIso >= todayIso;
}

/**
 * Prefetch and cache forecasts for trips whose dates overlap the forecast
 * horizon: upcoming trips that start within it, and in-progress trips that
 * already started and still have an end date on or after today. Each unique
 * destination coordinate is fetched once; failures for one location do not
 * block other locations and are logged without throwing.
 */
export async function refreshWeatherCache(now: Date = new Date()): Promise<{ refreshed: number }> {
	const today = DateTime.fromJSDate(now).startOf('day');
	const horizonEnd = today.plus({ days: FORECAST_DAYS - 1 });
	const todayIso = today.toISODate()!;
	const horizonEndIso = horizonEnd.toISODate()!;

	const candidates = kit
		.selectFrom(trips)
		.where(
			kitOr(
				kitAnd(kitGte(trips.start_date, todayIso), kitLte(trips.start_date, horizonEndIso)),
				kitAnd(
					kitLt(trips.start_date, todayIso),
					kitIsNotNull(trips.end_date),
					kitGte(trips.end_date, todayIso)
				)
			)
		)
		.executeSync();

	const seen = new Set<string>();
	for (const row of candidates) {
		if (
			!tripOverlapsForecastHorizon(
				(row.start_date as string) || null,
				(row.end_date as string) || null,
				todayIso,
				horizonEndIso
			)
		) {
			continue;
		}
		const lat = row.destination_city_lat;
		const lng = row.destination_city_lng;
		if (lat == null || lng == null) continue;

		const key = locationKey(Number(lat), Number(lng));
		if (seen.has(key)) continue;
		seen.add(key);

		try {
			const response = await fetchForecast(Number(lat), Number(lng));
			if (!response.daily) continue;
			const daily = response.daily;
			for (let i = 0; i < daily.time.length; i++) {
				upsertCache(key, daily.time[i], singleDayPayload(daily, i));
			}
		} catch (e) {
			console.error('[weather] refresh cache failed for', key, e);
		}
	}
	return { refreshed: seen.size };
}

/**
 * Delete cached forecast rows for dates that have already passed. The cache is
 * append-only otherwise (each trip/location/forecast-day upserts rows that are
 * never removed), so without this it grows without bound over the process
 * lifetime. Keeps today and all future days. Returns the number of rows removed.
 */
export function purgeExpiredWeatherCache(now: Date = new Date()): { deleted: number } {
	const todayStart = DateTime.fromJSDate(now).startOf('day');
	const yesterday = todayStart.minus({ days: 1 }).toISODate()!;
	const deleted = kit
		.deleteFrom(weatherCache)
		.where(kitLte(weatherCache.for_date, yesterday))
		.executeSync();
	return { deleted: Number(deleted) };
}

interface OpenMeteoArchiveDaily {
	time: string[];
	temperature_2m_max: Array<number | null>;
	temperature_2m_min: Array<number | null>;
}

interface OpenMeteoArchiveResponse {
	daily?: OpenMeteoArchiveDaily;
	error?: string;
}

/**
 * Fetch one Open-Meteo archive window covering every valid target date and
 * average the samples for each target month-day. The window runs from
 * CLIMATE_YEARS before the earliest date through one year before the latest,
 * which is the same window a single date used. Keyless like the forecast API;
 * used for trip days beyond the forecast horizon, where the result is a
 * climatological "typical" day, not a forecast.
 */
export async function fetchClimateRange(
	lat: number,
	lng: number,
	dates: string[]
): Promise<Map<string, { tempMin: number; tempMax: number }>> {
	const targets = new Map<string, DateTime>();
	for (const date of dates) {
		if (targets.has(date)) continue;
		const parsed = DateTime.fromISO(date);
		if (!parsed.isValid) continue;
		targets.set(date, parsed);
	}
	if (targets.size === 0) return new Map();

	let minTarget: DateTime | null = null;
	let maxTarget: DateTime | null = null;
	const byMonthDay = new Map<string, { highs: number[]; lows: number[] }>();
	for (const target of targets.values()) {
		if (minTarget == null || target < minTarget) minTarget = target;
		if (maxTarget == null || target > maxTarget) maxTarget = target;
		const monthDay = target.toFormat('MM-dd');
		if (!byMonthDay.has(monthDay)) byMonthDay.set(monthDay, { highs: [], lows: [] });
	}

	const params = new URLSearchParams({
		latitude: String(lat),
		longitude: String(lng),
		start_date: minTarget!.minus({ years: CLIMATE_YEARS }).toISODate()!,
		end_date: maxTarget!.minus({ years: 1 }).toISODate()!,
		daily: 'temperature_2m_max,temperature_2m_min',
		temperature_unit: 'celsius',
		timezone: 'auto'
	});
	const res = await fetch(`${OPEN_METEO_ARCHIVE_URL}?${params}`, {
		signal: AbortSignal.timeout(10_000)
	});
	if (!res.ok) throw new Error(`Open-Meteo archive returned ${res.status}`);
	const body = (await res.json()) as OpenMeteoArchiveResponse;
	const daily = body.daily;
	const result = new Map<string, { tempMin: number; tempMax: number }>();
	if (!daily) return result;

	for (let i = 0; i < daily.time.length; i++) {
		const bucket = byMonthDay.get(daily.time[i].slice(5));
		if (!bucket) continue;
		const hi = daily.temperature_2m_max[i];
		const lo = daily.temperature_2m_min[i];
		if (hi != null) bucket.highs.push(hi);
		if (lo != null) bucket.lows.push(lo);
	}

	const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
	for (const [date, target] of targets) {
		const bucket = byMonthDay.get(target.toFormat('MM-dd'));
		if (!bucket || bucket.highs.length === 0 || bucket.lows.length === 0) continue;
		result.set(date, { tempMin: avg(bucket.lows), tempMax: avg(bucket.highs) });
	}
	return result;
}

/** Average archive samples for one date. Same window as `fetchClimateRange` of that date alone. */
export async function fetchClimateAverage(
	lat: number,
	lng: number,
	date: string
): Promise<{ tempMin: number; tempMax: number } | null> {
	const averages = await fetchClimateRange(lat, lng, [date]);
	return averages.get(date) ?? null;
}

function climateCacheKey(lat: number, lng: number): string {
	return `${locationKey(lat, lng)}|climate`;
}

function climatePayload(date: string, temps: { tempMin: number; tempMax: number }): string {
	return JSON.stringify({
		daily: {
			time: [date],
			temperature_2m_max: [temps.tempMax],
			temperature_2m_min: [temps.tempMin],
			precipitation_probability_max: [null],
			wind_speed_10m_max: [null],
			weather_code: [null]
		}
	});
}

/**
 * Typical-weather estimate for a trip day beyond the forecast horizon.
 * Cached per rounded location + exact date for CLIMATE_CACHE_TTL_MS; on fetch
 * failure any stale row is used and the result is marked degraded.
 */
export async function getCachedClimate(
	lat: number,
	lng: number,
	date: string
): Promise<DayForecast | null> {
	const key = climateCacheKey(lat, lng);
	const fresh = getFreshPayload(key, date, CLIMATE_CACHE_TTL_MS);
	let temps: { tempMin: number; tempMax: number } | null = null;
	let degraded = false;
	if (fresh?.daily) {
		temps = {
			tempMin: fresh.daily.temperature_2m_min[0],
			tempMax: fresh.daily.temperature_2m_max[0]
		};
	} else {
		const stale = getStalePayload(key, date);
		try {
			temps = await fetchClimateAverage(lat, lng, date);
			if (!temps) return null;
			upsertCache(key, date, climatePayload(date, temps));
		} catch {
			if (!stale?.daily) return null;
			temps = {
				tempMin: stale.daily.temperature_2m_min[0],
				tempMax: stale.daily.temperature_2m_max[0]
			};
			degraded = true;
		}
	}
	return {
		date,
		locationLabel: '',
		tempMax: temps.tempMax,
		tempMin: temps.tempMin,
		precipProb: null,
		windMax: null,
		code: null,
		summary: 'Typical',
		degraded,
		typical: true
	};
}

export async function getCachedForecast(
	lat: number,
	lng: number,
	date: string
): Promise<DayForecast | null> {	const key = locationKey(lat, lng);
	const fresh = getFreshPayload(key, date);
	let daily: OpenMeteoDaily | undefined;
	let degraded = false;
	if (fresh) {
		daily = fresh.daily;
	} else {
		const stale = getStalePayload(key, date);
		try {
			const response = await fetchForecast(lat, lng);
			if (!response.daily) return null;
			daily = response.daily;
			for (let i = 0; i < daily.time.length; i++) {
				upsertCache(key, daily.time[i], singleDayPayload(daily, i));
			}
		} catch {
			if (!stale) return null;
			daily = stale.daily;
			degraded = true;
		}
	}
	if (!daily) return null;
	const idx = daily.time.indexOf(date);
	if (idx === -1) return null;
	return {
		date,
		locationLabel: '',
		tempMax: daily.temperature_2m_max[idx],
		tempMin: daily.temperature_2m_min[idx],
		precipProb: daily.precipitation_probability_max[idx],
		windMax: daily.wind_speed_10m_max[idx],
		code: daily.weather_code[idx],
		summary: weatherCodeSummary(daily.weather_code[idx]),
		degraded
	};
}

interface TripLocationRow {
	destinationCityLat: number | null;
	destinationCityLng: number | null;
	destinationCityName: string | null;
	startDate: string | null;
	endDate: string | null;
}

function loadTripRow(tripId: number): TripLocationRow | null {
	// Prefer indexed PK lookup; fall back to fullscan when the HOT/PK index is desynced.
	const row =
		kit.selectFrom(trips).where(kitEq(trips.id, BigInt(tripId))).executeSync()[0] ??
		kit
			.selectFrom(trips)
			.executeSync()
			.find((t) => Number(t.id) === tripId);
	if (!row) return null;
	return {
		destinationCityLat: row.destination_city_lat == null ? null : Number(row.destination_city_lat),
		destinationCityLng: row.destination_city_lng == null ? null : Number(row.destination_city_lng),
		destinationCityName: (row.destination_city_name as string) || null,
		startDate: (row.start_date as string) || null,
		endDate: (row.end_date as string) || null
	};
}

interface SegmentLocation {
	lat: number | null;
	lng: number | null;
	cityName: string | null;
	startAt: string | null;
	endAt: string | null;
}

function loadSegmentLocations(tripId: number): SegmentLocation[] {
	const rows = kit.selectFrom(segments).where(kitEq(segments.trip_id, BigInt(tripId))).executeSync();
	return rows.map((s) => ({
		lat: s.city_lat == null ? null : Number(s.city_lat),
		lng: s.city_lng == null ? null : Number(s.city_lng),
		cityName: (s.city_name as string) || null,
		startAt: (s.start_at as string) || null,
		endAt: (s.end_at as string) || null
	}));
}

// A day resolves to the shortest closed segment whose range overlaps that
// calendar day (the most specific place: a port call over the cruise, a day
// trip over the hotel), the latest start breaking a tie; else to the open-ended
// segment with the latest start on or before the end of the day; else null so
// the caller falls back to the trip destination. When two closed segments have
// the same length and the same start, or two open-ended segments have the same
// start, the earlier row wins. Comparison is by calendar day, so a segment
// that starts later the same day still matches that day. Malformed instants
// are skipped.
function findSegmentForDate(segments: SegmentLocation[], dateStr: string): SegmentLocation | null {
	const targetDateTime = DateTime.fromISO(dateStr);
	if (!targetDateTime.isValid) return null;
	const targetDayStart = targetDateTime.startOf('day').toMillis();
	const targetDayEnd = targetDateTime.endOf('day').toMillis();
	let closed: SegmentLocation | null = null;
	let closedLength = Infinity;
	let closedStart = -Infinity;
	let best: SegmentLocation | null = null;
	let bestStart = -Infinity;
	for (const s of segments) {
		if (s.lat == null || s.lng == null) continue;
		if (!s.startAt) continue;
		const startDateTime = DateTime.fromISO(s.startAt);
		if (!startDateTime.isValid) continue;
		const start = startDateTime.toMillis();
		if (s.endAt) {
			const endDateTime = DateTime.fromISO(s.endAt);
			if (!endDateTime.isValid) continue;
			const end = endDateTime.toMillis();
			if (start > targetDayEnd || end < targetDayStart) continue;
			const length = end - start;
			if (length < closedLength || (length === closedLength && start > closedStart)) {
				closed = s;
				closedLength = length;
				closedStart = start;
			}
			continue;
		}
		if (start <= targetDayEnd && start > bestStart) {
			best = s;
			bestStart = start;
		}
	}
	return closed ?? best;
}

// `days` are metric here; thresholds stay metric and the wind value is formatted
// in the display unit so the text matches the converted forecast cards.
// Typical (climatological) days are averages, not predictions, so they never
// raise advisories.
function buildAdvisory(days: DayForecast[], units: WeatherUnits): string | null {
	const warnings: string[] = [];
	for (const d of days) {
		if (d.typical) continue;
		if (d.windMax != null && d.windMax >= 50) {
			const w = units === 'imperial' ? `${kmhToMph(d.windMax).toFixed(0)} mph` : `${d.windMax.toFixed(0)} km/h`;
			warnings.push(`High wind (${w}) on ${d.date}`);
		}
		if (d.precipProb != null && d.precipProb >= 80 && [65, 67, 82, 95, 96, 99].includes(d.code ?? -1))
			warnings.push(`Heavy precipitation on ${d.date}`);
		if (d.tempMin != null && d.tempMin <= 0) warnings.push(`Freezing temperatures on ${d.date}`);
	}
	return warnings.length > 0 ? warnings.join('; ') : null;
}

interface PlannedWeatherDay {
	dateStr: string;
	isClimate: boolean;
	lat: number | null;
	lng: number | null;
	label: string;
	climateTemps?: { tempMin: number; tempMax: number } | null;
	climateDegraded?: boolean;
}

// One archive request per rounded location for the climate days that are not
// already fresh in the cache. A failed location falls back to any stale row
// for each of its dates.
async function resolveClimateDays(planned: PlannedWeatherDay[]): Promise<void> {
	const misses = new Map<string, { lat: number; lng: number; days: PlannedWeatherDay[] }>();
	for (const day of planned) {
		if (!day.isClimate || day.lat == null || day.lng == null) continue;
		const key = climateCacheKey(day.lat, day.lng);
		const fresh = getFreshPayload(key, day.dateStr, CLIMATE_CACHE_TTL_MS);
		if (fresh?.daily) {
			day.climateTemps = {
				tempMin: fresh.daily.temperature_2m_min[0],
				tempMax: fresh.daily.temperature_2m_max[0]
			};
			day.climateDegraded = false;
			continue;
		}
		const group = misses.get(key);
		if (group) group.days.push(day);
		else misses.set(key, { lat: day.lat, lng: day.lng, days: [day] });
	}

	for (const [key, group] of misses) {
		try {
			const fetched = await fetchClimateRange(
				group.lat,
				group.lng,
				group.days.map((day) => day.dateStr)
			);
			for (const day of group.days) {
				const temps = fetched.get(day.dateStr) ?? null;
				if (temps) upsertCache(key, day.dateStr, climatePayload(day.dateStr, temps));
				day.climateTemps = temps;
				day.climateDegraded = false;
			}
		} catch {
			for (const day of group.days) {
				const stale = getStalePayload(key, day.dateStr);
				if (stale?.daily) {
					day.climateTemps = {
						tempMin: stale.daily.temperature_2m_min[0],
						tempMax: stale.daily.temperature_2m_max[0]
					};
					day.climateDegraded = true;
				} else {
					day.climateTemps = null;
					day.climateDegraded = false;
				}
			}
		}
	}
}

export async function tripWeatherOverview(
	tripId: number,
	userId: number
): Promise<TripWeatherOverview | null> {
	const limit = checkRateLimit(String(userId), 'weather:overview', {
		maxAttempts: 30,
		windowMs: 60_000
	});
	// Weather is optional trip chrome. Exhausting the overview budget must not
	// 429 the entire trip page (segment save redirects, itinerary load, etc.).
	if (!limit.allowed) return null;

	// Authorize before touching destination coordinates/dates for an arbitrary id.
	loadTripFor(userId, tripId);

	const trip = loadTripRow(tripId);
	if (!trip || !trip.startDate) return null;
	const segs = loadSegmentLocations(tripId);
	if (
		(trip.destinationCityLat == null || trip.destinationCityLng == null) &&
		!segs.some((s) => s.lat != null && s.lng != null)
	) {
		return null;
	}

	const units = unitsForUser(getUserById(userId)?.temperature_unit);
	const tempUnit = units === 'imperial' ? '°F' : '°C';
	const windUnit = units === 'imperial' ? 'mph' : 'km/h';

	const today = DateTime.now().startOf('day');
	const maxDate = today.plus({ days: FORECAST_DAYS - 1 });
	// Days past the forecast horizon fall back to typical (climatological)
	// weather, capped so long trips don't fan out unbounded archive requests.
	const climateEnd = maxDate.plus({ days: CLIMATE_MAX_DAYS });
	// A missing or unparseable end date leaves the horizon unknown, so it uses
	// the default forecast window. An invalid DateTime compares false against
	// everything, so without the isValid guard a malformed end date would
	// silently widen the range to the climate cap.
	const parsedEnd = trip.endDate ? DateTime.fromISO(trip.endDate) : null;
	const tripEnd = parsedEnd?.isValid ? parsedEnd.endOf('day') : maxDate;
	const lastDay = tripEnd < climateEnd ? tripEnd : climateEnd;

	// An unparseable start date has no day to iterate from. Report no
	// forecastable dates rather than falling through the loop to the
	// "Forecast unavailable" result, which signals a provider failure.
	const parsedStart = DateTime.fromISO(trip.startDate);
	let cursor = parsedStart.isValid ? parsedStart.startOf('day') : null;
	if (cursor && cursor < today) cursor = today;
	if (!cursor || cursor > lastDay)
		return {
			headline: 'No forecastable dates in range.',
			days: [],
			advisory: null,
			tempUnit,
			windUnit,
			degraded: false
		};

	const planned: PlannedWeatherDay[] = [];
	while (cursor <= lastDay) {
		const dateStr = cursor.toISODate()!;
		const seg = findSegmentForDate(segs, dateStr);
		planned.push({
			dateStr,
			isClimate: cursor > maxDate,
			lat: seg?.lat ?? trip.destinationCityLat,
			lng: seg?.lng ?? trip.destinationCityLng,
			label: seg?.cityName ?? trip.destinationCityName ?? ''
		});
		cursor = cursor.plus({ days: 1 });
	}

	await resolveClimateDays(planned);

	const days: DayForecast[] = [];
	let anyDegraded = false;
	for (const day of planned) {
		if (day.lat == null || day.lng == null) {
			days.push({
				date: day.dateStr,
				locationLabel: day.label,
				tempMin: null,
				tempMax: null,
				precipProb: null,
				windMax: null,
				code: null,
				summary: 'Unavailable',
				...(day.isClimate ? { typical: true } : {})
			});
			continue;
		}

		if (day.isClimate) {
			// Beyond the forecast horizon: climatological average, labeled
			// "typical" so it is never mistaken for a live forecast.
			if (day.climateDegraded) anyDegraded = true;
			const temps = day.climateTemps ?? null;
			days.push({
				date: day.dateStr,
				locationLabel: day.label,
				tempMin: temps?.tempMin ?? null,
				tempMax: temps?.tempMax ?? null,
				precipProb: null,
				windMax: null,
				code: null,
				summary: temps ? 'Typical' : 'Unavailable',
				...(temps || day.climateDegraded ? { degraded: day.climateDegraded === true } : {}),
				typical: true
			});
			continue;
		}

		const forecast = await getCachedForecast(day.lat, day.lng, day.dateStr);
		if (forecast?.degraded) anyDegraded = true;
		days.push({
			date: day.dateStr,
			locationLabel: day.label,
			tempMin: forecast?.tempMin ?? null,
			tempMax: forecast?.tempMax ?? null,
			precipProb: forecast?.precipProb ?? null,
			windMax: forecast?.windMax ?? null,
			code: forecast?.code ?? null,
			summary: forecast?.summary ?? 'Unavailable',
			degraded: forecast?.degraded
		});
	}

	const available = days.filter((d) => d.code != null || (d.typical && d.tempMax != null));
	if (available.length === 0) {
		return {
			headline: 'Forecast unavailable for this destination.',
			days,
			advisory: null,
			tempUnit,
			windUnit,
			degraded: anyDegraded
		};
	}

	// Advisory is computed on the metric values (thresholds are metric); the cards
	// are then converted to the user's display units.
	const advisory = buildAdvisory(days, units);
	const displayDays =
		units === 'imperial'
			? days.map((d) => ({
					...d,
					tempMin: d.tempMin == null ? null : cToF(d.tempMin),
					tempMax: d.tempMax == null ? null : cToF(d.tempMax),
					windMax: d.windMax == null ? null : kmhToMph(d.windMax)
				}))
			: days;

	const forecastCount = days.filter((d) => d.code != null).length;
	const headline =
		forecastCount > 0
			? `${forecastCount}-day forecast available`
			: 'Typical weather shown (outside the forecast window).';

	return {
		headline,
		days: displayDays,
		advisory,
		tempUnit,
		windUnit,
		degraded: anyDegraded
	};
}
