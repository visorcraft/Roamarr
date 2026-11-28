import { test, expect, beforeEach, vi } from 'vitest';
import {
	checkRateLimit,
	resetRateLimit,
	pruneExpiredRateLimit,
	rateLimitSize,
	DEFAULT_MAX_ATTEMPTS,
	DEFAULT_WINDOW_MS,
	MAX_RATE_LIMIT_ENTRIES
} from './rateLimit';

beforeEach(() => resetRateLimit());

test('allows requests up to the limit', () => {
	const ip = '1.2.3.4';
	for (let i = 0; i < DEFAULT_MAX_ATTEMPTS; i++) {
		expect(checkRateLimit(ip, 'login')).toEqual({ allowed: true });
	}
});

test('blocks requests over the limit and reports retryAfter', () => {
	const ip = '1.2.3.4';
	for (let i = 0; i < DEFAULT_MAX_ATTEMPTS; i++) checkRateLimit(ip, 'login');
	const result = checkRateLimit(ip, 'login');
	expect(result.allowed).toBe(false);
	expect(result.retryAfter).toBeGreaterThan(0);
	expect(result.retryAfter).toBeLessThanOrEqual(Math.ceil(DEFAULT_WINDOW_MS / 1000));
});

test('resets the counter after the window expires', async () => {
	const ip = '1.2.3.4';
	for (let i = 0; i < DEFAULT_MAX_ATTEMPTS; i++) checkRateLimit(ip, 'login', { windowMs: 5 });
	expect(checkRateLimit(ip, 'login', { windowMs: 5 }).allowed).toBe(false);
	await new Promise((resolve) => setTimeout(resolve, 10));
	expect(checkRateLimit(ip, 'login', { windowMs: 5 }).allowed).toBe(true);
});

test('keys are scoped by ip and route', () => {
	for (let i = 0; i < DEFAULT_MAX_ATTEMPTS; i++) checkRateLimit('1.2.3.4', 'login');
	expect(checkRateLimit('1.2.3.5', 'login').allowed).toBe(true);
	expect(checkRateLimit('1.2.3.4', 'register').allowed).toBe(true);
});

test('resetRateLimit clears all entries', () => {
	for (let i = 0; i < DEFAULT_MAX_ATTEMPTS; i++) {
		checkRateLimit('1.2.3.4', 'login');
		checkRateLimit('1.2.3.4', 'register');
	}
	resetRateLimit();
	expect(checkRateLimit('1.2.3.4', 'login').allowed).toBe(true);
	expect(checkRateLimit('1.2.3.4', 'register').allowed).toBe(true);
});

test('resetRateLimit can clear a single route entry', () => {
	for (let i = 0; i < DEFAULT_MAX_ATTEMPTS; i++) checkRateLimit('1.2.3.4', 'login');
	checkRateLimit('1.2.3.4', 'register');
	resetRateLimit('1.2.3.4', 'login');
	expect(checkRateLimit('1.2.3.4', 'login').allowed).toBe(true);
});

test('resetRateLimit by ip only removes that ip across routes (IPv6)', () => {
	for (let i = 0; i < DEFAULT_MAX_ATTEMPTS; i++) checkRateLimit('2001:db8::1', 'backup:download');
	for (let i = 0; i < DEFAULT_MAX_ATTEMPTS; i++) checkRateLimit('2001:db8::1', 'login');
	checkRateLimit('2001:db8::2', 'backup:download');
	expect(checkRateLimit('2001:db8::1', 'backup:download').allowed).toBe(false);

	resetRateLimit('2001:db8::1');

	// Both of that ip's buckets are cleared, and the other ip is untouched.
	expect(checkRateLimit('2001:db8::1', 'backup:download').allowed).toBe(true);
	expect(checkRateLimit('2001:db8::1', 'login').allowed).toBe(true);
	expect(checkRateLimit('2001:db8::2', 'backup:download').allowed).toBe(true);
});

test('resetRateLimit by route only removes that route across ips (colon in route)', () => {
	for (let i = 0; i < DEFAULT_MAX_ATTEMPTS; i++) checkRateLimit('1.2.3.4', 'backup:download');
	for (let i = 0; i < DEFAULT_MAX_ATTEMPTS; i++) checkRateLimit('5.6.7.8', 'backup:download');
	for (let i = 0; i < DEFAULT_MAX_ATTEMPTS; i++) checkRateLimit('1.2.3.4', 'login');
	expect(checkRateLimit('1.2.3.4', 'backup:download').allowed).toBe(false);

	resetRateLimit(undefined, 'backup:download');

	// Both ips' buckets for the route are cleared; the other route is untouched.
	expect(checkRateLimit('1.2.3.4', 'backup:download').allowed).toBe(true);
	expect(checkRateLimit('5.6.7.8', 'backup:download').allowed).toBe(true);
	expect(checkRateLimit('1.2.3.4', 'login').allowed).toBe(false);
});

test('resetRateLimit by ip and route removes only the exact bucket (IPv6 + colon route)', () => {
	for (let i = 0; i < DEFAULT_MAX_ATTEMPTS; i++) checkRateLimit('2001:db8::1', 'backup:download');
	for (let i = 0; i < DEFAULT_MAX_ATTEMPTS; i++) checkRateLimit('2001:db8::1', 'login');
	expect(checkRateLimit('2001:db8::1', 'backup:download').allowed).toBe(false);

	resetRateLimit('2001:db8::1', 'backup:download');

	expect(checkRateLimit('2001:db8::1', 'backup:download').allowed).toBe(true);
	expect(checkRateLimit('2001:db8::1', 'login').allowed).toBe(false);
});

test('checkRateLimit and resetRateLimit never call JSON.parse', () => {
	const spy = vi.spyOn(JSON, 'parse');
	try {
		checkRateLimit('1.2.3.4', 'login');
		checkRateLimit('2001:db8::1', 'backup:download');
		resetRateLimit('1.2.3.4');
		resetRateLimit(undefined, 'backup:download');
		resetRateLimit('2001:db8::1', 'backup:download');
		expect(spy).not.toHaveBeenCalled();
	} finally {
		spy.mockRestore();
	}
});

test('pruneExpiredRateLimit removes only expired buckets and reports the count', async () => {
	checkRateLimit('1.1.1.1', 'a', { windowMs: 5 });
	checkRateLimit('1.1.1.2', 'a', { windowMs: 5 });
	checkRateLimit('1.1.1.3', 'a', { windowMs: 60_000 }); // still fresh
	expect(rateLimitSize()).toBe(3);

	await new Promise((resolve) => setTimeout(resolve, 10));

	expect(pruneExpiredRateLimit()).toBe(2);
	expect(rateLimitSize()).toBe(1);
	// The surviving fresh bucket is untouched and still enforcing.
	expect(checkRateLimit('1.1.1.3', 'a', { windowMs: 60_000 }).allowed).toBe(true);
});

test('caps the store at MAX_RATE_LIMIT_ENTRIES by evicting when full', () => {
	// Fill to the cap with unexpired buckets.
	for (let i = 0; i < MAX_RATE_LIMIT_ENTRIES; i++) {
		checkRateLimit(`10.0.${(i >> 8) & 0xff}.${i & 0xff}`, `r${i}`, { windowMs: 60_000 });
	}
	expect(rateLimitSize()).toBe(MAX_RATE_LIMIT_ENTRIES);

	// One more distinct bucket must still be admitted without growing past the cap.
	expect(checkRateLimit('203.0.113.7', 'brand-new', { windowMs: 60_000 }).allowed).toBe(true);
	expect(rateLimitSize()).toBeLessThanOrEqual(MAX_RATE_LIMIT_ENTRIES);
});

test('evicts the nearest-expiring bucket when full even after earlier resets/updates', () => {
	// Exhaust `soon` first so it is blocked before eviction.
	for (let i = 0; i < DEFAULT_MAX_ATTEMPTS; i++) checkRateLimit('192.0.2.1', 'soon', { windowMs: 5_000 });
	expect(checkRateLimit('192.0.2.1', 'soon', { windowMs: 5_000 }).allowed).toBe(false);

	// Exhaust a later-expiring bucket too (longest window so it is never the eviction candidate).
	const lateIp = '192.0.2.2';
	for (let i = 0; i < DEFAULT_MAX_ATTEMPTS; i++) checkRateLimit(lateIp, 'late', { windowMs: 120_000 });
	expect(checkRateLimit(lateIp, 'late', { windowMs: 120_000 }).allowed).toBe(false);

	// Fill to the cap with remaining buckets (60_000 windows).
	for (let i = 0; i < MAX_RATE_LIMIT_ENTRIES - 2; i++) {
		checkRateLimit(`10.1.${(i >> 8) & 0xff}.${i & 0xff}`, `r${i}`, { windowMs: 60_000 });
	}
	expect(rateLimitSize()).toBe(MAX_RATE_LIMIT_ENTRIES);

	// One more distinct bucket forces eviction of the nearest-expiring entry (`soon`).
	expect(checkRateLimit('203.0.113.9', 'brand-new', { windowMs: 60_000 }).allowed).toBe(true);
	expect(rateLimitSize()).toBe(MAX_RATE_LIMIT_ENTRIES);

	// `soon` was evicted: its old counter is gone, so a full fresh allowance succeeds.
	for (let i = 0; i < DEFAULT_MAX_ATTEMPTS; i++) {
		expect(checkRateLimit('192.0.2.1', 'soon', { windowMs: 5_000 }).allowed).toBe(true);
	}

	// The later-expiring bucket retained its counter and remains blocked.
	expect(checkRateLimit(lateIp, 'late', { windowMs: 120_000 }).allowed).toBe(false);
});

test('handles rapid overflow insertions at MAX_RATE_LIMIT_ENTRIES without O(n) stalls', () => {
	for (let i = 0; i < MAX_RATE_LIMIT_ENTRIES; i++) {
		checkRateLimit(`10.2.${(i >> 8) & 0xff}.${i & 0xff}`, `r${i}`, { windowMs: 60_000 });
	}
	expect(rateLimitSize()).toBe(MAX_RATE_LIMIT_ENTRIES);

	const start = Date.now();
	for (let i = 0; i < 500; i++) {
		checkRateLimit(`198.51.${(i >> 8) & 0xff}.${i & 0xff}`, `overflow-${i}`, { windowMs: 60_000 });
	}
	const elapsed = Date.now() - start;

	expect(rateLimitSize()).toBe(MAX_RATE_LIMIT_ENTRIES);
	expect(elapsed).toBeLessThan(1000);
});
