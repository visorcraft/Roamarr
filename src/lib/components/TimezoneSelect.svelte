<script lang="ts">
	import { Info } from 'luxon';

	interface Props {
		id?: string;
		name: string;
		value?: string;
		required?: boolean;
		disabled?: boolean;
		class?: string;
		[key: string]: unknown;
	}

	let {
		id,
		name,
		value = $bindable('UTC'),
		required = false,
		disabled = false,
		class: className = '',
		...rest
	}: Props = $props();

	const selectClass = $derived(`input ${className}`.trim());

	function supportedZones() {
		try {
			const values = (
				Intl as typeof Intl & { supportedValuesOf?: (calendar: string) => string[] }
			).supportedValuesOf?.('timeZone');
			const list = values?.filter((z) => Info.isValidIANAZone(z)) ?? [];
			return list.includes('UTC') ? list : ['UTC', ...list];
		} catch {
			return ['UTC'];
		}
	}

	const list = supportedZones();
	const zones = $derived(
		value && Info.isValidIANAZone(value) && !list.includes(value) ? [value, ...list] : list
	);

	function onChange(e: Event) {
		value = (e.currentTarget as HTMLSelectElement).value;
	}
</script>

<select {...rest} {id} {name} {required} {disabled} class={selectClass} {value} onchange={onChange}>
	{#each zones as zone (zone)}
		<option value={zone}>{zone}</option>
	{/each}
</select>
