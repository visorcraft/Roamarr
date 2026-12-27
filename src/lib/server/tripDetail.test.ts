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
import { makeUser, makeTrip, makeShare, makeCard, makeInsurancePolicy } from '../../../tests/helpers';
import { createCardBenefit } from './repositories/profileRepo';
import { DateTime } from 'luxon';

describe('buildTripDetail', () => {
	beforeEach(() => {
		ctx.kit.deleteFrom(weatherCache).executeSync();
		fetchMock.mockReset();
		resetRateLimit();
	});

	test('includes weather in the trip detail payload', async () => {
		const u = makeUser(ctx.kit);
		// Match weather.ts (local calendar days). UTC `toISOString()` midnight
		// can fall on the previous local day east of UTC.
		const today = DateTime.now().toISODate()!;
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
		const today = DateTime.now().toISODate()!;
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

	test('includes card benefits for the owner and hides benefits and policies from shared viewers', async () => {
		const owner = makeUser(ctx.kit);
		const editor = makeUser(ctx.kit);
		const reader = makeUser(ctx.kit);
		const trip = makeTrip(ctx.kit, owner.id, { name: 'Benefits' });
		makeShare(ctx.kit, { tripId: trip.id, sharedWithUserId: editor.id, permission: 'edit' });
		makeShare(ctx.kit, { tripId: trip.id, sharedWithUserId: reader.id, permission: 'read' });
		const card = makeCard(ctx.kit, owner.id, {
			nickname: 'Owner Card',
			network: 'visa',
			last4: '4242',
			notes: '4111111111114242'
		});
		const editorCard = makeCard(ctx.kit, editor.id, { nickname: 'Editor Card', network: 'mc', last4: '1111' });
		createCardBenefit(owner.id, card.id, {
			benefitType: 'trip_delay',
			coverageAmount: 150000,
			currency: 'USD',
			notes: 'delay cover'
		});
		createCardBenefit(editor.id, editorCard.id, {
			benefitType: 'other',
			coverageAmount: 100,
			currency: 'EUR',
			notes: 'editor only'
		});
		makeInsurancePolicy(ctx.kit, owner.id, { provider: 'Attached', policyNumber: 'PN-SECRET', tripId: trip.id });

		const ownerDetail = await buildTripDetail(owner, trip.id, new URL(`http://example.com/trips/${trip.id}`));
		expect(ownerDetail.owner).toBe(true);
		if (!ownerDetail.owner) return;
		expect(ownerDetail.cardBenefitsByCard).toEqual([
			expect.objectContaining({
				cardId: card.id,
				benefitType: 'trip_delay',
				coverageAmount: 150000,
				currency: 'USD',
				notes: 'delay cover'
			})
		]);
		expect(ownerDetail.cardBenefitsByCard).toHaveLength(1);
		expect(JSON.stringify(ownerDetail.cardBenefitsByCard)).not.toContain('4111111111114242');
		expect(JSON.stringify(ownerDetail.cards)).not.toContain('4111111111114242');
		expect(ownerDetail.policies.map((p) => p.provider)).toEqual(['Attached']);

		const editorDetail = await buildTripDetail(editor, trip.id, new URL(`http://example.com/trips/${trip.id}`));
		expect(editorDetail.owner).toBe(false);
		expect('cardBenefitsByCard' in editorDetail).toBe(false);
		expect('policies' in editorDetail).toBe(false);

		const readerDetail = await buildTripDetail(reader, trip.id, new URL(`http://example.com/trips/${trip.id}`));
		expect(readerDetail.owner).toBe(false);
		expect('cardBenefitsByCard' in readerDetail).toBe(false);
		expect('policies' in readerDetail).toBe(false);
	});
});
