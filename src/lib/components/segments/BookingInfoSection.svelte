<script lang="ts">
	import type { Snippet } from 'svelte';
	import CollapseSection from './CollapseSection.svelte';
	import TextField from '$lib/components/TextField.svelte';
	import TextAreaField from '$lib/components/TextAreaField.svelte';
	import { m } from '$lib/paraglide/messages';

	let { open = $bindable(true), children }: { open?: boolean; children?: Snippet } = $props();
</script>

<CollapseSection title={m.booking_section()} bind:open>
	<TextField
		name="booking_site"
		id="booking_site"
		label={m.booking_site_label()}
		placeholder={m.booking_site_placeholder()}
		class="sm:col-span-2"
	/>
	<TextField
		name="booking_reference"
		id="booking_reference"
		label={m.booking_reference_label()}
		placeholder={m.booking_reference_placeholder()}
		class="sm:col-span-2"
	/>
	<TextField
		name="booking_website"
		id="booking_website"
		label={m.booking_website_label()}
		placeholder={m.booking_website_placeholder()}
		class="sm:col-span-2"
	/>
	<TextField
		name="booking_phone"
		id="booking_phone"
		label={m.booking_phone_label()}
		placeholder={m.booking_phone_placeholder()}
		class="sm:col-span-2"
	/>
	<TextField name="booking_date" id="booking_date" type="date" label={m.booking_date_label()} class="sm:col-span-2" />
	<TextField
		name="booking_rate"
		id="booking_rate"
		label={m.booking_rate_label()}
		placeholder={m.booking_rate_placeholder()}
		class="sm:col-span-2"
	/>
	<TextAreaField
		name="booking_restrictions"
		id="booking_restrictions"
		label={m.booking_restrictions_label()}
		placeholder={m.booking_restrictions_placeholder()}
		rows={3}
		class="sm:col-span-2"
	/>
	{@render children?.()}
</CollapseSection>
