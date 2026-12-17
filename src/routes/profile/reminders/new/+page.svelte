<script lang="ts">
	import { goto } from '$app/navigation';
	import { enhance } from '$app/forms';
	import TextField from '$lib/components/TextField.svelte';
	import TextAreaField from '$lib/components/TextAreaField.svelte';
	import SelectField from '$lib/components/SelectField.svelte';
	import CancelButton from '$lib/components/CancelButton.svelte';
	import Autocomplete from '$lib/components/Autocomplete.svelte';
	import type { AutocompleteSuggestion } from '$lib/components/Autocomplete.svelte';
	import { m } from '$lib/paraglide/messages';
	import type { PageData } from './$types';

	let { data, form }: {
		data: PageData;
		form?: { error?: string; errors?: Record<string, string>; values?: Record<string, unknown> };
	} = $props();

	let submitting = $state(false);
	let isDirty = $state(false);
	let reminderType = $state<'trip' | 'document'>('trip');

	// Re-pick toggle from a prior failed submit (form.values) without referencing
	// `form` inside $state initializer (Svelte 5 lints that as a stale read).
	$effect(() => {
		const fromForm = form?.values?.reminderType;
		if (fromForm === 'trip' || fromForm === 'document') {
			reminderType = fromForm;
		}
	});

	function switchType(next: 'trip' | 'document') {
		reminderType = next;
		isDirty = true;
	}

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
		<h1 class="page-title">{m.reminders_new_title()}</h1>
		<p class="page-subtitle">{m.reminders_new_subtitle()}</p>
	</div>
</header>

<section class="card mt-6 p-5 sm:p-6">
	<form
		method="POST"
		action="?/create"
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

		<div class="sm:col-span-2">
			<span id="reminder-type-label" class="label">{m.reminders_new_type_label()}</span>
			<div class="mt-2 flex gap-2" role="group" aria-labelledby="reminder-type-label">
				<button
					type="button"
					class="btn {reminderType === 'trip' ? 'btn-primary' : 'btn-ghost'}"
					onclick={() => switchType('trip')}
					aria-pressed={reminderType === 'trip'}
					disabled={submitting}
				>{m.reminders_new_type_trip()}</button>
				<button
					type="button"
					class="btn {reminderType === 'document' ? 'btn-primary' : 'btn-ghost'}"
					onclick={() => switchType('document')}
					aria-pressed={reminderType === 'document'}
					disabled={submitting}
				>{m.reminders_new_type_document()}</button>
			</div>
			<input type="hidden" name="reminderType" value={reminderType} />
		</div>

		<div class="sm:col-span-2 sm:max-w-[calc(50%-0.5rem)]">
			{#if reminderType === 'trip'}
				<Autocomplete
					name="refId"
					label={m.reminders_trip_label()}
					value=""
					valueId={null}
					placeholder={m.reminders_trip_placeholder()}
					fetchSuggestions={fetchTrips}
					disabled={submitting}
					errors={form?.errors ?? {}}
				/>
			{:else}
				<Autocomplete
					name="refId"
					label={m.reminders_document_label()}
					value=""
					valueId={null}
					placeholder={m.reminders_document_placeholder()}
					fetchSuggestions={fetchDocuments}
					disabled={submitting}
					errors={form?.errors ?? {}}
				/>
			{/if}
		</div>
		<TextField
			name="name"
			label={m.reminders_name_label()}
			value={form?.values?.name ?? ''}
			placeholder={reminderType === 'trip'
				? m.reminders_new_name_placeholder_trip()
				: m.reminders_new_name_placeholder_document()}
			required
			disabled={submitting}
			errors={form?.errors ?? {}}
		/>
		<TextField
			name="fireAt"
			label={m.reminders_when_label()}
			type="datetime-local"
			value={form?.values?.fireAt ?? ''}
			required
			disabled={submitting}
			errors={form?.errors ?? {}}
		/>
		<TextAreaField
			name="description"
			label={m.reminders_description_label()}
			value={form?.values?.description ?? ''}
			placeholder={m.reminders_description_placeholder()}
			class="sm:col-span-2"
			disabled={submitting}
			errors={form?.errors ?? {}}
		/>
		<div class="flex flex-wrap justify-end gap-2 sm:col-span-2">
			<CancelButton dirty={isDirty} onConfirm={() => goto('/profile/reminders')}>{m.common_cancel()}</CancelButton>
			<button class="btn btn-primary" disabled={submitting} class:btn-loading={submitting}>
				{m.reminders_new_submit()}
			</button>
		</div>
	</form>
</section>
