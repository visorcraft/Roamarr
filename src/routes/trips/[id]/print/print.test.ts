import { test, expect, describe, vi } from 'vitest';

const ctx = vi.hoisted(() => ({ kit: null as never }));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

import { eq } from '@visorcraft/mongreldb-kit';
import { load } from './+page.server';
import type { KitDatabase } from '@visorcraft/mongreldb-kit';
import { makeUser, makeTrip, makeSegment, makeCompanion, makeShare } from '../../../../../tests/helpers';
import { COMPANION_PRIVATE_FIELDS } from '$lib/server/sharing';
import { segments } from '$lib/server/db/mongrelSchema';
import { setDayNote } from '$lib/server/tripDayNotes';
import { render } from 'svelte/server';
import PrintPage from './+page.svelte';

function kitDb(): KitDatabase {
	return (ctx as { kit: KitDatabase }).kit;
}

function event(user: { id: number }, tripId: number) {
	return {
		locals: { user } as App.Locals,
		params: { id: String(tripId) }
	} as any;
}

test('load returns trip, day-grouped segments, and companions', () => {
	const kit = kitDb();
	const u = makeUser(kit, { email: 'print@x.c', displayName: 'U' });
	const t = makeTrip(kit, u.id, {
		name: 'Japan trip',
		destinationCountryCode: 'JP',
		destinationCityName: 'Tokyo',
		destinationCityLat: 35.6762,
		destinationCityLng: 139.6503,
		startDate: '2026-04-01',
		endDate: '2026-04-03'
	});
	makeSegment(kit, t.id, {
		type: 'flight',
		title: 'Outbound flight',
		startAt: '2026-04-01T09:00:00Z',
		location: 'NRT',
		confirmationNumber: 'ABC123'
	});
	makeSegment(kit, t.id, {
		type: 'hotel',
		title: 'Hotel check-in',
		startAt: '2026-04-01T15:00:00Z',
		location: 'Shinjuku'
	});
	makeCompanion(kit, t.id, { name: 'Ada', category: 'adult', notes: 'Friend' });
	makeCompanion(kit, t.id, { name: 'Leo', category: 'child' });

	const result = load(event(u, t.id)) as {
		trip: { name: string };
		segments: { title: string }[];
		companions: { name: string }[];
		owner: boolean;
		editor: boolean;
	};

	expect(result.trip.name).toBe('Japan trip');
	expect(result.segments).toHaveLength(2);
	expect(result.companions).toHaveLength(2);
	expect(result.companions.map((c) => c.name)).toEqual(['Ada', 'Leo']);
	expect(result.owner).toBe(true);
	expect(result.editor).toBe(true);
});

test('load rejects a trip the user cannot view', () => {
	const kit = kitDb();
	const owner = makeUser(kit, { email: 'owner@x.c', displayName: 'O' });
	const other = makeUser(kit, { email: 'other@x.c', displayName: 'X' });
	const t = makeTrip(kit, owner.id, { name: 'Private' });

	expect(() => load(event(other, t.id))).toThrow();
});


test('load withholds private companion fields from read-only viewers', () => {
	const kit = kitDb();
	const owner = makeUser(kit, { email: 'privacy-owner-1@x.c', displayName: 'O' });
	const reader = makeUser(kit, { email: 'privacy-reader-1@x.c', displayName: 'R' });
	const t = makeTrip(kit, owner.id, { name: 'Privacy read' });
	makeCompanion(kit, t.id, {
		name: 'Sam',
		category: 'adult',
		dietary: 'Vegetarian',
		allergies: 'Peanuts',
		medicalNotes: 'EpiPen',
		accessibilityNeeds: 'Wheelchair',
		roomNotes: 'Near lift',
		needsCarSeat: true,
		notes: 'Likes windows'
	});
	makeShare(kit, { tripId: t.id, sharedWithUserId: reader.id });

	const result = load(event(reader, t.id)) as {
		owner: boolean;
		editor: boolean;
		companions: Record<string, unknown>[];
	};

	expect(result.owner).toBe(false);
	expect(result.editor).toBe(false);
	expect(result.companions).toHaveLength(1);
	expect(result.companions[0].name).toBe('Sam');
	expect(result.companions[0].category).toBe('adult');
	for (const field of COMPANION_PRIVATE_FIELDS) {
		expect(result.companions[0][field], field).toBeNull();
	}
	expect(JSON.stringify(result.companions)).not.toMatch(
		/EpiPen|Peanuts|Likes windows|Vegetarian|Wheelchair|Near lift/
	);
});

test('read-only viewers with showDetails still get projected companions', () => {
	const kit = kitDb();
	const owner = makeUser(kit, { email: 'privacy-owner-2@x.c', displayName: 'O' });
	const reader = makeUser(kit, { email: 'privacy-reader-2@x.c', displayName: 'R' });
	const t = makeTrip(kit, owner.id, { name: 'Privacy details' });
	makeSegment(kit, t.id, {
		type: 'flight',
		title: 'Outbound flight',
		startAt: '2026-04-01T09:00:00Z',
		confirmationNumber: 'ABC123'
	});
	makeCompanion(kit, t.id, {
		name: 'Sam',
		category: 'adult',
		dietary: 'Vegetarian',
		allergies: 'Peanuts',
		medicalNotes: 'EpiPen',
		accessibilityNeeds: 'Wheelchair',
		roomNotes: 'Near lift',
		needsCarSeat: true,
		notes: 'Likes windows'
	});
	makeShare(kit, { tripId: t.id, sharedWithUserId: reader.id, showDetails: true });

	const result = load(event(reader, t.id)) as {
		owner: boolean;
		editor: boolean;
		segments: { confirmationNumber?: string | null }[];
		companions: Record<string, unknown>[];
	};

	expect(result.editor).toBe(false);
	for (const field of COMPANION_PRIVATE_FIELDS) {
		expect(result.companions[0][field], field).toBeNull();
	}
	expect(result.segments[0].confirmationNumber).toBe('ABC123');
});

test('owner and edit-share editors keep full companion rows', () => {
	const kit = kitDb();
	const owner = makeUser(kit, { email: 'privacy-owner-3@x.c', displayName: 'O' });
	const editor = makeUser(kit, { email: 'privacy-editor-3@x.c', displayName: 'E' });
	const t = makeTrip(kit, owner.id, { name: 'Full rows' });
	makeCompanion(kit, t.id, {
		name: 'Sam',
		category: 'adult',
		dietary: 'Vegetarian',
		allergies: 'Peanuts',
		medicalNotes: 'EpiPen',
		accessibilityNeeds: 'Wheelchair',
		roomNotes: 'Near lift',
		needsCarSeat: true,
		notes: 'Likes windows'
	});
	makeShare(kit, { tripId: t.id, sharedWithUserId: editor.id, permission: 'edit' });

	const ownerResult = load(event(owner, t.id)) as {
		owner: boolean;
		editor: boolean;
		companions: Record<string, unknown>[];
	};
	expect(ownerResult.editor).toBe(true);
	expect(ownerResult.owner).toBe(true);
	expect(ownerResult.companions[0].notes).toBe('Likes windows');
	expect(ownerResult.companions[0].medicalNotes).toBe('EpiPen');

	const editorResult = load(event(editor, t.id)) as {
		owner: boolean;
		editor: boolean;
		companions: Record<string, unknown>[];
	};
	expect(editorResult.editor).toBe(true);
	expect(editorResult.owner).toBe(false);
	expect(editorResult.companions[0].notes).toBe('Likes windows');
	expect(editorResult.companions[0].medicalNotes).toBe('EpiPen');
});

test('load returns day notes sorted by date and rejects unauthorized viewers', () => {
	const kit = kitDb();
	const owner = makeUser(kit, { email: 'print-notes-owner@x.c', displayName: 'O' });
	const other = makeUser(kit, { email: 'print-notes-other@x.c', displayName: 'X' });
	const t = makeTrip(kit, owner.id, { name: 'Noted' });
	setDayNote(owner.id, t.id, '2026-04-03', { body: 'Later' });
	setDayNote(owner.id, t.id, '2026-04-01', { icon: 'star', body: 'First' });

	const result = load(event(owner, t.id)) as { dayNotes: { date: string; body: string }[] };
	expect(result.dayNotes.map((note) => note.date)).toEqual(['2026-04-01', '2026-04-03']);
	expect(result.dayNotes.map((note) => note.body)).toEqual(['First', 'Later']);
	expect(() => load(event(other, t.id))).toThrow();
});

test('read-only viewers without showDetails still receive schedule fields', () => {
	const kit = kitDb();
	const owner = makeUser(kit, { email: 'print-proj-owner@x.c', displayName: 'O' });
	const reader = makeUser(kit, { email: 'print-proj-reader@x.c', displayName: 'R' });
	const t = makeTrip(kit, owner.id, { name: 'Projected' });
	const segment = makeSegment(kit, t.id, {
		type: 'hotel',
		title: 'Park stay',
		startAt: '2026-04-02T15:00:00.000Z',
		startTz: 'Asia/Tokyo',
		endAt: '2026-04-04T01:00:00.000Z',
		endTz: 'America/Los_Angeles',
		status: 'checked_in',
		venue: 'Park Hyatt',
		location: 'Shinjuku',
		cityName: 'Tokyo',
		countryCode: 'JP',
		confirmationNumber: 'SECRETCONF',
		detailsJson: { privateCode: 'super-secret-detail' }
	});
	kit.updateTable(segments).set({ day_sort_order: BigInt(4) }).where(eq(segments.id, BigInt(segment.id))).executeSync();
	makeCompanion(kit, t.id, {
		name: 'Sam',
		category: 'adult',
		dietary: 'Vegetarian',
		allergies: 'Peanuts',
		medicalNotes: 'EpiPen',
		accessibilityNeeds: 'Wheelchair',
		roomNotes: 'Near lift',
		needsCarSeat: true,
		notes: 'Likes windows'
	});
	makeShare(kit, { tripId: t.id, sharedWithUserId: reader.id });

	const result = load(event(reader, t.id)) as {
		editor: boolean;
		segments: Record<string, unknown>[];
		companions: Record<string, unknown>[];
	};

	expect(result.editor).toBe(false);
	expect(result.segments[0]).toMatchObject({
		startTz: 'Asia/Tokyo',
		endTz: 'America/Los_Angeles',
		daySortOrder: 4,
		venue: 'Park Hyatt',
		status: 'checked_in'
	});
	expect(result.segments[0].confirmationNumber).toBeUndefined();
	expect(result.segments[0].detailsJson).toBeUndefined();
	for (const field of COMPANION_PRIVATE_FIELDS) {
		expect(result.companions[0][field], field).toBeNull();
	}
});

function printData(overrides: Record<string, unknown> = {}) {
	return {
		trip: {
			id: 7,
			name: 'Print order',
			destinationCityName: 'Tokyo',
			destinationCountryCode: 'JP',
			startDate: '2026-04-01',
			endDate: '2026-04-04'
		},
		segments: [],
		companions: [],
		dayNotes: [],
		editor: true,
		owner: true,
		...overrides
	};
}

function expectOrder(body: string, needles: string[]) {
	let from = 0;
	for (const needle of needles) {
		const at = body.indexOf(needle, from);
		expect(at, needle).toBeGreaterThanOrEqual(0);
		from = at + needle.length;
	}
}

test('print page orders untimed stops by daySortOrder, then timed stops by local time', () => {
	const { body } = render(PrintPage, {
		props: {
			data: printData({
				segments: [
					{
						id: 2,
						type: 'activity',
						title: 'Alpha museum',
						startAt: '2026-04-01T00:00:00.000Z',
						startTz: 'UTC',
						endAt: null,
						location: null,
						daySortOrder: 2,
						status: 'planned'
					},
					{
						id: 1,
						type: 'activity',
						title: 'Zebra market',
						startAt: '2026-04-01T00:00:00.000Z',
						startTz: 'UTC',
						endAt: null,
						location: null,
						daySortOrder: 1,
						status: 'planned'
					},
					{
						id: 3,
						type: 'food',
						title: 'Late dinner',
						startAt: '2026-04-01T22:00:00.000Z',
						startTz: 'UTC',
						endAt: '2026-04-01T23:00:00.000Z',
						endTz: 'UTC',
						location: null,
						status: 'planned'
					},
					{
						id: 4,
						type: 'activity',
						title: 'Alpha reception',
						startAt: '2026-04-02T09:00:00.000Z',
						startTz: 'Asia/Tokyo',
						endAt: null,
						location: null,
						status: 'planned'
					},
					{
						id: 5,
						type: 'activity',
						title: 'Zebra briefing',
						startAt: '2026-04-02T13:00:00.000Z',
						startTz: 'America/New_York',
						endAt: null,
						location: null,
						status: 'planned'
					},
					{
						id: 6,
						type: 'activity',
						title: 'Someday maybe',
						startAt: null,
						endAt: null,
						location: null,
						status: 'planned'
					}
				]
			}) as never
		}
	});

	expectOrder(body, [
		'Zebra market',
		'Alpha museum',
		'Late dinner',
		'Zebra briefing',
		'Alpha reception',
		'Someday maybe'
	]);
	expect(body.indexOf('Unscheduled')).toBeGreaterThan(body.indexOf('2026-04-02'));
});

test('print page renders labeled segment details and ignores malformed JSON', () => {
	const { body } = render(PrintPage, {
		props: {
			data: printData({
				segments: [
					{
						id: 1,
						type: 'transport',
						title: 'Airport transfer',
						startAt: '2026-04-01T09:00:00.000Z',
						startTz: 'UTC',
						endAt: null,
						location: null,
						status: 'planned',
						detailsJson: JSON.stringify({
							bookingInfo: { site: 'Klook', reference: 'ZCA1' },
							provider: 'TTD',
							legs: [
								{ departAirport: 'JFK', arriveAirport: 'NRT' },
								{ departAirport: 'NRT', arriveAirport: 'ITM' }
							],
							ghostList: [],
							ghostObject: {}
						})
					},
					{
						id: 2,
						type: 'activity',
						title: 'Broken details',
						startAt: '2026-04-01T12:00:00.000Z',
						startTz: 'UTC',
						endAt: null,
						location: null,
						status: 'planned',
						detailsJson: '{nope'
					}
				]
			}) as never
		}
	});

	expect(body).toContain('Booking site');
	expect(body).toContain('Klook');
	expect(body).toContain('Booking reference');
	expect(body).toContain('ZCA1');
	expect(body).toContain('Provider');
	expect(body).toContain('TTD');
	expect(body).toContain('Departure airport: JFK, Arrival airport: NRT; Departure airport: NRT, Arrival airport: ITM');
	expect(body).toContain('Broken details');
	expect(body).not.toContain('{nope');
	expect(body).not.toContain('"site"');
	expect(body).not.toContain('Ghost List');
	expect(body).not.toContain('Ghost Object');
	expect(body).not.toMatch(/<pre[\s>]/);
});

test('print page includes the end date only when the segment leaves the start day', () => {
	const { body } = render(PrintPage, {
		props: {
			data: printData({
				segments: [
					{
						id: 1,
						type: 'hotel',
						title: 'Multi night hotel',
						startAt: '2026-04-01T15:00:00.000Z',
						startTz: 'UTC',
						endAt: '2026-04-03T11:00:00.000Z',
						endTz: 'UTC',
						location: null,
						status: 'planned'
					},
					{
						id: 2,
						type: 'flight',
						title: 'Overnight flight',
						startAt: '2026-04-01T16:00:00.000Z',
						startTz: 'America/New_York',
						endAt: '2026-04-02T06:00:00.000Z',
						endTz: 'Asia/Tokyo',
						location: null,
						status: 'planned'
					},
					{
						id: 3,
						type: 'activity',
						title: 'Same day hop',
						startAt: '2026-04-01T09:00:00.000Z',
						startTz: 'UTC',
						endAt: '2026-04-01T11:00:00.000Z',
						endTz: 'UTC',
						location: null,
						status: 'planned'
					}
				]
			}) as never
		}
	});

	expect(body).toContain('Until 2026-04-03 11:00 (UTC)');
	expect(body).toContain('Until 2026-04-02 15:00 (Asia/Tokyo)');
	expect(body).toContain('Until 11:00 (UTC)');
	expect(body).not.toContain('Until 2026-04-01');
});

test('print page renders day notes, venue, and non-default status', () => {
	const { body } = render(PrintPage, {
		props: {
			data: printData({
				dayNotes: [
					{
						id: 2,
						tripId: 7,
						date: '2026-04-03',
						icon: 'star',
						body: 'Free day at the **garden**. <script>alert(1)</script>',
						createdAt: '2026-04-01T00:00:00.000Z',
						updatedAt: '2026-04-01T00:00:00.000Z'
					},
					{
						id: 1,
						tripId: 7,
						date: '2026-03-31',
						icon: null,
						body: 'Arrive early',
						createdAt: '2026-04-01T00:00:00.000Z',
						updatedAt: '2026-04-01T00:00:00.000Z'
					}
				],
				segments: [
					{
						id: 1,
						type: 'hotel',
						title: 'Hotel stay',
						startAt: '2026-04-02T15:00:00.000Z',
						startTz: 'UTC',
						endAt: null,
						status: 'planned',
						venue: 'Park Hyatt',
						location: 'Park Hyatt',
						cityName: 'Tokyo',
						countryCode: 'jp'
					},
					{
						id: 2,
						type: 'flight',
						title: 'Checked flight',
						startAt: '2026-04-02T18:00:00.000Z',
						startTz: 'UTC',
						endAt: null,
						status: 'checked_in',
						venue: 'Haneda',
						location: 'International terminal',
						cityName: 'Tokyo',
						countryCode: 'JP'
					},
					{
						id: 3,
						type: 'poi',
						title: 'Austin museum',
						startAt: '2026-04-02T20:00:00.000Z',
						startTz: 'UTC',
						endAt: null,
						status: 'planned',
						venue: 'Museum Hall',
						cityName: 'Austin',
						countryCode: 'US'
					}
				]
			}) as never
		}
	});

	expectOrder(body, ['Arrive early', 'Checked flight', 'Austin museum', 'Free day at the']);
	expect(body).toContain('<strong>garden</strong>');
	expect(body).toContain('&lt;script&gt;');
	expect(body).not.toContain('<script>');
	expect(body).toContain('Park Hyatt · Tokyo, JP');
	expect(body).not.toContain('Park Hyatt · Park Hyatt');
	expect(body).toContain('Haneda · International terminal · Tokyo, JP');
	expect(body).toContain('Museum Hall · Austin, US');
	expect(body).toContain('Checked in');
	expect(body).not.toContain('Planned');
	expect(body).toContain('m12 2');
});

test('read-only print rendering hides private fields and keeps day order', () => {
	const kit = kitDb();
	const owner = makeUser(kit, { email: 'print-redact-owner@x.c', displayName: 'O' });
	const reader = makeUser(kit, { email: 'print-redact-reader@x.c', displayName: 'R' });
	const t = makeTrip(kit, owner.id, {
		name: 'Redacted print',
		startDate: '2026-04-01',
		endDate: '2026-04-03'
	});
	const museum = makeSegment(kit, t.id, {
		type: 'poi',
		title: 'Alpha museum',
		startAt: '2026-04-01T15:00:00.000Z',
		startTz: 'Asia/Tokyo',
		endAt: null,
		status: 'planned',
		venue: 'Museum Hall',
		confirmationNumber: 'SECRETCONF',
		detailsJson: { privateCode: 'super-secret-detail' }
	});
	const cafe = makeSegment(kit, t.id, {
		type: 'food',
		title: 'Zebra cafe',
		startAt: '2026-04-01T15:00:00.000Z',
		startTz: 'Asia/Tokyo',
		endAt: null,
		status: 'checked_in',
		venue: 'Cafe Solo'
	});
	makeSegment(kit, t.id, {
		type: 'food',
		title: 'Late dinner',
		startAt: '2026-04-02T06:00:00.000Z',
		startTz: 'Asia/Tokyo',
		endAt: null,
		status: 'planned',
		location: 'Shibuya'
	});
	kit.updateTable(segments).set({ day_sort_order: BigInt(2) }).where(eq(segments.id, BigInt(museum.id))).executeSync();
	kit.updateTable(segments).set({ day_sort_order: BigInt(1) }).where(eq(segments.id, BigInt(cafe.id))).executeSync();
	setDayNote(owner.id, t.id, '2026-04-03', { body: 'Later note' });
	setDayNote(owner.id, t.id, '2026-04-01', { body: 'Earlier **note** <b>nope</b>' });
	makeCompanion(kit, t.id, {
		name: 'Sam',
		category: 'adult',
		dietary: 'Vegetarian',
		allergies: 'Peanuts',
		medicalNotes: 'EpiPen',
		accessibilityNeeds: 'Wheelchair',
		roomNotes: 'Near lift',
		needsCarSeat: true,
		notes: 'Likes windows'
	});
	makeShare(kit, { tripId: t.id, sharedWithUserId: reader.id });

	const data = load(event(reader, t.id));
	const { body } = render(PrintPage, { props: { data: data as never } });

	expectOrder(body, ['Earlier', 'Zebra cafe', 'Alpha museum', 'Late dinner', 'Later note']);
	expect(body).toContain('<strong>note</strong>');
	expect(body).toContain('&lt;b&gt;');
	expect(body).toContain('Cafe Solo');
	expect(body).toContain('Museum Hall');
	expect(body).toContain('Checked in');
	expect(body).not.toContain('SECRETCONF');
	expect(body).not.toContain('super-secret-detail');
	expect(body).not.toContain('privateCode');
	expect(body).not.toContain('EpiPen');
	expect(body).not.toContain('Likes windows');
	expect(body).not.toContain('Planned');
});

import { readFileSync } from 'node:fs';

const page = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
const template = page.slice(0, page.indexOf('<style>'));
const printBlock = page.slice(page.indexOf('@media print'));

describe('print itinerary page theming', () => {
	test('print rules beat the inline theme colours', () => {
		// A style attribute outranks every selector, so each colour, background, border, or
		// shadow declaration in the print block needs !important to reach the paper.
		expect(printBlock).not.toMatch(/\b(?:color|background|border-color|box-shadow):\s*[^;!]+;/);
		for (const selector of [
			'.print-title',
			'.print-segment-title',
			'.print-meta',
			'.print-companion',
			'.print-segment-meta',
			'.print-segment-time',
			'.print-segment-details',
			'.print-header',
			'.print-day-title',
			'.badge',
			'.empty-text'
		]) {
			expect(printBlock, selector).toContain(selector);
		}
	});

	test('every fixed-palette text class carries a theme colour override', () => {
		const tags =
			template.match(/<[a-z0-9]+\b[^>]*\btext-(?:white|slate-\d{2,3}|indigo-\d{2,3})\b[^>]*>/g) ?? [];
		expect(tags.length).toBeGreaterThan(0);
		for (const tag of tags) expect(tag, tag).toMatch(/\bstyle="[^"]*\bcolor: var\(--theme-/);
	});

	test('the date arrow and companion details inherit the themed text colour', () => {
		expect(template).toContain('<span>→</span>');
		expect(template).toContain('<span class="capitalize">({c.category})</span>');
		expect(template).toContain('<span>— {c.notes}</span>');
	});
});
