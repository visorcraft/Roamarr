<script lang="ts">
	import { goto } from '$app/navigation';
	import AddSegmentFormShell from '$lib/components/segments/AddSegmentFormShell.svelte';
	import SelectField from '$lib/components/SelectField.svelte';
	import PoiForm from '$lib/components/segments/forms/PoiForm.svelte';
	import type { PageData, ActionData } from './$types';

	let { data, form }: { data: PageData; form?: ActionData } = $props();

	function pickPlace(e: Event) {
		const value = (e.currentTarget as HTMLSelectElement).value;
		goto(value ? `?placeId=${value}` : '?', { reset: false });
	}
</script>

<AddSegmentFormShell trip={data.trip} label={data.label} cards={data.cards} {form}>
	{#if data.places.length > 0}
		<SelectField
			id="from-place"
			name="placeId"
			label="From places (optional)"
			value={data.placePrefill?.placeId ?? ''}
			onchange={pickPlace}
			hint={data.placePrefill ? `Prefilled from “${data.placePrefill.title}”.` : ''}
			class="sm:col-span-2"
		>
			<option value="">Choose a saved place…</option>
			{#each data.places as place (place.id)}
				<option value={place.id}>{place.name}</option>
			{/each}
		</SelectField>
	{/if}
	<PoiForm errors={form?.errors} prefill={data.placePrefill} />
</AddSegmentFormShell>
