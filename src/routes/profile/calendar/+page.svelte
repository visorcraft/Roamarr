<script lang="ts">
	import { enhance } from '$app/forms';
	import ConfirmButton from '$lib/components/ConfirmButton.svelte';
	import CopyButton from '$lib/components/CopyButton.svelte';
	import { useDateFormat } from '$lib/dateFormatContext.svelte';
	import ProfileTabs from '$lib/components/ProfileTabs.svelte';

	let { data, form } = $props<{ data: any; form: { error?: string } | null }>();
	const { formatDateTime } = useDateFormat();
	let submitting = $state(false);
</script>

<header class="page-header">
	<div>
		<h1 class="page-title">Calendar feed</h1>
		<p class="page-subtitle">Subscribe to all your trips with one calendar URL.</p>
	</div>
</header>

<ProfileTabs />

{#if form?.error}<p class="notice notice-error mt-6" role="alert">{form.error}</p>{/if}

<section class="card mt-6 p-5 sm:p-6">
	{#if data.feedUrl}
		<div class="mt-2 flex items-start gap-2">
			<p class="code-chip flex-1 px-2.5 text-xs leading-relaxed">{data.feedUrl}</p>
			<CopyButton text={data.feedUrl} class="btn btn-ghost btn-sm shrink-0" label="Copy" />
		</div>
		{#if data.calendarTokenExpiresAt}
			<p class="meta mt-2">Expires {formatDateTime(data.calendarTokenExpiresAt)}</p>
		{/if}
		<div class="mt-4 grid gap-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
			<form
				method="POST"
				action="?/regenerateCalendarToken"
				use:enhance={() => {
					submitting = true;
					return async ({ update }) => {
						await update();
						submitting = false;
					};
				}}
				class="grid gap-2"
				aria-busy={submitting}
			>
				<div class="field">
					<label for="calendarExpiresAt" class="label">New URL expires (optional)</label>
					<input id="calendarExpiresAt" name="calendarExpiresAt" type="datetime-local" class="input text-sm" />
				</div>
				<div class="flex justify-end">
					<button class="btn btn-primary" class:btn-loading={submitting} disabled={submitting}>
						Regenerate feed URL
					</button>
				</div>
			</form>
			<form
				method="POST"
				action="?/revokeCalendarToken"
				use:enhance={() => {
					submitting = true;
					return async ({ update }) => {
						await update();
						submitting = false;
					};
				}}
				aria-busy={submitting}
			>
				<ConfirmButton class="btn btn-danger" disabled={submitting} message="Revoke your calendar feed URL? Calendar apps using it will stop receiving updates.">Revoke feed URL</ConfirmButton>
			</form>
		</div>
	{:else}
		<p class="field-help">Generate a single .ics feed URL for all your trips.</p>
		<form
			method="POST"
			action="?/regenerateCalendarToken"
			use:enhance={() => {
				submitting = true;
				return async ({ update }) => {
					await update();
					submitting = false;
				};
			}}
			class="mt-4 grid gap-2 sm:grid-cols-2"
			aria-busy={submitting}
		>
			<div class="field">
				<label for="calendarExpiresAt" class="label">Expires (optional)</label>
				<input id="calendarExpiresAt" name="calendarExpiresAt" type="datetime-local" class="input text-sm" />
			</div>
			<button class="btn btn-primary self-end justify-self-end" class:btn-loading={submitting} disabled={submitting}>
				Generate feed URL
			</button>
		</form>
	{/if}
</section>
