import { test, expect, vi, afterEach } from 'vitest';
import { requireSecret, registerShutdownHooks, gracefulShutdown, resetBootStateForTests } from './boot';
import * as scheduler from './scheduler';
import * as db from './db';

const validSecret = 'dGVzdC1zZWNyZXQtMzJieXRlcy0wMTIzNDU2Nzg5YWI=';
const initialSigtermListeners = process.listenerCount('SIGTERM');
const initialSigintListeners = process.listenerCount('SIGINT');

afterEach(() => {
	resetBootStateForTests();
	expect(process.listenerCount('SIGTERM')).toBe(initialSigtermListeners);
	expect(process.listenerCount('SIGINT')).toBe(initialSigintListeners);
	vi.restoreAllMocks();
});

test('requireSecret throws when unset', () => {
	expect(() => requireSecret(undefined)).toThrow(/ROAMARR_SECRET/);
});

test('requireSecret throws for an invalid secret format', () => {
	expect(() => requireSecret('present')).toThrow(/32-byte/);
});

test('requireSecret accepts a base64 32-byte secret', () => {
	expect(() => requireSecret(validSecret)).not.toThrow();
});

test('registerShutdownHooks attaches one SIGTERM and one SIGINT listener', () => {
	const exit = vi.fn();
	registerShutdownHooks({ exit });
	registerShutdownHooks({ exit });
	expect(process.listenerCount('SIGTERM')).toBe(initialSigtermListeners + 1);
	expect(process.listenerCount('SIGINT')).toBe(initialSigintListeners + 1);
});

test('gracefulShutdown drains the scheduler, flushes, closes, then exits', async () => {
	const order: string[] = [];
	vi.spyOn(scheduler, 'stopScheduler').mockImplementation(async () => {
		order.push('stop');
		return { drained: true };
	});
	const flush = vi.fn(() => {
		order.push('flush');
	});
	vi.spyOn(db, 'getExistingDb').mockReturnValue({ flush } as never);
	vi.spyOn(db, 'closeDb').mockImplementation(() => {
		order.push('close');
	});
	const exit = vi.fn((code: number) => {
		order.push(`exit:${code}`);
	});

	await gracefulShutdown('SIGTERM', { exit });

	expect(order).toEqual(['stop', 'flush', 'close', 'exit:0']);
	expect(exit).toHaveBeenCalledWith(0);
});

test('gracefulShutdown runs the shutdown sequence only once', async () => {
	let release!: (value: { drained: boolean }) => void;
	const stop = vi.spyOn(scheduler, 'stopScheduler').mockImplementation(
		() =>
			new Promise((resolve) => {
				release = resolve;
			})
	);
	const flush = vi.fn();
	vi.spyOn(db, 'getExistingDb').mockReturnValue({ flush } as never);
	const close = vi.spyOn(db, 'closeDb').mockImplementation(() => {});
	const exit = vi.fn();

	const first = gracefulShutdown('SIGTERM', { exit });
	const second = gracefulShutdown('SIGINT', { exit });
	expect(second).toBe(first);
	release({ drained: true });
	await first;
	await second;

	expect(stop).toHaveBeenCalledTimes(1);
	expect(flush).toHaveBeenCalledTimes(1);
	expect(close).toHaveBeenCalledTimes(1);
	expect(exit).toHaveBeenCalledTimes(1);
	expect(exit).toHaveBeenCalledWith(0);
});

test('gracefulShutdown still closes the database when flush throws', async () => {
	const order: string[] = [];
	vi.spyOn(scheduler, 'stopScheduler').mockImplementation(async () => {
		order.push('stop');
		return { drained: true };
	});
	vi.spyOn(db, 'getExistingDb').mockReturnValue({
		flush() {
			order.push('flush');
			throw new Error('flush boom');
		}
	} as never);
	vi.spyOn(db, 'closeDb').mockImplementation(() => {
		order.push('close');
	});
	const exit = vi.fn((code: number) => {
		order.push(`exit:${code}`);
	});
	const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

	await gracefulShutdown(undefined, { exit });

	expect(order).toEqual(['stop', 'flush', 'close', 'exit:0']);
	expect(exit).toHaveBeenCalledWith(0);
	errorSpy.mockRestore();
});
