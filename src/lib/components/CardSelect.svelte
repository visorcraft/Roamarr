<script lang="ts">
	import { resolveFieldAria } from '$lib/fieldAria';
	import { m } from '$lib/paraglide/messages';

	let {
		cards,
		name,
		value,
		label = m.card_select_label(),
		errors = {},
		errorKey = [name] as string | string[],
		hint = '',
		disabled = false,
		required = false,
		id = name,
		class: wrapClass = '',
		...rest
	}: {
		cards: { id: number; nickname: string; network: string; last4: string | null }[];
		name: string;
		value?: number | null;
		label?: string;
		errors?: Record<string, string>;
		errorKey?: string | string[];
		hint?: string;
		disabled?: boolean;
		required?: boolean;
		id?: string;
		class?: string;
		[key: string]: unknown;
	} = $props();

	const aria = $derived(
		resolveFieldAria({ id, errors, errorKey, hint, describedBy: rest['aria-describedby'] })
	);
	const controlClass = $derived(`input ${aria.invalid ? 'input-error' : ''}`.trim());
</script>

<div class="field {wrapClass}">
	<label class="label" for={id}>{label}</label>
	<select
		{...rest}
		{id}
		{name}
		class={controlClass}
		{disabled}
		{required}
		aria-invalid={aria.invalid ? 'true' : undefined}
		aria-describedby={aria.describedBy}
	>
		<option value="" selected={!value}>{m.card_select_none()}</option>
		{#each cards as c (c.id)}
			<option value={c.id} selected={value === c.id}>
				{c.nickname}
				{#if c.network || c.last4}
					— {c.network}{c.last4 ? ` ····${c.last4}` : ''}
				{/if}
			</option>
		{/each}
	</select>
	{#if hint}<p class="field-help" id={aria.hintId}>{hint}</p>{/if}
	{#each aria.errorPairs as p (p.id)}
		<p class="field-error" id={p.id}>{p.msg}</p>
	{/each}
</div>
