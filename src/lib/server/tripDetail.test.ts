import { describe, test, expect, beforeEach, vi } from 'vitest';
import type { KitDatabase } from '@visorcraft/mongreldb-kit';

const ctx = vi.hoisted(() => ({ kit: null as unknown as KitDatabase }));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

const fetchMock = vi.hoisted(() => vi.fn());
vi.stubGlobal('fetch', fetchMock);

import { buildTripDetail } from './tripDetail';
import { saveTemplate } from './packingTemplates';
import { weatherCache } from './db/mongrelSchema';
import { checkRateLimit, resetRateLimit } from './rateLimit';
import { makeUser, makeTrip, makeShare } from '../../../tests/helpers';

describe('buildTripDetail', () => {
	beforeEach(() => {
		ctx.kit.deleteFrom(weatherCache).executeSync();
		fetchMock.mockReset();
		resetRateLimit();
	});

	test('includes weather in the trip detail payload', async () => {
		const u = makeUser(ctx.kit);
		const today = new Date().toISOString().slice(0, 10);
		fetchMock.mockResolvedValue({
			ok: true,
			json: async () => ({
				daily: {
					time: [today],
					temperature_2m_max: [18],
					temperature_2m_min: [8],
					precipitation_probability_max: [10],
					wind_speed_10m_max: [12],
					weather_code: [1]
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

		const detail = await buildTripDetail(u, t.id, new URL(`http://example.com/trips/${t.id}`));

		expect(detail.weather).not.toBeNull();
		expect(detail.weather?.days.length).toBeGreaterThanOrEqual(1);
		expect(detail.weather?.days[0].code).not.toBeNull();
		expect(detail.weather?.headline).toContain('forecast available');
	});

	test('still loads trip detail when weather overview is rate limited', async () => {
		const u = makeUser(ctx.kit);
		const today = new Date().toISOString().slice(0, 10);
		const t = makeTrip(ctx.kit, u.id, {
			destinationCityLat: 48.86,
			destinationCityLng: 2.35,
			destinationCityName: 'Paris',
			startDate: today,
			status: 'booked'
		});
		for (let i = 0; i < 30; i++) {
			checkRateLimit(String(u.id), 'weather:overview', { maxAttempts: 30, windowMs: 60_000 });
		}

		const detail = await buildTripDetail(u, t.id, new URL(`http://example.com/trips/${t.id}`));

		expect(detail.trip.id).toBe(t.id);
		expect(detail.weather).toBeNull();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	test('loads the current editor packing templates and hides them from read-only viewers', async () => {
		const owner = makeUser(ctx.kit);
		const editor = makeUser(ctx.kit);
		const reader = makeUser(ctx.kit);
		const trip = makeTrip(ctx.kit, owner.id, { name: 'Shared' });
		makeShare(ctx.kit, { tripId: trip.id, sharedWithUserId: editor.id, permission: 'edit' });
		makeShare(ctx.kit, { tripId: trip.id, sharedWithUserId: reader.id, permission: 'read' });
		saveTemplate(owner.id, 'Owner kit', [{ label: 'Owner sock' }]);
		saveTemplate(editor.id, 'Editor kit', [{ label: 'Editor sock' }]);

		const editorDetail = await buildTripDetail(editor, trip.id, new URL(`http://example.com/trips/${trip.id}`));
		expect(editorDetail.packingTemplates.map((template) => template.name)).toEqual(['Editor kit']);

		const readerDetail = await buildTripDetail(
			reader,
			trip.id,
			new URL(`http://example.com/trips/${trip.id}?tab=prep`)
		);
		expect(readerDetail.packingTemplates).toEqual([]);
		expect(readerDetail.initialTab).toBe('itinerary');
	});

	test('returns a visible tab from the query and falls back to itinerary', async () => {
		const owner = makeUser(ctx.kit);
		const reader = makeUser(ctx.kit);
		const trip = makeTrip(ctx.kit, owner.id, { name: 'Tabs' });
		makeShare(ctx.kit, { tripId: trip.id, sharedWithUserId: reader.id, permission: 'read' });

		for (const tab of ['prep', 'money', 'people', 'notes', 'documents'] as const) {
			const detail = await buildTripDetail(
				owner,
				trip.id,
				new URL(`http://example.com/trips/${trip.id}?tab=${tab}`)
			);
			expect(detail.initialTab).toBe(tab);
		}

		const unknown = await buildTripDetail(owner, trip.id, new URL(`http://example.com/trips/${trip.id}?tab=nope`));
		expect(unknown.initialTab).toBe('itinerary');

		const hidden = await buildTripDetail(
			reader,
			trip.id,
			new URL(`http://example.com/trips/${trip.id}?tab=documents`)
		);
		expect(hidden.initialTab).toBe('itinerary');
	});
});
