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

const { created, removed, markers, MapMock, MarkerMock } = vi.hoisted(() => {
	const created: MapMock[] = [];
	const removed: MapMock[] = [];
	const markers: MarkerMock[] = [];
	class MapMock {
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
	}
	class MarkerMock {
		setLngLat = vi.fn(() => this);
		addTo() {
			markers.push(this);
			return this;
		}
	}
	return { created, removed, markers, MapMock, MarkerMock };
});

// The component gates mount work on `$app/env` browser. Vitest loads
// the kit virtual module under the SSR transform, which makes `browser` false;
// force it true so the client teardown paths under test actually run.
vi.mock('$app/env', () => ({ browser: true, dev: false, building: false, version: '0.0.0' }));
vi.mock('maplibre-gl', () => ({
	Map: MapMock,
	Marker: MarkerMock,
	LngLatBounds: class {},
	setWorkerUrl: vi.fn()
}));
vi.mock('maplibre-gl/dist/maplibre-gl.css', () => ({}));
vi.mock('maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url', () => ({ default: 'blob:worker' }));
vi.mock('$lib/gpxTracks', () => ({
	loadGpxTracks: async () => [{ geojson: { type: 'FeatureCollection', features: [] }, bounds: null, color: '#123456' }]
}));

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
});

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
			['gpx-track-line-0', 'visibility', 'visible']
		]);

		visibility.mockClear();
		flushSync(() => toggle.click());
		expect(checkbox.checked).toBe(false);
		expect(visibility.mock.calls).toEqual([
			['gpx-track-casing-0', 'visibility', 'none'],
			['gpx-track-line-0', 'visibility', 'none']
		]);

		visibility.mockClear();
		flushSync(() => checkbox.click());
		expect(checkbox.checked).toBe(true);
		expect(visibility.mock.calls).toEqual([
			['gpx-track-casing-0', 'visibility', 'visible'],
			['gpx-track-line-0', 'visibility', 'visible']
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
		const toggle = component.match(/\.map-track-toggle\s*\{([^}]+)\}/)?.[1];
		const globe = component.match(/\.globe-open\s*\{([^}]+)\}/)?.[1];
		expect(toggle).toMatch(/z-index:\s*2;/);
		expect(toggle).toMatch(/pointer-events:\s*auto;/);
		expect(globe).toMatch(/z-index:\s*1;/);
		expect(globe).toMatch(/inset:\s*0;/);

		const css = readFileSync('src/app.css', 'utf8');
		expect(css).toMatch(/\.trip-hero-map-layer\s+:where\(button,\s*\.map-track-toggle\)\s*\{\s*pointer-events:\s*auto;/);
	});
});
