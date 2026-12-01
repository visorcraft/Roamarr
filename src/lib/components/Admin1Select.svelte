<script lang="ts">
	import { resolveFieldAria } from '$lib/fieldAria';

	/**
	 * State / province / territory select for countries that have GeoNames admin1 data.
	 * Visible select when options exist; while loading / on fetch error / SSR with a
	 * stored value, emit a hidden input so form posts do not wipe admin1Code.
	 * When the country has no subdivisions (ready + empty options), no field is sent
	 * and the bound value is cleared.
	 */
	let {
		countryCode = '',
		name = 'admin1Code',
		value = $bindable(''),
		errors = {},
		errorKey = [name] as string | string[],
		disabled = false,
		required = false,
		id = name,
		hint = '',
		label = 'State / province / territory',
		...rest
	}: {
		countryCode?: string;
		name?: string;
		value?: string;
		errors?: Record<string, string>;
		errorKey?: string | string[];
		disabled?: boolean;
		required?: boolean;
		id?: string;
		hint?: string;
		label?: string;
		[key: string]: unknown;
	} = $props();

	const aria = $derived(
		resolveFieldAria({ id, errors, errorKey, hint, describedBy: rest['aria-describedby'] })
	);
	const controlClass = $derived(`input ${aria.invalid ? 'input-error' : ''}`.trim());

	let options = $state<{ code: string; name: string }[]>([]);
	const normalizedCode = $derived((countryCode ?? '').toUpperCase());
	let loadedFor = '';
	let loadState: 'idle' | 'loading' | 'ready' | 'error' = 'idle';

	$effect(() => {
		const code = normalizedCode;
		if (!code || code.length !== 2) {
			options = [];
			loadedFor = '';
			loadState = 'idle';
			value = '';
			return;
		}
		if (loadedFor === code && loadState !== 'idle') return;

		options = [];
		loadedFor = code;
		loadState = 'loading';
		let cancelled = false;
		(async () => {
			try {
				const res = await fetch(`/api/admin1?country=${encodeURIComponent(code)}`);
				if (cancelled) return;
				if (!res.ok) {
					loadState = 'error';
					return;
				}
				const data = await res.json();
				if (cancelled) return;
				options = (data.admin1 ?? []) as { code: string; name: string }[];
				loadState = 'ready';
				// Clear selection only after a successful load for this country
				if (value && !options.some((o) => o.code === value)) {
					value = '';
				}
			} catch {
				if (!cancelled) {
					loadState = 'error';
				}
			}
		})();
		return () => {
			cancelled = true;
		};
	});
</script>

{#if options.length > 0}
	<div class="field">
		<label class="label" for={id}>{label}</label>
		<select
			{...rest}
			{id}
			{name}
			class={controlClass}
			bind:value
			{disabled}
			{required}
			aria-invalid={aria.invalid ? 'true' : undefined}
			aria-describedby={aria.describedBy}
		>
			<option value="">Select {label.toLowerCase()}</option>
			{#each options as o (o.code)}
				<option value={o.code}>{o.name}</option>
			{/each}
		</select>
		{#if hint}<p class="field-help" id={aria.hintId}>{hint}</p>{/if}
		{#each aria.errorPairs as p (p.id)}
			<p class="field-error" id={p.id}>{p.msg}</p>
		{/each}
	</div>
{:else if value && normalizedCode.length === 2}
	<!-- SSR, still loading, or fetch error: keep stored subdivision on form submit -->
	<input type="hidden" {name} {value} />
{/if}
