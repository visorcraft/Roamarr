<script lang="ts">
	import Icon from './Icon.svelte';
	import { formatDate as formatIsoDate } from '$lib/dateFormat';
	import { useDateFormat } from '$lib/dateFormatContext.svelte';
	import { parseTags } from '$lib/tags';
	import { formatDestination } from '$lib/tripDestination';
	import { tripStatusBadge } from '$lib/tripStatus';
	import { visibilityBadgeClass } from '$lib/visibility';
	import type { TripStatus } from '$lib/tripStatus';

	let {
		trip,
		showCheckbox = false,
		selected = false,
		onToggleSelect
	}: {
		trip: {
			id: number;
			name: string;
			destinationCountryCode?: string | null;
			destinationCityName?: string | null;
			destinationCityLat?: number | null;
			destinationCityLng?: number | null;
			startDate?: string | null;
			endDate?: string | null;
			tags: string | string[];
			archived?: boolean;
			favorite?: boolean;
			defaultVisibility?: string | null;
			isShared?: boolean;
			status: TripStatus;
		};
		showCheckbox?: boolean;
		selected?: boolean;
		onToggleSelect?: (id: number, checked: boolean) => void;
	} = $props();

	const { formatDate } = (() => {
		try {
			return useDateFormat();
		} catch {
			// Server `getContext` throws when this component is mounted without SSR context.
			return { formatDate: (iso: string | null | undefined) => formatIsoDate(iso) };
		}
	})();

	const destinationLabel = $derived(
		formatDestination(trip.destinationCityName, trip.destinationCountryCode)
	);

	const status = $derived(tripStatusBadge(trip.status));
	const visClass = $derived(visibilityBadgeClass(trip.defaultVisibility ?? 'private'));
</script>

<div class="card group relative flex flex-col gap-3 p-5">
	<a
		href={`/trips/${trip.id}`}
		aria-label={trip.name}
		class="absolute inset-0 z-0 rounded-[inherit]"
	></a>
	{#if showCheckbox && !trip.isShared}
		<input
			type="checkbox"
			name="selected"
			value={trip.id}
			aria-label={`Select ${trip.name}`}
			class="checkbox absolute top-4 right-4 z-10"
			checked={onToggleSelect ? selected : undefined}
			onclick={(e) => e.stopPropagation()}
			onchange={(e) => onToggleSelect?.(trip.id, e.currentTarget.checked)}
		/>
	{/if}
	<div class="flex flex-col gap-3 {showCheckbox && !trip.isShared ? 'pr-7' : ''}">
		<div class="flex items-start justify-between gap-3">
			<h2 class="section-title">
				{#if trip.favorite}
					<span class="inline-flex items-center gap-1.5">
						<Icon name="star" class="h-4 w-4 fill-current text-[var(--theme-readable-warning)]" />
						<span class="sr-only">Favorite</span>
						{trip.name}
					</span>
				{:else}
					{trip.name}
				{/if}
			</h2>
			<div class="flex shrink-0 flex-wrap justify-end gap-1.5">
				<span class="badge {status.class} capitalize">{status.label}</span>
				{#if trip.isShared}
					<span class="badge badge-brand">Shared</span>
				{:else}
					<span class="badge {visClass} capitalize">{trip.defaultVisibility || 'private'}</span>
				{/if}
			</div>
		</div>
		{#if destinationLabel}
			<p class="flex items-center gap-1.5 text-sm text-[var(--theme-readable-muted)]">
				<Icon name="location" class="h-4 w-4 text-[var(--theme-readable-muted)]" />
				{destinationLabel}
			</p>
		{/if}
		{#if parseTags(trip.tags).length}
			<div class="flex flex-wrap gap-1.5">
				{#each parseTags(trip.tags) as tag}
					<span class="badge badge-slate text-xs">{tag}</span>
				{/each}
			</div>
		{/if}
		{#if trip.startDate || trip.endDate}
			<p class="mt-auto inline-flex items-center gap-1.5 font-mono text-xs text-[var(--theme-readable-muted)]">
				<span class="leading-none">{trip.startDate ? formatDate(trip.startDate) : '—'}</span>
				<Icon name="arrow-right" class="h-3.5 w-3.5 shrink-0" />
				<span class="leading-none">{trip.endDate ? formatDate(trip.endDate) : '—'}</span>
			</p>
		{/if}
	</div>
</div>
