<script lang="ts">
	import { enhance } from '$app/forms';
	import { untrack } from 'svelte';
	import ConfirmButton from '$lib/components/ConfirmButton.svelte';
	import EmailProcessingTabs from '$lib/components/EmailProcessingTabs.svelte';
	import { useDateFormat } from '$lib/dateFormatContext.svelte';

	let { data, form } = $props();
	const config = $derived(data.config);
	let enabled = $state(untrack(() => data.config?.enabled ?? false));
	let submitting = $state(false);
	const { formatDateTime } = useDateFormat();

	function statusLabel(status: string): string {
		const lower = String(status ?? '').toLowerCase();
		if (lower === 'imported') return 'Imported';
		if (lower === 'ignored') return 'Ignored';
		if (lower === 'failed') return 'Failed';
		return String(status ?? '');
	}
</script>

<header class="page-header"><div><h1 class="page-title">Email Settings</h1><p class="page-subtitle">Import travel confirmations and control notification delivery.</p></div></header>
<EmailProcessingTabs />
{#if form?.error}<p class="notice notice-error mt-6" role="alert">{form.error}</p>{/if}

{#if data.allowUserImap}
	<form
		method="POST"
		action="?/save"
		class="mt-6"
		use:enhance={() => {
			submitting = true;
			return async ({ update }) => {
				await update();
				submitting = false;
			};
		}}
		aria-busy={submitting}
	>
		<input type="hidden" name="section" value="inbound" />
		<section class="card p-5 sm:p-6">
			<h2 class="section-title">IMAP settings for trip processing</h2>
			<label class="checkbox-label mt-4" for="enabled"><input id="enabled" name="enabled" type="checkbox" class="checkbox" bind:checked={enabled} />Enable processing</label>
			<p class="field-help mt-1">Poll this inbox using the administrator schedule.</p>
			{#if enabled}
			<div class="settings-rows mt-4">
				<div class="settings-row"><label class="label" for="imapHost">IMAP host</label><input id="imapHost" name="imapHost" class="input" value={config?.imapHost ?? ''} placeholder="imap.example.com" /></div>
				<div class="settings-row"><label class="label" for="imapPort">IMAP port</label><input id="imapPort" name="imapPort" type="number" class="input" value={config?.imapPort ?? ''} placeholder="993" /></div>
				<div class="settings-row"><label class="label" for="imapSecurity">Security</label><select id="imapSecurity" name="imapSecurity" class="input"><option value="ssl/tls" selected={!config || config.imapSecurity === 'ssl/tls'}>SSL/TLS</option><option value="starttls" selected={config?.imapSecurity === 'starttls'}>STARTTLS</option><option value="none" selected={config?.imapSecurity === 'none'}>None</option></select></div>
				<div class="settings-row"><label class="label" for="imapUsername">Username</label><input id="imapUsername" name="imapUsername" class="input" value={config?.imapUsername ?? ''} autocomplete="username" /></div>
				<div class="settings-row"><div><label class="label" for="imapPassword">Password</label>{#if config?.imapPasswordSet}<p class="field-help">Stored. Leave unchanged to keep it.</p>{/if}</div><div><input id="imapPassword" name="imapPassword" type="password" class="input" value={config?.imapPasswordSet ? '********' : ''} autocomplete="current-password" />{#if config?.imapPasswordSet}<label class="checkbox-label mt-2 text-xs"><input type="checkbox" name="clearImapPassword" class="checkbox" />Clear stored password</label>{/if}</div></div>
				<div class="settings-row"><label class="label" for="imapMailbox">Mailbox</label><input id="imapMailbox" name="imapMailbox" class="input" value={config?.imapMailbox ?? 'INBOX'} /></div>
			</div>
			{:else if config?.imapPasswordSet}
			<div class="settings-rows mt-4">
				<div class="settings-row"><label class="checkbox-label mt-2 text-xs"><input type="checkbox" name="clearImapPassword" class="checkbox" />Clear stored password</label></div>
			</div>
			{/if}
			{#if enabled && config?.lastPolledAt}<p class="field-help mt-3">Last checked: {formatDateTime(config.lastPolledAt)}. {config.lastError ? `Error: ${config.lastError}` : 'No error.'}</p>{/if}
			<div class="mt-6 flex justify-end gap-2">{#if enabled}<button class="btn btn-ghost" formaction="?/pollNow" class:btn-loading={submitting} disabled={submitting}>Check inbox now</button>{/if}<button class="btn btn-primary" class:btn-loading={submitting} disabled={submitting}>Save</button></div>
		</section>
	</form>
{:else}<p class="notice notice-info mt-6">Per-user IMAP is disabled. The administrator may provide a global monitored inbox.</p>{/if}

<section class="card mt-6 p-5 sm:p-6">
	<h2 class="section-title">Recent emails</h2>
	{#if data.ingestions.length === 0}
		<p class="field-help mt-3">No processed emails yet.</p>
	{:else}
		<div class="overflow-x-auto mt-3">
			<table class="table">
				<thead>
					<tr><th scope="col">Date</th><th scope="col">Subject</th><th scope="col">Status</th><th scope="col">Details</th><th scope="col">Action</th></tr>
				</thead>
				<tbody>
					{#each data.ingestions as item (item.id)}
						<tr>
							<td>{formatDateTime(item.createdAt)}</td>
							<td>{item.subject || '(No subject)'}</td>
							<td><span class="badge" class:badge-green={item.status === 'imported'} class:badge-slate={item.status === 'ignored'} class:badge-red={item.status === 'failed'}>{statusLabel(item.status)}</span></td>
							<td>
								{#if item.tripId}<a href="/trips/{item.tripId}" class="link">View trip</a>{/if}
								{#if item.error}<p class="field-help wrap-anywhere">{item.error}</p>{/if}
							</td>
							<td>
								<form method="POST" action="?/deleteIngestion">
									<input type="hidden" name="id" value={item.id} />
									<ConfirmButton class="btn btn-danger btn-sm" confirmLabel="Remove" message="Remove this processed email record?">Remove</ConfirmButton>
								</form>
							</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</div>
	{/if}
</section>
