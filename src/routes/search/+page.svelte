<script lang="ts">
	import EmptyState from '$lib/components/EmptyState.svelte';
	import Icon from '$lib/components/Icon.svelte';
	import TripCard from '$lib/components/TripCard.svelte';
	import type { TripStatus } from '$lib/tripStatus';

	type SearchTrip = {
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

	type SearchHit = {
		entityType: string;
		entityId: number;
		title: string;
		body: string;
		href: string;
	};

	let {
		data
	}: {
		data: { trips: SearchTrip[]; hits?: SearchHit[]; semantic?: boolean; q?: string };
	} = $props();
	const hitCount = $derived(data.hits?.length ?? 0);
	const entityLabel = (type: string) => type.charAt(0).toUpperCase() + type.slice(1);
	const tripCount = $derived(data.trips.length);
	const hasResults = $derived(tripCount > 0 || hitCount > 0);
</script>

<header class="page-header">
	<div>
		<h1 class="page-title">Search Results</h1>
		{#if data.q}
			<p class="page-subtitle">
				{#if tripCount > 0 && hitCount > 0}
					{tripCount} trip{tripCount === 1 ? '' : 's'} · {hitCount}
					{data.semantic ? 'matching item' : 'place'}{hitCount === 1 ? '' : 's'}
				{:else if tripCount > 0}
					{tripCount} trip{tripCount === 1 ? '' : 's'} found
				{:else if hitCount > 0}
					{hitCount} {data.semantic ? 'matching item' : 'place'}{hitCount === 1 ? '' : 's'} found
				{:else}
					0 results found
				{/if}
				{#if data.semantic}
					<span class="badge badge-brand ml-2">Semantic</span>
				{/if}
			</p>
		{/if}
	</div>
</header>

{#if data.hits && hitCount > 0}
	<section class="mt-6">
		<h2 class="section-title">Matching items</h2>
		<ul class="card panel-list mt-3 p-3 sm:p-4">
			{#each data.hits as h (`${h.entityType}-${h.entityId}`)}
				<li>
					<a href={h.href} class="row-link block px-4 py-3">
						<div class="flex items-center gap-2">
							<span class="badge badge-slate">{entityLabel(h.entityType)}</span>
							<span class="font-medium">{h.title}</span>
						</div>
						{#if h.body}
							<p class="mt-1 line-clamp-2 text-sm muted">{h.body}</p>
						{/if}
					</a>
				</li>
			{/each}
		</ul>
	</section>
{/if}

{#if tripCount > 0}
	<section class="mt-6">
		<h2 class="section-title">Trips</h2>
		<div class="mt-3 grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
			{#each data.trips as t (t.id)}
				<TripCard trip={t} />
			{/each}
		</div>
	</section>
{/if}

{#if data.q && !hasResults}
	<EmptyState message={`No results found for "${data.q}".`}>
		{#snippet icon()}<Icon name="search" class="h-6 w-6" />{/snippet}
	</EmptyState>
{:else if !hasResults}
	<EmptyState message="Start typing to search your trips and places.">
		{#snippet icon()}<Icon name="search" class="h-6 w-6" />{/snippet}
	</EmptyState>
{/if}
