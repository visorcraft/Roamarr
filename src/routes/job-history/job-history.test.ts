import { test, expect, vi } from 'vitest';
import { render } from 'svelte/server';

const remindersGate = vi.hoisted(() => ({
	runDueReminders: (): Promise<unknown> => Promise.resolve()
}));
vi.mock('$lib/server/reminders', () => ({
	runDueReminders: () => remindersGate.runDueReminders()
}));

const ctx = vi.hoisted(() => ({ kit: null as never }));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

import { load, actions } from './+page.server';
import Page, { formatSummary } from './+page.svelte';
import { runTick } from '$lib/server/scheduler';
import { schedulerRuns, users, auditLogs } from '$lib/server/db/mongrelSchema';
import { resetRateLimit } from '$lib/server/rateLimit';

import { beforeEach } from 'vitest';
import { makeAdminLocals, makeUserLocals } from '../../../tests/eventHelpers';
import { makeAdmin } from '../../../tests/helpers';

const clientAddress = '127.0.0.1';

beforeEach(() => {
	(ctx as any).kit.deleteFrom(schedulerRuns).executeSync();
	(ctx as any).kit.deleteFrom(users).executeSync();
	(ctx as any).kit.deleteFrom(auditLogs).executeSync();
	resetRateLimit(clientAddress);
});

test('load rejects non-admin', () => {
	const u = makeUserLocals((ctx as any).kit);
	try {
		load({ locals: u } as any);
		expect.fail('should have thrown');
	} catch (e: any) {
		expect(e.status).toBe(403);
	}
});

test('load returns empty shape for admin', () => {
	const admin = makeAdminLocals((ctx as any).kit);
	const result = load({ locals: admin } as any);
	expect(result).toEqual({});
});

test('runNow action triggers a scheduler tick, logs audit, and redirects', async () => {
	const kit = (ctx as any).kit;
	const admin = makeAdminLocals(kit);
	const before = kit.selectFrom(schedulerRuns).selectCount().executeSync();
	await expect(
		actions.runNow({ locals: admin, getClientAddress: () => clientAddress } as any)
	).rejects.toMatchObject({
		status: 303,
		location: '/job-history'
	});
	const after = kit.selectFrom(schedulerRuns).selectCount().executeSync();
	expect(after).toBeGreaterThan(before);

	const logs = kit.selectFrom(auditLogs).executeSync();
	expect(logs).toHaveLength(1);
	expect(logs[0].action).toBe('scheduler_run_manual');
	expect(logs[0].entity_type).toBe('scheduler_run');
	expect(Number(logs[0].entity_id)).toBe(1);
	expect(Number(logs[0].user_id)).toBe(admin.user.id);
});

test('runNow action is rate limited', async () => {
	const kit = (ctx as any).kit;
	const admin = makeAdminLocals(kit);
	for (let i = 0; i < 10; i += 1) {
		try {
			await actions.runNow({ locals: admin, getClientAddress: () => clientAddress } as any);
		} catch (e: any) {
			expect(e.status).toBe(303);
		}
	}
	const result = await actions.runNow({
		locals: admin,
		getClientAddress: () => clientAddress
	} as any);
	expect(result).toMatchObject({ status: 429, data: { error: 'Too many attempts. Try again later.' } });
});

test('runNow flashes and redirects when a tick is already in progress', async () => {
	const kit = (ctx as any).kit;
	const admin = { user: makeAdmin(kit, { email: 'inflight-admin@x.c', displayName: 'Inflight Admin' }) };
	const cookies = { set: vi.fn(), get: vi.fn(), delete: vi.fn(), getAll: vi.fn(), serialize: vi.fn() };
	let release!: () => void;
	const previous = remindersGate.runDueReminders;
	remindersGate.runDueReminders = () =>
		new Promise((resolve) => {
			release = () => resolve(undefined);
		});
	const inflight = runTick(new Date());
	await Promise.resolve();
	try {
		const during = kit.selectFrom(schedulerRuns).selectCount().executeSync();
		await expect(
			actions.runNow({ locals: admin, getClientAddress: () => clientAddress, cookies } as any)
		).rejects.toMatchObject({ status: 303, location: '/job-history' });
		expect(kit.selectFrom(schedulerRuns).selectCount().executeSync()).toBe(during);
		expect(kit.selectFrom(auditLogs).executeSync()).toHaveLength(0);
		expect(cookies.set).toHaveBeenCalledWith(
			'flash',
			JSON.stringify({ message: 'A scheduler run is already in progress.', variant: 'info' }),
			expect.objectContaining({ path: '/' })
		);
	} finally {
		release();
		await inflight;
		remindersGate.runDueReminders = previous;
	}
});

test('formatSummary covers email, purges, auto-backup, and errors', () => {
	expect(formatSummary({ emailProcessing: { users: 2, imported: 5 } })).toContain('Email 2 users/5 imported');
	expect(formatSummary({ purges: { tripInvitations: 3, passwordResetTokens: 4 } })).toContain(
		'Purged 3 invitations, 4 reset tokens'
	);
	expect(formatSummary({ autoBackup: { ran: true, pruned: 2 } })).toContain('Auto-backup OK (pruned 2)');
	expect(formatSummary({ autoBackup: { ran: true } })).toBe('Auto-backup OK');
	expect(formatSummary({ autoBackup: { ran: false, reason: 'backoff', retryAfter: '2026-08-01T00:05:00.000Z' } })).toBe(
		'Auto-backup paused (backoff)'
	);
	expect(formatSummary({ autoBackup: { ran: false, error: 'disk full' } })).toBe('Auto-backup failed: disk full');
	expect(formatSummary({ errors: { reminders: 'boom', fareChecks: 'slow' } })).toBe('Errors: reminders, fareChecks');
});

test('renders a rate-limit error above the table', () => {
	const { body } = render(Page, {
		props: { form: { error: 'Too many attempts. Try again later.', retryAfter: 30 } }
	});
	expect(body).toContain('notice-error');
	expect(body).toContain('role="alert"');
	expect(body).toContain('Too many attempts. Try again later.');
});
