// @vitest-environment jsdom
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
	createGpxPopupContent,
	formatTrackDistance,
	formatWaypointElevation,
	loadGpxTrack,
	loadGpxTracks
} from './gpxTracks';

const GPX = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="test">
	<wpt lat="46.5" lon="8.0"><name>Summit</name><ele>3000.5</ele></wpt>
	<trk>
		<name>Morning hike</name>
		<trkseg>
			<trkpt lat="46.0" lon="7.0"></trkpt>
			<trkpt lat="46.0" lon="7.1"></trkpt>
		</trkseg>
	</trk>
</gpx>`;

const ref = { url: '/hike.gpx', color: '#123456', label: 'Morning hike' };

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('loadGpxTrack', () => {
	test('preserves stats, bounds, and geojson for tracks and waypoints', async () => {
		vi.stubGlobal('fetch', vi.fn(async () => new Response(GPX, { status: 200 })));

		const loaded = await loadGpxTrack(ref);

		expect(loaded).not.toBeNull();
		expect(loaded).toMatchObject({ url: ref.url, color: ref.color, label: ref.label });
		expect(loaded!.stats.points).toBe(3);
		expect(loaded!.stats.distanceM).toBeGreaterThan(7_000);
		expect(loaded!.stats.distanceM).toBeLessThan(8_000);
		expect(loaded!.bounds).toEqual({ minLat: 46, minLng: 7, maxLat: 46.5, maxLng: 8 });
		expect(loaded!.geojson.features.map((f) => f.geometry.type).sort()).toEqual(['LineString', 'Point']);
		expect(loaded!.geojson.features.find((f) => f.geometry.type === 'Point')!.properties).toMatchObject({
			name: 'Summit',
			ele: 3000.5
		});
	});

	test('returns null on HTTP error or invalid XML', async () => {
		vi.stubGlobal('fetch', vi.fn(async () => new Response('missing', { status: 404 })));
		expect(await loadGpxTrack(ref)).toBeNull();

		vi.stubGlobal('fetch', vi.fn(async () => new Response('<gpx><unclosed>', { status: 200 })));
		expect(await loadGpxTrack(ref)).toBeNull();

		vi.stubGlobal('fetch', vi.fn(async () => new Response('<foo></foo>', { status: 200 })));
		expect(await loadGpxTrack(ref)).toBeNull();
	});
});

describe('loadGpxTracks', () => {
	test('skips failed fetches and keeps valid tracks with stats', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string) => {
				if (String(url).includes('bad')) return new Response('no', { status: 500 });
				return new Response(GPX, { status: 200 });
			})
		);

		const loaded = await loadGpxTracks([
			{ url: '/bad.gpx', color: '#000000', label: 'Broken' },
			{ url: '/good.gpx', color: '#123456', label: 'Morning hike' }
		]);

		expect(loaded).toHaveLength(1);
		expect(loaded[0]).toMatchObject({ url: '/good.gpx', label: 'Morning hike' });
		expect(loaded[0]!.stats.points).toBe(3);
		expect(loaded[0]!.stats.distanceM).toBeGreaterThan(0);
	});
});

describe('formatTrackDistance', () => {
	test('formats meters under 1000 and kilometers at or above 1000', () => {
		expect(formatTrackDistance(1)).toBe('1 m');
		expect(formatTrackDistance(999.4)).toBe('999 m');
		expect(formatTrackDistance(1000)).toBe('1.0 km');
		expect(formatTrackDistance(15400)).toBe('15.4 km');
	});

	test('returns an empty string for zero or invalid numbers', () => {
		expect(formatTrackDistance(0)).toBe('');
		expect(formatTrackDistance(-5)).toBe('');
		expect(formatTrackDistance(Number.NaN)).toBe('');
		expect(formatTrackDistance(Number.POSITIVE_INFINITY)).toBe('');
		expect(formatTrackDistance(null)).toBe('');
		expect(formatTrackDistance(undefined)).toBe('');
	});
});

describe('formatWaypointElevation', () => {
	test('formats finite numbers and rejects blank or non-numeric values', () => {
		expect(formatWaypointElevation(3000.5)).toBe('3001 m');
		expect(formatWaypointElevation(0)).toBe('0 m');
		expect(formatWaypointElevation('12.2')).toBe('12 m');
		expect(formatWaypointElevation(null)).toBeNull();
		expect(formatWaypointElevation(undefined)).toBeNull();
		expect(formatWaypointElevation('')).toBeNull();
		expect(formatWaypointElevation(true)).toBeNull();
		expect(formatWaypointElevation(false)).toBeNull();
		expect(formatWaypointElevation('nope')).toBeNull();
		expect(formatWaypointElevation(Number.NaN)).toBeNull();
	});
});

describe('createGpxPopupContent', () => {
	test('sets text via textContent so markup payloads stay literal text', () => {
		const el = createGpxPopupContent('<img src=x onerror=alert(1)>', '<script>alert(1)</script>');

		expect(el.querySelector('img')).toBeNull();
		expect(el.querySelector('script')).toBeNull();
		expect(el.innerHTML).not.toMatch(/<img/i);
		expect(el.innerHTML).not.toMatch(/<script/i);
		expect(el.textContent).toContain('<img src=x onerror=alert(1)>');
		expect(el.textContent).toContain('<script>alert(1)</script>');

		const title = el.children[0] as HTMLElement;
		const subtitle = el.children[1] as HTMLElement;
		expect(title.className).toBe('font-semibold text-[var(--theme-strong)]');
		expect(title.childElementCount).toBe(0);
		expect(title.textContent).toBe('<img src=x onerror=alert(1)>');
		expect(subtitle.className).toBe('text-xs muted');
		expect(subtitle.childElementCount).toBe(0);
		expect(subtitle.textContent).toBe('<script>alert(1)</script>');
	});

	test('omits the subtitle row when the subtitle is empty', () => {
		expect(createGpxPopupContent('Summit').children).toHaveLength(1);
		expect(createGpxPopupContent('Summit', '').children).toHaveLength(1);
		expect(createGpxPopupContent('Summit', null).children).toHaveLength(1);
		expect(createGpxPopupContent('Summit', 'Elevation: 3001 m').children).toHaveLength(2);
	});
});
