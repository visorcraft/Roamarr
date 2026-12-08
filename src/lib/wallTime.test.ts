import { describe, expect, test } from 'vitest';
import { hasExplicitOffset, normalizeWallTime, parseForDisplay } from './wallTime';

describe('normalizeWallTime', () => {
	test('keeps instants that already have an offset', () => {
		expect(hasExplicitOffset('2030-01-01T00:00:00Z')).toBe(true);
		expect(hasExplicitOffset('2030-01-01T00:00:00+02:00')).toBe(true);
		expect(hasExplicitOffset('2030-01-15T15:30')).toBe(false);
		expect(normalizeWallTime('2030-01-01T00:00:00Z', 'America/Chicago')).toBe('2030-01-01T00:00:00Z');
		expect(normalizeWallTime('2030-01-01T00:00:00+02:00', 'America/Chicago')).toBe('2030-01-01T00:00:00+02:00');
		expect(normalizeWallTime('  ', 'America/Chicago')).toBe('');
	});

	test('stores datetime-local wall time as a UTC instant in the user zone', () => {
		// 15:30 in January is CST (UTC-6).
		expect(normalizeWallTime('2030-01-15T15:30', 'America/Chicago')).toBe('2030-01-15T21:30:00.000Z');
		expect(normalizeWallTime('2030-01-15T15:30', 'UTC')).toBe('2030-01-15T15:30:00.000Z');
		expect(normalizeWallTime('not-a-time', 'America/Chicago')).toBe('not-a-time');
	});
});

describe('parseForDisplay', () => {
	test('shows an offset-less value as that clock time in the display zone', () => {
		const wall = parseForDisplay('2026-07-29T14:52', 'Europe/Berlin');
		expect(wall.toFormat('yyyy-MM-dd HH:mm')).toBe('2026-07-29 14:52');
		const instant = parseForDisplay('2026-07-29T12:52:00.000Z', 'Europe/Berlin');
		expect(instant.toFormat('yyyy-MM-dd HH:mm')).toBe('2026-07-29 14:52');
	});
});
