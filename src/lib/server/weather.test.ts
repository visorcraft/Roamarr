import { describe, test, expect, beforeEach, vi } from 'vitest';
import type { KitDatabase } from '@visorcraft/mongreldb-kit';
import { eq } from '@visorcraft/mongreldb-kit';

const ctx = vi.hoisted(() => ({ kit: null as unknown as KitDatabase }));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

const fetchMock = vi.hoisted(() => vi.fn());
vi.stubGlobal('fetch', fetchMock);

import { render } from 'svelte/server';
import { weatherCache, users, trips, segments } from './db/mongrelSchema';
import {
	locationKey,
	fetchForecast,
	fetchClimateAverage,
	getCachedForecast,
	getCachedClimate,
	tripWeatherOverview,
	refreshWeatherCache,
	purgeExpiredWeatherCache,
	unitsForUser,
	CACHE_TTL_MS,
	CLIMATE_CACHE_TTL_MS
} from './weather';
import TripWeather from '../../routes/trips/[id]/TripWeather.svelte';
import { checkRateLimit, resetRateLimit } from './rateLimit';
import { weatherCodeSummary, weatherIconForCode } from '$lib/weatherCodes';
import { makeTrip, makeSegment, makeUser } from '../../../tests/helpers';
import { DateTime } from 'luxon';

function mockForecastResponse(dates: string[]): unknown {
	return {
		daily: {
			time: dates,
			temperature_2m_max: dates.map((_, i) => 20 + i),
			temperature_2m_min: dates.map((_, i) => 10 + i),
			precipitation_probability_max: dates.map((_, i) => (i % 3) * 30),
			wind_speed_10m_max: dates.map(() => 15),
			weather_code: dates.map(() => 1)
		}
	};
}

function mockArchiveResponse(dates: string[], high = 25, low = 15) {
	const times: string[] = [];
	for (const date of dates) {
		const day = DateTime.fromISO(date);
		for (let y = 1; y <= 5; y++) times.push(day.minus({ years: y }).toISODate()!);
	}
	return {
		ok: true,
		json: async () => ({
			daily: {
				time: times,
				temperature_2m_max: times.map(() => high),
				temperature_2m_min: times.map(() => low)
			}
		})
	};
}

describe('weather', () => {
	beforeEach(() => {
		ctx.kit.deleteFrom(weatherCache).executeSync();
		fetchMock.mockReset();
	});

	test('weatherCodeSummary maps known codes', () => {
		expect(weatherCodeSummary(0)).toBe('Clear sky');
		expect(weatherCodeSummary(95)).toBe('Thunderstorm');
		expect(weatherCodeSummary(999)).toBe('Unknown');
	});

	test('weatherIconForCode maps WMO codes to icon names', () => {
		expect(weatherIconForCode(0)).toBe('sun');
		expect(weatherIconForCode(1)).toBe('cloud-sun');
		expect(weatherIconForCode(3)).toBe('cloud');
		expect(weatherIconForCode(45)).toBe('fog');
		expect(weatherIconForCode(51)).toBe('cloud-drizzle');
		expect(weatherIconForCode(61)).toBe('cloud-rain');
		expect(weatherIconForCode(71)).toBe('cloud-snow');
		expect(weatherIconForCode(80)).toBe('cloud-rain');
		expect(weatherIconForCode(85)).toBe('cloud-snow');
		expect(weatherIconForCode(95)).toBe('cloud-lightning');
		expect(weatherIconForCode(null)).toBeNull();
	});

	test('locationKey rounds to 2 decimals', () => {
		expect(locationKey(48.8566, 2.3522)).toBe('48.86|2.35');
		expect(locationKey(-33.8688, 151.2093)).toBe('-33.87|151.21');
	});

	test('fetchForecast URL includes daily, temperature_unit, and forecast_days', async () => {
		fetchMock.mockResolvedValue({
			ok: true,
			json: async () => mockForecastResponse(['2026-01-01'])
		});
		await fetchForecast(48.86, 2.35);
		const url = new URL(fetchMock.mock.calls[0][0]);
		expect(url.searchParams.get('daily')).toContain('temperature_2m_max');
		expect(url.searchParams.has('hourly')).toBe(false);
		expect(url.searchParams.get('temperature_unit')).toBe('celsius');
		expect(url.searchParams.get('forecast_days')).toBe('14');
		expect(url.searchParams.get('timezone')).toBe('auto');
	});

	test('getCachedForecast fetches on first call, uses cache after', async () => {
		const today = new Date().toISOString().slice(0, 10);
		fetchMock.mockResolvedValue({
			ok: true,
			json: async () => mockForecastResponse([today])
		});
		const d1 = await getCachedForecast(48.86, 2.35, today);
		expect(d1).not.toBeNull();
		expect(d1!.tempMax).toBe(20);
		expect(d1!.summary).toBe('Mainly clear');
		expect(fetchMock).toHaveBeenCalledTimes(1);

		const d2 = await getCachedForecast(48.86, 2.35, today);
		expect(d2!.tempMax).toBe(20);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	test('getCachedForecast returns null on fetch failure with no cache', async () => {
		fetchMock.mockRejectedValue(new Error('network error'));
		const today = new Date().toISOString().slice(0, 10);
		const d = await getCachedForecast(48.86, 2.35, today);
		expect(d).toBeNull();
	});

	test('getCachedForecast falls back to stale cache when fetch fails', async () => {
		const today = new Date().toISOString().slice(0, 10);
		const key = locationKey(48.86, 2.35);
		const stalePayload = JSON.stringify({
			daily: {
				time: [today],
				temperature_2m_max: [25],
				temperature_2m_min: [15],
				precipitation_probability_max: [10],
				wind_speed_10m_max: [12],
				weather_code: [0]
			}
		});
		const oldFetchedAt = new Date(Date.now() - CACHE_TTL_MS - 1).toISOString();
		ctx.kit.insertInto(weatherCache).values({
			location_key: key,
			for_date: today,
			fetched_at: oldFetchedAt,
			payload_json: stalePayload
		} as any).executeSync();

		fetchMock.mockRejectedValue(new Error('network error'));
		const d = await getCachedForecast(48.86, 2.35, today);
		expect(d).not.toBeNull();
		expect(d!.tempMax).toBe(25);
		expect(d!.summary).toBe('Clear sky');
		expect(d!.degraded).toBe(true);
	});

	test('tripWeatherOverview requires userId and authorizes', async () => {
		const u = makeUser(ctx.kit);
		const t = makeTrip(ctx.kit, u.id, { destinationCityLat: 48.86, destinationCityLng: 2.35 });
		const other = makeUser(ctx.kit);
		await expect(tripWeatherOverview(t.id, other.id)).rejects.toThrow();
	});

	test('tripWeatherOverview returns null for trip without coordinates', async () => {
		const u = makeUser(ctx.kit);
		const t = makeTrip(ctx.kit, u.id, { destinationCityLat: null, destinationCityLng: null });
		expect(await tripWeatherOverview(t.id, u.id)).toBeNull();
	});

	test('tripWeatherOverview returns forecast for a current/future trip', async () => {
		const u = makeUser(ctx.kit);
		// Match weather.ts (local calendar days). UTC `toISOString()` midnight
		// can fall on the previous local day east of UTC.
		const today = DateTime.now().toISODate()!;
		fetchMock.mockResolvedValue({
			ok: true,
			json: async () => mockForecastResponse([today, today])
		});
		const t = makeTrip(ctx.kit, u.id, {
			destinationCityLat: 48.86,
			destinationCityLng: 2.35,
			destinationCityName: 'Paris',
			startDate: today,
			status: 'booked'
		});
		const w = await tripWeatherOverview(t.id, u.id);
		expect(w).not.toBeNull();
		expect(w!.days.length).toBeGreaterThanOrEqual(1);
		expect(w!.days[0].code).not.toBeNull();
		expect(w!.degraded).toBe(false);
	});

	test('tripWeatherOverview uses segment location when available', async () => {
		const u = makeUser(ctx.kit);
		// Match weather.ts (local calendar days). UTC `toISOString()` midnight
		// can fall on the previous local day east of UTC and miss the segment.
		const today = DateTime.now().toISODate()!;
		fetchMock.mockResolvedValue({
			ok: true,
			json: async () => mockForecastResponse([today])
		});
		const t = makeTrip(ctx.kit, u.id, {
			destinationCityLat: 48.86,
			destinationCityLng: 2.35,
			destinationCityName: 'Paris',
			startDate: today,
			status: 'booked'
		});
		makeSegment(ctx.kit, t.id, {
			cityLat: 40.71,
			cityLng: -74.01,
			cityName: 'New York',
			startAt: DateTime.fromISO(today).startOf('day').toUTC().toISO()!
		});
		const w = await tripWeatherOverview(t.id, u.id);
		expect(w).not.toBeNull();
		expect(w!.days[0].locationLabel).toBe('New York');
	});

	test('tripWeatherOverview prefers the latest started open-ended segment', async () => {
		const u = makeUser(ctx.kit);
		const today = DateTime.now().toISODate()!;
		const day0 = today;
		const day1 = DateTime.fromISO(today).plus({ days: 1 }).toISODate()!;
		const day2 = DateTime.fromISO(today).plus({ days: 2 }).toISODate()!;
		fetchMock.mockResolvedValue({
			ok: true,
			json: async () => mockForecastResponse([day0, day1, day2])
		});
		const t = makeTrip(ctx.kit, u.id, {
			destinationCityLat: 48.86,
			destinationCityLng: 2.35,
			destinationCityName: 'Paris',
			startDate: today,
			endDate: day2,
			status: 'booked'
		});
		makeSegment(ctx.kit, t.id, {
			cityLat: 48.86,
			cityLng: 2.35,
			cityName: 'Paris',
			startAt: DateTime.fromISO(day0).startOf('day').toUTC().toISO()!
		});
		makeSegment(ctx.kit, t.id, {
			cityLat: 41.9,
			cityLng: 12.5,
			cityName: 'Rome',
			startAt: DateTime.fromISO(day1).startOf('day').toUTC().toISO()!
		});
		const w = await tripWeatherOverview(t.id, u.id);
		expect(w).not.toBeNull();
		expect(w!.days[0].locationLabel).toBe('Paris');
		expect(w!.days[1].locationLabel).toBe('Rome');
		expect(w!.days[2].locationLabel).toBe('Rome');
	});

	test('tripWeatherOverview segment choice does not depend on row order', async () => {
		const u = makeUser(ctx.kit);
		const today = DateTime.now().toISODate()!;
		const day0 = today;
		const day1 = DateTime.fromISO(today).plus({ days: 1 }).toISODate()!;
		const day2 = DateTime.fromISO(today).plus({ days: 2 }).toISODate()!;
		fetchMock.mockResolvedValue({
			ok: true,
			json: async () => mockForecastResponse([day0, day1, day2])
		});
		const t = makeTrip(ctx.kit, u.id, {
			destinationCityLat: 48.86,
			destinationCityLng: 2.35,
			destinationCityName: 'Paris',
			startDate: today,
			endDate: day2,
			status: 'booked'
		});
		makeSegment(ctx.kit, t.id, {
			cityLat: 41.9,
			cityLng: 12.5,
			cityName: 'Rome',
			startAt: DateTime.fromISO(day1).startOf('day').toUTC().toISO()!
		});
		makeSegment(ctx.kit, t.id, {
			cityLat: 48.86,
			cityLng: 2.35,
			cityName: 'Paris',
			startAt: DateTime.fromISO(day0).startOf('day').toUTC().toISO()!
		});
		const w = await tripWeatherOverview(t.id, u.id);
		expect(w).not.toBeNull();
		expect(w!.days[0].locationLabel).toBe('Paris');
		expect(w!.days[1].locationLabel).toBe('Rome');
		expect(w!.days[2].locationLabel).toBe('Rome');
	});

	test('tripWeatherOverview prefers the shortest overlapping closed segment in either order', async () => {
		const u = makeUser(ctx.kit);
		const day0 = DateTime.now().startOf('day');
		const day1 = day0.plus({ days: 1 });
		const day2 = day0.plus({ days: 2 });
		const dates = [day0.toISODate()!, day1.toISODate()!, day2.toISODate()!];
		fetchMock.mockResolvedValue({
			ok: true,
			json: async () => mockForecastResponse(dates)
		});
		const tripFields = {
			destinationCityLat: 52.52,
			destinationCityLng: 13.4,
			destinationCityName: 'Berlin',
			startDate: dates[0],
			endDate: dates[2],
			status: 'booked'
		};
		const long = {
			cityLat: 48.86,
			cityLng: 2.35,
			cityName: 'Paris',
			startAt: day0.set({ hour: 9 }).toUTC().toISO()!,
			endAt: day2.set({ hour: 18 }).toUTC().toISO()!
		};
		const short = {
			cityLat: 49.44,
			cityLng: 1.1,
			cityName: 'Rouen',
			startAt: day1.set({ hour: 8 }).toUTC().toISO()!,
			endAt: day1.set({ hour: 17 }).toUTC().toISO()!
		};
		for (const order of [
			[long, short],
			[short, long]
		]) {
			const t = makeTrip(ctx.kit, u.id, tripFields);
			for (const seg of order) makeSegment(ctx.kit, t.id, seg);
			const w = await tripWeatherOverview(t.id, u.id);
			expect(w!.days.map((d) => d.locationLabel)).toEqual(['Paris', 'Rouen', 'Paris']);
		}
	});

	test('tripWeatherOverview breaks a closed-segment length tie by the latest start in either order', async () => {
		const u = makeUser(ctx.kit);
		const day0 = DateTime.now().startOf('day');
		const dates = [day0.toISODate()!];
		fetchMock.mockResolvedValue({
			ok: true,
			json: async () => mockForecastResponse(dates)
		});
		const tripFields = {
			destinationCityLat: 52.52,
			destinationCityLng: 13.4,
			destinationCityName: 'Berlin',
			startDate: dates[0],
			endDate: dates[0],
			status: 'booked'
		};
		const morning = {
			cityLat: 48.86,
			cityLng: 2.35,
			cityName: 'Paris',
			startAt: day0.set({ hour: 8 }).toUTC().toISO()!,
			endAt: day0.set({ hour: 11 }).toUTC().toISO()!
		};
		const afternoon = {
			cityLat: 49.44,
			cityLng: 1.1,
			cityName: 'Rouen',
			startAt: day0.set({ hour: 14 }).toUTC().toISO()!,
			endAt: day0.set({ hour: 17 }).toUTC().toISO()!
		};
		for (const order of [
			[morning, afternoon],
			[afternoon, morning]
		]) {
			const t = makeTrip(ctx.kit, u.id, tripFields);
			for (const seg of order) makeSegment(ctx.kit, t.id, seg);
			const w = await tripWeatherOverview(t.id, u.id);
			expect(w!.days.map((d) => d.locationLabel)).toEqual(['Rouen']);
		}
	});

	test('tripWeatherOverview ignores segments with malformed instants', async () => {
		const u = makeUser(ctx.kit);
		const today = DateTime.now().toISODate()!;
		const day0 = today;
		const day1 = DateTime.fromISO(today).plus({ days: 1 }).toISODate()!;
		const day2 = DateTime.fromISO(today).plus({ days: 2 }).toISODate()!;
		fetchMock.mockResolvedValue({
			ok: true,
			json: async () => mockForecastResponse([day0, day1, day2])
		});
		const t = makeTrip(ctx.kit, u.id, {
			destinationCityLat: 48.86,
			destinationCityLng: 2.35,
			destinationCityName: 'Paris',
			startDate: today,
			endDate: day2,
			status: 'booked'
		});
		makeSegment(ctx.kit, t.id, {
			cityLat: 1,
			cityLng: 1,
			cityName: 'Broken',
			startAt: 'not-a-date'
		});
		makeSegment(ctx.kit, t.id, {
			cityLat: 2,
			cityLng: 2,
			cityName: 'BrokenEnd',
			startAt: DateTime.fromISO(day0).startOf('day').toUTC().toISO()!,
			endAt: 'garbage'
		});
		makeSegment(ctx.kit, t.id, {
			cityLat: 48.86,
			cityLng: 2.35,
			cityName: 'Paris',
			startAt: DateTime.fromISO(day0).startOf('day').toUTC().toISO()!
		});
		const w = await tripWeatherOverview(t.id, u.id);
		expect(w).not.toBeNull();
		expect(w!.days.map((d) => d.locationLabel)).toEqual(['Paris', 'Paris', 'Paris']);
	});

	test('tripWeatherOverview labels days beyond the forecast horizon as typical', async () => {
		const u = makeUser(ctx.kit);
		const start = DateTime.now().plus({ days: 20 });
		const end = DateTime.now().plus({ days: 22 });
		// Archive samples for each trip day's month-day across the 5-year window.
		const times: string[] = [];
		for (let d = 0; d <= 2; d++) {
			const day = start.plus({ days: d });
			for (let y = 1; y <= 5; y++) times.push(day.minus({ years: y }).toISODate()!);
		}
		fetchMock.mockImplementation(async (url: string) => {
			if (String(url).includes('archive')) {
				return {
					ok: true,
					json: async () => ({
						daily: {
							time: times,
							temperature_2m_max: times.map(() => 25),
							temperature_2m_min: times.map(() => 15)
						}
					})
				};
			}
			return { ok: true, json: async () => mockForecastResponse([]) };
		});
		const t = makeTrip(ctx.kit, u.id, {
			destinationCityLat: 48.86,
			destinationCityLng: 2.35,
			startDate: start.toISODate()!,
			endDate: end.toISODate()!,
			status: 'booked'
		});
		const w = await tripWeatherOverview(t.id, u.id);
		expect(w).not.toBeNull();
		expect(w!.days.length).toBe(3);
		expect(w!.days.every((d) => d.typical)).toBe(true);
		expect(w!.days[0].tempMax).toBe(25);
		expect(w!.days[0].summary).toBe('Typical');
		expect(w!.headline).toContain('Typical');
	});

	test('tripWeatherOverview mixes forecast and typical days across the horizon', async () => {
		const u = makeUser(ctx.kit);
		const start = DateTime.now().plus({ days: 12 });
		const end = DateTime.now().plus({ days: 15 });
		const forecastDates = [12, 13].map((d) => DateTime.now().plus({ days: d }).toISODate()!);
		fetchMock.mockImplementation(async (url: string) => {
			if (String(url).includes('archive')) {
				const times: string[] = [];
				for (const d of [14, 15]) {
					const day = DateTime.now().plus({ days: d });
					for (let y = 1; y <= 5; y++) times.push(day.minus({ years: y }).toISODate()!);
				}
				return {
					ok: true,
					json: async () => ({
						daily: {
							time: times,
							temperature_2m_max: times.map(() => 30),
							temperature_2m_min: times.map(() => 20)
						}
					})
				};
			}
			return { ok: true, json: async () => mockForecastResponse(forecastDates) };
		});
		const t = makeTrip(ctx.kit, u.id, {
			destinationCityLat: 48.86,
			destinationCityLng: 2.35,
			startDate: start.toISODate()!,
			endDate: end.toISODate()!,
			status: 'booked'
		});
		const w = await tripWeatherOverview(t.id, u.id);
		expect(w).not.toBeNull();
		expect(w!.days.length).toBe(4);
		expect(w!.days.slice(0, 2).every((d) => !d.typical)).toBe(true);
		expect(w!.days.slice(2).every((d) => d.typical)).toBe(true);
		expect(w!.days[2].tempMax).toBe(30);
	});

	test('tripWeatherOverview returns empty forecast for past trips', async () => {
		const u = makeUser(ctx.kit);
		const pastStart = DateTime.now().minus({ days: 30 }).toISODate()!;
		const pastEnd = DateTime.now().minus({ days: 20 }).toISODate()!;
		fetchMock.mockResolvedValue({
			ok: true,
			json: async () => mockForecastResponse([pastStart])
		});
		const t = makeTrip(ctx.kit, u.id, {
			destinationCityLat: 48.86,
			destinationCityLng: 2.35,
			startDate: pastStart,
			endDate: pastEnd,
			status: 'completed'
		});
		const w = await tripWeatherOverview(t.id, u.id);
		expect(w).not.toBeNull();
		expect(w!.days.length).toBe(0);
		expect(w!.headline).toBe('No forecastable dates in range.');
	});

	test('tripWeatherOverview keeps the default window when the trip end date is unparseable', async () => {
		const u = makeUser(ctx.kit);
		const today = DateTime.now().toISODate()!;
		fetchMock.mockImplementation(async (url: string) =>
			String(url).includes('archive')
				? { ok: true, json: async () => ({ daily: { time: [], temperature_2m_max: [], temperature_2m_min: [] } }) }
				: { ok: true, json: async () => mockForecastResponse([]) }
		);
		const control = makeTrip(ctx.kit, u.id, {
			destinationCityLat: 48.86,
			destinationCityLng: 2.35,
			startDate: today,
			endDate: null,
			status: 'booked'
		});
		const malformed = makeTrip(ctx.kit, u.id, {
			destinationCityLat: 48.86,
			destinationCityLng: 2.35,
			startDate: today,
			endDate: 'not-a-date',
			status: 'booked'
		});
		const controlWeather = await tripWeatherOverview(control.id, u.id);
		expect(controlWeather).not.toBeNull();
		const controlDates = controlWeather!.days.map((d) => d.date);

		fetchMock.mockClear();
		const malformedWeather = await tripWeatherOverview(malformed.id, u.id);
		expect(malformedWeather).not.toBeNull();
		expect(malformedWeather!.days.map((d) => d.date)).toEqual(controlDates);
		expect(malformedWeather!.days.every((d) => !d.typical)).toBe(true);
		expect(malformedWeather!.days.length).toBeLessThanOrEqual(14);
		expect(fetchMock.mock.calls.some(([url]) => String(url).includes('archive'))).toBe(false);

		const malformedMonth = makeTrip(ctx.kit, u.id, {
			destinationCityLat: 48.86,
			destinationCityLng: 2.35,
			startDate: today,
			endDate: '2026-13-45',
			status: 'booked'
		});
		const malformedMonthWeather = await tripWeatherOverview(malformedMonth.id, u.id);
		expect(malformedMonthWeather).not.toBeNull();
		expect(malformedMonthWeather!.days.map((d) => d.date)).toEqual(controlDates);
	});

	test('tripWeatherOverview reports no forecastable dates when the trip start date is unparseable', async () => {
		const u = makeUser(ctx.kit);
		const end = DateTime.now().plus({ days: 5 }).toISODate()!;
		fetchMock.mockResolvedValue({
			ok: true,
			json: async () => mockForecastResponse([])
		});
		const t = makeTrip(ctx.kit, u.id, {
			destinationCityLat: 48.86,
			destinationCityLng: 2.35,
			startDate: 'not-a-date',
			endDate: end,
			status: 'booked'
		});
		const w = await tripWeatherOverview(t.id, u.id);
		expect(w).not.toBeNull();
		expect(w!.headline).toBe('No forecastable dates in range.');
		expect(w!.days).toEqual([]);
		expect(w!.advisory).toBeNull();
		expect(w!.degraded).toBe(false);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	test('tripWeatherOverview treats an unparseable end date as missing beyond the forecast horizon', async () => {
		const u = makeUser(ctx.kit);
		const start = DateTime.now().plus({ days: 20 });
		const end = DateTime.now().plus({ days: 22 });
		const times: string[] = [];
		for (let d = 0; d <= 2; d++) {
			const day = start.plus({ days: d });
			for (let y = 1; y <= 5; y++) times.push(day.minus({ years: y }).toISODate()!);
		}
		fetchMock.mockImplementation(async (url: string) => {
			if (String(url).includes('archive')) {
				return {
					ok: true,
					json: async () => ({
						daily: {
							time: times,
							temperature_2m_max: times.map(() => 25),
							temperature_2m_min: times.map(() => 15)
						}
					})
				};
			}
			return { ok: true, json: async () => mockForecastResponse([]) };
		});
		const valid = makeTrip(ctx.kit, u.id, {
			destinationCityLat: 48.86,
			destinationCityLng: 2.35,
			startDate: start.toISODate()!,
			endDate: end.toISODate()!,
			status: 'booked'
		});
		const w = await tripWeatherOverview(valid.id, u.id);
		expect(w).not.toBeNull();
		expect(w!.days.length).toBe(3);
		expect(w!.days.every((d) => d.typical)).toBe(true);

		const missingEnd = makeTrip(ctx.kit, u.id, {
			destinationCityLat: 48.86,
			destinationCityLng: 2.35,
			startDate: start.toISODate()!,
			endDate: null,
			status: 'booked'
		});
		const missingEndWeather = await tripWeatherOverview(missingEnd.id, u.id);
		expect(missingEndWeather).not.toBeNull();
		expect(missingEndWeather!.headline).toBe('No forecastable dates in range.');
		expect(missingEndWeather!.days).toEqual([]);

		const malformedEnd = makeTrip(ctx.kit, u.id, {
			destinationCityLat: 48.86,
			destinationCityLng: 2.35,
			startDate: start.toISODate()!,
			endDate: 'not-a-date',
			status: 'booked'
		});
		const malformedEndWeather = await tripWeatherOverview(malformedEnd.id, u.id);
		expect(malformedEndWeather).not.toBeNull();
		expect(malformedEndWeather!.headline).toBe('No forecastable dates in range.');
		expect(malformedEndWeather!.days).toEqual([]);
		expect(malformedEndWeather!.headline).toBe(missingEndWeather!.headline);
		expect(malformedEndWeather!.days).toEqual(missingEndWeather!.days);
	});

	test('tripWeatherOverview marks degraded when stale cache is used', async () => {
		const u = makeUser(ctx.kit);
		const today = DateTime.now().toISODate()!;
		const t = makeTrip(ctx.kit, u.id, {
			destinationCityLat: 48.86,
			destinationCityLng: 2.35,
			destinationCityName: 'Paris',
			startDate: today,
			status: 'booked'
		});
		const key = locationKey(48.86, 2.35);
		const stalePayload = JSON.stringify({
			daily: {
				time: [today],
				temperature_2m_max: [22],
				temperature_2m_min: [12],
				precipitation_probability_max: [5],
				wind_speed_10m_max: [10],
				weather_code: [0]
			}
		});
		const oldFetchedAt = new Date(Date.now() - CACHE_TTL_MS - 1).toISOString();
		ctx.kit.insertInto(weatherCache).values({
			location_key: key,
			for_date: today,
			fetched_at: oldFetchedAt,
			payload_json: stalePayload
		} as any).executeSync();

		fetchMock.mockRejectedValue(new Error('network error'));
		const w = await tripWeatherOverview(t.id, u.id);
		expect(w).not.toBeNull();
		expect(w!.degraded).toBe(true);
		expect(w!.days[0].tempMax).toBe(22);
	});

	test('tripWeatherOverview flags freezing when tempMin <= 0', async () => {
		const u = makeUser(ctx.kit);
		const today = DateTime.now().toISODate()!;
		fetchMock.mockResolvedValue({
			ok: true,
			json: async () => ({
				daily: {
					time: [today],
					temperature_2m_max: [5],
					temperature_2m_min: [-2],
					precipitation_probability_max: [0],
					wind_speed_10m_max: [10],
					weather_code: [0]
				}
			})
		});
		const t = makeTrip(ctx.kit, u.id, {
			destinationCityLat: 48.86,
			destinationCityLng: 2.35,
			destinationCityName: 'Paris',
			startDate: today,
			status: 'booked'
		});
		const w = await tripWeatherOverview(t.id, u.id);
		expect(w).not.toBeNull();
		expect(w!.advisory).toContain('Freezing temperatures');
		expect(w!.advisory).toContain(today);
	});

	test('tripWeatherOverview does not flag freeze when tempMin > 0', async () => {
		const u = makeUser(ctx.kit);
		const today = DateTime.now().toISODate()!;
		fetchMock.mockResolvedValue({
			ok: true,
			json: async () => ({
				daily: {
					time: [today],
					temperature_2m_max: [0],
					temperature_2m_min: [2],
					precipitation_probability_max: [0],
					wind_speed_10m_max: [10],
					weather_code: [0]
				}
			})
		});
		const t = makeTrip(ctx.kit, u.id, {
			destinationCityLat: 48.86,
			destinationCityLng: 2.35,
			destinationCityName: 'Paris',
			startDate: today,
			status: 'booked'
		});
		const w = await tripWeatherOverview(t.id, u.id);
		expect(w).not.toBeNull();
		expect(w!.advisory).toBeNull();
	});

	test('tripWeatherOverview soft-fails with null when rate limited', async () => {
		resetRateLimit();
		const u = makeUser(ctx.kit);
		for (let i = 0; i < 30; i++) {
			checkRateLimit(String(u.id), 'weather:overview', { maxAttempts: 30, windowMs: 60_000 });
		}
		// Must not throw 429 — trip detail load embeds this and should still render.
		await expect(tripWeatherOverview(9999, u.id)).resolves.toBeNull();
	});

	test('unitsForUser maps the temperature preference to display units', () => {
		expect(unitsForUser('f')).toBe('imperial');
		expect(unitsForUser('c')).toBe('metric');
		expect(unitsForUser(null)).toBe('metric');
		expect(unitsForUser(undefined)).toBe('metric');
	});

	test('fetchClimateAverage averages matching month-day archive samples', async () => {
		const target = DateTime.now().plus({ days: 40 });
		const times: string[] = [];
		for (let y = 1; y <= 5; y++) times.push(target.minus({ years: y }).toISODate()!);
		// Noise rows from other month-days must be ignored.
		times.push(target.minus({ years: 2, days: 3 }).toISODate()!);
		fetchMock.mockResolvedValue({
			ok: true,
			json: async () => ({
				daily: {
					time: times,
					temperature_2m_max: [10, 20, 30, 40, 50, 99],
					temperature_2m_min: [0, 10, 20, 30, 40, 9]
				}
			})
		});
		const avg = await fetchClimateAverage(48.86, 2.35, target.toISODate()!);
		expect(avg).not.toBeNull();
		expect(avg!.tempMax).toBe(30);
		expect(avg!.tempMin).toBe(20);
		const url = new URL(fetchMock.mock.calls[0][0]);
		expect(url.hostname).toBe('archive-api.open-meteo.com');
		expect(url.searchParams.get('temperature_unit')).toBe('celsius');
		expect(url.searchParams.get('start_date')).toBe(target.minus({ years: 5 }).toISODate()!);
		expect(url.searchParams.get('end_date')).toBe(target.minus({ years: 1 }).toISODate()!);
	});

	test('getCachedClimate fetches once and serves from cache after', async () => {
		const target = DateTime.now().plus({ days: 40 });
		const times: string[] = [];
		for (let y = 1; y <= 5; y++) times.push(target.minus({ years: y }).toISODate()!);
		fetchMock.mockResolvedValue({
			ok: true,
			json: async () => ({
				daily: {
					time: times,
					temperature_2m_max: times.map(() => 22),
					temperature_2m_min: times.map(() => 12)
				}
			})
		});
		const date = target.toISODate()!;
		const d1 = await getCachedClimate(48.86, 2.35, date);
		expect(d1).not.toBeNull();
		expect(d1!.typical).toBe(true);
		expect(d1!.tempMax).toBe(22);
		expect(d1!.summary).toBe('Typical');
		expect(fetchMock).toHaveBeenCalledTimes(1);

		const d2 = await getCachedClimate(48.86, 2.35, date);
		expect(d2!.tempMax).toBe(22);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	test('getCachedClimate falls back to stale cache and marks degraded', async () => {
		const target = DateTime.now().plus({ days: 41 });
		const date = target.toISODate()!;
		const key = `${locationKey(48.86, 2.35)}|climate`;
		const oldFetchedAt = new Date(Date.now() - CLIMATE_CACHE_TTL_MS - 1).toISOString();
		ctx.kit.insertInto(weatherCache).values({
			location_key: key,
			for_date: date,
			fetched_at: oldFetchedAt,
			payload_json: JSON.stringify({
				daily: {
					time: [date],
					temperature_2m_max: [18],
					temperature_2m_min: [8],
					precipitation_probability_max: [null],
					wind_speed_10m_max: [null],
					weather_code: [null]
				}
			})
		} as any).executeSync();

		fetchMock.mockRejectedValue(new Error('network error'));
		const d = await getCachedClimate(48.86, 2.35, date);
		expect(d).not.toBeNull();
		expect(d!.typical).toBe(true);
		expect(d!.tempMax).toBe(18);
		expect(d!.degraded).toBe(true);
	});

	test('getCachedClimate returns null on fetch failure with no cache', async () => {
		fetchMock.mockRejectedValue(new Error('network error'));
		const date = DateTime.now().plus({ days: 42 }).toISODate()!;
		expect(await getCachedClimate(48.86, 2.35, date)).toBeNull();
	});

	test('typical days never raise advisories', async () => {
		const u = makeUser(ctx.kit);
		const start = DateTime.now().plus({ days: 20 });
		const times: string[] = [];
		for (let y = 1; y <= 5; y++) times.push(start.minus({ years: y }).toISODate()!);
		fetchMock.mockImplementation(async (url: string) => {
			if (String(url).includes('archive')) {
				return {
					ok: true,
					json: async () => ({
						daily: {
							time: times,
							// Below freezing: a forecast day would raise an advisory.
							temperature_2m_max: times.map(() => -3),
							temperature_2m_min: times.map(() => -10)
						}
					})
				};
			}
			return { ok: true, json: async () => mockForecastResponse([]) };
		});
		const t = makeTrip(ctx.kit, u.id, {
			destinationCityLat: 48.86,
			destinationCityLng: 2.35,
			startDate: start.toISODate()!,
			endDate: start.toISODate()!,
			status: 'booked'
		});
		const w = await tripWeatherOverview(t.id, u.id);
		expect(w).not.toBeNull();
		expect(w!.days[0].typical).toBe(true);
		expect(w!.advisory).toBeNull();
	});

	test('tripWeatherOverview converts to Fahrenheit when the user prefers it', async () => {
		const u = makeUser(ctx.kit);
		ctx.kit.updateTable(users).set({ temperature_unit: 'f' }).where(eq(users.id, BigInt(u.id))).executeSync();
		const today = DateTime.now().toISODate()!;
		fetchMock.mockResolvedValue({
			ok: true,
			json: async () => mockForecastResponse([today])
		});
		const t = makeTrip(ctx.kit, u.id, {
			destinationCityLat: 48.86,
			destinationCityLng: 2.35,
			startDate: today,
			status: 'booked'
		});
		const w = await tripWeatherOverview(t.id, u.id);
		expect(w).not.toBeNull();
		expect(w!.tempUnit).toBe('°F');
		expect(w!.windUnit).toBe('mph');
		// 20 °C → 68 °F, 15 km/h → ~9.3 mph.
		expect(w!.days[0].tempMax).toBeCloseTo(68, 5);
		expect(w!.days[0].windMax).toBeCloseTo(9.32, 1);
	});

	test('purgeExpiredWeatherCache deletes past-dated rows and keeps today/future', () => {		const today = DateTime.now().startOf('day');
		const todayIso = today.toISODate()!;
		const lastWeekIso = today.minus({ days: 7 }).toISODate()!;
		const yesterdayIso = today.minus({ days: 1 }).toISODate()!;
		const tomorrowIso = today.plus({ days: 1 }).toISODate()!;
		const now = today.plus({ hours: 12 }).toJSDate();
		for (const d of [lastWeekIso, yesterdayIso, todayIso, tomorrowIso]) {
			ctx.kit.insertInto(weatherCache).values({
				location_key: locationKey(48.86, 2.35),
				for_date: d,
				fetched_at: now.toISOString(),
				payload_json: '{}'
			} as any).executeSync();
		}
		expect(purgeExpiredWeatherCache(now).deleted).toBe(2);
		const remaining = ctx.kit
			.selectFrom(weatherCache)
			.executeSync()
			.map((r) => r.for_date)
			.sort();
		expect(remaining).toEqual([todayIso, tomorrowIso]);
	});

	test('tripWeatherOverview batches a one-city climate trip into one archive request', async () => {
		const u = makeUser(ctx.kit);
		const start = DateTime.now().startOf('day').plus({ days: 14 });
		const dates = Array.from({ length: 14 }, (_, i) => start.plus({ days: i }).toISODate()!);
		fetchMock.mockImplementation(async (url: string) =>
			String(url).includes('archive')
				? mockArchiveResponse(dates)
				: { ok: true, json: async () => mockForecastResponse([]) }
		);
		const t = makeTrip(ctx.kit, u.id, {
			destinationCityLat: 48.86,
			destinationCityLng: 2.35,
			destinationCityName: 'Paris',
			startDate: dates[0],
			endDate: dates[13],
			status: 'booked'
		});
		const w = await tripWeatherOverview(t.id, u.id);
		expect(w).not.toBeNull();
		expect(w!.days).toHaveLength(14);
		expect(w!.days.every((d) => d.typical && d.tempMax === 25 && d.tempMin === 15)).toBe(true);
		const calls = fetchMock.mock.calls.filter(([url]) => String(url).includes('archive-api.open-meteo.com'));
		expect(calls).toHaveLength(1);
		const params = new URL(String(calls[0][0])).searchParams;
		expect(params.get('start_date')).toBe(start.minus({ years: 5 }).toISODate());
		expect(params.get('end_date')).toBe(start.plus({ days: 13 }).minus({ years: 1 }).toISODate());
		const cached = ctx.kit.selectFrom(weatherCache).executeSync();
		expect(cached).toHaveLength(14);
		expect(cached.every((row) => String(row.location_key).endsWith('|climate'))).toBe(true);
		expect(cached.map((row) => row.for_date).sort()).toEqual([...dates].sort());

		fetchMock.mockClear();
		const again = await tripWeatherOverview(t.id, u.id);
		expect(fetchMock).not.toHaveBeenCalled();
		expect(again!.days.map((d) => d.tempMax)).toEqual(w!.days.map((d) => d.tempMax));
	});

	test('tripWeatherOverview makes one archive request per climate location', async () => {
		const u = makeUser(ctx.kit);
		const start = DateTime.now().startOf('day').plus({ days: 14 });
		const dates = Array.from({ length: 14 }, (_, i) => start.plus({ days: i }).toISODate()!);
		fetchMock.mockImplementation(async (url: string) =>
			String(url).includes('archive')
				? mockArchiveResponse(dates)
				: { ok: true, json: async () => mockForecastResponse([]) }
		);
		const t = makeTrip(ctx.kit, u.id, {
			destinationCityLat: 48.86,
			destinationCityLng: 2.35,
			destinationCityName: 'Paris',
			startDate: dates[0],
			endDate: dates[13],
			status: 'booked'
		});
		makeSegment(ctx.kit, t.id, {
			cityLat: 41.9,
			cityLng: 12.5,
			cityName: 'Rome',
			startAt: DateTime.fromISO(dates[0]).startOf('day').toUTC().toISO()!
		});
		makeSegment(ctx.kit, t.id, {
			cityLat: 40.71,
			cityLng: -74.01,
			cityName: 'New York',
			startAt: DateTime.fromISO(dates[7]).startOf('day').toUTC().toISO()!
		});
		const w = await tripWeatherOverview(t.id, u.id);
		expect(w).not.toBeNull();
		expect(w!.days.map((d) => d.locationLabel)).toEqual([
			...Array(7).fill('Rome'),
			...Array(7).fill('New York')
		]);
		const calls = fetchMock.mock.calls.filter(([url]) => String(url).includes('archive-api.open-meteo.com'));
		expect(calls).toHaveLength(2);
		const byLat = new Map(calls.map(([url]) => {
			const params = new URL(String(url)).searchParams;
			return [params.get('latitude'), params] as const;
		}));
		expect(byLat.get('41.9')?.get('start_date')).toBe(DateTime.fromISO(dates[0]).minus({ years: 5 }).toISODate());
		expect(byLat.get('41.9')?.get('end_date')).toBe(DateTime.fromISO(dates[6]).minus({ years: 1 }).toISODate());
		expect(byLat.get('40.71')?.get('start_date')).toBe(DateTime.fromISO(dates[7]).minus({ years: 5 }).toISODate());
		expect(byLat.get('40.71')?.get('end_date')).toBe(DateTime.fromISO(dates[13]).minus({ years: 1 }).toISODate());
		const keys = new Set(ctx.kit.selectFrom(weatherCache).executeSync().map((row) => row.location_key));
		expect(keys).toEqual(
			new Set([`${locationKey(41.9, 12.5)}|climate`, `${locationKey(40.71, -74.01)}|climate`])
		);
	});

	test('batched climate failure falls back to stale cache per date', async () => {
		const u = makeUser(ctx.kit);
		const start = DateTime.now().startOf('day').plus({ days: 20 });
		const dates = [0, 1, 2].map((d) => start.plus({ days: d }).toISODate()!);
		const key = `${locationKey(48.86, 2.35)}|climate`;
		const oldFetchedAt = new Date(Date.now() - CLIMATE_CACHE_TTL_MS - 1).toISOString();
		for (const [i, date] of dates.slice(0, 2).entries()) {
			ctx.kit.insertInto(weatherCache).values({
				location_key: key,
				for_date: date,
				fetched_at: oldFetchedAt,
				payload_json: JSON.stringify({
					daily: {
						time: [date],
						temperature_2m_max: [18 + i],
						temperature_2m_min: [8 + i],
						precipitation_probability_max: [null],
						wind_speed_10m_max: [null],
						weather_code: [null]
					}
				})
			} as any).executeSync();
		}
		fetchMock.mockRejectedValue(new Error('network error'));
		const t = makeTrip(ctx.kit, u.id, {
			destinationCityLat: 48.86,
			destinationCityLng: 2.35,
			startDate: dates[0],
			endDate: dates[2],
			status: 'booked'
		});
		const w = await tripWeatherOverview(t.id, u.id);
		expect(w).not.toBeNull();
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(String(fetchMock.mock.calls[0][0])).toContain('archive-api.open-meteo.com');
		expect(w!.degraded).toBe(true);
		expect(w!.days[0]).toMatchObject({ tempMax: 18, tempMin: 8, degraded: true, typical: true, summary: 'Typical' });
		expect(w!.days[1]).toMatchObject({ tempMax: 19, tempMin: 9, degraded: true, typical: true });
		expect(w!.days[2]).toMatchObject({ tempMax: null, tempMin: null, summary: 'Unavailable', typical: true });
		expect(w!.days[2].degraded).toBeFalsy();
	});

	test('tripWeatherOverview matches a segment that starts at 14:00 on the same day', async () => {
		const u = makeUser(ctx.kit);
		const day0 = DateTime.now().startOf('day');
		const day1 = day0.plus({ days: 1 });
		const dates = [day0.toISODate()!, day1.toISODate()!];
		fetchMock.mockResolvedValue({
			ok: true,
			json: async () => mockForecastResponse(dates)
		});
		const tripFields = {
			destinationCityLat: 48.86,
			destinationCityLng: 2.35,
			destinationCityName: 'Paris',
			startDate: dates[0],
			endDate: dates[1],
			status: 'booked'
		};
		const closed = makeTrip(ctx.kit, u.id, tripFields);
		makeSegment(ctx.kit, closed.id, {
			cityLat: 40.71,
			cityLng: -74.01,
			cityName: 'New York',
			startAt: day0.set({ hour: 14 }).toUTC().toISO()!,
			endAt: day0.set({ hour: 20 }).toUTC().toISO()!
		});
		const closedWeather = await tripWeatherOverview(closed.id, u.id);
		expect(closedWeather!.days.map((d) => d.locationLabel)).toEqual(['New York', 'Paris']);

		const openEnded = makeTrip(ctx.kit, u.id, tripFields);
		makeSegment(ctx.kit, openEnded.id, {
			cityLat: 41.9,
			cityLng: 12.5,
			cityName: 'Rome',
			startAt: day0.set({ hour: 14 }).toUTC().toISO()!
		});
		const openWeather = await tripWeatherOverview(openEnded.id, u.id);
		expect(openWeather!.days.map((d) => d.locationLabel)).toEqual(['Rome', 'Rome']);

		const later = makeTrip(ctx.kit, u.id, tripFields);
		makeSegment(ctx.kit, later.id, {
			cityLat: 41.9,
			cityLng: 12.5,
			cityName: 'Rome',
			startAt: day1.set({ hour: 14 }).toUTC().toISO()!
		});
		const laterWeather = await tripWeatherOverview(later.id, u.id);
		expect(laterWeather!.days.map((d) => d.locationLabel)).toEqual(['Paris', 'Rome']);
	});

	test('refreshWeatherCache refreshes active trips and skips a past trip with no end date', async () => {
		ctx.kit.deleteFrom(segments).executeSync();
		ctx.kit.deleteFrom(trips).executeSync();
		const u = makeUser(ctx.kit);
		const now = new Date();
		const today = DateTime.fromJSDate(now).startOf('day');
		const todayIso = today.toISODate()!;
		const horizonEndIso = today.plus({ days: 13 }).toISODate()!;
		makeTrip(ctx.kit, u.id, {
			destinationCityLat: 48.86,
			destinationCityLng: 2.35,
			startDate: today.minus({ days: 5 }).toISODate()!,
			endDate: todayIso
		});
		makeTrip(ctx.kit, u.id, {
			destinationCityLat: 40.71,
			destinationCityLng: -74.01,
			startDate: horizonEndIso,
			endDate: null
		});
		makeTrip(ctx.kit, u.id, {
			destinationCityLat: 40.71,
			destinationCityLng: -74.01,
			startDate: todayIso,
			endDate: null
		});
		makeTrip(ctx.kit, u.id, {
			destinationCityLat: 35.68,
			destinationCityLng: 139.69,
			startDate: '2020-01-01',
			endDate: null
		});
		makeTrip(ctx.kit, u.id, {
			destinationCityLat: 51.5,
			destinationCityLng: -0.12,
			startDate: today.minus({ days: 10 }).toISODate()!,
			endDate: today.minus({ days: 1 }).toISODate()!
		});
		makeTrip(ctx.kit, u.id, {
			destinationCityLat: 52.52,
			destinationCityLng: 13.4,
			startDate: today.plus({ days: 14 }).toISODate()!,
			endDate: today.plus({ days: 20 }).toISODate()!
		});
		makeTrip(ctx.kit, u.id, {
			destinationCityLat: null,
			destinationCityLng: null,
			startDate: todayIso,
			endDate: todayIso
		});
		fetchMock.mockResolvedValue({
			ok: true,
			json: async () => mockForecastResponse([todayIso])
		});
		const result = await refreshWeatherCache(now);
		expect(result.refreshed).toBe(2);
		const lats = fetchMock.mock.calls
			.map(([url]) => new URL(String(url)).searchParams.get('latitude'))
			.sort();
		expect(lats).toEqual(['40.71', '48.86']);
		expect(fetchMock.mock.calls.every(([url]) => String(url).includes('api.open-meteo.com/v1/forecast'))).toBe(true);
	});

	test('tripWeatherOverview uses segment coordinates when the trip destination is unset', async () => {
		const u = makeUser(ctx.kit);
		const today = DateTime.now().toISODate()!;
		const tomorrow = DateTime.fromISO(today).plus({ days: 1 }).toISODate()!;
		fetchMock.mockResolvedValue({
			ok: true,
			json: async () => mockForecastResponse([today, tomorrow])
		});
		const covered = makeTrip(ctx.kit, u.id, {
			destinationCityLat: null,
			destinationCityLng: null,
			startDate: today,
			endDate: today,
			status: 'booked'
		});
		makeSegment(ctx.kit, covered.id, {
			cityLat: 40.71,
			cityLng: -74.01,
			cityName: 'New York',
			startAt: DateTime.fromISO(today).startOf('day').toUTC().toISO()!
		});
		const coveredWeather = await tripWeatherOverview(covered.id, u.id);
		expect(coveredWeather).not.toBeNull();
		expect(coveredWeather!.days[0].locationLabel).toBe('New York');
		expect(coveredWeather!.days[0].tempMax).toBe(20);
		expect(new URL(String(fetchMock.mock.calls[0][0])).searchParams.get('latitude')).toBe('40.71');

		ctx.kit.deleteFrom(weatherCache).executeSync();
		fetchMock.mockClear();
		const gapped = makeTrip(ctx.kit, u.id, {
			destinationCityLat: null,
			destinationCityLng: null,
			startDate: today,
			endDate: tomorrow,
			status: 'booked'
		});
		makeSegment(ctx.kit, gapped.id, {
			cityLat: 40.71,
			cityLng: -74.01,
			cityName: 'New York',
			startAt: DateTime.fromISO(tomorrow).startOf('day').toUTC().toISO()!
		});
		const gappedWeather = await tripWeatherOverview(gapped.id, u.id);
		expect(gappedWeather).not.toBeNull();
		expect(gappedWeather!.days[0]).toMatchObject({
			summary: 'Unavailable',
			tempMin: null,
			tempMax: null,
			precipProb: null,
			windMax: null,
			code: null
		});
		expect(gappedWeather!.days[0].typical).toBeUndefined();
		expect(gappedWeather!.days[1].locationLabel).toBe('New York');
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(new URL(String(fetchMock.mock.calls[0][0])).searchParams.get('latitude')).toBe('40.71');

		const neither = makeTrip(ctx.kit, u.id, {
			destinationCityLat: null,
			destinationCityLng: null,
			startDate: today,
			endDate: today,
			status: 'booked'
		});
		makeSegment(ctx.kit, neither.id, {
			cityLat: null,
			cityLng: null,
			cityName: 'Nowhere',
			startAt: DateTime.fromISO(today).startOf('day').toUTC().toISO()!
		});
		fetchMock.mockClear();
		expect(await tripWeatherOverview(neither.id, u.id)).toBeNull();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	test('tripWeatherOverview leaves a climate day unavailable when that day has no coordinates', async () => {
		const u = makeUser(ctx.kit);
		const start = DateTime.now().startOf('day').plus({ days: 20 });
		const dates = [0, 1].map((d) => start.plus({ days: d }).toISODate()!);
		fetchMock.mockImplementation(async (url: string) =>
			String(url).includes('archive')
				? mockArchiveResponse([dates[0]])
				: { ok: true, json: async () => mockForecastResponse([]) }
		);
		const t = makeTrip(ctx.kit, u.id, {
			destinationCityLat: null,
			destinationCityLng: null,
			startDate: dates[0],
			endDate: dates[1],
			status: 'booked'
		});
		makeSegment(ctx.kit, t.id, {
			cityLat: 40.71,
			cityLng: -74.01,
			cityName: 'New York',
			startAt: start.toUTC().toISO()!,
			endAt: start.set({ hour: 18 }).toUTC().toISO()!
		});
		const w = await tripWeatherOverview(t.id, u.id);
		expect(w).not.toBeNull();
		expect(w!.days[0]).toMatchObject({ locationLabel: 'New York', typical: true, tempMax: 25 });
		expect(w!.days[1]).toMatchObject({
			summary: 'Unavailable',
			typical: true,
			tempMax: null,
			tempMin: null,
			code: null,
			windMax: null
		});
		const calls = fetchMock.mock.calls.filter(([url]) => String(url).includes('archive-api.open-meteo.com'));
		expect(calls).toHaveLength(1);
		expect(new URL(String(calls[0][0])).searchParams.get('latitude')).toBe('40.71');
	});

	test('TripWeather renders wind speed only when a day has it', () => {
		const day = {
			date: '2026-12-01',
			locationLabel: 'Bangkok',
			tempMin: 20,
			tempMax: 30,
			precipProb: 10,
			code: 2,
			summary: 'Partly cloudy'
		};
		const metric = render(TripWeather, {
			props: {
				weather: {
					days: [{ ...day, windMax: 15.4 }],
					advisory: null,
					headline: '',
					tempUnit: '°C',
					windUnit: 'km/h',
					degraded: false
				}
			}
		});
		expect(metric.body).toContain('Wind up to 15 km/h');
		const imperial = render(TripWeather, {
			props: {
				weather: {
					days: [{ ...day, date: '2026-12-02', windMax: 9.6 }],
					advisory: null,
					headline: '',
					tempUnit: '°F',
					windUnit: 'mph',
					degraded: false
				}
			}
		});
		expect(imperial.body).toContain('Wind up to 10 mph');
		const absent = render(TripWeather, {
			props: {
				weather: {
					days: [{ ...day, windMax: null }],
					advisory: null,
					headline: '',
					tempUnit: '°C',
					windUnit: 'km/h',
					degraded: false
				}
			}
		});
		expect(absent.body).not.toContain('Wind up to');
	});
});
