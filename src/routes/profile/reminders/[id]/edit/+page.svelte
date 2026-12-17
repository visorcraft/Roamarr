<script lang="ts">
	import { goto } from '$app/navigation';
	import { enhance } from '$app/forms';
	import TextField from '$lib/components/TextField.svelte';
	import TextAreaField from '$lib/components/TextAreaField.svelte';
	import CancelButton from '$lib/components/CancelButton.svelte';
	import Autocomplete from '$lib/components/Autocomplete.svelte';
	import type { AutocompleteSuggestion } from '$lib/components/Autocomplete.svelte';
	import { useDateFormat } from '$lib/dateFormatContext.svelte';
	import { toDatetimeLocal } from '$lib/segments/datetimeLocal';
	import { m } from '$lib/paraglide/messages';
	import type { PageData } from './$types';

	const { formatDateTime } = useDateFormat();

	let { data, form }: {
		data: PageData;
		form?: { error?: string; errors?: Record<string, string>; values?: Record<string, unknown> };
	} = $props();

	let submitting = $state(false);
	let isDirty = $state(false);

	let reminder = $derived(data.reminder);
	let linkedName = $derived(data.linkedName);

	const reminderType = $derived(reminder.refType === 'document' ? 'document' : 'trip');
	const isSystem = $derived(reminder.kind !== 'custom');
	const statusMessages: Record<string, () => string> = {
		pending: m.reminders_status_pending,
		sending: m.reminders_status_sending,
		sent: m.reminders_status_sent
	};
	const statusLabel = $derived(
		statusMessages[reminder.status]?.() ??
			reminder.status.charAt(0).toUpperCase() + reminder.status.slice(1)
	);
	const isFired = $derived(reminder.status === 'sent');
	const kindLabel = $derived(
		reminder.kind === 'flight_checkin'
			? m.reminders_kind_flight_checkin()
			: reminder.kind === 'document_expiry'
				? m.reminders_kind_document_expiry()
				: reminder.kind === 'mail_hold'
					? m.reminders_kind_mail_hold()
					: m.reminders_kind_custom()
	);
	const systemLinkHelp = $derived(
		reminder.refType === 'segment'
			? m.reminders_edit_system_link_segment()
			: reminder.refType === 'mail_hold'
				? m.reminders_edit_system_link_mail_hold()
				: reminderType === 'document'
					? m.reminders_edit_system_link_document()
					: m.reminders_edit_system_link_trip()
	);

	async function fetchTrips(q: string): Promise<AutocompleteSuggestion[]> {
		const res = await fetch(`/api/trips/autocomplete?q=${encodeURIComponent(q)}`);
		if (!res.ok) return [];
		const body = (await res.json()) as { trips: AutocompleteSuggestion[] };
		return body.trips;
	}

	async function fetchDocuments(q: string): Promise<AutocompleteSuggestion[]> {
		const res = await fetch(`/api/travel-documents/autocomplete?q=${encodeURIComponent(q)}`);
		if (!res.ok) return [];
		const body = (await res.json()) as { documents: AutocompleteSuggestion[] };
		return body.documents;
	}
</script>

<header class="page-header">
	<div>
		<h1 class="page-title">{m.reminders_edit_title()}</h1>
		<p class="page-subtitle">
			{#if reminder.name}{reminder.name}{:else}{m.reminders_unnamed()}{/if}
			· {kindLabel}
		</p>
	</div>
</header>

<section class="card mt-6 p-5 sm:p-6">
	{#if isFired}
		<div class="notice notice-info mb-4">
			{m.reminders_edit_fired_notice_start({ date: formatDateTime(reminder.sentAt) })}
			<strong>{m.reminders_edit_fired_notice_emphasis()}</strong>
			{m.reminders_edit_fired_notice_end()}
		</div>
	{/if}

	<form
		method="POST"
		action="?/update"
		class="grid gap-4 sm:grid-cols-2"
		use:enhance={() => {
			submitting = true;
			return async ({ update }) => {
				await update();
				submitting = false;
			};
		}}
		aria-busy={submitting}
		oninput={() => (isDirty = true)}
	>
	{#if form?.error}<p class="notice notice-error sm:col-span-2" role="alert">{form.error}</p>{/if}

	<div class="sm:col-span-2 sm:max-w-[calc(50%-0.5rem)]">
		{#if reminder.refType === 'document'}
			<Autocomplete
				name="refId"
				label={m.reminders_document_label()}
				value={linkedName ?? ''}
				valueId={reminder.refId || null}
				placeholder={m.reminders_document_placeholder()}
				fetchSuggestions={fetchDocuments}
				disabled={submitting || isSystem}
				errors={form?.errors ?? {}}
			/>
		{:else if reminder.refType === 'trip'}
			<Autocomplete
				name="refId"
				label={m.reminders_trip_label()}
				value={linkedName ?? ''}
				valueId={reminder.refId || null}
				placeholder={m.reminders_trip_placeholder()}
				fetchSuggestions={fetchTrips}
				disabled={submitting || isSystem}
				errors={form?.errors ?? {}}
			/>
		{:else}
			<div class="field">
				<label class="label" for="reminder-link">{reminder.refType === 'segment' ? m.reminders_ref_segment() : m.reminders_ref_mail_hold()}</label>
				<input
					id="reminder-link"
					class="input"
					value={linkedName ?? (reminder.refId ? `#${reminder.refId}` : '')}
					disabled
					readonly
				/>
			</div>
		{/if}
		{#if isSystem}
			<p class="mt-1 field-help">{systemLinkHelp}</p>
		{:else if reminder.refType === 'segment' || reminder.refType === 'mail_hold'}
			<p class="mt-1 field-help">
				{reminder.refType === 'segment'
					? m.reminders_edit_linked_segment()
					: m.reminders_edit_linked_mail_hold()}
			</p>
		{/if}
	</div>
	<div class="field">
		<label class="label" for="reminder-status">{m.reminders_edit_status_label()}</label>
		<input
			id="reminder-status"
			class="input"
			value={`${statusLabel}${reminder.sentAt ? ` · ${formatDateTime(reminder.sentAt)}` : ''}`}
			disabled
		/>
		<p class="mt-1 field-help">{m.reminders_edit_status_help()}</p>
	</div>

	<TextField
		name="name"
		label={m.reminders_name_label()}
		value={(form?.values?.name as string | undefined) ?? reminder.name ?? ''}
		placeholder={m.reminders_edit_name_placeholder()}
		disabled={submitting}
		errors={form?.errors ?? {}}
	/>
	<TextField
		name="fireAt"
		label={m.reminders_when_label()}
		type="datetime-local"
		value={(form?.values?.fireAt as string | undefined) ?? toDatetimeLocal(reminder.fireAt, data.timezone)}
		required
		disabled={submitting}
		errors={form?.errors ?? {}}
	/>
	<TextAreaField
		name="description"
		label={m.reminders_description_label()}
		value={(form?.values?.description as string | undefined) ?? reminder.description ?? ''}
		placeholder={m.reminders_description_placeholder()}
		class="sm:col-span-2"
		disabled={submitting}
		errors={form?.errors ?? {}}
	/>

		<div class="flex flex-wrap justify-end gap-2 sm:col-span-2">
			<CancelButton dirty={isDirty} onConfirm={() => goto('/profile/reminders')}>{m.common_cancel()}</CancelButton>
			<button class="btn btn-primary" disabled={submitting} class:btn-loading={submitting}>
				{m.reminders_edit_submit()}
			</button>
		</div>
	</form>
</section>
