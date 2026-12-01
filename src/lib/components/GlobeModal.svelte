<script lang="ts">
	import { onDestroy } from 'svelte';
	import { browser } from '$app/env';
	import type { EarthCityGlobe } from '$lib/EarthCityGlobe.js';
	import Icon from './Icon.svelte';

	let {
		open = $bindable(false),
		lat,
		lng,
		cityName
	}: {
		open?: boolean;
		lat: number;
		lng: number;
		cityName: string;
	} = $props();
	const titleId = $props.id();

	let dialogEl = $state<HTMLDialogElement | null>(null);
	let container = $state<HTMLDivElement | null>(null);
	let globe: EarthCityGlobe | null = null;
	let unsubscribeSelect: (() => void) | null = null;
	let mountGeneration = 0;
	let loading = $state(false);
	let loadError = $state<string | null>(null);
	let readout = $state('');
	let destroyed = false;

	async function mountGlobe() {
		if (!browser || !container || globe || destroyed || !open) return;
		const gen = ++mountGeneration;
		const isStale = () => destroyed || !open || gen !== mountGeneration || !dialogEl?.open;
		loading = true;
		loadError = null;
		readout = '';
		let pendingGlobe: EarthCityGlobe | undefined;
		try {
			const { EarthCityGlobe } = await import('$lib/EarthCityGlobe.js');
			if (isStale()) return;
			const g = await EarthCityGlobe.create({
				container,
				textures: { day: '/api/maps/texture' },
				countriesGeoJsonUrl: '/maps/countries.geojson',
				maxLabels: 200,
				labelMinPopulation: 0
			});
			if (isStale()) {
				g.dispose();
				return;
			}
			pendingGlobe = g;
			let fetchedCities = [];
			try {
				const res = await fetch(`/api/cities/globe?lat=${lat}&lng=${lng}`);
				if (res.ok) {
					const data = await res.json();
					if (Array.isArray(data?.cities)) fetchedCities = data.cities;
				}
			} catch {
				// The destination can still be shown without nearby cities.
			}
			if (isStale()) {
				g.dispose();
				return;
			}
			const targetCity = { id: 0, name: cityName, lat, lon: lng, population: Infinity };
			g.setCities([targetCity, ...fetchedCities]);
			g.flyTo(lat, lng, 1.26);
			unsubscribeSelect = g.on('select', (e: CustomEvent) => {
				const d = e.detail;
				readout =
					d.kind === 'city'
						? `${d.city.name} — ${d.city.lat.toFixed(3)}, ${d.city.lon.toFixed(3)}`
						: `${d.lat.toFixed(3)}, ${d.lon.toFixed(3)}`;
			});
			globe = g;
		} catch {
			if (!isStale()) {
				pendingGlobe?.dispose();
				loadError = 'Unable to load the globe.';
			}
		} finally {
			if (gen === mountGeneration) loading = false;
		}
	}

	function unmountGlobe() {
		mountGeneration += 1;
		loading = false;
		loadError = null;
		unsubscribeSelect?.();
		unsubscribeSelect = null;
		globe?.dispose();
		globe = null;
	}

	$effect(() => {
		const d = dialogEl;
		if (!d) return;
		if (open && !d.open) {
			d.showModal();
			void mountGlobe();
		} else if (!open && d.open) {
			unmountGlobe();
			d.close();
		}
	});

	function handleClose() {
		open = false;
		unmountGlobe();
	}

	onDestroy(() => {
		destroyed = true;
		unmountGlobe();
	});

	function requestClose() {
		open = false;
	}
</script>

<dialog
	bind:this={dialogEl}
	class="globe-dialog"
	aria-labelledby={titleId}
	onclose={(e) => {
		if (!e.currentTarget.open) handleClose();
	}}
	onclick={(e) => {
		if (e.target === dialogEl) requestClose();
	}}
>
	<div class="modal-panel globe-modal">
		<div class="globe-modal-head">
			<h2 class="section-title" id={titleId}>{cityName}</h2>
			<button type="button" class="icon-button -mr-1 h-8 w-8 shrink-0" onclick={requestClose} aria-label="Close"><Icon name="close" class="h-4 w-4" /></button>
		</div>
		<div class="globe-modal-stage" bind:this={container}>
			{#if loading}
				<p class="globe-modal-loading">Loading globe…</p>
			{:else if loadError}
				<div class="globe-modal-error">
					<p role="alert">{loadError}</p>
					<button class="btn btn-secondary" type="button" onclick={() => void mountGlobe()}>Retry</button>
				</div>
			{/if}
		</div>
		<p class="globe-modal-readout" aria-live="polite">
			{readout || 'Drag to rotate · scroll to zoom · click a city or anywhere on Earth'}
		</p>
	</div>
</dialog>

<style>
	.globe-dialog {
		position: fixed;
		inset: 0;
		margin: auto;
		width: min(92vw, 960px);
		height: fit-content;
		max-width: 92vw;
		max-height: 92vh;
		padding: 0;
		border: none;
		background: transparent;
		overflow: visible;
	}
	.globe-dialog::backdrop {
		background: rgba(0, 0, 0, 0.7);
		backdrop-filter: blur(2px);
	}
	.globe-modal {
		width: 100%;
		display: flex;
		flex-direction: column;
		overflow: hidden;
		padding: 0;
	}
	.globe-modal-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 1rem;
		padding: 1rem 1.25rem;
		border-bottom: 1px solid var(--theme-line);
	}
	.globe-modal-stage {
		position: relative;
		width: 100%;
		height: min(70vh, 620px);
	}
	.globe-modal-stage :global(.ecg-city-label) {
		color: #fff;
		font-size: 0.9rem;
		font-weight: 600;
		line-height: 1;
		text-shadow:
			0 1px 2px rgba(0, 0, 0, 0.95),
			0 -1px 2px rgba(0, 0, 0, 0.9),
			1px 0 2px rgba(0, 0, 0, 0.9),
			-1px 0 2px rgba(0, 0, 0, 0.9);
	}
	.globe-modal-loading,
	.globe-modal-error {
		position: absolute;
		inset: 0;
		display: flex;
		align-items: center;
		justify-content: center;
		font-size: 0.9rem;
	}
	.globe-modal-error {
		flex-direction: column;
		gap: 0.75rem;
		color: var(--theme-ink);
		background: var(--theme-surface);
	}
	.globe-modal-readout {
		padding: 1rem 1.25rem;
		font-size: 0.85rem;
		border-top: 1px solid var(--theme-line);
		color: var(--theme-readable-muted);
	}
</style>
