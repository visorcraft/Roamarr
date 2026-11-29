import { describe, test, expect } from 'vitest';
import { paginateList, encodeCursor, decodeCursor, toExchangeRate } from './mcpHelpers';

const CURSOR_ERROR = 'Invalid or expired pagination cursor; restart pagination without a cursor';

function cursorFailure(args: { limit?: unknown; cursor?: unknown }): { status?: number; message: string } {
	try {
		paginateList([1, 2, 3, 4], args, (n) => n);
	} catch (e) {
		const err = e as { status?: number; body?: { message?: string }; message?: string };
		return { status: err.status, message: err.body?.message ?? err.message ?? '' };
	}
	throw new Error('expected pagination to reject the cursor');
}

describe('paginateList', () => {
	test('walks every row exactly once, in order, across sizes and page sizes 1-8', () => {
		for (let size = 1; size <= 8; size++) {
			for (let limit = 1; limit <= 8; limit++) {
				const rows = Array.from({ length: size }, (_, i) => i + 1);
				const seen: number[] = [];
				let cursor: string | null = null;
				let pages = 0;
				for (;;) {
					const { items, nextCursor }: { items: number[]; nextCursor: string | null } = paginateList(
						rows,
						{ limit, ...(cursor != null ? { cursor } : {}) },
						(n) => n
					);
					expect(items.length).toBeGreaterThan(0);
					expect(items.length).toBeLessThanOrEqual(limit);
					seen.push(...items);
					pages += 1;
					expect(pages).toBeLessThanOrEqual(size);
					if (nextCursor == null) break;
					cursor = nextCursor;
				}
				expect(seen).toEqual(rows);
			}
		}
	});

	test('exact multiple of the page size gives two pages and then a null cursor', () => {
		const rows = [1, 2, 3, 4];
		const first = paginateList(rows, { limit: 2 }, (n) => n);
		expect(first.items).toEqual([1, 2]);
		expect(first.nextCursor).not.toBeNull();
		const second = paginateList(rows, { limit: 2, cursor: first.nextCursor as string }, (n) => n);
		expect(second.items).toEqual([3, 4]);
		expect(second.nextCursor).toBeNull();
	});

	test('cursor encodes the key of the last row on the page', () => {
		const rows = [10, 11, 12];
		const first = paginateList(rows, { limit: 2 }, (n) => n);
		expect(first.items).toEqual([10, 11]);
		expect(first.nextCursor).not.toBeNull();
		expect(decodeCursor(first.nextCursor)).toBe('11');
	});

	test('unknown cursor is rejected instead of restarting', () => {
		const unknown = cursorFailure({ limit: 2, cursor: encodeCursor('does-not-exist') });
		expect(unknown.status).toBe(400);
		expect(unknown.message).toBe(CURSOR_ERROR);

		const malformed = cursorFailure({ limit: 2, cursor: 'not-a-cursor' });
		expect(malformed.status).toBe(400);
		expect(malformed.message).toBe(CURSOR_ERROR);

		const nonString = cursorFailure({ limit: 2, cursor: 4 });
		expect(nonString.status).toBe(400);
		expect(nonString.message).toBe(CURSOR_ERROR);
	});

	test('an empty cursor still starts at the first row', () => {
		const { items, nextCursor } = paginateList([1, 2, 3], { limit: 2, cursor: '' }, (n) => n);
		expect(items).toEqual([1, 2]);
		expect(nextCursor).not.toBeNull();
	});

	test('empty list yields an empty page and a null cursor', () => {
		const { items, nextCursor } = paginateList([], { limit: 2 }, (n: number) => n);
		expect(items).toEqual([]);
		expect(nextCursor).toBeNull();
	});
});

describe('toExchangeRate', () => {
	test('accepts scaled integers from 1 through 1000000000', () => {
		expect(toExchangeRate(1)).toBe(1);
		expect(toExchangeRate(10000)).toBe(10000);
		expect(toExchangeRate(1_000_000_000)).toBe(1_000_000_000);
	});

	test('rejects values that are not a scaled exchange rate', () => {
		for (const value of [0, -1, 1.5, 1_000_000_001, '10000', true, false]) {
			try {
				toExchangeRate(value);
				expect.unreachable(`accepted ${String(value)}`);
			} catch (e) {
				const err = e as { status?: number; body?: { message?: string }; message?: string };
				const message = err.body?.message ?? err.message ?? '';
				expect(err.status).toBe(400);
				expect(message).toContain('exchangeRate');
				expect(message).toContain('1000000000');
				expect(message.toLowerCase()).not.toContain('cents');
			}
		}
	});
});
