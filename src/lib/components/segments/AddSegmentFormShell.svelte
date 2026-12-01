<script lang="ts">
	import { setContext, type Snippet } from 'svelte';
	import { enhance } from '$app/forms';
	import { goto } from '$app/navigation';
	import CancelButton from '$lib/components/CancelButton.svelte';
	import CardSelect from '$lib/components/CardSelect.svelte';
	import Icon from '$lib/components/Icon.svelte';
	import type { SegmentFormTrip } from '$lib/server/segmentNewPage';
	import { m } from '$lib/paraglide/messages';
	import { SEGMENT_CITY_DEFAULTS_KEY, type SegmentCityDefaults } from './segmentCityDefaults';

	let {
		trip,
		label,
		form,
		cards,
		children
	}: {
		trip: SegmentFormTrip | { id: number; name: string };
		label: string;
		form?: { error?: string; errors?: Record<string, string> } | null;
		cards?: { id: number; nickname: string; network: string; last4: string | null }[];
		children: Snippet;
	} = $props();

	// Prefill country/city/coords on child forms from the trip destination when set.
	// Getters so we always read current trip props (avoids state_referenced_locally).
	const cityDefaults: SegmentCityDefaults = {
		get countryCode() {
			return (trip as SegmentFormTrip).destinationCountryCode ?? '';
		},
		get admin1Code() {
			return (trip as SegmentFormTrip).destinationAdmin1Code ?? '';
		},
		get cityName() {
			return (trip as SegmentFormTrip).destinationCityName ?? '';
		},
		get cityLat() {
			return (trip as SegmentFormTrip).destinationCityLat ?? null;
		},
		get cityLng() {
			return (trip as SegmentFormTrip).destinationCityLng ?? null;
		},
		get startDate() {
			return (trip as SegmentFormTrip).defaultDate ?? '';
		},
		get timezone() {
			return (trip as SegmentFormTrip).defaultTimezone ?? 'UTC';
		}
	};
	setContext(SEGMENT_CITY_DEFAULTS_KEY, cityDefaults);

	let isDirty = $state(false);
	let submitting = $state(false);
</script>

<header class="page-header">
	<div>
		<a href={`/trips/${trip.id}`} class="back-link">
			<Icon name="back" class="h-4 w-4" />
			{m.segment_new_back_to_trip({ name: trip.name })}
		</a>
		<h1 class="page-title">{m.segment_new_title({ label: label.toLowerCase() })}</h1>
		<p class="page-subtitle">{m.segment_new_subtitle()}</p>
	</div>
</header>

<section class="card mt-6 p-5 sm:p-6">
	<form
		method="POST"
		enctype="multipart/form-data"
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
		onchange={() => (isDirty = true)}
	>
		{#if form?.error}<p class="notice notice-error sm:col-span-2" role="alert">{form.error}</p>{/if}

		{@render children()}

		{#if cards?.length}
			<CardSelect {cards} name="cardId" errors={form?.errors} class="sm:col-span-2" />
		{/if}

		<div class="field sm:col-span-2">
			<label class="label" for="segment-documents">{m.segment_new_documents_label()}</label>
			<input
				id="segment-documents"
				name="documents"
				type="file"
				multiple
				accept="image/jpeg,image/png,image/webp,application/pdf,.gpx,application/gpx+xml"
				class="input"
			/>
			<p class="field-help">{m.segment_new_documents_hint()}</p>
		</div>

		<div class="form-actions sm:col-span-2">
			<div class="flex flex-wrap gap-2">
				<CancelButton dirty={isDirty} onConfirm={() => goto(`/trips/${trip.id}`)}>{m.common_cancel()}</CancelButton>
				<button class="btn btn-primary" disabled={submitting} class:btn-loading={submitting} aria-busy={submitting}>{m.segment_new_save()}</button>
			</div>
		</div>
	</form>
</section>
