import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { DateFormatContext } from './dateFormatContext.svelte';

let ctx: DateFormatContext | undefined;
vi.mock('svelte', () => ({
	getContext: () => ctx,
	setContext: () => undefined
}));

const { useDateFormat } = await import('./dateFormatContext.svelte');

// A UTC instant as stored by nowIso(): 12:52 UTC is 14:52 in Berlin (CEST).
const ISO = '2026-07-29T12:52:00.000Z';

describe('useDateFormat().formatDateTime time zone', () => {
	beforeEach(() => {
		ctx = { dateFormat: 'yyyy-MM-dd', datetimeFormat: 'yyyy-MM-dd HH:mm', timeFormat: '24h' };
	});

	it('shows timestamps in the context zone when the caller passes none', () => {
		ctx = { ...ctx!, timeZone: 'Europe/Berlin' };
		expect(useDateFormat().formatDateTime(ISO)).toBe('2026-07-29 14:52');
	});

	it('lets an explicit zone win over the context zone', () => {
		ctx = { ...ctx!, timeZone: 'Europe/Berlin' };
		expect(useDateFormat().formatDateTime(ISO, { timeZone: 'America/New_York' })).toBe('2026-07-29 08:52');
	});

	it('falls back to UTC without a context zone', () => {
		expect(useDateFormat().formatDateTime(ISO)).toBe('2026-07-29 12:52');
	});

	it('keeps an offset-less wall time in the context zone', () => {
		ctx = { ...ctx!, timeZone: 'Europe/Berlin' };
		expect(useDateFormat().formatDateTime('2026-07-29T14:52')).toBe('2026-07-29 14:52');
	});
});
