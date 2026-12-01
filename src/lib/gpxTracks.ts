import type { FeatureCollection } from 'geojson';
import { parseGpx, type GpxBounds, type GpxStats } from '$lib/gpx';

/** A GPX track to render on a map: same-origin download URL plus styling. */
export interface GpxTrackRef {
	url: string;
	color: string;
	label: string;
}

export interface LoadedGpxTrack extends GpxTrackRef {
	geojson: FeatureCollection;
	bounds: GpxBounds | null;
	stats: GpxStats;
}

/**
 * Fetch and parse a GPX track for map rendering. Returns null when the file
 * is missing or unparsable — a broken upload must never break the whole map.
 */
export async function loadGpxTrack(ref: GpxTrackRef): Promise<LoadedGpxTrack | null> {
	try {
		const res = await fetch(ref.url);
		if (!res.ok) return null;
		const { geojson, bounds, stats } = parseGpx(await res.text());
		return { ...ref, geojson, bounds, stats };
	} catch {
		return null;
	}
}

export async function loadGpxTracks(refs: GpxTrackRef[]): Promise<LoadedGpxTrack[]> {
	const loaded = await Promise.all(refs.map(loadGpxTrack));
	return loaded.filter((t): t is LoadedGpxTrack => t != null);
}

/** Human distance for a track popup. Empty when there is nothing to show. */
export function formatTrackDistance(distanceM: number | null | undefined): string {
	if (!Number.isFinite(distanceM) || (distanceM as number) <= 0) return '';
	if ((distanceM as number) < 1000) return `${Math.round(distanceM as number)} m`;
	return `${((distanceM as number) / 1000).toFixed(1)} km`;
}

/** Human elevation for a waypoint popup, or null when the value is unusable. */
export function formatWaypointElevation(ele: unknown): string | null {
	if (ele == null || ele === '' || typeof ele === 'boolean') return null;
	const n = Number(ele);
	if (!Number.isFinite(n)) return null;
	return `${Math.round(n)} m`;
}

/**
 * Popup body for a GPX track or waypoint. Text is assigned only through
 * textContent so names from the file cannot inject markup.
 */
export function createGpxPopupContent(title: string, subtitle?: string | null): HTMLDivElement {
	const wrapper = document.createElement('div');
	const titleEl = document.createElement('div');
	titleEl.className = 'font-semibold text-[var(--theme-strong)]';
	titleEl.textContent = title;
	wrapper.append(titleEl);
	if (typeof subtitle === 'string' && subtitle.length > 0) {
		const subtitleEl = document.createElement('div');
		subtitleEl.className = 'text-xs muted';
		subtitleEl.textContent = subtitle;
		wrapper.append(subtitleEl);
	}
	return wrapper;
}
