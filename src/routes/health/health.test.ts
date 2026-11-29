import { test, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ComponentProps } from 'svelte';
import { render } from 'svelte/server';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { GET as healthGet } from './+server';
import { GET as deepHealthGet } from './deep/+server';
import { load as loadBootError } from '../boot-error/+page.server';
import BootErrorPage from '../boot-error/+page.svelte';
import { bootApp, getBootError, isMissingSecret, resetBootStateForTests } from '$lib/server/boot';
import * as benefitTemplates from '$lib/server/benefitTemplates';
import { getDb, closeDb } from '$lib/server/db/index';
import { resetRateLimit } from '$lib/server/rateLimit';
import * as restore from '$lib/server/restore';
import { freshDbDir } from '../../../tests/helpers';

let dbDir: string;
const initialSigtermListeners = process.listenerCount('SIGTERM');
const initialSigintListeners = process.listenerCount('SIGINT');

beforeEach(() => {
	resetRateLimit();
	// Clone the per-process migrated template: creating a full-schema database
	// from scratch per test is slow enough to time out under parallel workers.
	dbDir = freshDbDir();
	vi.stubEnv('DATABASE_PATH', dbDir);
	getDb();
}, 60_000);

afterEach(() => {
	resetBootStateForTests();
	vi.restoreAllMocks();
	closeDb();
	rmSync(dbDir, { recursive: true, force: true });
	vi.unstubAllEnvs();
	delete (globalThis as { __roamarr_scheduler?: boolean }).__roamarr_scheduler;
	expect(process.listenerCount('SIGTERM')).toBe(initialSigtermListeners);
	expect(process.listenerCount('SIGINT')).toBe(initialSigintListeners);
});

function healthEvent() {
	return { request: new Request('http://localhost/health') } as any;
}

function deepHealthEvent() {
	return {
		request: new Request('http://localhost/health/deep'),
		getClientAddress: () => '127.0.0.1'
	} as any;
}

test('health returns ok when db directory and scheduler are healthy', async () => {
	(globalThis as { __roamarr_scheduler?: boolean }).__roamarr_scheduler = true;
	const res = await healthGet(healthEvent());
	expect(res.status).toBe(200);
	expect(res.headers.get('Cache-Control')).toBe('no-store');
	const body = await res.json();
	expect(body).toEqual({ ok: true, db: true, scheduler: true });
});

test.each([false, true])('health returns 503 without a catalog (directory exists: %s)', async (directoryExists) => {
	(globalThis as { __roamarr_scheduler?: boolean }).__roamarr_scheduler = true;
	closeDb();
	rmSync(dbDir, { recursive: true, force: true });
	if (directoryExists) mkdirSync(dbDir);
	const res = await healthGet(healthEvent());
	expect(res.status).toBe(503);
	expect(res.headers.get('Cache-Control')).toBe('no-store');
	const body = await res.json();
	expect(body).toEqual({ ok: false, db: false, scheduler: true });
});

test('health reports scheduler false when scheduler is not running', async () => {
	delete (globalThis as { __roamarr_scheduler?: boolean }).__roamarr_scheduler;
	const res = await healthGet(healthEvent());
	expect(res.status).toBe(503);
	expect(res.headers.get('Cache-Control')).toBe('no-store');
	const body = await res.json();
	expect(body).toEqual({ ok: false, db: true, scheduler: false });
});

test('health does not leak sensitive data', async () => {
	(globalThis as { __roamarr_scheduler?: boolean }).__roamarr_scheduler = true;
	const res = await healthGet(healthEvent());
	const text = await res.text();
	expect(text).not.toContain('roamarr-db');
	expect(text).not.toContain('secret');
	expect(text).toMatch(/^\{["']ok["']/);
});

test.each([
	['missing secret', undefined],
	['invalid secret', 'ROAMARR_SECRET must be a base64-encoded 32-byte key.'],
	['restore failure', 'The pending database restore failed.'],
	['database open failure', 'The database could not be opened or decrypted.'],
	['database authentication failure', 'Database authentication failed. Check DATABASE_USER and DATABASE_PASS.'],
	['database migration failure', 'Database migration failed.'],
	['startup failure', 'Server startup failed.']
] as const)('health returns 503 and the boot error page is safe for %s', async (failure, expectedError) => {
	const secretMaterial = 'private-test-secret';
	const privateDetails = `MONGRELDB_INTERNAL at ${dbDir} using ${secretMaterial}`;
	const logError = vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(restore, 'cleanupRestoreOldDirectories').mockImplementation(() => {});
	(globalThis as { __roamarr_scheduler?: boolean }).__roamarr_scheduler = true;

	switch (failure) {
		case 'missing secret':
			vi.stubEnv('ROAMARR_SECRET', undefined);
			break;
		case 'invalid secret':
			vi.stubEnv('ROAMARR_SECRET', secretMaterial);
			break;
		case 'restore failure':
			vi.spyOn(restore, 'applyPendingRestore').mockImplementation(() => {
				throw new Error(privateDetails);
			});
			break;
		case 'startup failure':
			vi.spyOn(benefitTemplates, 'ensureDefaultBenefitTemplates').mockImplementation(() => {
				throw new Error(privateDetails);
			});
			break;
		case 'database authentication failure':
			vi.spyOn(getDb(), 'tableNames').mockImplementation(() => {
				throw Object.assign(new Error(privateDetails), { code: 'MONGRELDB_AUTH_REQUIRED' });
			});
			break;
		default:
			vi.spyOn(getDb(), 'tableNames').mockImplementation(() => {
				throw new Error(`${failure}: ${privateDetails}`);
			});
	}

	bootApp();
	const res = await healthGet(healthEvent());
	expect(res.status).toBe(503);
	expect(res.headers.get('Cache-Control')).toBe('no-store');
	expect(await res.json()).toEqual({ ok: false, db: true, scheduler: true });
	expect(getBootError()).toBe(expectedError);
	if (expectedError) expect(logError).toHaveBeenCalledWith('[boot] startup failed:', expect.any(Error));

	const setHeaders = vi.fn();
	const data = await loadBootError({
		locals: { missingSecret: isMissingSecret(), bootError: getBootError() },
		setHeaders
	} as unknown as Parameters<typeof loadBootError>[0]);
	expect(setHeaders).toHaveBeenCalledWith({ 'Cache-Control': 'no-store' });
	const { body } = render(BootErrorPage, {
		props: { data: data as ComponentProps<typeof BootErrorPage>['data'] }
	});
	expect(body).toContain(expectedError ? `<p class="mt-2 text-sm">${expectedError}</p>` : 'ROAMARR_SECRET is missing or invalid.');
	expect(body).toContain('What to check');
	for (const privateValue of [dbDir, secretMaterial, 'MONGRELDB_INTERNAL']) {
		expect(body).not.toContain(privateValue);
	}
});

test('deep health returns 200 when integrity check passes', async () => {
	(globalThis as { __roamarr_scheduler?: boolean }).__roamarr_scheduler = true;
	const res = await deepHealthGet(deepHealthEvent());
	expect(res.status).toBe(200);
	expect(res.headers.get('Cache-Control')).toBe('no-store');
	const body = await res.json();
	expect(body.db).toBe(true);
	expect(body.scheduler).toBe(true);
	expect(body.sqlDiagnostic).toEqual({ ok: true, rowCount: 1 });
	expect(body.check).toBeDefined();
});

test('deep health returns 503 when scheduler is not running', async () => {
	delete (globalThis as { __roamarr_scheduler?: boolean }).__roamarr_scheduler;
	const res = await deepHealthGet(deepHealthEvent());
	expect(res.status).toBe(503);
	expect(res.headers.get('Cache-Control')).toBe('no-store');
	const body = await res.json();
	expect(body.db).toBe(true);
	expect(body.scheduler).toBe(false);
});

test('deep health masks internal error messages on integrity failure', async () => {
	(globalThis as { __roamarr_scheduler?: boolean }).__roamarr_scheduler = true;
	// The engine permits one handle per process, so a failing independent open
	// can only be exercised with the singleton closed. Point the database path
	// at an empty directory so the route's own open fails; the error detail
	// must NOT surface raw.
	closeDb();
	const bogusDir = join(tmpdir(), `roamarr-health-bogus-${Date.now()}-db`);
	mkdirSync(bogusDir, { recursive: true });
	const original = process.env.DATABASE_PATH;
	process.env.DATABASE_PATH = bogusDir;
	try {
		const res = await deepHealthGet(deepHealthEvent());
		expect(res.status).toBe(503);
		expect(res.headers.get('Cache-Control')).toBe('no-store');
		const body = await res.json();
		expect(body.db).toBe(false);
		// The masked marker is stable and does not leak filesystem paths or
		// native engine internals.
		expect(body.error).toBe('deep-health-check-failed');
		expect(JSON.stringify(body)).not.toContain(bogusDir);
	} finally {
		process.env.DATABASE_PATH = original;
		rmSync(bogusDir, { recursive: true, force: true });
	}
});
