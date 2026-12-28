<script lang="ts">
	import EmptyState from '$lib/components/EmptyState.svelte';
	import Icon from '$lib/components/Icon.svelte';
	import MarkdownText from '$lib/components/MarkdownText.svelte';
	import Modal from '$lib/components/Modal.svelte';
	import ConfirmButton from '$lib/components/ConfirmButton.svelte';
	import TextField from '$lib/components/TextField.svelte';
	import TextAreaField from '$lib/components/TextAreaField.svelte';
	import SelectField from '$lib/components/SelectField.svelte';
	import CityAutocomplete from '$lib/components/segments/CityAutocomplete.svelte';
	import PlacesMap from '$lib/components/PlacesMap.svelte';
	import Gallery from '$lib/components/Gallery.svelte';
	import { COUNTRIES } from '$lib/countries';
	import { enhance } from '$app/forms';
	import { onDestroy, untrack } from 'svelte';
	import type { PageData, ActionData, SubmitFunction } from './$types';
	import { m } from '$lib/paraglide/messages';

	let { data, form }: { data: PageData; form?: ActionData } = $props();

	let selectedPlaceId = $state<number | null>(null);
	let highlightTimer: ReturnType<typeof setTimeout> | undefined;
	onDestroy(() => clearTimeout(highlightTimer));

	function selectPlace(id: number) {
		selectedPlaceId = id;
		clearTimeout(highlightTimer);
		highlightTimer = setTimeout(() => (selectedPlaceId = null), 3000);
		const el = document.getElementById(`place-${id}`);
		el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
		el?.focus({ preventScroll: true });
	}

	interface SearchResult {
		name: string;
		displayName: string;
		lat: number;
		lng: number;
	}

	interface PlaceFormState {
		id: number | null;
		name: string;
		categoryId: string;
		address: string;
		countryCode: string;
		cityName: string;
		cityLat: number | null;
		cityLng: number | null;
		lat: string;
		lng: string;
		durationMin: string;
		price: string;
		description: string;
		status: 'planned' | 'visited';
		favorite: boolean;
		hasLinkedCity: boolean;
		clearCity: boolean;
	}

	function emptyForm(): PlaceFormState {
		return {
			id: null,
			name: '',
			categoryId: '',
			address: '',
			countryCode: '',
			cityName: '',
			cityLat: null,
			cityLng: null,
			lat: '',
			lng: '',
			durationMin: '',
			price: '',
			description: '',
			status: 'planned',
			favorite: false,
			hasLinkedCity: false,
			clearCity: false
		};
	}

	function isSavePlaceAction(current: unknown): current is {
		action: 'savePlace';
		error?: string;
		errors?: Record<string, string>;
		values?: Record<string, unknown>;
	} {
		if (!current || typeof current !== 'object') return false;
		const record = current as { action?: unknown; errors?: unknown; error?: unknown };
		return record.action === 'savePlace' && Boolean(record.errors || record.error);
	}

	function isSavePlaceFailure(current: unknown): current is {
		action: 'savePlace';
		error?: string;
		errors?: Record<string, string>;
		values?: Record<string, unknown>;
	} {
		return isSavePlaceAction(current) && Boolean(current.errors);
	}

	function postedId(raw: unknown): number | null {
		if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0) return raw;
		if (typeof raw === 'string' && raw.trim()) {
			const n = Number(raw);
			if (Number.isInteger(n) && n > 0) return n;
		}
		return null;
	}

	function postedCoord(raw: unknown): number | null {
		if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
		if (typeof raw === 'string' && raw.trim()) {
			const n = Number(raw);
			if (Number.isFinite(n)) return n;
		}
		return null;
	}

	function asText(raw: unknown): string {
		if (typeof raw === 'string') return raw;
		return raw == null ? '' : String(raw);
	}

	function stateFromSaveFailure(
		current: { values?: Record<string, unknown> },
		places: PageData['places']
	): PlaceFormState {
		const values = current.values ?? {};
		const id = postedId(values.id);
		return {
			id,
			name: asText(values.name),
			categoryId: asText(values.categoryId),
			address: asText(values.address),
			countryCode: asText(values.countryCode),
			cityName: asText(values.cityName),
			cityLat: postedCoord(values.cityLat),
			cityLng: postedCoord(values.cityLng),
			lat: asText(values.lat),
			lng: asText(values.lng),
			durationMin: asText(values.durationMin),
			price: asText(values.price),
			description: asText(values.description),
			status: values.status === 'visited' ? 'visited' : 'planned',
			favorite: values.favorite === 'on' || values.favorite === 'true' || values.favorite === '1' || values.favorite === true,
			hasLinkedCity: id != null && places.find((p) => p.id === id)?.cityId != null,
			clearCity: values.clearCity === '1' || values.clearCity === 'on' || values.clearCity === 'true' || values.clearCity === true
		};
	}

	let dialogOpen = $state(untrack(() => isSavePlaceAction(form)));
	let namePrefilled = $state(false);
	let formState = $state<PlaceFormState>(
		untrack(() => {
			const current = form;
			return isSavePlaceAction(current) && current.values
				? stateFromSaveFailure(current, data.places)
				: emptyForm();
		})
	);
	let modalErrorDismissed = $state(false);

	$effect(() => {
		const current = form;
		if (!isSavePlaceAction(current)) return;
		modalErrorDismissed = false;
		dialogOpen = true;
		namePrefilled = false;
		if (current.values) {
			formState = stateFromSaveFailure(current, untrack(() => data.places));
		}
	});
	let galleryOpenFor = $state<number | null>(null);
	let linksOpenFor = $state<number | null>(null);
	let editingLink = $state<{
		placeId: number;
		linkId: number;
		label: string;
		url: string;
		notes: string;
	} | null>(null);

	function toggleGallery(placeId: number) {
		galleryOpenFor = galleryOpenFor === placeId ? null : placeId;
	}

	function toggleLinks(placeId: number) {
		linksOpenFor = linksOpenFor === placeId ? null : placeId;
		editingLink = null;
	}

	type PlaceLinkItem = PageData['linksByPlace'][number][number];

	function startEditLink(placeId: number, link: PlaceLinkItem) {
		editingLink = {
			placeId,
			linkId: link.id,
			label: link.label,
			url: link.url,
			notes: link.notes ?? ''
		};
	}

	/** Group a place's links by URL hostname (TripIt-style domain groups). */
	function groupLinksByDomain(links: PlaceLinkItem[] | undefined): [string, PlaceLinkItem[]][] {
		const groups = new Map<string, PlaceLinkItem[]>();
		for (const link of links ?? []) {
			let host = link.url;
			try {
				host = new URL(link.url).hostname;
			} catch {
				// URLs are validated server-side; fall back to the raw value.
			}
			const list = groups.get(host) ?? [];
			list.push(link);
			groups.set(host, list);
		}
		return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));
	}

	function openCreate() {
		modalErrorDismissed = true;
		formState = emptyForm();
		namePrefilled = false;
		searchResults = [];
		searchError = '';
		searchWarning = '';
		searchQuery = '';
		dialogOpen = true;
	}

	function openEdit(place: PageData['places'][number]) {
		modalErrorDismissed = true;
		const city = place.cityId != null ? data.citiesById?.[place.cityId] : undefined;
		formState = {
			id: place.id,
			name: place.name,
			categoryId: place.categoryId != null ? String(place.categoryId) : '',
			address: place.address ?? '',
			countryCode: city?.countryCode ?? '',
			cityName: city?.name ?? '',
			cityLat: city?.lat ?? null,
			cityLng: city?.lng ?? null,
			lat: place.lat != null ? String(place.lat) : '',
			lng: place.lng != null ? String(place.lng) : '',
			durationMin: place.durationMin != null ? String(place.durationMin) : '',
			price: place.priceCents != null ? (place.priceCents / 100).toString() : '',
			description: place.description ?? '',
			status: place.status,
			favorite: place.favorite,
			hasLinkedCity: place.cityId != null,
			clearCity: false
		};
		namePrefilled = false;
		searchResults = [];
		searchError = '';
		searchWarning = '';
		searchQuery = '';
		dialogOpen = true;
	}

	let searchQuery = $state('');
	let searchResults = $state<SearchResult[]>([]);
	let searchError = $state('');
	let searchWarning = $state('');
	let searching = $state(false);

	async function runSearch() {
		const q = searchQuery.trim();
		if (q.length < 2) return;
		searching = true;
		searchError = '';
		searchWarning = '';
		try {
			const res = await fetch(`/api/places/search?q=${encodeURIComponent(q)}`);
			const body = (await res.json()) as { results: SearchResult[]; error?: string; warning?: string | null };
			searchResults = body.results ?? [];
			searchError = body.error ?? '';
			searchWarning = body.warning ?? '';
		} catch {
			searchResults = [];
			searchError = m.places_lookup_unavailable();
		} finally {
			searching = false;
		}
	}

	function applyResult(r: SearchResult) {
		if (!formState.name.trim() || namePrefilled) {
			formState.name = r.name;
			namePrefilled = true;
		}
		formState.address = r.displayName;
		formState.lat = String(r.lat);
		formState.lng = String(r.lng);
		searchResults = [];
	}

	function externalMapHref(lat: number, lng: number, provider: string | undefined): string {
		if (provider === 'google') {
			return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${lat},${lng}`)}`;
		}
		return `https://www.openstreetmap.org/?mlat=${encodeURIComponent(String(lat))}&mlon=${encodeURIComponent(String(lng))}#map=15/${encodeURIComponent(String(lat))}/${encodeURIComponent(String(lng))}`;
	}

	const categoryById = $derived(new Map(data.categories.map((c) => [c.id, c])));

	function filterHref(extra: Record<string, string>): string {
		const params = new URLSearchParams();
		if (data.filters.categoryId != null) params.set('category', String(data.filters.categoryId));
		if (data.filters.status) params.set('status', data.filters.status);
		if (data.filters.favorite) params.set('favorite', '1');
		if (data.filters.q) params.set('q', data.filters.q);
		for (const [k, v] of Object.entries(extra)) {
			if (v) params.set(k, v);
			else params.delete(k);
		}
		const qs = params.toString();
		return qs ? `/places?${qs}` : '/places';
	}

	const currentReturnTo = $derived(filterHref({}));
	const fieldErrors = $derived(
		!modalErrorDismissed && isSavePlaceFailure(form) ? (form.errors ?? {}) : {}
	);
	const savePlaceError = $derived(
		!modalErrorDismissed && isSavePlaceAction(form) ? (form.error ?? '') : ''
	);

	const enhanceSavePlace: SubmitFunction = () => {
		return async ({ result, update }) => {
			if (result.type === 'redirect' || result.type === 'success') {
				dialogOpen = false;
				await update();
				return;
			}
			if (result.type === 'failure') {
				dialogOpen = true;
				await update({ reset: false });
				return;
			}
			await update();
		};
	};

	const enhancePreserve: SubmitFunction = () => {
		return async ({ result, update }) => {
			if (result.type === 'redirect' || result.type === 'success') {
				await update();
				return;
			}
			await update({ reset: false });
		};
	};

	const enhanceSaveLink: SubmitFunction = () => {
		return async ({ result, update }) => {
			if (result.type === 'redirect' || result.type === 'success') {
				editingLink = null;
				await update();
				return;
			}
			await update({ reset: false });
		};
	};

	let editingCategory = $state<{ id: number; name: string; color: string } | null>(null);

	const enhanceUpdateCategory: SubmitFunction = () => {
		return async ({ result, update }) => {
			if (result.type === 'redirect' || result.type === 'success') {
				editingCategory = null;
				await update();
				return;
			}
			await update({ reset: false });
		};
	};

	const hasActiveFilters = $derived(
		Boolean(
			data.filters.q ||
				data.filters.status ||
				data.filters.favorite ||
				data.filters.categoryId != null
		)
	);
	const emptyMessage = $derived(
		hasActiveFilters ? m.places_empty_filtered() : m.places_empty()
	);
</script>

<header class="page-header">
	<div>
		<h1 class="page-title">{m.page_title_places()}</h1>
		<p class="page-subtitle">{m.places_subtitle()}</p>
	</div>
	<div class="flex items-center gap-2">
		<a href="/places/import" class="btn btn-secondary">
			<Icon name="import" class="h-4 w-4" />{m.places_import()}
		</a>
		<button type="button" class="btn btn-primary" onclick={openCreate}>
			<Icon name="plus" class="h-4 w-4" />{m.places_add()}
		</button>
	</div>
</header>

<section class="card mt-6 p-5 sm:p-6">
	<form method="GET" action="/places" class="flex flex-wrap items-end gap-3">
		<div class="field min-w-48 flex-1">
			<label class="label" for="places-q">{m.places_filter_search_label()}</label>
			<input id="places-q" name="q" class="input" type="search" value={data.filters.q} placeholder={m.places_filter_search_placeholder()} />
		</div>
		<div class="field">
			<label class="label" for="places-status">{m.places_status_label()}</label>
			<select id="places-status" name="status" class="input" value={data.filters.status ?? ''}>
				<option value="">{m.places_status_all()}</option>
				<option value="planned">{m.places_status_planned()}</option>
				<option value="visited">{m.places_status_visited()}</option>
			</select>
		</div>
		<label class="checkbox-label pb-2">
			<input type="checkbox" name="favorite" value="1" class="checkbox" checked={data.filters.favorite} />
			{m.places_favorites_only()}
		</label>
		{#if data.filters.categoryId != null}
			<input type="hidden" name="category" value={data.filters.categoryId} />
		{/if}
		<button type="submit" class="btn btn-secondary"><Icon name="search" class="h-4 w-4" />{m.places_filter_submit()}</button>
	</form>
	<div class="mt-3 flex flex-wrap gap-2">
		<a
			href={filterHref({ category: '' })}
			class="badge badge-compact {data.filters.categoryId == null ? 'badge-brand' : 'badge-slate'}"
		>{m.places_all_categories()}</a>
		{#each data.categories as c (c.id)}
			<a
				href={filterHref({ category: String(c.id) })}
				class="badge badge-compact {data.filters.categoryId === c.id ? 'badge-brand' : 'badge-slate'}"
			>
				<span class="inline-block h-2 w-2 rounded-full" style:background-color={c.color}></span>
				{c.name}
			</a>
		{/each}
	</div>
</section>

{#if data.map}
	<section class="mt-6" hidden={data.markers.length === 0 && data.gpxTracks.length === 0}>
		<PlacesMap
			markers={data.markers}
			tileUrls={data.map.tileUrls}
			attribution={data.map.attribution}
			tracks={data.gpxTracks}
			onSelectPlace={selectPlace}
		/>
	</section>
{/if}

{#if form?.error && !isSavePlaceAction(form)}
	<div class="notice notice-error mt-6" role="alert">{form.error}</div>
{/if}
{#if data.places.length === 0}
	<EmptyState
		message={emptyMessage}
		actionHref={hasActiveFilters ? '/places' : undefined}
		actionLabel={hasActiveFilters ? m.places_clear_filters() : m.places_add()}
		onAction={hasActiveFilters ? undefined : openCreate}
	>
		{#snippet icon()}<Icon name="location" class="h-6 w-6" />{/snippet}
	</EmptyState>
{:else}
	<section class="card mt-6 p-5 sm:p-6">
		<ul class="divide-y divide-(--theme-line)">
			{#each data.places as place (place.id)}
				{@const category = place.categoryId != null ? categoryById.get(place.categoryId) : undefined}
				{@const photoCount = data.galleries[place.id]?.length ?? 0}
				{@const linkCount = data.linksByPlace[place.id]?.length ?? 0}
				<li
					id={`place-${place.id}`}
					tabindex="-1"
					class="flex flex-wrap items-center gap-3 py-3 scroll-mt-24 transition-[background-color,box-shadow] motion-reduce:transition-none focus:outline-none {selectedPlaceId === place.id ? 'rounded-md bg-(--theme-active) px-2 -mx-2 ring-2 ring-(--theme-brand)' : ''}"
				>
					<span
						class="inline-block h-3 w-3 shrink-0 rounded-full"
						style:background-color={category?.color ?? '#64748b'}
						title={category?.name ?? m.places_uncategorized()}
						role={category ? undefined : 'img'}
						aria-label={category ? undefined : m.places_uncategorized()}
						aria-hidden={category ? 'true' : undefined}
					></span>
					<div class="min-w-0 flex-1">
						<div class="flex flex-wrap items-center gap-2">
							<span class="font-medium">{place.name}</span>
							{#if place.favorite}
								<span class="inline-flex items-center">
									<Icon name="star" class="h-4 w-4 fill-current text-[var(--theme-readable-warning)]" />
									<span class="sr-only">{m.places_favorite()}</span>
								</span>
							{/if}
							<span class="badge badge-compact {place.status === 'visited' ? 'badge-green' : 'badge-slate'}">
								{place.status === 'visited' ? m.places_status_visited() : m.places_status_planned()}
							</span>
							{#if category}<span class="badge badge-compact badge-slate">{category.name}</span>{/if}
							{#if place.durationMin != null}
								<span class="badge badge-compact badge-slate">{m.places_duration_badge({ minutes: place.durationMin })}</span>
							{/if}
							{#if place.priceCents != null}
								<span class="badge badge-compact badge-slate">{place.priceCents === 0 ? m.places_price_free() : (place.priceCents / 100).toFixed(2)}</span>
							{/if}
						</div>
						{#if place.address}<p class="truncate muted">{place.address}</p>{/if}
						{#if place.description}<MarkdownText text={place.description} class="mt-1 muted" />{/if}
					</div>
					<div class="flex items-center gap-2">
						{#if place.lat != null && place.lng != null}
							<a
								href={externalMapHref(place.lat, place.lng, data.placeSearchProvider)}
								target="_blank"
								rel="noopener noreferrer"
								title={m.places_open_on_map()}
								aria-label={m.places_open_on_map_named({ name: place.name })}
								class="btn btn-ghost btn-sm"
							>
								<Icon name="location" class="h-4 w-4" />
							</a>
						{/if}
						<button
							type="button"
							class="btn btn-ghost btn-sm"
							onclick={() => toggleGallery(place.id)}
							title={m.places_photos()}
							aria-expanded={galleryOpenFor === place.id}
							aria-label={m.places_photos_named({ count: photoCount, name: place.name })}
						>
							<Icon name="image" class="h-4 w-4" />
							<span class="text-xs">{photoCount}</span>
						</button>
						<button
							type="button"
							class="btn btn-ghost btn-sm"
							onclick={() => toggleLinks(place.id)}
							title={m.places_links()}
							aria-expanded={linksOpenFor === place.id}
							aria-label={m.places_links_named({ count: linkCount, name: place.name })}
						>
							<Icon name="link" class="h-4 w-4" />
							<span class="text-xs">{linkCount}</span>
						</button>
						{#if place.gpxAttachmentId != null}
							<a
								href={`/places/${place.id}/gpx`}
								class="btn btn-ghost btn-sm"
								title={m.places_gpx_download()}
								aria-label={m.places_gpx_download_named({ name: place.name })}
								download
							>
								<Icon name="download" class="h-4 w-4" />
							</a>
							<form method="POST" action="?/removeGpx" use:enhance={enhancePreserve}>
								<input type="hidden" name="id" value={place.id} />
								<input type="hidden" name="returnTo" value={currentReturnTo} />
								<ConfirmButton
									class="btn btn-ghost btn-sm btn-ghost-danger"
									title={m.places_gpx_remove()}
									aria-label={m.places_gpx_remove_named({ name: place.name })}
									message={m.places_gpx_remove_confirm({ name: place.name })}
									confirmLabel={m.places_gpx_remove_confirm_label()}
								>
									<Icon name="close" class="h-3.5 w-3.5" /><span class="text-xs font-semibold">GPX</span>
								</ConfirmButton>
							</form>
						{:else}
							<form method="POST" action="?/uploadGpx" enctype="multipart/form-data" use:enhance={enhancePreserve}>
								<input type="hidden" name="id" value={place.id} />
								<input type="hidden" name="returnTo" value={currentReturnTo} />
								<label class="btn btn-ghost btn-sm cursor-pointer focus-within:ring-2 focus-within:ring-(--theme-brand) focus-within:ring-offset-2 focus-within:ring-offset-canvas" title={m.places_gpx_attach()}>
									<Icon name="upload" class="h-4 w-4" />
									<span class="sr-only">{m.places_gpx_attach()}</span>
									<input
										type="file"
										name="file"
										accept=".gpx,application/gpx+xml"
										class="sr-only"
										onchange={(e) => e.currentTarget.form?.requestSubmit()}
									/>
								</label>
							</form>
						{/if}
						<form method="POST" action="?/toggleFavorite" use:enhance={enhancePreserve}>
							<input type="hidden" name="id" value={place.id} />
							<input type="hidden" name="returnTo" value={currentReturnTo} />
							<button type="submit" class="btn btn-ghost btn-sm {place.favorite ? 'text-[var(--theme-readable-warning)]' : ''}" aria-label={m.places_favorite_named({ name: place.name })} aria-pressed={place.favorite} title={place.favorite ? m.places_favorite_remove() : m.places_favorite_add()}>
								<Icon name="star" class={`h-4 w-4 ${place.favorite ? 'fill-current' : ''}`} />
							</button>
						</form>
						<form method="POST" action="?/toggleVisited" use:enhance={enhancePreserve}>
							<input type="hidden" name="id" value={place.id} />
							<input type="hidden" name="returnTo" value={currentReturnTo} />
							<button type="submit" class="btn btn-ghost btn-sm {place.status === 'visited' ? 'text-[var(--theme-readable-success)]' : ''}" aria-label={m.places_visited_named({ name: place.name })} aria-pressed={place.status === 'visited'} title={place.status === 'visited' ? m.places_mark_planned() : m.places_mark_visited()}>
								<Icon name="check" class="h-4 w-4" />
							</button>
						</form>
						<button type="button" class="btn btn-ghost btn-sm" onclick={() => openEdit(place)} aria-label={m.places_edit_named({ name: place.name })} title={m.places_edit()}>
							<Icon name="edit" class="h-4 w-4" />
						</button>
						<form method="POST" action="?/deletePlace" use:enhance={enhancePreserve}>
							<input type="hidden" name="id" value={place.id} />
							<input type="hidden" name="returnTo" value={currentReturnTo} />
							<ConfirmButton
								class="icon-button icon-button-danger"
								title={m.places_delete_title()}
								aria-label={m.places_delete_named({ name: place.name })}
								message={m.places_delete_confirm({ name: place.name })}
								confirmLabel={m.places_delete()}
							>
								<Icon name="close" class="h-4 w-4" />
							</ConfirmButton>
						</form>
					</div>
					{#if galleryOpenFor === place.id}
						<div class="w-full border-t border-(--theme-line) pt-3">
							<Gallery
								images={data.galleries[place.id] ?? []}
								canEdit={true}
								uploadAction="?/uploadGalleryImages"
								removeAction="?/removeGalleryImage"
								moveAction="?/moveGalleryImage"
								captionAction="?/setGalleryCaption"
								hiddenFields={{ id: place.id, returnTo: currentReturnTo }}
								emptyMessage={m.places_gallery_empty()}
							/>
						</div>
					{/if}
					{#if linksOpenFor === place.id}
						{@const editing = editingLink?.placeId === place.id ? editingLink : null}
						<div class="w-full border-t border-(--theme-line) pt-3">
							{#if (data.linksByPlace[place.id]?.length ?? 0) > 0}
								<div class="mb-3 space-y-2">
									{#each groupLinksByDomain(data.linksByPlace[place.id]) as [domain, links] (domain)}
										<div>
											<p class="text-xs font-semibold uppercase tracking-wide muted">{domain}</p>
											<ul class="mt-1 space-y-1">
												{#each links as link (link.id)}
													<li class="flex flex-wrap items-center gap-2 text-sm">
														<a href={link.url} target="_blank" rel="noopener noreferrer" class="link">{link.label}</a>
														{#if link.notes}<span class="muted">— {link.notes}</span>{/if}
														<span class="flex items-center gap-1">
															<button
																type="button"
																class="icon-button icon-button-sm"
																title={m.places_link_edit()}
																aria-label={m.places_link_edit_named({ label: link.label ?? '' })}
																onclick={() => startEditLink(place.id, link)}
															>
																<Icon name="edit" class="h-3 w-3" />
															</button>
															<form method="POST" action="?/deleteLink" use:enhance={enhancePreserve}>
																<input type="hidden" name="id" value={place.id} />
																<input type="hidden" name="linkId" value={link.id} />
																<input type="hidden" name="returnTo" value={currentReturnTo} />
																<ConfirmButton
																	class="btn btn-ghost btn-sm btn-ghost-danger"
																	title={m.places_link_delete()}
																	aria-label={m.places_link_delete_named({ label: link.label ?? '' })}
																	message={m.places_link_delete_confirm({ label: link.label })}
																	confirmLabel={m.places_delete()}
																>
																	<Icon name="close" class="h-3 w-3" />
																</ConfirmButton>
															</form>
														</span>
													</li>
												{/each}
											</ul>
										</div>
									{/each}
								</div>
							{:else}
								<p class="mb-3 text-sm muted">{m.places_links_empty()}</p>
							{/if}
							{#key editing?.linkId}
								<form method="POST" action="?/saveLink" class="flex flex-wrap items-end gap-2" use:enhance={enhanceSaveLink}>
									<input type="hidden" name="id" value={place.id} />
									<input type="hidden" name="returnTo" value={currentReturnTo} />
									{#if editing}<input type="hidden" name="linkId" value={editing.linkId} />{/if}
									<div class="field">
										<label class="label" for={`link-label-${place.id}`}>{m.places_link_label_label()}</label>
										<input
											id={`link-label-${place.id}`}
											name="label"
											class="input text-sm"
											required
											maxlength="200"
											placeholder={m.places_link_label_placeholder()}
											value={editing?.label ?? ''}
										/>
									</div>
									<div class="field min-w-48">
										<label class="label" for={`link-url-${place.id}`}>{m.places_link_url_label()}</label>
										<input
											id={`link-url-${place.id}`}
											name="url"
											type="url"
											class="input text-sm"
											required
											maxlength="2000"
											placeholder="https://…"
											value={editing?.url ?? ''}
										/>
									</div>
									<div class="field">
										<label class="label" for={`link-notes-${place.id}`}>{m.places_notes_label()}</label>
										<input
											id={`link-notes-${place.id}`}
											name="notes"
											class="input text-sm"
											maxlength="2000"
											value={editing?.notes ?? ''}
										/>
									</div>
									{#if editing}
										<button type="button" class="btn btn-ghost" onclick={() => (editingLink = null)}>{m.common_cancel()}</button>
									{/if}
									<button type="submit" class="btn btn-secondary">
										<Icon name="plus" class="h-4 w-4" />{editing ? m.places_link_save() : m.places_link_add()}
									</button>
								</form>
							{/key}
						</div>
					{/if}
				</li>
			{/each}
		</ul>
	</section>
{/if}

<section class="card mt-6 p-5 sm:p-6">
	<h2 class="section-title mb-3">{m.places_categories_title()}</h2>
	<ul class="mb-4 flex flex-wrap gap-2">
		{#each data.categories as c (c.id)}
			<li>
				{#if editingCategory && editingCategory.id === c.id}
					<form
						method="POST"
						action="?/updateCategory"
						class="flex flex-wrap items-center gap-1.5"
						use:enhance={enhanceUpdateCategory}
					>
						<input type="hidden" name="id" value={c.id} />
						<input type="hidden" name="returnTo" value={currentReturnTo} />
						<input
							name="name"
							class="input text-sm"
							maxlength="100"
							required
							aria-label={m.places_category_name_named({ name: c.name })}
							bind:value={editingCategory.name}
						/>
						<input
							name="color"
							type="color"
							class="input h-8 w-12 p-1"
							aria-label={m.places_category_color_named({ name: c.name })}
							bind:value={editingCategory.color}
						/>
						<button type="button" class="btn btn-ghost btn-sm" onclick={() => (editingCategory = null)}>{m.common_cancel()}</button>
						<button type="submit" class="btn btn-secondary btn-sm">{m.places_category_save()}</button>
					</form>
				{:else}
					<span class="badge badge-compact badge-slate flex items-center gap-1.5">
						<span class="inline-block h-2 w-2 rounded-full" style:background-color={c.color}></span>
						{c.name}
						<button
							type="button"
							class="icon-button icon-button-sm"
							title={m.places_category_edit()}
							aria-label={m.places_category_edit_named({ name: c.name })}
							onclick={() => (editingCategory = { id: c.id, name: c.name, color: c.color })}
						>
							<Icon name="edit" class="h-3 w-3" />
						</button>
						<form method="POST" action="?/deleteCategory" class="inline-flex" use:enhance={enhancePreserve}>
							<input type="hidden" name="id" value={c.id} />
							<input type="hidden" name="returnTo" value={currentReturnTo} />
							<ConfirmButton
								class="icon-button icon-button-sm icon-button-danger"
								title={m.places_category_delete()}
								aria-label={m.places_category_delete_named({ name: c.name })}
								message={m.places_category_delete_confirm({ name: c.name })}
								confirmLabel={m.places_delete()}
							>
								<Icon name="close" class="h-3 w-3" />
							</ConfirmButton>
						</form>
					</span>
				{/if}
			</li>
		{/each}
	</ul>
	<form method="POST" action="?/createCategory" class="flex flex-wrap items-end gap-3" use:enhance={enhancePreserve}>
		<input type="hidden" name="returnTo" value={currentReturnTo} />
		<div class="field">
			<label class="label" for="category-name">{m.places_category_new()}</label>
			<input id="category-name" name="name" class="input" maxlength="100" required placeholder={m.places_category_name_placeholder()} />
		</div>
		<div class="field">
			<label class="label" for="category-color">{m.places_category_color()}</label>
			<input id="category-color" name="color" type="color" class="input h-9 w-16 p-1" value="#2f9e44" />
		</div>
		<button type="submit" class="btn btn-secondary"><Icon name="plus" class="h-4 w-4" />{m.places_category_add()}</button>
	</form>
</section>

<Modal bind:open={dialogOpen} title={formState.id ? m.places_edit_title() : m.places_add()}>
	{#key formState.id}
		<form id="place-form" method="POST" action="?/savePlace" class="grid gap-4 sm:grid-cols-2" use:enhance={enhanceSavePlace}>
			<input type="hidden" name="returnTo" value={currentReturnTo} />
			{#if formState.id}<input type="hidden" name="id" value={formState.id} />{/if}
			{#if savePlaceError}
				<div class="notice notice-error sm:col-span-2">{savePlaceError}</div>
			{/if}

			<div class="field sm:col-span-2">
				<label class="label" for="place-search">{m.places_lookup_label({ provider: data.placeSearchProvider === 'google' ? 'Google Places' : 'OpenStreetMap' })}</label>
				<div class="flex gap-2">
					<input
						id="place-search"
						class="input flex-1"
						type="search"
						placeholder={m.places_lookup_placeholder()}
						bind:value={searchQuery}
						onkeydown={(e) => {
							if (e.key === 'Enter') {
								e.preventDefault();
								runSearch();
							}
						}}
					/>
					<button type="button" class="btn btn-secondary" onclick={runSearch} disabled={searching}>
						{searching ? m.places_lookup_searching() : m.places_lookup_search()}
					</button>
				</div>
				{#if searchError}<p class="field-error">{searchError}</p>{/if}
					{#if searchWarning}<p class="field-help">{searchWarning}</p>{/if}
				{#if searchResults.length > 0}
					<ul class="mt-2 max-h-40 overflow-y-auto rounded-md border border-(--theme-line)">
						{#each searchResults as r, i (`${r.displayName}:${r.lat}:${r.lng}:${i}`)}
							<li>
								<button
									type="button"
									class="block w-full px-3 py-2 text-left text-sm hover:bg-[var(--theme-subtle-hover)]"
									onclick={() => applyResult(r)}
								>
									<span class="font-medium">{r.name}</span>
									<span class="block truncate muted">{r.displayName}</span>
								</button>
							</li>
						{/each}
					</ul>
				{/if}
			</div>

			<TextField
				name="name"
				label={m.places_name_label()}
				placeholder={m.places_name_placeholder()}
				required
				value={formState.name}
				errors={fieldErrors}
				class="sm:col-span-2"
				oninput={(e: Event) => {
					formState.name = (e.currentTarget as HTMLInputElement).value;
					namePrefilled = false;
				}}
			/>

			<SelectField name="categoryId" label={m.places_category_label()} value={formState.categoryId} errors={fieldErrors}>
				<option value="">{m.places_uncategorized()}</option>
				{#each data.categories as c (c.id)}
					<option value={c.id}>{c.name}</option>
				{/each}
			</SelectField>

			<SelectField name="status" label={m.places_status_label()} value={formState.status} errors={fieldErrors}>
				<option value="planned">{m.places_status_planned()}</option>
				<option value="visited">{m.places_status_visited()}</option>
			</SelectField>

			<TextField name="address" label={m.places_address_label()} placeholder={m.places_address_placeholder()} value={formState.address} maxlength="300" errors={fieldErrors} class="sm:col-span-2" />

			{#if formState.id != null && formState.hasLinkedCity}
				<label class="checkbox-label sm:col-span-2">
					<input type="checkbox" name="clearCity" value="1" class="checkbox" bind:checked={formState.clearCity} />
					{m.places_clear_city()}
				</label>
			{/if}

			<SelectField
				name="countryCode"
				label={m.places_country_label()}
				value={formState.countryCode}
				onchange={(event: Event & { currentTarget: HTMLSelectElement }) => (formState.countryCode = event.currentTarget.value)}
				disabled={formState.clearCity}
				errors={fieldErrors}
			>
				<option value="">{m.places_country_none()}</option>
				{#each COUNTRIES as c (c.code)}
					<option value={c.code}>{c.name}</option>
				{/each}
			</SelectField>

			<CityAutocomplete
				countryCode={formState.countryCode || undefined}
				name="cityName"
				value={formState.cityName}
				lat={formState.cityLat}
				lng={formState.cityLng}
				latName="cityLat"
				lngName="cityLng"
				disabled={formState.clearCity}
				errors={fieldErrors}
			/>

			<TextField name="lat" label={m.places_lat_label()} placeholder="48.8583" value={formState.lat} errors={fieldErrors} />
			<TextField name="lng" label={m.places_lng_label()} placeholder="2.2945" value={formState.lng} errors={fieldErrors} />

			<TextField name="durationMin" label={m.places_duration_label()} placeholder="90" value={formState.durationMin} errors={fieldErrors} />
			<TextField name="price" label={m.places_price_label()} placeholder="0.00" value={formState.price} errors={fieldErrors} />

			<TextAreaField name="description" label={m.places_notes_label()} rows={3} placeholder={m.places_notes_placeholder()} hint={m.places_notes_hint()} value={formState.description} errors={fieldErrors} class="sm:col-span-2" />

			<label class="checkbox-label sm:col-span-2">
				<input type="checkbox" name="favorite" class="checkbox" checked={formState.favorite} />
				{m.places_favorite()}
			</label>

		</form>
	{/key}
	{#snippet actions()}
		<button type="button" class="btn btn-ghost" onclick={() => (dialogOpen = false)}>{m.common_cancel()}</button>
		<button type="submit" form="place-form" class="btn btn-primary">{formState.id ? m.places_save_changes() : m.places_add()}</button>
	{/snippet}
</Modal>
