import { render } from 'svelte/server';
import { test, expect } from 'vitest';
import { ADD_SEGMENT_WIZARD_TYPES } from '$lib/segmentLabels';
import NewSegmentPickerPage from './segments/new/+page.svelte';
import NewFlightSegmentPage from './segments/new/flight/+page.svelte';
import NewHotelSegmentPage from './segments/new/hotel/+page.svelte';
import NewNoteSegmentPage from './segments/new/note/+page.svelte';
import NewParkingSegmentPage from './segments/new/parking/+page.svelte';
import NewRentalCarSegmentPage from './segments/new/rental_car/+page.svelte';
import NewTodoSegmentPage from './segments/new/todo/+page.svelte';
import TripDetailPage from './+page.svelte';

function makeData(errors: Record<string, string> = {}): any {
	return {
		data: {
			trip: { id: 1, name: 'Trip' },
			type: 'flight',
			label: 'Flight'
		},
		form: { errors, type: 'flight' }
	};
}

const PREFILL_DATE = '2026-07-12';
const PREFILL_TZ = 'Asia/Tokyo';

function prefilledTrip(selectedDate: string | null) {
	return {
		id: 1,
		name: 'Trip',
		selectedDate,
		defaultDate: PREFILL_DATE,
		defaultTimezone: PREFILL_TZ
	};
}

function pageProps(type: string, label: string, selectedDate: string | null): any {
	return {
		data: {
			trip: prefilledTrip(selectedDate),
			type,
			label,
			selectedDate
		}
	};
}

function inputTag(body: string, name: string): string {
	return body.match(new RegExp(`<input\\b[^>]*\\bname="${name}"[^>]*>`))?.[0] ?? '';
}

function selectTag(body: string, name: string): string {
	return body.match(new RegExp(`<select\\b[^>]*\\bname="${name}"[\\s\\S]*?</select>`))?.[0] ?? '';
}

function expectSelectedZone(body: string, name: string, zone: string) {
	const select = selectTag(body, name);
	expect(select, `select ${name}`).not.toBe('');
	expect(select).toMatch(
		new RegExp(`<option[^>]*(?:value="${zone}"[^>]*selected|selected[^>]*value="${zone}")`)
	);
}

function expectStartPrefill(body: string, hasEndDate: boolean) {
	expect(inputTag(body, 'startDate')).toContain(`value="${PREFILL_DATE}"`);
	if (hasEndDate) {
		const end = inputTag(body, 'endDate');
		expect(end).not.toBe('');
		expect(end).not.toMatch(/value="\d{4}-\d{2}-\d{2}"/);
		expect(end).toContain(`min="${PREFILL_DATE}"`);
	}
}

test('new flight segment page highlights invalid fields', () => {
	const { body } = render(NewFlightSegmentPage, {
		props: makeData({
			title: 'title is required',
			cityName: 'cityName is required'
		})
	});
	expect(body).toContain('input-error');
	expect(body).toContain('title is required');
	expect(body).toContain('cityName is required');
	expect(body).toContain('Country');
	expect(body).toContain('City');
});

test('picker page keeps a valid date on every type link and drops it when absent', () => {
	const withDate = render(NewSegmentPickerPage, {
		props: { data: { trip: { id: 4, name: 'Kyoto' }, selectedDate: PREFILL_DATE } } as any
	}).body;
	for (const option of ADD_SEGMENT_WIZARD_TYPES) {
		expect(withDate).toContain(`/trips/4/segments/new/${option.type}?date=${PREFILL_DATE}`);
	}

	const withoutDate = render(NewSegmentPickerPage, {
		props: { data: { trip: { id: 4, name: 'Kyoto' }, selectedDate: null } } as any
	}).body;
	for (const option of ADD_SEGMENT_WIZARD_TYPES) {
		expect(withoutDate).toContain(`href="/trips/4/segments/new/${option.type}"`);
	}
	expect(withoutDate).not.toContain('?date=');
});

test('the single back link omits the date query and points at the trip page', () => {
	const withDate = render(NewFlightSegmentPage, { props: pageProps('flight', 'Flight', PREFILL_DATE) }).body;
	expect(withDate.match(/href="\/trips\/1\/segments\/new/g)).toBeNull();

	const withoutDate = render(NewFlightSegmentPage, { props: pageProps('flight', 'Flight', null) }).body;
	expect(withoutDate.match(/href="\/trips\/1\/segments\/new/g)).toBeNull();
	expect(withoutDate).not.toContain('?date=');
});

test('closed flight form prefills the departure date and submits the default timezones', () => {
	const { body } = render(NewFlightSegmentPage, { props: pageProps('flight', 'Flight', PREFILL_DATE) });
	expect(inputTag(body, 'startDate')).toContain(`value="${PREFILL_DATE}"`);
	expect(body).toMatch(/<input type="hidden" name="startTz" value="Asia\/Tokyo"/);
	expect(body).toMatch(/<input type="hidden" name="endTz" value="Asia\/Tokyo"/);
	expect(body).not.toMatch(/<select[^>]*name="startTz"/);
	expect(body).not.toMatch(/<select[^>]*name="endTz"/);
	expect(inputTag(body, 'endDate')).toBe('');
});

test('hotel, note, parking, rental car, and todo forms prefill start date and timezone', () => {
	const cases = [
		{ page: NewHotelSegmentPage, type: 'hotel', label: 'Hotel', endDate: true, zones: ['startTz', 'endTz'] },
		{ page: NewNoteSegmentPage, type: 'note', label: 'Note', endDate: false, zones: ['startTz'] },
		{ page: NewParkingSegmentPage, type: 'parking', label: 'Parking', endDate: true, zones: ['startTz'] },
		{ page: NewRentalCarSegmentPage, type: 'rental_car', label: 'Rental car', endDate: true, zones: ['startTz', 'endTz'] },
		{ page: NewTodoSegmentPage, type: 'todo', label: 'Todo item', endDate: false, zones: ['startTz'] }
	] as const;
	for (const entry of cases) {
		const body = render(entry.page, { props: pageProps(entry.type, entry.label, PREFILL_DATE) }).body;
		expectStartPrefill(body, entry.endDate);
		for (const zone of entry.zones) expectSelectedZone(body, zone, PREFILL_TZ);
		expect(selectTag(body, 'startTz')).not.toMatch(/<option[^>]*value="UTC"[^>]*selected/);
	}
});

test('day header add link carries the day date and skips unscheduled', () => {
	const { body } = render(TripDetailPage, {
		props: {
			data: {
				trip: {
					id: 9,
					name: 'Kyoto',
					startDate: '2026-07-12',
					endDate: '2026-07-13',
					status: 'planning',
					destinationCityName: null,
					destinationCountryCode: null,
					posterAttachmentId: null,
					baseCurrency: 'USD',
					defaultVisibility: 'private',
					favorite: false,
					archived: false,
					notes: null
				},
				editor: true,
				owner: true,
				viewerTimezone: 'UTC',
				segments: [
					{
						id: 1,
						type: 'note',
						title: 'Temple',
						startAt: '2026-07-12T03:00:00.000Z',
						startTz: 'UTC',
						endAt: null
					},
					{
						id: 2,
						type: 'note',
						title: 'Someday',
						startAt: null,
						startTz: 'UTC',
						endAt: null
					}
				],
				cards: [],
				companions: [],
				reminders: [],
				gallery: [],
				dayNotes: [],
				expenses: [],
				budgets: [],
				watches: [],
				checklist: { items: [] },
				homeTasks: [],
				medications: [],
				entryRequirements: [],
				importantItems: [],
				mailHolds: [],
				journalEntries: [],
				comments: [],
				documentLinks: [],
				tripDocuments: [],
				policies: [],
				availablePolicies: [],
				polls: [],
				emergencyContacts: []
			}
		} as any
	});
	expect(body).toContain('href="/trips/9/segments/new?date=2026-07-12"');
	const dayPlusHrefs = [...body.matchAll(/<a\b[^>]*class="trip-modern-day-plus"[^>]*>/g)]
		.map((tag) => /href="([^"]*)"/.exec(tag[0])?.[1])
		.filter((href): href is string => Boolean(href));
	expect(dayPlusHrefs).toContain('/trips/9/segments/new?date=2026-07-12');
	expect(dayPlusHrefs).toContain('/trips/9/segments/new');
	expect(dayPlusHrefs.some((href) => href.includes('unscheduled'))).toBe(false);
	expect(body).toContain('class="btn btn-primary flex items-center gap-2"');
	expect(body).toContain('href="/trips/9/segments/new"');
});
