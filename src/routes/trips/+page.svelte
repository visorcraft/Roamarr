<script lang="ts">
	import ConfirmModal from '$lib/components/ConfirmModal.svelte';
	import EmptyState from '$lib/components/EmptyState.svelte';
	import Icon from '$lib/components/Icon.svelte';
	import TripCard from '$lib/components/TripCard.svelte';
	import { parseTags } from '$lib/tags';
	import { TRIP_STATUSES, type TripStatus } from '$lib/tripStatus';

	let { data, form }: { data: { trips: { id: number; name: string; destinationCountryCode: string | null; destinationCityName: string | null; destinationCityLat: number | null; destinationCityLng: number | null; startDate: string; endDate: string; tags: string | string[]; archived?: boolean; favorite?: boolean; defaultVisibility?: string; isShared?: boolean; status: TripStatus }[]; q?: string; tag?: string; sort: string; order: string; filter: string; status?: TripStatus; completedHidden?: boolean }; form?: { error?: string } } = $props();
	let bulkMode = $state(false);
	let selectedIds = $state<number[]>([]);
	let confirmDeleteOpen = $state(false);
	let bulkForm = $state<HTMLFormElement | null>(null);
	let bulkDeleteSubmit = $state<HTMLButtonElement | null>(null);

	const ownedTripIds = $derived(data.trips.filter((t) => !t.isShared).map((t) => t.id));
	const visibleSelectedIds = $derived(selectedIds.filter((id) => ownedTripIds.includes(id)));
	const selectedCount = $derived(visibleSelectedIds.length);
	const allOwnedSelected = $derived(ownedTripIds.length > 0 && selectedCount === ownedTripIds.length);
	const deleteConfirmTitle = $derived(
		`Delete ${selectedCount} ${selectedCount === 1 ? 'trip' : 'trips'}?`
	);
	const deleteConfirmMessage = $derived(
		selectedCount === 1
			? 'Delete 1 trip? This permanently removes the trip and its files.'
			: `Delete ${selectedCount} trips? This permanently removes the trips and their files.`
	);

	function toggleSelect(id: number, checked: boolean) {
		if (checked) {
			if (!selectedIds.includes(id)) selectedIds = [...selectedIds, id];
		} else {
			selectedIds = selectedIds.filter((existing) => existing !== id);
		}
	}

	function toggleSelectAll() {
		selectedIds = allOwnedSelected ? [] : [...ownedTripIds];
	}

	function exitBulkMode() {
		bulkMode = false;
		selectedIds = [];
		confirmDeleteOpen = false;
	}

	function confirmBulkDelete() {
		confirmDeleteOpen = false;
		bulkForm?.requestSubmit(bulkDeleteSubmit ?? undefined);
	}

	const isDefaultList = $derived(data.filter === 'active' && !data.status && !data.q && !data.tag);

	type TripFilter = 'active' | 'archived' | 'favorites';

	function searchHref(
		overrides: { status?: TripStatus | null; filter?: TripFilter; tag?: string | null } = {}
	) {
		const params = new URLSearchParams();
		if (data.q) params.set('q', data.q);
		const tag = overrides.tag !== undefined ? overrides.tag : data.tag;
		if (tag) params.set('tag', tag);
		if (data.sort && data.sort !== 'startDate') params.set('sort', data.sort);
		if (data.order && data.order !== 'asc') params.set('order', data.order);
		const filter = overrides.filter !== undefined ? overrides.filter : data.filter;
		if (filter && filter !== 'active') params.set('filter', filter);
		const status = overrides.status !== undefined ? overrides.status : data.status;
		if (status) params.set('status', status);
		const s = params.toString();
		return s ? `?${s}` : '/trips';
	}

	const emptyMessage = $derived(
		data.filter === 'archived'
			? 'No archived trips.'
			: data.filter === 'favorites'
				? 'No favorite trips.'
				: data.status
					? 'No trips with that status.'
					: data.completedHidden
						? 'No current trips. Completed trips are under the Completed status.'
						: data.q || data.tag
							? 'No trips match that search.'
							: 'No trips yet — plan your first one.'
	);
	const emptyAction = $derived(
		isDefaultList && !data.completedHidden
			? { href: '/trips/new', label: 'Create a trip' }
			: data.completedHidden
				? { href: searchHref({ status: 'completed' }), label: 'View completed' }
				: null
	);

	const allTags = $derived(
		Array.from(
			new Set(data.trips.flatMap((t) => parseTags(t.tags).map((x) => x.toLowerCase())))
		).sort()
	);
	const activeTagLower = $derived(data.tag?.trim().toLowerCase() ?? '');

	const statusBadge: Record<TripStatus, string> = {
		planning: 'badge-slate',
		booked: 'badge-brand',
		active: 'badge-green',
		completed: 'badge-amber'
	};

	const statusLabel: Record<TripStatus, string> = {
		planning: 'Planning',
		booked: 'Booked',
		active: 'Active',
		completed: 'Completed'
	};
</script>

<header class="page-header">
	<div>
		<h1 class="page-title">Trips</h1>
		<p class="page-subtitle">
			{data.trips.length} trip{data.trips.length === 1 ? '' : 's'}{isDefaultList ? ' planned' : ''}
		</p>
	</div>
	<div class="flex flex-wrap gap-2">
		<a href="/trips/merge" class="btn btn-ghost">
			<Icon name="link" class="h-4 w-4" />
			Merge
		</a>
		<a href="/trips/import" class="btn btn-ghost">
			<Icon name="import" class="h-4 w-4" />
			Import
		</a>
		<a href="/trips/export" class="btn btn-ghost">
			<Icon name="export" class="h-4 w-4" />
			Export
		</a>
		<a href="/trips/new" class="btn btn-primary">
			<Icon name="plus" class="h-4 w-4" />
			New trip
		</a>
	</div>
</header>

<form method="GET" action="/trips" class="mt-6 flex flex-wrap items-end gap-3">
	{#if data.filter && data.filter !== 'active'}
		<input type="hidden" name="filter" value={data.filter} />
	{/if}
	{#if data.status}
		<input type="hidden" name="status" value={data.status} />
	{/if}
	<label class="field flex-1 min-w-[12rem]">
		<span class="label">Search</span>
		<input type="search" name="q" value={data.q ?? ''} placeholder="Trip, destination, or segment" class="input" />
	</label>
	<label class="field min-w-[8rem]">
		<span class="label">Tag</span>
		<input type="text" name="tag" value={data.tag ?? ''} placeholder="e.g. work" class="input" />
	</label>
	<label class="field min-w-[8rem]">
		<span class="label">Sort by</span>
		<select name="sort" value={data.sort} class="input">
			<option value="startDate">Start date</option>
			<option value="name">Name</option>
			<option value="createdAt">Created</option>
		</select>
	</label>
	<label class="field min-w-[7rem]">
		<span class="label">Order</span>
		<select name="order" value={data.order} class="input">
			<option value="asc">Ascending</option>
			<option value="desc">Descending</option>
		</select>
	</label>
	<button type="submit" class="btn btn-primary">Apply</button>
</form>

<div class="mt-4 flex flex-wrap gap-2">
	<a href={searchHref({ filter: 'active' })} class="btn btn-sm {data.filter === 'active' ? 'btn-primary' : 'btn-ghost'}">Active</a>
	<a href={searchHref({ filter: 'archived' })} class="btn btn-sm {data.filter === 'archived' ? 'btn-primary' : 'btn-ghost'}">Archived</a>
	<a href={searchHref({ filter: 'favorites' })} class="btn btn-sm {data.filter === 'favorites' ? 'btn-primary' : 'btn-ghost'}">Favorites</a>
</div>

<div class="mt-3 flex flex-wrap gap-2">
	<a href={searchHref({ status: null })} class="badge {data.status ? 'badge-slate' : 'badge-brand'}">All statuses</a>
	{#each TRIP_STATUSES as status}
		<a href={searchHref({ status })} class="badge {data.status === status ? statusBadge[status] : 'badge-slate'}">{statusLabel[status]}</a>
	{/each}
</div>

{#if allTags.length}
	<div class="mt-3 flex flex-wrap gap-1.5">
		{#each allTags as tag}
			{@const active = activeTagLower === tag.toLowerCase()}
			<a
				href={searchHref({ tag: active ? null : tag })}
				class="badge text-xs {active ? 'badge-brand' : 'badge-slate'}"
				aria-current={active ? 'true' : undefined}
			>{tag}</a>
		{/each}
	</div>
{/if}

{#if form?.error}<p class="notice notice-error mt-4">{form.error}</p>{/if}

{#if data.trips.length}
	<form method="POST" class="mt-6" bind:this={bulkForm}>
		<div class="mb-3 flex flex-wrap items-center justify-between gap-3">
			<div class="flex flex-wrap items-center gap-2">
				{#if bulkMode}
					<button type="button" class="btn btn-secondary" onclick={exitBulkMode}>Done</button>
					<button
						type="button"
						class="btn btn-ghost"
						disabled={ownedTripIds.length === 0}
						onclick={toggleSelectAll}
					>
						{allOwnedSelected ? 'Clear' : 'Select all'}
					</button>
					<span class="text-sm muted">{selectedCount} selected</span>
					<button formaction="?/favorite" class="btn btn-secondary" disabled={selectedCount === 0}>Favorite</button>
					<button formaction="?/archive" class="btn btn-secondary" disabled={selectedCount === 0}>Archive</button>
					<button formaction="?/unfavorite" class="btn btn-secondary" disabled={selectedCount === 0}>Unfavorite</button>
					<button formaction="?/unarchive" class="btn btn-secondary" disabled={selectedCount === 0}>Unarchive</button>
					<button
						type="button"
						class="btn btn-danger"
						disabled={selectedCount === 0}
						onclick={() => {
							if (selectedCount > 0) confirmDeleteOpen = true;
						}}
					>
						Delete
					</button>
					<button
						type="submit"
						formaction="?/delete"
						hidden
						tabindex="-1"
						aria-hidden="true"
						bind:this={bulkDeleteSubmit}
					></button>
				{:else}
					<button type="button" class="btn btn-ghost" onclick={() => (bulkMode = true)}>
						<Icon name="check" class="h-4 w-4" />
						Bulk actions
					</button>
				{/if}
			</div>
		</div>
		<div class="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
			{#each data.trips as t (t.id)}
				<TripCard
					trip={t}
					showCheckbox={bulkMode}
					selected={visibleSelectedIds.includes(t.id)}
					onToggleSelect={toggleSelect}
				/>
			{/each}
		</div>
	</form>
	<ConfirmModal
		bind:open={confirmDeleteOpen}
		title={deleteConfirmTitle}
		message={deleteConfirmMessage}
		confirmLabel="Delete"
		onconfirm={confirmBulkDelete}
		oncancel={() => {
			confirmDeleteOpen = false;
		}}
	/>
{:else}
	<EmptyState
		message={emptyMessage}
		actionHref={emptyAction?.href}
		actionLabel={emptyAction?.label}
	>
		{#snippet icon()}<Icon name="trips" class="h-6 w-6" />{/snippet}
	</EmptyState>
{/if}
