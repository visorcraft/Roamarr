<script lang="ts">
	import Icon from './Icon.svelte';
	import { m } from '$lib/paraglide/messages';
	import { resolveFieldAria } from '$lib/fieldAria';
	import {
		comboboxOptionId,
		createBlurCloseTimer,
		createDebouncedLookup,
		resolveComboboxKeydown
	} from '$lib/combobox';

	export interface AutocompleteSuggestion {
		id: number;
		label: string;
		secondary?: string | null;
	}

	let {
		name,
		label,
		value,
		valueId,
		placeholder = '',
		errors = {},
		errorKey = [name] as string | string[],
		disabled = false,
		required = false,
		hint = '',
		fetchSuggestions,
		textName,
		onselect,
		id = name,
		class: wrapClass = '',
		noResultsText = m.autocomplete_no_results(),
		...rest
	}: {
		name: string;
		label: string;
		value: string;
		valueId: string | number | null | undefined;
		placeholder?: string;
		errors?: Record<string, string>;
		errorKey?: string | string[];
		disabled?: boolean;
		required?: boolean;
		hint?: string;
		fetchSuggestions: (query: string) => Promise<AutocompleteSuggestion[]>;
		textName?: string;
		onselect?: (suggestion: AutocompleteSuggestion | null) => void;
		id?: string;
		class?: string;
		noResultsText?: string;
		[key: string]: unknown;
	} = $props();

	const aria = $derived(
		resolveFieldAria({ id, errors, errorKey, hint, describedBy: rest['aria-describedby'] })
	);

	let inputValue = $state('');
	let selectedId = $state<string>('');
	let selectedLabel = $state('');
	$effect(() => {
		inputValue = value;
		selectedId = valueId == null ? '' : String(valueId);
		selectedLabel = value;
	});
	let suggestions: AutocompleteSuggestion[] = $state([]);
	let open = $state(false);
	let activeIndex = $state(-1);

	const listboxId = $derived(`${name}-listbox`);
	const listboxVisible = $derived(open && suggestions.length > 0);
	const noResults = $derived(open && suggestions.length === 0);
	const clearable = $derived(Boolean(selectedLabel) && !required && !disabled);
	const inputClass = $derived(
		['input', aria.invalid ? 'input-error' : '', clearable ? 'pr-9' : ''].filter(Boolean).join(' ')
	);

	const blurClose = createBlurCloseTimer(() => {
		open = false;
	});

	const lookup = createDebouncedLookup<string>(async (query, isCurrent) => {
		if (typeof window === 'undefined') return;
		if (query.trim().length < 1) {
			suggestions = [];
			open = false;
			return;
		}
		try {
			const rows = await fetchSuggestions(query);
			if (!isCurrent()) return;
			suggestions = rows;
			open = true;
		} catch {
			if (!isCurrent()) return;
			suggestions = [];
			open = false;
		}
	});

	$effect(() => {
		activeIndex = open && suggestions.length > 0 ? 0 : -1;
	});

	// Keep the keyboard-highlighted option visible inside the capped, scrollable listbox.
	$effect(() => {
		if (!open || activeIndex < 0) return;
		document.getElementById(comboboxOptionId(name, activeIndex))?.scrollIntoView?.({ block: 'nearest' });
	});

	/** Drop the queued debounce and invalidate any in-flight lookup so it cannot repopulate the list. */
	function cancelPendingLookup() {
		lookup.cancel();
	}

	function selectOption(s: AutocompleteSuggestion) {
		cancelPendingLookup();
		inputValue = s.label;
		selectedId = String(s.id);
		selectedLabel = s.label;
		suggestions = [];
		open = false;
		activeIndex = -1;
		onselect?.(s);
	}

	function clearSelection() {
		cancelPendingLookup();
		inputValue = '';
		selectedId = '';
		selectedLabel = '';
		suggestions = [];
		open = false;
		onselect?.(null);
	}

	function onInput(next: string) {
		inputValue = next;
		selectedId = '';
		selectedLabel = '';
		onselect?.(null);
		lookup.schedule(next);
	}

	function onKeydown(event: KeyboardEvent) {
		const result = resolveComboboxKeydown(event, { open, activeIndex, count: suggestions.length });
		if (result.kind === 'ignore') return;
		if (result.preventDefault) event.preventDefault();
		if (result.kind === 'select') {
			selectOption(suggestions[result.index]);
			return;
		}
		open = result.open;
		activeIndex = result.activeIndex;
	}

	function onBlur() {
		cancelPendingLookup();
		blurClose.schedule();
	}

	function onFocus() {
		blurClose.cancel();
	}
</script>

<div class="field {wrapClass}">
	<label class="label" for={id}>{label}</label>
	<input
		type="hidden"
		name={name}
		value={selectedId}
	/>
	<div class="relative">
		<input
			{...rest}
			{id}
			name={textName}
			type="text"
			role="combobox"
			class={inputClass}
			autocomplete="off"
			aria-autocomplete="list"
			aria-expanded={open ? 'true' : 'false'}
			aria-controls={listboxVisible ? listboxId : undefined}
			aria-activedescendant={open && activeIndex >= 0 ? comboboxOptionId(name, activeIndex) : undefined}
			aria-invalid={aria.invalid ? 'true' : undefined}
			aria-describedby={aria.describedBy}
			{disabled}
			{required}
			{placeholder}
			value={inputValue}
			oninput={(e) => onInput(e.currentTarget.value)}
			onkeydown={onKeydown}
			onblur={onBlur}
			onfocus={onFocus}
		/>
		{#if clearable}
			<button
				type="button"
				class="icon-button icon-button-sm absolute top-1/2 right-2 -translate-y-1/2"
				onclick={clearSelection}
				aria-label={m.autocomplete_clear()}
			><Icon name="close" class="h-4 w-4" /></button>
		{/if}
		{#if listboxVisible}
			<ul
				id={listboxId}
				role="listbox"
				aria-label={label}
				class="absolute top-full left-0 z-20 mt-1 max-h-56 w-full overflow-auto rounded-md border border-line bg-[var(--theme-panel-solid)]"
			>
				{#each suggestions as s, i (s.id)}
					<li
						id={comboboxOptionId(name, i)}
						role="option"
						aria-selected={i === activeIndex ? 'true' : 'false'}
					>
						<button
							type="button"
							tabindex="-1"
							class="flex w-full flex-col px-3 py-2 text-left hover:bg-[var(--theme-option-hover)] {i === activeIndex
								? 'bg-[var(--theme-option-selected)] text-[var(--theme-strong)]'
								: ''}"
							onmouseenter={() => (activeIndex = i)}
							onmousedown={(e) => e.preventDefault()}
							onclick={() => selectOption(s)}
						>
							<span class="{i === activeIndex ? 'text-[var(--theme-strong)]' : 'text-ink'}">{s.label}</span>
							{#if s.secondary}
								<span class="text-xs text-readable">{s.secondary}</span>
							{/if}
						</button>
					</li>
				{/each}
			</ul>
		{/if}
		{#if noResults}
			<p
				aria-hidden="true"
				class="absolute top-full left-0 z-20 mt-1 w-full rounded-md border border-line bg-[var(--theme-panel-solid)] px-3 py-2 text-sm text-muted"
			>{noResultsText}</p>
		{/if}
	</div>
	{#if hint}<p class="field-help" id={aria.hintId}>{hint}</p>{/if}
	{#each aria.errorPairs as p (p.id)}
		<p class="field-error" id={p.id}>{p.msg}</p>
	{/each}
	<span class="sr-only" role="status">{noResults ? noResultsText : ''}</span>
</div>
