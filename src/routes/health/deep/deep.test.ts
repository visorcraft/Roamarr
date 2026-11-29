import { test, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

vi.mock('$lib/server/scheduler', () => ({ isSchedulerRunning: vi.fn() }));

import { GET } from './+server';
import { isSchedulerRunning } from '$lib/server/scheduler';
import { getDb, closeDb, getExistingDb, openOrCreateEncryptedSync } from '$lib/server/db/index';
import { checkRateLimit, resetRateLimit } from '$lib/server/rateLimit';
import { freshDbDir } from '../../../../tests/helpers';

let dbDir: string;

beforeEach(() => {
	resetRateLimit();
	// Clone the per-process migrated template: creating a full-schema database
	// from scratch per test is slow enough to time out under parallel workers.
	dbDir = freshDbDir();
	vi.stubEnv('DATABASE_PATH', dbDir);
	getDb();
}, 60_000);

afterEach(() => {
	vi.restoreAllMocks();
	closeDb();
	rmSync(dbDir, { recursive: true, force: true });
	vi.unstubAllEnvs();
});

function event(ip = '127.0.0.1') {
	return { getClientAddress: () => ip } as any;
}

test('deep health returns 200 when db and scheduler are healthy', async () => {
	(isSchedulerRunning as any).mockReturnValue(true);
	const res = await GET(event());
	expect(res.status).toBe(200);
	expect(res.headers.get('Cache-Control')).toBe('no-store');
	const body = await res.json();
	expect(body.db).toBe(true);
	expect(body.scheduler).toBe(true);
	expect(body.sqlDiagnostic).toEqual({ ok: true, rowCount: 1 });
	expect(body.check).toBeDefined();
});

test('deep health returns 503 when scheduler is not running', async () => {
	(isSchedulerRunning as any).mockReturnValue(false);
	const res = await GET(event());
	expect(res.status).toBe(503);
	expect(res.headers.get('Cache-Control')).toBe('no-store');
	const body = await res.json();
	expect(body.db).toBe(true);
	expect(body.scheduler).toBe(false);
});

test('deep health reports sqlDiagnostic ok false when kit singleton is not open', async () => {
	closeDb();
	(isSchedulerRunning as any).mockReturnValue(true);
	const res = await GET(event());
	expect(res.status).toBe(200);
	expect(res.headers.get('Cache-Control')).toBe('no-store');
	const body = await res.json();
	expect(body.sqlDiagnostic).toEqual({ ok: false });
});

test('deep health masks internal error messages on integrity failure', async () => {
	(isSchedulerRunning as any).mockReturnValue(true);
	// The engine permits one handle per process, so a failing independent open
	// can only be exercised with the singleton closed.
	closeDb();
	const bogusDir = mkdtempSync(join(tmpdir(), 'roamarr-health-bogus-'));
	const original = process.env.DATABASE_PATH;
	process.env.DATABASE_PATH = bogusDir;
	try {
		const res = await GET(event());
		expect(res.status).toBe(503);
		expect(res.headers.get('Cache-Control')).toBe('no-store');
		const body = await res.json();
		expect(body.db).toBe(false);
		expect(body.error).toBe('deep-health-check-failed');
		expect(JSON.stringify(body)).not.toContain(bogusDir);
		expect(readdirSync(bogusDir)).toEqual([]);
	} finally {
		process.env.DATABASE_PATH = original;
		rmSync(bogusDir, { recursive: true, force: true });
	}
});

test('early deep health opens a credentialed database and masks authentication failures', async () => {
	closeDb();
	vi.mocked(isSchedulerRunning).mockReturnValue(true);
	vi.spyOn(console, 'error').mockImplementation(() => {});
	const path = join(dbDir, 'credentialed');
	const credentials = { username: 'admin', password: 'test-database-password' };
	openOrCreateEncryptedSync(path, process.env.ROAMARR_SECRET!, credentials).close();
	vi.stubEnv('DATABASE_PATH', path);
	vi.stubEnv('DATABASE_USER', credentials.username);
	vi.stubEnv('DATABASE_PASS', credentials.password);

	const healthy = await GET(event());
	expect(healthy.status).toBe(200);
	expect(healthy.headers.get('Cache-Control')).toBe('no-store');
	expect(await healthy.json()).toEqual({
		db: true, scheduler: true, sqlDiagnostic: { ok: false }, check: { ok: true }
	});

	for (const password of ['wrong-password', undefined]) {
		vi.stubEnv('DATABASE_PASS', password);
		if (password === undefined) vi.stubEnv('DATABASE_USER', undefined);
		const unhealthy = await GET(event());
		expect(unhealthy.status).toBe(503);
		expect(unhealthy.headers.get('Cache-Control')).toBe('no-store');
		expect(await unhealthy.json()).toEqual({
			db: false, scheduler: true, sqlDiagnostic: { ok: false }, error: 'deep-health-check-failed'
		});
	}
	expect(getExistingDb()).toBeNull();
}, 60_000);

test('deep health returns 503 when SQL diagnostics fail on the open singleton', async () => {
	vi.mocked(isSchedulerRunning).mockReturnValue(true);
	const logError = vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(getDb(), 'sqlRows').mockRejectedValue(new Error('SQL probe failed'));
	const res = await GET(event());
	expect(res.status).toBe(503);
	expect(res.headers.get('Cache-Control')).toBe('no-store');
	expect(await res.json()).toEqual({
		db: true, scheduler: true, sqlDiagnostic: { ok: false }, check: { ok: true }
	});
	expect(logError).toHaveBeenCalledWith('sql diagnostic failed:', 'SQL probe failed');
});

test('deep health is rate limited', async () => {
	const ip = '5.5.5.5';
	for (let i = 0; i < 30; i++) {
		checkRateLimit(ip, 'health:deep', { maxAttempts: 30, windowMs: 60_000 });
	}
	const res = await GET(event(ip));
	expect(res.status).toBe(429);
	expect(res.headers.get('Cache-Control')).toBe('no-store');
	expect(res.headers.get('Retry-After')).toBeTruthy();
});
