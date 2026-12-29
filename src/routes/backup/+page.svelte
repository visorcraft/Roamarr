<script lang="ts">
	import { formatFileSize } from '$lib/fileSize';
	import { useDateFormat } from '$lib/dateFormatContext.svelte';
	import ConfirmButton from '$lib/components/ConfirmButton.svelte';
	import { m } from '$lib/paraglide/messages';

	const { formatDateTime } = useDateFormat();

	let { data, form } = $props();
	let confirmed = $state(false);
	const pendingRestore = $derived(data.pendingRestore ?? null);
	const storedBackups = $derived(data.storedBackups ?? []);
</script>

<header class="page-header">
	<div>
		<h1 class="page-title">{m.page_title_backup()}</h1>
		<p class="page-subtitle">{m.backup_subtitle()}</p>
	</div>
</header>

{#if form?.error}<p class="notice notice-error mt-4" role="alert">{form.error}</p>{/if}

{#if pendingRestore}
	<section class="notice notice-warning mt-4 p-4" aria-labelledby="pending-restore-title">
		<h2 id="pending-restore-title" class="font-semibold">{m.backup_pending_title()}</h2>
		<p>{m.backup_pending_text()}</p>
		{#if pendingRestore.stagedAt}
			<p>Staged at <time datetime={pendingRestore.stagedAt}>{formatDateTime(pendingRestore.stagedAt)}</time>.</p>
		{/if}
		<p>{pendingRestore.hasAttachments ? m.backup_pending_attachments() : m.backup_pending_database_only()}</p>
		<form method="POST" action="?/cancelRestore" class="mt-3">
			<ConfirmButton class="btn btn-secondary btn-sm" message={m.backup_cancel_restore_confirm()} confirmLabel={m.backup_cancel_restore_confirm_label()}>{m.backup_cancel_restore()}</ConfirmButton>
		</form>
	</section>
{/if}

<section class="card mt-6 p-5 sm:p-6">
	<h2 class="section-title">{m.backup_download_title()}</h2>
	<p class="mt-1 text-sm text-[var(--theme-readable-muted)]">
		Point-in-time archive of the MongrelDB database directory and attachments.
		The GeoNames city catalog is omitted (re-import under Configuration → Maps if needed).
		Maps under <code class="md-code-inline">/data/maps</code> are not included. Size is dominated by the
		engine write-ahead log (WAL), not trip row count — run <strong>Flush</strong> then
		<strong>Garbage collect</strong> on Database Maintenance to reclaim old WAL segments
		before downloading if the file is large.
	</p>
	<div class="mt-4">
		<a href="/backup" download class="btn btn-primary">{m.backup_download_button()}</a>
	</div>
</section>

<section class="card mt-6 p-5 sm:p-6">
	<h2 class="section-title">{m.backup_auto_title()}</h2>
	<p class="mt-1 text-sm text-[var(--theme-readable-muted)]">
		When enabled, the scheduler writes <code class="md-code-inline">auto-*.mongreldb.tar.gz</code> archives to
		<code class="md-code-inline">{data.autoBackup.directory}</code> on the configured interval and keeps the newest
		archives up to the retention count. Files without the <code class="md-code-inline">auto-</code> prefix are never
		pruned.
	</p>
	<p class="mt-2 text-sm text-[var(--theme-readable-muted)]">
		{#if data.autoBackup.enabled}
			{m.backup_auto_status_enabled({
				count: data.autoBackup.storedCount,
				lastRun: data.autoBackup.lastRunAt ? formatDateTime(data.autoBackup.lastRunAt) : m.backup_auto_last_run_never(),
				nextDue: data.autoBackup.nextDueAt ? formatDateTime(data.autoBackup.nextDueAt) : m.backup_auto_next_due_next_tick()
			})}
		{:else}
			{m.backup_auto_status_disabled()}
		{/if}
	</p>

	<form method="POST" action="?/saveAutoBackup" class="mt-4 grid gap-4 sm:grid-cols-2">
		<div class="field">
			<label class="label" for="backupIntervalHours">{m.backup_interval_label()}</label>
			<input
				id="backupIntervalHours"
				name="backupIntervalHours"
				type="number"
				min="1"
				max="720"
				step="1"
				value={data.autoBackup.intervalHours}
				class="input"
				required
			/>
		</div>
		<div class="field">
			<label class="label" for="backupRetentionCount">{m.backup_retention_label()}</label>
			<input
				id="backupRetentionCount"
				name="backupRetentionCount"
				type="number"
				min="1"
				max="100"
				step="1"
				value={data.autoBackup.retentionCount}
				class="input"
				required
			/>
		</div>
		<div class="field sm:col-span-2">
			<label class="checkbox-label">
				<input type="checkbox" name="backupAutoEnabled" checked={data.autoBackup.enabled} class="checkbox" />
				{m.backup_auto_enable()}
			</label>
		</div>
		<div class="flex flex-wrap justify-end gap-2 sm:col-span-2">
			<button type="submit" formaction="?/runAutoBackupNow" class="btn btn-secondary">{m.backup_run_now()}</button>
			<button type="submit" class="btn btn-primary">{m.backup_auto_save()}</button>
		</div>
	</form>

	{#if storedBackups.length > 0}
		<div class="mt-6 overflow-x-auto">
			<table class="table">
				<caption class="pb-2 text-left font-semibold">{m.backup_stored_caption()}</caption>
				<thead>
					<tr>
						<th scope="col">{m.backup_column_filename()}</th>
						<th scope="col">{m.backup_column_size()}</th>
						<th scope="col">{m.backup_column_timestamp()}</th>
						<th scope="col">{m.backup_column_checksum()}</th>
						<th scope="col">{m.backup_column_actions()}</th>
					</tr>
				</thead>
				<tbody>
					{#each storedBackups as backup (backup.name)}
						<tr>
							<th scope="row" class="font-normal">{backup.name}</th>
							<td class="whitespace-nowrap">{formatFileSize(backup.sizeBytes)}</td>
							<td class="whitespace-nowrap"><time datetime={backup.createdAt}>{formatDateTime(backup.createdAt)}</time></td>
							<td class="whitespace-nowrap">
								<span class="badge {backup.hasSha256 ? 'badge-green' : 'badge-amber'}">{backup.hasSha256 ? m.backup_sha256_present() : m.backup_sha256_missing()}</span>
							</td>
							<td>
								<div class="flex gap-2">
									<a href={`/backup/stored?file=${encodeURIComponent(backup.name)}`} download class="btn btn-secondary btn-sm" aria-label={m.backup_stored_download_named({ name: backup.name })}>{m.backup_stored_download()}</a>
									<form method="POST" action="?/deleteAutoBackup">
										<input type="hidden" name="file" value={backup.name} />
										<ConfirmButton type="submit" class="btn btn-danger btn-sm" message={m.backup_stored_delete_confirm({ name: backup.name })} confirmLabel={m.backup_stored_delete()} aria-label={m.backup_stored_delete_named({ name: backup.name })}>{m.backup_stored_delete()}</ConfirmButton>
									</form>
								</div>
							</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</div>
	{/if}
</section>

<section class="card mt-6 p-5 sm:p-6">
	<h2 class="section-title">{m.backup_restore_title()}</h2>
	<p class="mt-1 text-sm text-[var(--theme-readable-muted)]">
		Upload a previously downloaded <code class="md-code-inline">.mongreldb.tar.gz</code> file. The current database directory will be replaced and the app must be restarted.
	</p>

	<form method="POST" action="?/restore" enctype="multipart/form-data" class="mt-4 space-y-4">
		<div class="field">
			<label class="label" for="file">{m.backup_restore_file_label()}</label>
			<input id="file" name="file" type="file" accept=".mongreldb.tar.gz,.tar.gz" class="input" required />
		</div>
		<label class="checkbox-label items-start gap-3">
			<input type="checkbox" bind:checked={confirmed} class="checkbox mt-0.5" />
			<span>{m.backup_restore_acknowledge()}</span>
		</label>
		<button type="submit" class="btn btn-danger" disabled={!confirmed}>{m.backup_restore_submit()}</button>
	</form>
</section>
