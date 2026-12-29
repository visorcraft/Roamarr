import { describe, it, expect } from 'vitest';
import { render } from 'svelte/server';
import { m } from '$lib/paraglide/messages';
import Page from './+page.svelte';

const withoutComments = (html: string) => html.replace(/<!--[\s\S]*?-->/g, '');
const text = (html: string) => withoutComments(html).replace(/\s+/g, ' ');

function autoBackup(extra: Record<string, unknown> = {}) {
	return {
		enabled: true,
		directory: '/data/backups',
		intervalHours: 24,
		retentionCount: 7,
		storedCount: 2,
		lastRunAt: null,
		nextDueAt: null,
		...extra
	};
}

function renderPage(data: Record<string, unknown> = {}, form: unknown = null) {
	return withoutComments(render(Page, { props: { data: { autoBackup: autoBackup(), ...data }, form } as any }).body);
}

describe('backup page catalog', () => {
	const expectedMessages: Record<string, string> = {
		backup_subtitle: 'Download a snapshot of the database or restore from a previous backup.',
		backup_pending_title: 'Restore pending',
		backup_pending_text: 'The restore will be applied on the next restart.',
		backup_pending_attachments: 'Attachments included.',
		backup_pending_database_only: 'Database only.',
		backup_cancel_restore: 'Cancel pending restore',
		backup_cancel_restore_confirm:
			'Cancel the pending restore? The staged backup will be discarded and the database will stay unchanged.',
		backup_cancel_restore_confirm_label: 'Cancel restore',
		backup_download_title: 'Download backup',
		backup_download_button: 'Download backup',
		backup_auto_title: 'Automatic backups',
		backup_auto_status_disabled: 'Status: disabled.',
		backup_auto_last_run_never: 'never',
		backup_auto_next_due_next_tick: 'on the next scheduler tick',
		backup_interval_label: 'Interval (hours)',
		backup_retention_label: 'Retention (keep newest)',
		backup_auto_enable: 'Enable automatic backups',
		backup_run_now: 'Run backup now',
		backup_auto_save: 'Save auto-backup settings',
		backup_stored_caption: 'Stored automatic backups',
		backup_column_filename: 'Filename',
		backup_column_size: 'Size',
		backup_column_timestamp: 'Timestamp',
		backup_column_checksum: 'Checksum',
		backup_column_actions: 'Actions',
		backup_sha256_present: '.sha256 present',
		backup_sha256_missing: '.sha256 missing',
		backup_stored_download: 'Download',
		backup_stored_delete: 'Delete',
		backup_restore_title: 'Restore from backup',
		backup_restore_file_label: 'Backup file',
		backup_restore_acknowledge: 'I understand this will overwrite the current database and requires a restart.',
		backup_restore_submit: 'Restore backup',
		backup_error_interval: 'Backup interval must be an integer between 1 and 720 hours',
		backup_error_retention: 'Retention must be an integer between 1 and 100 backups',
		backup_error_run_in_progress: 'An automatic backup is already in progress.',
		backup_error_run_failed: 'Failed to run automatic backup',
		backup_error_invalid_filename: 'Invalid backup filename.',
		backup_error_not_found: 'Backup file not found.',
		backup_error_upload_required: 'Upload a file',
		backup_error_wrong_type: 'Upload a Roamarr MongrelDB backup (.mongreldb.tar.gz)',
		backup_error_no_database: 'Backup does not contain a MongrelDB database directory',
		backup_error_integrity: 'Backup integrity check failed',
		backup_error_restore_failed: 'Restore failed',
		backup_flash_auto_saved: 'Auto-backup settings saved.',
		backup_flash_restore_cancelled: 'Pending restore cancelled.',
		backup_flash_no_pending_restore: 'No pending restore to cancel.',
		backup_flash_restore_pending: 'Restore pending. Restart the app to complete.',
		page_title_backup: 'Backup & Restore',
		common_error_rate_limited: 'Too many attempts. Try again later.'
	};

	it.each(Object.entries(expectedMessages))('catalog message %s matches the English string', (key, expected) => {
		const fn = (m as Record<string, (i?: unknown) => string>)[key];
		expect(typeof fn).toBe('function');
		expect(fn()).toBe(expected);
	});

	it('parameterized messages keep the English wording', () => {
		expect(m.backup_auto_status_enabled({ count: 2, lastRun: 'never', nextDue: 'on the next scheduler tick' })).toBe(
			'Status: enabled — 2 stored, last run never, next due on the next scheduler tick.'
		);
		expect(m.backup_stored_download_named({ name: 'auto-1.tar.gz' })).toBe('Download auto-1.tar.gz');
		expect(m.backup_stored_delete_named({ name: 'auto-1.tar.gz' })).toBe('Delete auto-1.tar.gz');
		expect(m.backup_stored_delete_confirm({ name: 'auto-1.tar.gz' })).toBe(
			'Delete auto-1.tar.gz? This removes the stored archive permanently.'
		);
		expect(m.backup_error_too_large({ limit: 1024 })).toBe('Backup file must be 1024 bytes or smaller');
		expect(m.backup_flash_auto_created({ file: 'auto-1.tar.gz' })).toBe('Automatic backup created (auto-1.tar.gz).');
		expect(m.backup_flash_auto_deleted({ name: 'auto-1.tar.gz' })).toBe('Deleted automatic backup auto-1.tar.gz.');
	});

	it('renders the page sections and the auto-backup form from the catalog', () => {
		const body = renderPage();
		expect(body).toContain('<h1 class="page-title">Backup &amp; Restore</h1>');
		expect(body).toContain('<p class="page-subtitle">Download a snapshot of the database or restore from a previous backup.</p>');
		expect(body).toContain('<h2 class="section-title">Download backup</h2>');
		expect(body).toContain('class="btn btn-primary">Download backup</a>');
		expect(body).toContain('<h2 class="section-title">Automatic backups</h2>');
		expect(text(body)).toContain('Status: enabled — 2 stored, last run never, next due on the next scheduler tick.');
		expect(body).toContain('for="backupIntervalHours">Interval (hours)</label>');
		expect(body).toContain('for="backupRetentionCount">Retention (keep newest)</label>');
		expect(body).toMatch(/class="checkbox"\s*\/?>\s*Enable automatic backups\s*<\/label>/);
		expect(body).toContain('class="btn btn-secondary">Run backup now</button>');
		expect(body).toContain('class="btn btn-primary">Save auto-backup settings</button>');
		expect(body).toContain('<h2 class="section-title">Restore from backup</h2>');
		expect(body).toContain('for="file">Backup file</label>');
		expect(body).toContain('<span>I understand this will overwrite the current database and requires a restart.</span>');
		expect(body).toContain('disabled="">Restore backup</button>');
	});

	it('renders the disabled status from the catalog', () => {
		const body = renderPage({ autoBackup: autoBackup({ enabled: false }) });
		expect(text(body)).toContain('Status: disabled.');
		expect(text(body)).not.toContain('Status: enabled');
	});

	it('renders stored backups from the catalog', () => {
		const body = renderPage({
			storedBackups: [
				{ name: 'auto-1.tar.gz', sizeBytes: 2048, createdAt: '2026-11-22T02:00:00Z', hasSha256: true },
				{ name: 'auto-2.tar.gz', sizeBytes: 4096, createdAt: '2026-11-21T02:00:00Z', hasSha256: false }
			]
		});
		expect(body).toContain('font-semibold">Stored automatic backups</caption>');
		for (const column of ['Filename', 'Size', 'Timestamp', 'Checksum', 'Actions']) {
			expect(body).toContain(`<th scope="col">${column}</th>`);
		}
		expect(body).toContain('badge-green">.sha256 present</span>');
		expect(body).toContain('badge-amber">.sha256 missing</span>');
		expect(body).toContain('aria-label="Download auto-1.tar.gz">Download</a>');
		expect(body).toContain('aria-label="Delete auto-2.tar.gz"');
		expect(body).toContain('Delete auto-2.tar.gz? This removes the stored archive permanently.');
	});

	it('renders the pending restore notice from the catalog', () => {
		const withAttachments = renderPage({ pendingRestore: { stagedAt: null, hasAttachments: true } });
		expect(withAttachments).toContain('class="font-semibold">Restore pending</h2>');
		expect(withAttachments).toContain('<p>The restore will be applied on the next restart.</p>');
		expect(withAttachments).toContain('<p>Attachments included.</p>');
		expect(withAttachments).toContain('Cancel pending restore');
		expect(withAttachments).toContain(
			'Cancel the pending restore? The staged backup will be discarded and the database will stay unchanged.'
		);
		expect(withAttachments).toContain('Cancel restore');
		const databaseOnly = renderPage({ pendingRestore: { stagedAt: null, hasAttachments: false } });
		expect(databaseOnly).toContain('<p>Database only.</p>');
		expect(text(databaseOnly)).not.toContain('Staged at');
	});

	// Sentences with inline markup stay one message each (tags inside the message), rendered
	// through ParaglideMessage, so a translator sees the whole sentence.
	it('markup messages keep the English sentence as plain text', () => {
		expect(m.backup_download_help()).toBe(
			'Point-in-time archive of the MongrelDB database directory and attachments. The GeoNames city catalog is omitted (re-import under Configuration → Maps if needed). Maps under /data/maps are not included. Size is dominated by the engine write-ahead log (WAL), not trip row count — run Flush then Garbage collect on Database Maintenance to reclaim old WAL segments before downloading if the file is large.'
		);
		expect(m.backup_auto_help({ directory: '/data/backups' })).toBe(
			'When enabled, the scheduler writes auto-*.mongreldb.tar.gz archives to /data/backups on the configured interval and keeps the newest archives up to the retention count. Files without the auto- prefix are never pruned.'
		);
		expect(m.backup_restore_help()).toBe(
			'Upload a previously downloaded .mongreldb.tar.gz file. The current database directory will be replaced and the app must be restarted.'
		);
		expect(m.backup_pending_staged_at({ stagedAt: '2026-12-29 10:15' })).toBe('Staged at 2026-12-29 10:15.');
	});

	it('renders the help paragraphs with their inline markup', () => {
		const body = text(renderPage());
		expect(body).toContain(
			'Maps under <code class="md-code-inline">/data/maps</code> are not included. Size is dominated by the engine write-ahead log (WAL), not trip row count — run <strong>Flush</strong> then <strong>Garbage collect</strong> on Database Maintenance'
		);
		expect(body).toContain(
			'the scheduler writes <code class="md-code-inline">auto-*.mongreldb.tar.gz</code> archives to <code class="md-code-inline">/data/backups</code> on the configured interval'
		);
		expect(body).toContain('Files without the <code class="md-code-inline">auto-</code> prefix are never pruned.');
		expect(body).toContain(
			'Upload a previously downloaded <code class="md-code-inline">.mongreldb.tar.gz</code> file. The current database directory will be replaced'
		);
	});

	it('escapes a message input rendered inside markup', () => {
		const body = renderPage({ autoBackup: autoBackup({ directory: '/data/<b>x</b>' }) });
		expect(body).toContain('<code class="md-code-inline">/data/&lt;b>x&lt;/b></code>');
		expect(body).not.toContain('<b>x</b>');
	});

	it('renders the staged time inside the sentence', () => {
		const body = text(renderPage({ pendingRestore: { stagedAt: '2026-12-29T10:15:00Z', hasAttachments: true } }));
		expect(body).toMatch(/<p>\s?Staged at <time datetime="2026-12-29T10:15:00Z">[^<]+<\/time>\.\s?<\/p>/);
	});
});
