import { render } from 'svelte/server';
import { test, expect } from 'vitest';
import BackupPage from './+page.svelte';

test('renders helper copy with theme-driven text', () => {
	const { body } = render(BackupPage, {
		props: {
			data: {
				autoBackup: {
					enabled: true,
					directory: '/data/backups',
					intervalHours: 24,
					retentionCount: 7,
					storedCount: 2,
					lastRunAt: '2026-11-22T02:00:00Z',
					nextDueAt: '2026-11-23T02:00:00Z'
				}
			},
			form: null
		} as any
	});
	expect(body.match(/<p class="mt-[12] text-sm text-\[var\(--theme-readable-muted\)\]">/g)).toHaveLength(4);
	expect(body).toContain('The current database directory will be replaced and the app must be restarted.');
	expect(body).toContain('auto-*.mongreldb.tar.gz');
});

test('keeps restore gated until confirmed', () => {
	const { body } = render(BackupPage, {
		props: {
			data: {
				autoBackup: {
					enabled: true,
					directory: '/data/backups',
					intervalHours: 24,
					retentionCount: 7,
					storedCount: 2,
					lastRunAt: '2026-11-22T02:00:00Z',
					nextDueAt: '2026-11-23T02:00:00Z'
				}
			},
			form: null
		} as any
	});
	expect(body).toMatch(/<button[^>]*class="btn btn-danger"[^>]*disabled/);
	expect(body).toContain('Restore backup');
});

test('uses no fixed palette utilities inside themed cards', () => {
	const { body } = render(BackupPage, {
		props: {
			data: {
				autoBackup: {
					enabled: true,
					directory: '/data/backups',
					intervalHours: 24,
					retentionCount: 7,
					storedCount: 2,
					lastRunAt: '2026-11-22T02:00:00Z',
					nextDueAt: '2026-11-23T02:00:00Z'
				}
			},
			form: null
		} as any
	});
	expect(body).not.toMatch(/\b(?:text|bg|border|ring)-(?:white|slate-\d{2,3}|indigo-\d{2,3}|gray-\d{2,3})\b/);
});

const autoBackup = { enabled: false, directory: '/data/backups', intervalHours: 24, retentionCount: 7 };

test('shows restore status and its cancel form only when a restore is pending', () => {
	const stagedAt = '2026-11-29T12:00:00.000Z';
	const { body } = render(BackupPage, {
		props: { data: { autoBackup, pendingRestore: { stagedAt, hasAttachments: true } }, form: null } as any
	});
	expect(body).toContain('The restore will be applied on the next restart.');
	// The staged time is rendered inside a catalog sentence, so SSR hydration comments sit around the text.
	expect(body.replace(/<!--[\s\S]*?-->/g, '')).toContain(`<time datetime="${stagedAt}">2026-11-29 12:00 PM</time>`);
	expect(body).toContain('Attachments included.');
	expect(body).toMatch(/<form method="POST" action="\?\/cancelRestore"/);
	expect(body).toContain('Cancel pending restore');

	const { body: noRestore } = render(BackupPage, {
		props: { data: { autoBackup, pendingRestore: null }, form: null } as any
	});
	expect(noRestore).not.toContain('Restore pending');
	expect(noRestore).not.toContain('?/cancelRestore');
	expect(noRestore).not.toContain('Stored automatic backups');
});

test('shows run-now and stored backup controls with themed styling', () => {
	const name = 'auto-roamarr-backup-2026-11-29T12-00-00.mongreldb.tar.gz';
	const createdAt = '2026-11-29T12:00:00.000Z';
	const storedBackups = [{ name, sizeBytes: 1536, createdAt, hasSha256: true, sha256: 'a'.repeat(64) }];
	const { body } = render(BackupPage, {
		props: { data: { autoBackup, storedBackups }, form: { error: 'An automatic backup is already in progress.' } } as any
	});
	expect(body).toMatch(/formaction="\?\/runAutoBackupNow"/);
	expect(body).toContain('Run backup now');
	expect(body).toContain('Stored automatic backups');
	expect(body).toContain(`>${name}</th>`);
	expect(body).toContain('1.5 KB');
	expect(body).toContain(`<time datetime="${createdAt}">2026-11-29 12:00 PM</time>`);
	expect(body).toContain('.sha256 present');
	expect(body).toContain(`href="/backup/stored?file=${encodeURIComponent(name)}" download`);
	expect(body).toMatch(/<form method="POST" action="\?\/deleteAutoBackup"/);
	expect(body).toContain(`name="file" value="${name}"`);
	expect(body).not.toMatch(/\b(?:text|bg|border|ring)-(?:white|slate-\d{2,3}|indigo-\d{2,3}|gray-\d{2,3})\b/);
	expect(body.match(/An automatic backup is already in progress\./g)).toHaveLength(1);
});
