// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
// @ts-ignore — internal Svelte client runtime, used by the inline DOM test helper
import { mount, unmount } from '../../../node_modules/svelte/src/internal/client/render.js';
// @ts-ignore — internal Svelte client runtime
import { flushSync } from '../../../node_modules/svelte/src/internal/client/reactivity/batch.js';
// @ts-ignore — internal Svelte client runtime for reactive props
import { proxy } from '../../../node_modules/svelte/src/internal/client/proxy.js';
import PlacesMap from './PlacesMap.svelte';

// Force the bare `svelte` specifier to its client build. Vitest runs under the
// node condition, which otherwise resolves `svelte` to index-server.js and makes
// onMount/onDestroy throw (no SSR context) in this jsdom mount harness.
// @ts-ignore — internal Svelte client runtime
vi.mock('svelte', async () => await import('../../../node_modules/svelte/src/index-client.js'));

const { created, popups, MapMock, PopupMock } = vi.hoisted(() => {
	const created: MapMock[] = [];
	const popups: PopupMock[] = [];
	class MapMock {
		listeners: { event: string; layer?: string; fn: (...args: any[]) => void }[] = [];
		offCalls: unknown[][] = [];
		canvas = { style: { cursor: '' } };
		constructor() {
			created.push(this);
		}
		remove = vi.fn();
		addControl = vi.fn();
		addSource = vi.fn();
		addLayer = vi.fn();
		getLayer(id: string) {
			return this.addLayer.mock.calls.some(([layer]) => layer.id === id) &&
				!this.removedLayers.has(id);
		}
		removedLayers = new Set<string>();
		removedSources = new Set<string>();
		setLayoutProperty = vi.fn();
		removeLayer = vi.fn((id: string) => {
			this.removedLayers.add(id);
		});
		removeSource = vi.fn((id: string) => {
			this.removedSources.add(id);
		});
		getSource = vi.fn(() => undefined);
		resize = vi.fn();
		fitBounds = vi.fn();
		easeTo = vi.fn();
		on(event: string, layerOrFn: string | ((...args: any[]) => void), fn?: (...args: any[]) => void) {
			if (typeof layerOrFn === 'function') this.listeners.push({ event, fn: layerOrFn });
			else if (fn) this.listeners.push({ event, layer: layerOrFn, fn });
			return this;
		}
		off(event: string, layerOrFn: string | ((...args: any[]) => void), fn?: (...args: any[]) => void) {
			this.offCalls.push([event, layerOrFn, fn]);
			const layer = typeof layerOrFn === 'string' ? layerOrFn : undefined;
			const handler = typeof layerOrFn === 'function' ? layerOrFn : fn;
			this.listeners = this.listeners.filter(
				(listener) => listener.event !== event || listener.layer !== layer || listener.fn !== handler
			);
		}
		getCanvas() {
			return this.canvas;
		}
		queryRenderedFeatures = vi.fn(() => [] as unknown[]);
	}
	class PopupMock {
		options: unknown;
		lngLat: unknown = null;
		dom: HTMLElement | null = null;
		removed = false;
		constructor(options: unknown) {
			this.options = options;
			popups.push(this);
		}
		setLngLat(lngLat: unknown) {
			this.lngLat = lngLat;
			return this;
		}
		setDOMContent(dom: HTMLElement) {
			this.dom = dom;
			return this;
		}
		setText(text: string) {
			this.dom = document.createElement('div');
			this.dom.textContent = text;
			return this;
		}
		addTo() {
			return this;
		}
		remove() {
			this.removed = true;
			return this;
		}
	}
	return { created, popups, MapMock, PopupMock };
});

vi.mock('$app/env', () => ({ browser: true, dev: false, building: false, version: '0.0.0' }));
vi.mock('maplibre-gl', () => ({
	Map: MapMock,
	Popup: PopupMock,
	NavigationControl: class {},
	LngLatBounds: class {
		empty = true;
		extend() {
			this.empty = false;
			return this;
		}
		isEmpty() {
			return this.empty;
		}
	},
	setWorkerUrl: vi.fn()
}));
vi.mock('maplibre-gl/dist/maplibre-gl.css', () => ({}));
vi.mock('maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url', () => ({ default: 'blob:worker' }));
vi.mock('$lib/gpxTracks', async (importOriginal) => {
	const actual = await importOriginal<typeof import('$lib/gpxTracks')>();
	return {
		...actual,
		loadGpxTracks: async (refs: { url: string; color: string; label: string }[]) =>
			refs.map((ref) => ({
				...ref,
				geojson: { type: 'FeatureCollection' as const, features: [] },
				bounds: null,
				stats: { points: 3, distanceM: 15400 }
			}))
	};
});

const flush = () => new Promise((r) => setTimeout(r, 0));

function mountMap(props: Record<string, unknown>) {
	const app = mount(PlacesMap, { target: document.body, props });
	flushSync();
	return app;
}

beforeEach(() => {
	created.length = 0;
	popups.length = 0;
});

afterEach(() => {
	document.body.innerHTML = '';
});

function handlers(map: InstanceType<typeof MapMock>, event: string, layer: string) {
	return map.listeners.filter((listener) => listener.event === event && listener.layer === layer);
}

function gpxLayers(map: InstanceType<typeof MapMock>) {
	return map.addLayer.mock.calls
		.map(([layer]) => layer)
		.filter((layer) => String(layer.id).startsWith('gpx-track'));
}

async function boot(props: Record<string, unknown>) {
	const app = mountMap(props);
	await flush();
	const map = created[0]!;
	const load = map.listeners.find((listener) => listener.event === 'load' && listener.layer == null);
	if (!load) throw new Error('map load listener was not registered');
	load.fn();
	flushSync();
	await flush();
	flushSync();
	return { app, map };
}

describe('PlacesMap GPX tracks', () => {
	it('keeps place layers and adds casing, line, and waypoint circle layers', async ({ onTestFinished }) => {
		const props = proxy({
			markers: [],
			tileUrls: ['https://tiles/{z}/{x}/{y}'],
			attribution: 'x',
			tracks: [{ url: '/track.gpx', color: '#123456', label: 'Alpine loop' }]
		});
		const { app, map } = await boot(props);
		onTestFinished(() => unmount(app));

		const layerIds = map.addLayer.mock.calls.map(([layer]) => layer.id);
		expect(layerIds).toEqual(
			expect.arrayContaining(['place-clusters', 'place-cluster-count', 'place-points'])
		);
		const tracks = gpxLayers(map);
		expect(tracks.map((layer) => layer.id)).toEqual([
			'gpx-track-1-0-casing',
			'gpx-track-1-0-line',
			'gpx-track-1-0-waypoints'
		]);
		expect(tracks[2]).toMatchObject({
			type: 'circle',
			source: 'gpx-track-1-0',
			filter: ['==', ['geometry-type'], 'Point'],
			paint: {
				'circle-color': '#123456',
				'circle-radius': 6,
				'circle-stroke-width': 2,
				'circle-stroke-color': '#ffffff'
			}
		});

		const toggle = document.querySelector<HTMLLabelElement>('.map-track-toggle')!;
		const checkbox = toggle.querySelector<HTMLInputElement>('input')!;
		expect(checkbox.checked).toBe(true);
		map.setLayoutProperty.mockClear();
		flushSync(() => toggle.click());
		expect(checkbox.checked).toBe(false);
		expect(map.setLayoutProperty.mock.calls).toEqual([
			['gpx-track-1-0-casing', 'visibility', 'none'],
			['gpx-track-1-0-line', 'visibility', 'none'],
			['gpx-track-1-0-waypoints', 'visibility', 'none']
		]);
	});

	it('opens escaped waypoint and track popups', async ({ onTestFinished }) => {
		const { app, map } = await boot({
			markers: [],
			tileUrls: ['https://tiles/{z}/{x}/{y}'],
			attribution: 'x',
			tracks: [{ url: '/track.gpx', color: '#123456', label: 'Alpine loop' }]
		});
		onTestFinished(() => unmount(app));

		const waypointsId = 'gpx-track-1-0-waypoints';
		const lineId = 'gpx-track-1-0-line';
		const onWaypointClick = handlers(map, 'click', waypointsId)[0]?.fn;
		expect(onWaypointClick).toEqual(expect.any(Function));
		onWaypointClick!({
			point: { x: 1, y: 2 },
			lngLat: { lng: 1, lat: 2 },
			features: [
				{
					geometry: { type: 'Point', coordinates: [8, 46.5] },
					properties: { name: '<script>alert(1)</script>', ele: 3000.5 }
				}
			]
		});
		expect(popups).toHaveLength(1);
		expect(popups[0]!.lngLat).toEqual([8, 46.5]);
		expect(popups[0]!.dom?.textContent).toContain('<script>alert(1)</script>');
		expect(popups[0]!.dom?.textContent).toContain('Elevation: 3001 m');
		expect(popups[0]!.dom?.querySelector('script')).toBeNull();

		map.queryRenderedFeatures.mockReturnValueOnce([{}]);
		const onLineClick = handlers(map, 'click', lineId)[0]?.fn;
		expect(onLineClick).toEqual(expect.any(Function));
		const lngLat = { lng: 7.1, lat: 46.05 };
		onLineClick({ point: { x: 3, y: 4 }, lngLat, features: [] });
		expect(popups).toHaveLength(1);

		onLineClick({ point: { x: 3, y: 4 }, lngLat, features: [] });
		expect(popups).toHaveLength(2);
		expect(popups[1]!.lngLat).toBe(lngLat);
		expect(popups[1]!.dom?.textContent).toContain('Alpine loop');
		expect(popups[1]!.dom?.textContent).toContain('15.4 km');
		expect(popups[0]!.removed).toBe(true);

		const toggle = document.querySelector<HTMLLabelElement>('.map-track-toggle')!;
		flushSync(() => toggle.click());
		expect(popups[1]!.removed).toBe(true);
	});

	it('removes track listeners, layers, and sources when tracks are cleared', async ({ onTestFinished }) => {
		const props = proxy({
			markers: [] as { id: number; name: string; lat: number; lng: number; color: string }[],
			tileUrls: ['https://tiles/{z}/{x}/{y}'],
			attribution: 'x',
			tracks: [{ url: '/track.gpx', color: '#123456', label: 'Alpine loop' }]
		});
		const { app, map } = await boot(props);
		onTestFinished(() => unmount(app));

		expect(handlers(map, 'click', 'gpx-track-1-0-waypoints')).toHaveLength(1);
		expect(handlers(map, 'click', 'gpx-track-1-0-line')).toHaveLength(1);
		expect(handlers(map, 'mouseenter', 'gpx-track-1-0-line')).toHaveLength(1);
		expect(handlers(map, 'mouseleave', 'gpx-track-1-0-waypoints')).toHaveLength(1);

		flushSync(() => {
			props.tracks = [];
		});
		await flush();

		expect(map.offCalls.map(([event, layer]) => [event, layer])).toEqual([
			['click', 'gpx-track-1-0-waypoints'],
			['click', 'gpx-track-1-0-line'],
			['mouseenter', 'gpx-track-1-0-line'],
			['mouseleave', 'gpx-track-1-0-line'],
			['mouseenter', 'gpx-track-1-0-waypoints'],
			['mouseleave', 'gpx-track-1-0-waypoints']
		]);
		expect(map.listeners.filter((listener) => listener.layer?.startsWith('gpx-track'))).toEqual([]);
		expect(map.removeLayer.mock.calls.map(([id]) => id)).toEqual([
			'gpx-track-1-0-casing',
			'gpx-track-1-0-line',
			'gpx-track-1-0-waypoints'
		]);
		expect(map.removeSource).toHaveBeenCalledWith('gpx-track-1-0');
		expect(document.querySelector('.map-track-toggle')).toBeNull();
	});
});
