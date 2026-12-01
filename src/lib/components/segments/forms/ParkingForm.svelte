<script lang="ts">
	import BookedCheckbox from '../BookedCheckbox.svelte';
	import DateTimeRangeFields from '../DateTimeRangeFields.svelte';
	import TextField from '$lib/components/TextField.svelte';
	import TextAreaField from '$lib/components/TextAreaField.svelte';
	import { m } from '$lib/paraglide/messages';

	let { errors = {} }: { errors?: Record<string, string> } = $props();
</script>

<TextField name="title" label={m.parking_location_label()} placeholder={m.parking_location_placeholder()} required class="sm:col-span-2" {errors} />

<DateTimeRangeFields {errors} idPrefix="parking" requireEnd={true} />

<TextField name="location" label={m.parking_lot_label()} placeholder={m.parking_lot_placeholder()} class="sm:col-span-2" {errors} />

<TextField name="confirmationNumber" label={m.parking_confirmation_label()} placeholder={m.parking_confirmation_placeholder()} {errors} />
<TextField name="detail_totalCost" label={m.parking_total_cost_label()} placeholder={m.parking_total_cost_placeholder()} />

<BookedCheckbox />

<TextAreaField name="detail_notes" label={m.parking_notes_label()} rows={3} placeholder={m.parking_notes_placeholder()} class="sm:col-span-2" />
