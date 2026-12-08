// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
// @ts-ignore — internal Svelte client runtime, used by the inline DOM test helper
import { mount, unmount } from '../../../node_modules/svelte/src/internal/client/render.js';
// @ts-ignore — internal Svelte client runtime
import { flushSync } from '../../../node_modules/svelte/src/internal/client/reactivity/batch.js';
// @ts-ignore — internal Svelte client runtime for reactive props
import { proxy } from '../../../node_modules/svelte/src/internal/client/proxy.js';
import TripMap from './TripMap.svelte';

// Force the bare `svelte` specifier to its client build. Vitest runs under the
// node condition, which otherwise resolves `svelte` to index-server.js and makes
// onMount/onDestroy throw (no SSR context) in this jsdom mount harness.
// @ts-ignore — internal Svelte client runtime
vi.mock('svelte', async () => await import('../../../node_modules/svelte/src/index-client.js'));

const { created, removed, markers, popups, MapMock, MarkerMock, PopupMock, NavigationControlMock } = vi.hoisted(() => {
	const created: MapMock[] = [];
	const removed: MapMock[] = [];
	const markers: MarkerMock[] = [];
	class MapMock {
		listeners: { event: string; layer?: string; fn: (...args: any[]) => void }[] = [];
		canvas = { style: { cursor: '' } };
		constructor() {
			created.push(this);
		}
		remove() {
			removed.push(this);
		}
		setCenter = vi.fn();
		loaded = () => true;
		addSource = vi.fn();
		addLayer = vi.fn();
		getLayer(id: string) {
			return this.addLayer.mock.calls.some(([layer]) => layer.id === id);
		}
		setLayoutProperty = vi.fn();
		on(event: string, layerOrFn: string | ((...args: any[]) => void), fn?: (...args: any[]) => void) {
			if (typeof layerOrFn === 'function') this.listeners.push({ event, fn: layerOrFn });
			else if (fn) this.listeners.push({ event, layer: layerOrFn, fn });
			return this;
		}
		once(event: string, fn: (...args: any[]) => void) {
			return this.on(event, fn);
		}
		off = vi.fn();
		getCanvas() {
			return this.canvas;
		}
		addControl = vi.fn();
		queryRenderedFeatures = vi.fn(() => [] as unknown[]);
	}
	class NavigationControlMock {
		options: unknown;
		constructor(options: unknown) {
			this.options = options;
		}
	}
	class MarkerMock {
		setLngLat = vi.fn(() => this);
		addTo() {
			markers.push(this);
			return this;
		}
	}
	const popups: PopupMock[] = [];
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
		setText() {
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
	return { created, removed, markers, popups, MapMock, MarkerMock, PopupMock, NavigationControlMock };
});

// The component gates mount work on `$app/env` browser. Vitest loads
// the kit virtual module under the SSR transform, which makes `browser` false;
// force it true so the client teardown paths under test actually run.
vi.mock('$app/env', () => ({ browser: true, dev: false, building: false, version: '0.0.0' }));
vi.mock('maplibre-gl', () => ({
	Map: MapMock,
	Marker: MarkerMock,
	Popup: PopupMock,
	NavigationControl: NavigationControlMock,
	LngLatBounds: class {},
	setWorkerUrl: vi.fn()
}));
vi.mock('maplibre-gl/dist/maplibre-gl.css', () => ({}));
vi.mock('maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url', () => ({ default: 'blob:worker' }));
vi.mock('$lib/gpxTracks', async (importOriginal) => {
	const actual = await importOriginal<typeof import('$lib/gpxTracks')>();
	return {
		...actual,
		loadGpxTracks: async () => [
			{
				url: '/track.gpx',
				color: '#123456',
				label: 'Alpine loop',
				geojson: { type: 'FeatureCollection', features: [] },
				bounds: null,
				stats: { points: 4, distanceM: 15400 }
			}
		]
	};
});

const baseProps = {
	lat: 1,
	lng: 2,
	cityName: 'Cairo',
	tileUrls: ['https://tiles/{z}/{x}/{y}'],
	attribution: 'x'
};
const flush = () => new Promise((r) => setTimeout(r, 0));

function mountMap(props: Record<string, unknown> = baseProps) {
	const app = mount(TripMap, { target: document.body, props });
	flushSync();
	return app;
}

beforeEach(() => {
	created.length = 0;
	removed.length = 0;
	markers.length = 0;
	popups.length = 0;
});

function handlers(map: InstanceType<typeof MapMock>, event: string, layer: string) {
	return map.listeners.filter((listener) => listener.event === event && listener.layer === layer);
}

afterEach(() => {
	document.body.innerHTML = '';
});

describe('TripMap teardown', () => {
	it('removes the map on destroy after a normal mount', async () => {
		const app = mountMap();
		await flush(); // dynamic imports resolve; map constructed and wired
		expect(created.length).toBe(1);
		expect(removed.length).toBe(0);
		expect(markers.length).toBe(1);

		unmount(app);
		flushSync();

		expect(removed).toContain(created[0]);
	});

	it('removes the late-created map and skips wiring when unmounted before import resolves', async () => {
		const app = mountMap();
		// Destroy while the dynamic import('maplibre-gl') is still pending.
		unmount(app);
		flushSync();
		expect(removed.length).toBe(0);

		await flush(); // import resolves now, after destroy

		expect(created.length).toBe(1);
		expect(removed).toContain(created[0]);
		// No marker/source wiring for the torn-down instance.
		expect(markers.length).toBe(0);
	});
});

describe('TripMap controls', () => {
	it('moves the map center and marker when the coordinates change', async ({ onTestFinished }) => {
		const props = proxy({ ...baseProps });
		const app = mountMap(props);
		onTestFinished(() => unmount(app));
		await flush();

		flushSync(() => {
			props.lat = 3;
			props.lng = 4;
		});

		expect(created[0].setCenter).toHaveBeenLastCalledWith([4, 3]);
		expect(markers[0].setLngLat).toHaveBeenLastCalledWith([4, 3]);
	});

	it('toggles both GPX layers independently of the globe button', async ({ onTestFinished }) => {
		const onExpand = vi.fn();
		const app = mountMap({
			...baseProps,
			fill: true,
			onExpand,
			tracks: [{ url: '/track.gpx', color: '#123456', label: 'Route' }]
		});
		onTestFinished(() => unmount(app));
		await flush();

		const toggle = document.querySelector<HTMLLabelElement>('.map-track-toggle')!;
		const checkbox = toggle.querySelector<HTMLInputElement>('input')!;
		const visibility = created[0].setLayoutProperty;
		expect(checkbox.checked).toBe(true);
		expect(visibility.mock.calls).toEqual([
			['gpx-track-casing-0', 'visibility', 'visible'],
			['gpx-track-line-0', 'visibility', 'visible'],
			['gpx-track-waypoints-0', 'visibility', 'visible']
		]);

		visibility.mockClear();
		flushSync(() => toggle.click());
		expect(checkbox.checked).toBe(false);
		expect(visibility.mock.calls).toEqual([
			['gpx-track-casing-0', 'visibility', 'none'],
			['gpx-track-line-0', 'visibility', 'none'],
			['gpx-track-waypoints-0', 'visibility', 'none']
		]);

		visibility.mockClear();
		flushSync(() => checkbox.click());
		expect(checkbox.checked).toBe(true);
		expect(visibility.mock.calls).toEqual([
			['gpx-track-casing-0', 'visibility', 'visible'],
			['gpx-track-line-0', 'visibility', 'visible'],
			['gpx-track-waypoints-0', 'visibility', 'visible']
		]);
		expect(onExpand).not.toHaveBeenCalled();

		const globe = document.querySelector<HTMLButtonElement>('.globe-open')!;
		const chip = globe.querySelector('.globe-open-chip')!;
		expect(chip.querySelector('svg circle')).not.toBeNull();
		expect(chip.textContent?.trim()).toBe('Globe view');
		globe.click();
		expect(onExpand).toHaveBeenCalledOnce();
	});

	it('puts the GPX toggle above the full-map button and enables hero pointer events', () => {
		const component = readFileSync('src/lib/components/TripMap.svelte', 'utf8');
		const css = readFileSync('src/app.css', 'utf8');
		const toggle = css.match(/\.map-track-toggle\s*\{([^}]+)\}/)?.[1];
		const globe = component.match(/\.globe-open\s*\{([^}]+)\}/)?.[1];
		expect(toggle).toMatch(/z-index:\s*2;/);
		expect(toggle).toMatch(/pointer-events:\s*auto;/);
		expect(globe).toMatch(/z-index:\s*1;/);
		expect(globe).toMatch(/inset:\s*0;/);

		expect(css).toMatch(/\.trip-hero-map-layer\s+:where\(button,\s*\.map-track-toggle\)\s*\{\s*pointer-events:\s*auto;/);
	});

	it('keeps the hero scrim inside the map layer, below the map controls', () => {
		// .trip-hero-map-layer is isolated: a scrim painted as its later sibling covers the whole layer,
		// so the globe chip (z-index 1), GPX toggle and MapLibre controls (z-index 2) end up dimmed.
		// Inside the layer, after the map, it still darkens the map but stacks under those controls.
		const page = readFileSync('src/routes/trips/[id]/+page.svelte', 'utf8');
		const layer = page.match(/<div class="trip-hero-map-layer">([\s\S]*?)\n\t{3}<\/div>/)?.[1] ?? '';
		const map = layer.indexOf('<TripMap');
		const scrim = layer.indexOf('<div class="trip-hero-map-scrim"></div>');
		expect(map).toBeGreaterThanOrEqual(0);
		expect(scrim).toBeGreaterThan(map);
		expect(page.match(/trip-hero-map-scrim"/g)).toHaveLength(1);
	});
});

const trackProps = {
	...baseProps,
	tracks: [{ url: '/track.gpx', color: '#123456', label: 'Alpine loop' }]
};

describe('TripMap GPX popups', () => {
	it('adds a circle waypoint layer and toggles it with the line layers', async ({ onTestFinished }) => {
		const app = mountMap(trackProps);
		onTestFinished(() => unmount(app));
		await flush();

		const layers = created[0].addLayer.mock.calls.map(([layer]) => layer);
		expect(layers.map((layer) => layer.id)).toEqual([
			'gpx-track-casing-0',
			'gpx-track-line-0',
			'gpx-track-waypoints-0'
		]);
		expect(layers[2]).toMatchObject({
			type: 'circle',
			source: 'gpx-track-0',
			filter: ['==', ['geometry-type'], 'Point'],
			paint: {
				'circle-color': '#123456',
				'circle-radius': 6,
				'circle-stroke-width': 2,
				'circle-stroke-color': '#ffffff'
			}
		});
	});

	it('opens an escaped waypoint popup and closes it when tracks are hidden', async ({ onTestFinished }) => {
		const app = mountMap(trackProps);
		onTestFinished(() => unmount(app));
		await flush();

		const onWaypointClick = handlers(created[0], 'click', 'gpx-track-waypoints-0')[0]?.fn;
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
		const popup = popups[0]!;
		expect(popup.options).toEqual({ closeButton: false });
		expect(popup.lngLat).toEqual([8, 46.5]);
		expect(popup.dom?.textContent).toContain('<script>alert(1)</script>');
		expect(popup.dom?.textContent).toContain('Elevation: 3001 m');
		expect(popup.dom?.querySelector('script')).toBeNull();
		expect(popup.dom?.innerHTML ?? '').not.toMatch(/<script/i);

		const toggle = document.querySelector<HTMLLabelElement>('.map-track-toggle')!;
		flushSync(() => toggle.click());
		expect(popup.removed).toBe(true);
	});

	it('opens a track popup with label and distance, unless a waypoint is under the click', async ({
		onTestFinished
	}) => {
		const app = mountMap(trackProps);
		onTestFinished(() => unmount(app));
		await flush();

		const map = created[0];
		const onLineClick = handlers(map, 'click', 'gpx-track-line-0')[0]?.fn;
		expect(onLineClick).toEqual(expect.any(Function));
		const lngLat = { lng: 7.1, lat: 46.05 };
		map.queryRenderedFeatures.mockReturnValueOnce([{ geometry: { type: 'Point' } }]);
		onLineClick({ point: { x: 3, y: 4 }, lngLat, features: [] });
		expect(popups).toHaveLength(0);
		expect(map.queryRenderedFeatures).toHaveBeenCalledWith({ x: 3, y: 4 }, {
			layers: ['gpx-track-waypoints-0']
		});

		onLineClick({
			point: { x: 3, y: 4 },
			lngLat,
			features: [{ geometry: { type: 'LineString', coordinates: [] }, properties: { name: 'Segment' } }]
		});
		expect(popups).toHaveLength(1);
		expect(popups[0]!.lngLat).toBe(lngLat);
		expect(popups[0]!.dom?.textContent).toContain('Alpine loop');
		expect(popups[0]!.dom?.textContent).toContain('15.4 km');
	});
});
