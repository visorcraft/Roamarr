import { test, expect, vi, afterEach } from 'vitest';
import { asc, eq as kitEq, and as kitAnd } from '@visorcraft/mongreldb-kit';
import { DateTime } from 'luxon';

const ctx = vi.hoisted(() => ({ kit: null as never }));
vi.mock('./db', async () => {
	const { freshDb } = await import('../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

const fetchMock = vi.hoisted(() => vi.fn());
vi.stubGlobal('fetch', fetchMock);

vi.mock('./reminders', () => ({ runDueReminders: vi.fn(async () => {}) }));
vi.mock('./fareproviders', () => ({ runFareChecks: vi.fn(async () => {}) }));
vi.mock('./auth', () => ({ purgeExpiredSessions: vi.fn() }));
vi.mock('./repositories/remindersRepo', async (importOriginal) => {
	const actual = await importOriginal<typeof import('./repositories/remindersRepo')>();
	return {
		...actual,
		startSchedulerRun: vi.fn(actual.startSchedulerRun),
		finishSchedulerRun: vi.fn(actual.finishSchedulerRun)
	};
});

import { runDueReminders } from './reminders';
import { runFareChecks } from './fareproviders';
import { purgeExpiredSessions } from './auth';
import { startSchedulerRun, finishSchedulerRun } from './repositories/remindersRepo';
import { startScheduler, runTick, resetSchedulerStateForTests, stopScheduler, isSchedulerRunning } from './scheduler';
import * as autoBackup from './autoBackup';
import { schedulerRuns, weatherCache, passwordResetTokens } from './db/mongrelSchema';
import { makeUser, makeTrip } from '../../../tests/helpers';
import { locationKey } from './weather';
import { beforeEach } from 'vitest';

function getKit() {
	return (ctx as { kit: import('@visorcraft/mongreldb-kit').KitDatabase }).kit;
}

beforeEach(() => {
	resetSchedulerStateForTests();
	getKit().deleteFrom(schedulerRuns).executeSync();
	getKit().deleteFrom(weatherCache).executeSync();
	(runDueReminders as any).mockReset?.();
	fetchMock.mockReset();
});

afterEach(() => {
	resetSchedulerStateForTests();
});

test('starts only once', () => {
	const spy = vi.spyOn(globalThis, 'setInterval');
	startScheduler();
	startScheduler();
	expect(spy).toHaveBeenCalledTimes(1);
	spy.mockRestore();
});

test('runTick records a successful run', async () => {
	const kit = getKit();
	expect(kit.selectFrom(schedulerRuns).executeSync()).toHaveLength(0);

	await runTick(new Date('2026-06-24T12:00:00.000Z'));

	const run = kit.selectFrom(schedulerRuns).executeSync()[0];
	expect(run).not.toBeUndefined();
	expect(run!.success).toBe(true);
	expect(run!.error_message).toBeNull();
	expect(run!.finished_at).not.toBeNull();
});

test('runTick records a failed run', async () => {
	const kit = getKit();
	const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
	(runDueReminders as any).mockImplementationOnce(async () => {
		throw new Error('reminder boom');
	});

	await runTick(new Date('2026-06-24T12:00:00.000Z'));

	const run = kit.selectFrom(schedulerRuns).executeSync()[0];
	expect(run).not.toBeUndefined();
	expect(run!.success).toBe(false);
	expect(run!.error_message).toBe('reminder boom');
	expect(run!.finished_at).not.toBeNull();
	errorSpy.mockRestore();
});

test('runTick bounds a stalled job with a deadline and records a failed run', async () => {
	const kit = getKit();
	const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
	// A job that never settles must not hang the tick.
	(runDueReminders as any).mockImplementationOnce(() => new Promise(() => {}));

	await runTick(new Date('2026-06-24T12:00:00.000Z'), { deadlineMs: 25 });

	const run = kit.selectFrom(schedulerRuns).executeSync()[0];
	expect(run).not.toBeUndefined();
	expect(run!.success).toBe(false);
	expect(run!.error_message).toMatch(/timed out/);
	expect(run!.finished_at).not.toBeNull();
	errorSpy.mockRestore();
});

test('runTick prunes old runs keeping the most recent 100', async () => {
	const kit = getKit();
	// Seed 110 existing finished runs.
	const base = new Date('2026-06-01T00:00:00.000Z').getTime();
	for (let i = 0; i < 110; i++) {
		kit
			.insertInto(schedulerRuns)
			.values({
				started_at: new Date(base + i * 1000).toISOString(),
				finished_at: new Date(base + i * 1000 + 1).toISOString(),
				success: true
			} as never)
			.executeSync();
	}

	await runTick(new Date('2026-06-24T12:00:00.000Z'));

	expect(kit.selectFrom(schedulerRuns).executeSync()).toHaveLength(100);
	const oldest = kit.selectFrom(schedulerRuns).orderBy(asc(schedulerRuns.started_at)).executeSync()[0];
	expect(oldest!.started_at).toBe('2026-06-01T00:00:11.000Z');
});

test('runTick prefetches weather for upcoming trips with coordinates', async () => {
	const kit = getKit();
	// Match refreshWeatherCache (local calendar days). UTC `toISOString()`
	// midnight can fall on the previous local day east of UTC, so a trip
	// dated that way looks finished and is skipped.
	const now = new Date();
	const today = DateTime.fromJSDate(now).toISODate()!;
	const farFuture = DateTime.fromJSDate(now).plus({ days: 20 }).toISODate()!;
	const u = makeUser(kit);

	// Upcoming trip with coordinates -- should be prefetched.
	makeTrip(kit, u.id, {
		name: 'Upcoming Paris',
		destinationCityLat: 48.86,
		destinationCityLng: 2.35,
		startDate: today
	});

	// Upcoming trip without coordinates -- should be skipped.
	makeTrip(kit, u.id, {
		name: 'No coordinates',
		destinationCityLat: null,
		destinationCityLng: null,
		startDate: today
	});

	// Far-future trip -- should be skipped.
	makeTrip(kit, u.id, {
		name: 'Far future',
		destinationCityLat: 40.71,
		destinationCityLng: -74.01,
		startDate: farFuture
	});

	fetchMock.mockResolvedValue({
		ok: true,
		json: async () => ({
			daily: {
				time: [today],
				temperature_2m_max: [22],
				temperature_2m_min: [12],
				precipitation_probability_max: [5],
				wind_speed_10m_max: [10],
				weather_code: [0]
			}
		})
	});

	await runTick(now);

	const parisKey = locationKey(48.86, 2.35);
	const nyKey = locationKey(40.71, -74.01);

	const parisCached = kit
		.selectFrom(weatherCache)
		.where(
			kitAnd(
				kitEq(weatherCache.location_key, parisKey),
				kitEq(weatherCache.for_date, today)
			)
		)
		.executeSync();
	expect(parisCached).toHaveLength(1);

	const nyCached = kit
		.selectFrom(weatherCache)
		.where(
			kitAnd(
				kitEq(weatherCache.location_key, nyKey),
				kitEq(weatherCache.for_date, farFuture)
			)
		)
		.executeSync();
	expect(nyCached).toHaveLength(0);

	// Only one unique coordinate pair should have been fetched.
	expect(fetchMock).toHaveBeenCalledTimes(1);
});
test('runTick still runs the jobs and resolves when the run row cannot be recorded', async () => {
	const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.mocked(startSchedulerRun).mockImplementationOnce(() => {
		throw new Error('disk full');
	});

	await expect(runTick(new Date('2026-06-24T12:00:00.000Z'))).resolves.toBeUndefined();

	expect(runDueReminders).toHaveBeenCalledTimes(1);
	expect(vi.mocked(finishSchedulerRun)).not.toHaveBeenCalled();
	expect(getKit().selectFrom(schedulerRuns).executeSync()).toHaveLength(0);
	expect(errorSpy).toHaveBeenCalledWith('[scheduler] failed to record run start', expect.any(Error));
	errorSpy.mockRestore();
});

test('runTick resolves and keeps the original error when recording a failure fails', async () => {
	const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
	(runDueReminders as any).mockImplementationOnce(async () => {
		throw new Error('reminder boom');
	});
	vi.mocked(finishSchedulerRun).mockImplementationOnce(() => {
		throw new Error('disk full');
	});

	await expect(runTick(new Date('2026-06-24T12:00:00.000Z'))).resolves.toBeUndefined();

	expect(errorSpy).toHaveBeenCalledWith('[scheduler]', expect.any(Error));
	expect(errorSpy).toHaveBeenCalledWith('[scheduler] failed to record run result', expect.any(Error));
	const runs = getKit().selectFrom(schedulerRuns).executeSync();
	expect(runs).toHaveLength(1);
	expect(runs[0]!.finished_at).toBeNull();
	errorSpy.mockRestore();
});

test('the scheduler interval loop keeps ticking when run bookkeeping fails', async () => {
	const g = globalThis as { __roamarr_scheduler?: boolean };
	const previous = g.__roamarr_scheduler;
	delete g.__roamarr_scheduler;
	const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
	// Stub the timer: nothing is scheduled, but the callback is captured.
	const intervalSpy = vi.spyOn(globalThis, 'setInterval').mockImplementation((() => 0) as never);
	try {
		startScheduler();
		expect(intervalSpy).toHaveBeenCalledTimes(1);
		const tick = intervalSpy.mock.calls[0]![0] as unknown as () => Promise<void>;
		vi.mocked(startSchedulerRun).mockImplementationOnce(() => {
			throw new Error('disk full');
		});

		// First tick: the run row cannot be written, the tick still completes.
		await expect(tick()).resolves.toBeUndefined();
		expect(runDueReminders).toHaveBeenCalledTimes(1);

		// Second tick: the loop is still alive and records normally.
		await expect(tick()).resolves.toBeUndefined();
		expect(runDueReminders).toHaveBeenCalledTimes(2);
		const runs = getKit().selectFrom(schedulerRuns).executeSync();
		expect(runs).toHaveLength(1);
		expect(runs[0]!.success).toBe(true);
	} finally {
		intervalSpy.mockRestore();
		errorSpy.mockRestore();
		if (previous === undefined) delete g.__roamarr_scheduler;
		else g.__roamarr_scheduler = previous;
	}
});

test('a failing reminders job does not starve other jobs or the purges', async () => {
	const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
	const fareChecks = vi.mocked(runFareChecks);
	const purgeSessions = vi.mocked(purgeExpiredSessions);
	fareChecks.mockClear();
	purgeSessions.mockClear();
	(runDueReminders as any).mockImplementationOnce(async () => {
		throw new Error('reminder boom');
	});

	await runTick(new Date('2026-06-24T12:00:00.000Z'));

	expect(fareChecks).toHaveBeenCalledTimes(1);
	expect(purgeSessions).toHaveBeenCalledTimes(1);
	const run = getKit().selectFrom(schedulerRuns).executeSync()[0];
	expect(run).not.toBeUndefined();
	expect(run!.success).toBe(false);
	expect(run!.error_message).toBe('reminder boom');
	errorSpy.mockRestore();
});

test('a hung reminders job times out without starving other jobs or the purges', async () => {
	const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
	const fareChecks = vi.mocked(runFareChecks);
	const purgeSessions = vi.mocked(purgeExpiredSessions);
	fareChecks.mockClear();
	purgeSessions.mockClear();
	(runDueReminders as any).mockImplementationOnce(() => new Promise(() => {}));

	await runTick(new Date('2026-06-24T12:00:00.000Z'), { deadlineMs: 25 });

	expect(fareChecks).toHaveBeenCalledTimes(1);
	expect(purgeSessions).toHaveBeenCalledTimes(1);
	const run = getKit().selectFrom(schedulerRuns).executeSync()[0];
	expect(run).not.toBeUndefined();
	expect(run!.success).toBe(false);
	expect(run!.error_message).toMatch(/timed out/);
	errorSpy.mockRestore();
});

test('hourly compaction compacts tables individually and survives a failing table', async () => {
	resetSchedulerStateForTests();
	const kit = getKit();
	const tableNames = kit.tableNames();
	expect(tableNames.length).toBeGreaterThan(1);
	const compactSpy = vi.spyOn(kit, 'compactTable').mockImplementation((table: string) => {
		if (table === tableNames[1]) throw new Error('compact boom');
		return true;
	});
	const immediateSpy = vi.spyOn(globalThis, 'setImmediate');
	const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
	try {
		await runTick(new Date('2026-06-24T12:00:00.000Z'));

		expect(compactSpy).toHaveBeenCalledTimes(tableNames.length);
		for (const name of tableNames) expect(compactSpy).toHaveBeenCalledWith(name);
		// One setImmediate yield between each pair of tables.
		expect(immediateSpy.mock.calls.length).toBeGreaterThanOrEqual(tableNames.length - 1);
		const run = kit.selectFrom(schedulerRuns).executeSync()[0];
		expect(run).not.toBeUndefined();
		expect(run!.success).toBe(true);
	} finally {
		compactSpy.mockRestore();
		immediateSpy.mockRestore();
		errorSpy.mockRestore();
	}
});

test('overlapping runTick is skipped and a completed tick resolves undefined', async () => {
	let release!: () => void;
	(runDueReminders as any).mockImplementationOnce(
		() =>
			new Promise<void>((resolve) => {
				release = resolve;
			})
	);
	const first = runTick(new Date('2026-06-24T12:00:00.000Z'));
	const second = await runTick(new Date('2026-06-24T12:00:01.000Z'));
	expect(second).toEqual({ skipped: true });
	expect(runDueReminders).toHaveBeenCalledTimes(1);
	expect(getKit().selectFrom(schedulerRuns).executeSync()).toHaveLength(1);
	release();
	await expect(first).resolves.toBeUndefined();
	await expect(runTick(new Date('2026-06-24T12:00:02.000Z'))).resolves.toBeUndefined();
	expect(runDueReminders).toHaveBeenCalledTimes(2);
	expect(getKit().selectFrom(schedulerRuns).executeSync()).toHaveLength(2);
});

test('checkpoint runs once per 24 hours', async () => {
	const kit = getKit();
	const spy = vi.spyOn(kit, 'checkpoint').mockImplementation(() => {});
	try {
		const t0 = new Date('2026-06-24T12:00:00.000Z');
		await runTick(t0);
		expect(spy).toHaveBeenCalledTimes(1);
		await runTick(new Date(t0.getTime() + 23 * 60 * 60_000));
		expect(spy).toHaveBeenCalledTimes(1);
		await runTick(new Date(t0.getTime() + 24 * 60 * 60_000));
		expect(spy).toHaveBeenCalledTimes(2);
	} finally {
		spy.mockRestore();
	}
});

test('a checkpoint failure is logged and does not fail the tick', async () => {
	const spy = vi.spyOn(getKit(), 'checkpoint').mockImplementation(() => {
		throw new Error('checkpoint boom');
	});
	const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
	try {
		await expect(runTick(new Date('2026-06-24T12:00:00.000Z'))).resolves.toBeUndefined();
		const run = getKit().selectFrom(schedulerRuns).executeSync()[0];
		expect(run).not.toBeUndefined();
		expect(run!.success).toBe(true);
		expect(errorSpy).toHaveBeenCalledWith('[scheduler] checkpoint failed', expect.any(Error));
	} finally {
		spy.mockRestore();
		errorSpy.mockRestore();
	}
});

test('runTick deletes expired password reset tokens and records the purge count', async () => {
	const kit = getKit();
	const user = makeUser(kit);
	const now = Date.now();
	kit.insertInto(passwordResetTokens)
		.values({
			token_hash: 'expired-token',
			user_id: BigInt(user.id),
			expires_at: new Date(now - 60_000).toISOString()
		} as never)
		.executeSync();
	kit.insertInto(passwordResetTokens)
		.values({
			token_hash: 'fresh-token',
			user_id: BigInt(user.id),
			expires_at: new Date(now + 60 * 60_000).toISOString()
		} as never)
		.executeSync();

	await runTick(new Date(now));

	const remaining = kit.selectFrom(passwordResetTokens).executeSync();
	expect(remaining.map((row) => row.token_hash)).toEqual(['fresh-token']);
	const run = kit.selectFrom(schedulerRuns).executeSync()[0];
	const summary = JSON.parse(run!.summary_json as string);
	expect(summary.purges.passwordResetTokens).toBe(1);
});

test('runTick records a successful auto-backup basename and prune count', async () => {
	const spy = vi.spyOn(autoBackup, 'runAutoBackupIfDue').mockResolvedValue({
		ran: true,
		file: '/var/lib/roamarr/backups/auto-roamarr-backup-2026-08-01T06-00-00.mongreldb.tar.gz',
		sha256: 'abc',
		pruned: ['old-a', 'old-b']
	});
	try {
		await runTick(new Date('2026-06-24T12:00:00.000Z'));
		const run = getKit().selectFrom(schedulerRuns).executeSync()[0];
		expect(run!.success).toBe(true);
		const summary = JSON.parse(run!.summary_json as string);
		expect(summary.autoBackup).toEqual({
			ran: true,
			file: 'auto-roamarr-backup-2026-08-01T06-00-00.mongreldb.tar.gz',
			pruned: 2
		});
		expect(JSON.stringify(summary)).not.toContain('/var/lib/roamarr');
	} finally {
		spy.mockRestore();
	}
});

test('an auto-backup failure is recorded without failing the tick', async () => {
	const spy = vi.spyOn(autoBackup, 'runAutoBackupIfDue').mockRejectedValue(new Error('backup boom'));
	const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
	try {
		await expect(runTick(new Date('2026-06-24T12:00:00.000Z'))).resolves.toBeUndefined();
		const run = getKit().selectFrom(schedulerRuns).executeSync()[0];
		expect(run!.success).toBe(true);
		expect(run!.error_message).toBeNull();
		const summary = JSON.parse(run!.summary_json as string);
		expect(summary.autoBackup).toEqual({ ran: false, error: 'backup boom' });
		expect(errorSpy).toHaveBeenCalledWith('[scheduler] auto-backup failed', expect.any(Error));
	} finally {
		spy.mockRestore();
		errorSpy.mockRestore();
	}
});

test('runTick records auto-backup backoff without a second archive attempt', async () => {
	const retryAfter = '2026-08-01T00:05:00.000Z';
	const spy = vi.spyOn(autoBackup, 'runAutoBackupIfDue').mockResolvedValue({
		ran: false,
		reason: 'backoff',
		retryAfter,
		lastError: 'disk full'
	});
	try {
		await runTick(new Date('2026-06-24T12:00:00.000Z'));
		const run = getKit().selectFrom(schedulerRuns).executeSync()[0];
		expect(run!.success).toBe(true);
		const summary = JSON.parse(run!.summary_json as string);
		expect(summary.autoBackup).toEqual({
			ran: false,
			reason: 'backoff',
			retryAfter,
			error: 'disk full'
		});
	} finally {
		spy.mockRestore();
	}
});

test('startScheduler does not unref its interval and stopScheduler drains it', async () => {
	const unref = vi.fn();
	const handle = { unref };
	const intervalSpy = vi.spyOn(globalThis, 'setInterval').mockImplementation(() => handle as never);
	const clearSpy = vi.spyOn(globalThis, 'clearInterval');
	try {
		startScheduler();
		startScheduler();
		expect(intervalSpy).toHaveBeenCalledTimes(1);
		expect(unref).not.toHaveBeenCalled();
		expect(isSchedulerRunning()).toBe(true);

		let release!: () => void;
		(runDueReminders as any).mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					release = resolve;
				})
		);
		const inflight = runTick(new Date('2026-06-24T12:00:00.000Z'));
		const stopping = stopScheduler();
		expect(isSchedulerRunning()).toBe(false);
		expect(clearSpy).toHaveBeenCalledWith(handle);
		// Jobs start on a microtask (`Promise.resolve().then(run)`), so the
		// hang is not armed until the queue flushes.
		await Promise.resolve();
		release();
		await expect(stopping).resolves.toEqual({ drained: true });
		await expect(inflight).resolves.toBeUndefined();
	} finally {
		intervalSpy.mockRestore();
		clearSpy.mockRestore();
	}
});

test('stopScheduler reports drained false when the tick outlives the drain timeout', async () => {
	(runDueReminders as any).mockImplementationOnce(() => new Promise(() => {}));
	const inflight = runTick(new Date('2026-06-24T12:00:00.000Z'), { deadlineMs: 1000 });
	try {
		await expect(stopScheduler({ drainTimeoutMs: 30 })).resolves.toEqual({ drained: false });
		expect(isSchedulerRunning()).toBe(false);
	} finally {
		await inflight;
	}
});
