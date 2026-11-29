<script lang="ts">
	import { onDestroy, onMount, untrack } from 'svelte';
	import { browser } from '$app/env';
	import type { GeoJSONSource, LngLatLike, Map as MapType, MapLayerMouseEvent, Popup } from 'maplibre-gl';
	import type { FeatureCollection } from 'geojson';
	import type { GpxBounds } from '$lib/gpx';
	import {
		createGpxPopupContent,
		formatTrackDistance,
		formatWaypointElevation,
		loadGpxTracks,
		type GpxTrackRef
	} from '$lib/gpxTracks';

	export interface PlaceMarker {
		id: number;
		name: string;
		lat: number;
		lng: number;
		color: string;
	}

	let {
		markers,
		tileUrls,
		attribution,
		tracks = [],
		onSelectPlace
	}: {
		markers: PlaceMarker[];
		tileUrls: string[];
		attribution: string;
		/** GPX tracks attached to places; rendered in the place's category color. */
		tracks?: GpxTrackRef[];
		onSelectPlace?: (id: number) => void;
	} = $props();

	let container = $state<HTMLDivElement | null>(null);
	let map = $state<MapType | null>(null);
	let styleLoaded = $state(false);
	let showTracks = $state(true);
	let maplibre: typeof import('maplibre-gl') | null = null;
	let trackSourceIds: string[] = [];
	let trackLayerIds = $state<string[]>([]);
	let loadedTrackBounds: GpxBounds[] = [];
	let trackSyncVersion = 0;
	let activePopup: Popup | null = null;
	let activePopupIsGpx = false;
	let trackListenerCleanups: (() => void)[] = [];
	let destroyed = false;

	function closeGpxPopup() {
		if (!activePopupIsGpx) return;
		activePopup?.remove();
		activePopup = null;
		activePopupIsGpx = false;
	}

	function toGeoJSON(items: PlaceMarker[]): FeatureCollection {
		return {
			type: 'FeatureCollection',
			features: items.map((m) => ({
				type: 'Feature',
				geometry: { type: 'Point', coordinates: [m.lng, m.lat] },
				properties: { id: m.id, name: m.name, color: m.color }
			}))
		};
	}

	function fitMapBounds(m: MapType, currentMarkers: PlaceMarker[]) {
		if (!maplibre) return;
		const bounds = new maplibre.LngLatBounds();
		for (const marker of currentMarkers) bounds.extend([marker.lng, marker.lat]);
		for (const track of loadedTrackBounds) {
			bounds.extend([track.minLng, track.minLat]);
			bounds.extend([track.maxLng, track.maxLat]);
		}
		if (!bounds.isEmpty()) {
			m.resize();
			m.fitBounds(bounds, { padding: 60, maxZoom: 12 });
		}
	}

	function clearTrackLayers(m: MapType) {
		for (const off of trackListenerCleanups) off();
		trackListenerCleanups = [];
		closeGpxPopup();
		for (const id of untrack(() => trackLayerIds)) m.removeLayer(id);
		for (const id of trackSourceIds) m.removeSource(id);
		trackLayerIds = [];
		trackSourceIds = [];
	}

	onMount(async () => {
		if (!browser || !container) return;

		// v6 is ESM-only: named/namespace import (no default export).
		const maplibregl = await import('maplibre-gl');
		await import('maplibre-gl/dist/maplibre-gl.css');
		// Vite must emit a self-contained worker chunk (?worker&url).
		const workerUrl = (await import('maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url')).default;
		if (destroyed) return;
		maplibre = maplibregl;
		maplibregl.setWorkerUrl(workerUrl);

		const instance = new maplibregl.Map({
			container,
			style: {
				version: 8,
				sources: {
					tiles: {
						type: 'raster',
						tiles: tileUrls,
						tileSize: 256,
						attribution
					}
				},
				layers: [{ id: 'tiles', type: 'raster', source: 'tiles' }]
			},
			center: [0, 20],
			zoom: 1.5
		});
		instance.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');

		instance.on('load', () => {
			if (destroyed) return;
			instance.addSource('places', {
				type: 'geojson',
				data: toGeoJSON(markers),
				cluster: true,
				clusterMaxZoom: 14,
				clusterRadius: 50
			});
			instance.addLayer({
				id: 'place-clusters',
				type: 'circle',
				source: 'places',
				filter: ['has', 'point_count'],
				paint: {
					'circle-color': '#1971c2',
					'circle-opacity': 0.75,
					'circle-radius': ['step', ['get', 'point_count'], 14, 10, 18, 50, 24]
				}
			});
			instance.addLayer({
				id: 'place-cluster-count',
				type: 'symbol',
				source: 'places',
				filter: ['has', 'point_count'],
				layout: {
					'text-field': '{point_count_abbreviated}',
					'text-size': 12
				},
				paint: { 'text-color': '#ffffff' }
			});
			instance.addLayer({
				id: 'place-points',
				type: 'circle',
				source: 'places',
				filter: ['!', ['has', 'point_count']],
				paint: {
					'circle-color': ['get', 'color'],
					'circle-radius': 8,
					'circle-stroke-width': 2,
					'circle-stroke-color': '#ffffff'
				}
			});

			instance.on('click', 'place-points', (e) => {
				const feature = e.features?.[0];
				if (!feature || feature.geometry.type !== 'Point') return;
				const name = String(feature.properties?.name ?? '');
				const placeId = Number(feature.properties?.id);
				activePopup?.remove();
				activePopupIsGpx = false;
				const popup = new maplibregl.Popup({ closeButton: false })
					.setLngLat(feature.geometry.coordinates as [number, number]);
				if (onSelectPlace && Number.isInteger(placeId) && placeId > 0) {
					const wrapper = document.createElement('div');
					const title = document.createElement('div');
					title.className = 'font-semibold text-slate-900';
					title.textContent = name;
					const button = document.createElement('button');
					button.type = 'button';
					button.className = 'mt-1 cursor-pointer text-blue-800 underline focus-visible:outline-blue-800';
					button.textContent = 'Show in list';
					button.addEventListener('click', () => onSelectPlace?.(placeId));
					wrapper.append(title, button);
					popup.setDOMContent(wrapper);
				} else {
					popup.setText(name);
				}
				activePopup = popup.addTo(instance);
			});
			instance.on('mouseenter', 'place-points', () => {
				instance.getCanvas().style.cursor = 'pointer';
			});
			instance.on('mouseleave', 'place-points', () => {
				instance.getCanvas().style.cursor = '';
			});
			instance.on('click', 'place-clusters', (e) => {
				const feature = e.features?.[0];
				if (!feature || feature.geometry.type !== 'Point') return;
				const clusterId = feature.properties?.cluster_id;
				// Capture before the async callback: the geometry type narrowing
				// does not survive into .then().
				const center = feature.geometry.coordinates as [number, number];
				const source = instance.getSource('places') as GeoJSONSource | undefined;
				source?.getClusterExpansionZoom(Number(clusterId)).then((zoom) => {
					if (destroyed) return;
					instance.easeTo({ center, zoom });
				});
			});
			instance.on('mouseenter', 'place-clusters', () => {
				instance.getCanvas().style.cursor = 'pointer';
			});
			instance.on('mouseleave', 'place-clusters', () => {
				instance.getCanvas().style.cursor = '';
			});

			styleLoaded = true;
		});

		map = instance;
	});

	onDestroy(() => {
		destroyed = true;
		trackSyncVersion++;
		for (const off of trackListenerCleanups) off();
		trackListenerCleanups = [];
		activePopup?.remove();
		activePopup = null;
		activePopupIsGpx = false;
		map?.remove();
		map = null;
		styleLoaded = false;
	});

	$effect(() => {
		const m = map;
		if (!m || !styleLoaded) return;
		const currentTracks = tracks.map((track) => ({ ...track }));
		const version = ++trackSyncVersion;
		clearTrackLayers(m);
		loadedTrackBounds = [];

		if (currentTracks.length === 0) {
			untrack(() => fitMapBounds(m, markers));
			return;
		}
		void loadGpxTracks(currentTracks).then((loaded) => {
			if (destroyed || version !== trackSyncVersion || map !== m || !maplibre) return;
			clearTrackLayers(m);
			const maplibregl = maplibre;
			const visibility = untrack(() => showTracks) ? 'visible' : 'none';
			const layerIds: string[] = [];
			const openTrackPopup = (lngLat: LngLatLike, title: string, subtitle: string | null) => {
				activePopup?.remove();
				activePopup = new maplibregl.Popup({ closeButton: false })
					.setLngLat(lngLat)
					.setDOMContent(createGpxPopupContent(title, subtitle))
					.addTo(m);
				activePopupIsGpx = true;
			};
			const bindPointer = (layerId: string) => {
				const enter = () => {
					m.getCanvas().style.cursor = 'pointer';
				};
				const leave = () => {
					m.getCanvas().style.cursor = '';
				};
				m.on('mouseenter', layerId, enter);
				m.on('mouseleave', layerId, leave);
				trackListenerCleanups.push(() => m.off('mouseenter', layerId, enter));
				trackListenerCleanups.push(() => m.off('mouseleave', layerId, leave));
			};
			loaded.forEach((track, i) => {
				const source = `gpx-track-${version}-${i}`;
				const casingId = `${source}-casing`;
				const lineId = `${source}-line`;
				const waypointsId = `${source}-waypoints`;
				m.addSource(source, { type: 'geojson', data: track.geojson });
				m.addLayer({
					id: casingId,
					type: 'line',
					source,
					filter: ['!=', ['geometry-type'], 'Point'],
					layout: { visibility },
					paint: { 'line-color': '#ffffff', 'line-width': 5, 'line-opacity': 0.6 }
				});
				m.addLayer({
					id: lineId,
					type: 'line',
					source,
					filter: ['!=', ['geometry-type'], 'Point'],
					layout: { visibility },
					paint: { 'line-color': track.color, 'line-width': 2.5 }
				});
				m.addLayer({
					id: waypointsId,
					type: 'circle',
					source,
					filter: ['==', ['geometry-type'], 'Point'],
					layout: { visibility },
					paint: {
						'circle-color': track.color,
						'circle-radius': 6,
						'circle-stroke-width': 2,
						'circle-stroke-color': '#ffffff'
					}
				});
				const onWaypointClick = (e: MapLayerMouseEvent) => {
					const feature = e.features?.[0];
					if (!feature || feature.geometry.type !== 'Point') return;
					const coords = feature.geometry.coordinates as [number, number];
					const rawName = feature.properties?.name;
					const name = typeof rawName === 'string' && rawName.trim() ? rawName.trim() : 'Waypoint';
					const ele = formatWaypointElevation(feature.properties?.ele);
					openTrackPopup(coords, name, ele ? `Elevation: ${ele}` : null);
				};
				const onLineClick = (e: MapLayerMouseEvent) => {
					if (m.queryRenderedFeatures?.(e.point, { layers: [waypointsId] })?.length) return;
					const rawFeatureName = e.features?.[0]?.properties?.name;
					const featureName = typeof rawFeatureName === 'string' ? rawFeatureName.trim() : '';
					const title = track.label?.trim() || featureName || 'GPX track';
					const distance = formatTrackDistance(track.stats?.distanceM);
					openTrackPopup(e.lngLat, title, distance || null);
				};
				m.on('click', waypointsId, onWaypointClick);
				m.on('click', lineId, onLineClick);
				trackListenerCleanups.push(() => m.off('click', waypointsId, onWaypointClick));
				trackListenerCleanups.push(() => m.off('click', lineId, onLineClick));
				bindPointer(lineId);
				bindPointer(waypointsId);
				trackSourceIds.push(source);
				layerIds.push(casingId, lineId, waypointsId);
				if (track.bounds) loadedTrackBounds.push(track.bounds);
			});
			trackLayerIds = layerIds;
			untrack(() => fitMapBounds(m, markers));
		});
	});

	$effect(() => {
		const m = map;
		if (!m || !styleLoaded) return;
		const currentMarkers = markers;
		activePopup?.remove();
		activePopup = null;
		activePopupIsGpx = false;
		(m.getSource('places') as GeoJSONSource | undefined)?.setData(toGeoJSON(currentMarkers));
		fitMapBounds(m, currentMarkers);
	});

	$effect(() => {
		const m = map;
		if (!m) return;
		const visible = showTracks ? 'visible' : 'none';
		for (const id of trackLayerIds) {
			if (m.getLayer(id)) m.setLayoutProperty(id, 'visibility', visible);
		}
		if (!showTracks) closeGpxPopup();
	});
</script>

<div class="card relative overflow-hidden">
	<div bind:this={container} class="h-[320px] w-full sm:h-[420px]" aria-label="Map of saved places"></div>
	{#if tracks.length > 0}
		<label class="map-track-toggle">
			<input type="checkbox" bind:checked={showTracks} />
			GPX tracks
		</label>
	{/if}
</div>

<style>
	.map-track-toggle {
		position: absolute;
		top: 0.5rem;
		left: 0.5rem;
		display: flex;
		align-items: center;
		gap: 0.35rem;
		border-radius: 0.375rem;
		background: rgba(0, 0, 0, 0.6);
		color: #fff;
		padding: 0.25rem 0.5rem;
		font-size: 0.75rem;
		line-height: 1;
		cursor: pointer;
	}
	.map-track-toggle:hover {
		background: rgba(0, 0, 0, 0.8);
	}
</style>
