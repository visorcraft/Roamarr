import { describe, it, expect } from 'vitest';
import {
	formatArrivalLocal,
	formatDate,
	formatDateTime,
	formatTime,
	formatZoneLabel
} from './dateFormat';

describe('formatDate', () => {
	it('formats a date-only ISO with the default format', () => {
		expect(formatDate('2024-07-08')).toBe('2024-07-08');
	});

	it('formats a full ISO timestamp safely', () => {
		expect(formatDate('2024-07-08T00:00:00Z')).toBe('2024-07-08');
	});

	it('respects explicit format override', () => {
		expect(formatDate('2024-07-08', { format: 'MMM d, yyyy' })).toBe('Jul 8, 2024');
	});

	it('falls back to Intl dateStyle when requested', () => {
		const result = formatDate('2024-07-08', { dateStyle: 'long' });
		expect(result).toMatch(/July 8, 2024/);
	});

	it('returns empty string for null/undefined input', () => {
		expect(formatDate(null)).toBe('');
		expect(formatDate(undefined)).toBe('');
	});
});

describe('formatDateTime', () => {
	it('formats with the default datetime format', () => {
		expect(formatDateTime('2024-07-08T12:34:00Z')).toBe('2024-07-08 12:34 PM');
	});

	it('respects explicit timeZone', () => {
		expect(formatDateTime('2024-07-08T12:34:00Z', { timeZone: 'America/New_York' })).toBe(
			'2024-07-08 8:34 AM'
		);
	});

	it('does not shift a wall time that has no offset', () => {
		expect(formatDateTime('2026-07-29T14:52', { timeZone: 'Europe/Berlin', format: 'yyyy-MM-dd HH:mm' })).toBe(
			'2026-07-29 14:52'
		);
		expect(formatDateTime('2030-01-01', { timeZone: 'America/Chicago', format: 'yyyy-MM-dd HH:mm' })).toBe(
			'2030-01-01 00:00'
		);
	});

	it('respects offset in input before converting', () => {
		expect(formatDateTime('2024-07-08T12:34:00-05:00', { timeZone: 'UTC' })).toBe(
			'2024-07-08 5:34 PM'
		);
	});

	it('respects explicit format override', () => {
		expect(formatDateTime('2024-07-08T12:34:00Z', { format: 'd MMM yyyy HH:mm' })).toBe(
			'8 Jul 2024 12:34'
		);
	});

	it('falls back to Intl styles when requested', () => {
		const result = formatDateTime('2024-07-08T12:34:00Z', {
			dateStyle: 'short',
			timeStyle: 'medium',
			timeZone: 'UTC'
		});
		expect(result).toMatch(/7\/8\/24.*12:34:00/);
	});

	it('returns empty string for null/undefined input', () => {
		expect(formatDateTime(null)).toBe('');
		expect(formatDateTime(undefined)).toBe('');
	});
});

describe('formatTime', () => {
	it('formats a time with default h:mm a', () => {
		expect(formatTime('2024-07-08T12:34:00Z', 'UTC')).toBe('12:34 PM');
	});

	it('respects explicit format', () => {
		expect(formatTime('2024-07-08T12:34:00Z', 'UTC', 'HH:mm')).toBe('12:34');
	});

	it('converts UTC instants into the given local zone', () => {
		// 00:30 UTC = 09:30 in Seoul (UTC+9)
		expect(formatTime('2026-09-07T00:30:00.000Z', 'Asia/Seoul')).toBe('9:30 AM');
	});
});

describe('formatZoneLabel', () => {
	it('returns a short zone label for the instant in zone', () => {
		const label = formatZoneLabel('2026-09-07T00:30:00.000Z', 'Asia/Seoul');
		expect(label).toMatch(/GMT\+9|KST|UTC\+9/i);
	});

	it('returns empty string for missing input', () => {
		expect(formatZoneLabel(null, 'UTC')).toBe('');
	});
});

describe('formatArrivalLocal', () => {
	it('formats arrival in destination local time with zone', () => {
		// 13:10 UTC = 8:10 AM CDT (America/Chicago, UTC-5 in September)
		const line = formatArrivalLocal('2026-09-07T13:10:00.000Z', 'America/Chicago');
		expect(line).toMatch(/^Arrive 9\/7\/2026 8:10 AM /);
		expect(line).toMatch(/CDT|GMT-5|UTC-5/i);
	});

	it('returns empty string for missing input', () => {
		expect(formatArrivalLocal(null, 'UTC')).toBe('');
	});
});
