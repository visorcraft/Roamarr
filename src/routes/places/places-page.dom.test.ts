// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
// @ts-ignore — internal Svelte client runtime, used by the inline DOM mount harness
import { mount, unmount } from '../../../node_modules/svelte/src/internal/client/render.js';
// @ts-ignore — internal Svelte client runtime
import { flushSync } from '../../../node_modules/svelte/src/internal/client/reactivity/batch.js';

// Force the bare `svelte` specifier to its client build. Vitest runs under the
// node condition, which otherwise resolves `svelte` to index-server.js and makes
// lifecycle functions throw during this jsdom mount harness.
// @ts-ignore — internal Svelte client runtime
vi.mock('svelte', async () => await import('../../../node_modules/svelte/src/index-client.js'));

vi.mock('$app/forms', () => ({
	enhance: () => ({ destroy() {} })
}));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$app/env', () => ({ browser: true, dev: false, building: false, version: '0.0.0' }));
vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/places') } }));

import { tick } from 'svelte';
import PlacesPage from './+page.svelte';

if (typeof HTMLDialogElement !== 'undefined') {
	if (typeof HTMLDialogElement.prototype.showModal !== 'function') {
		HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
			this.open = true;
		};
	}
	if (typeof HTMLDialogElement.prototype.close !== 'function') {
		HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
			this.open = false;
		};
	}
}

interface SearchHit {
	name: string;
	displayName: string;
	lat: number;
	lng: number;
}

const HITS: Record<string, SearchHit> = {
	'result a': { name: 'Result A', displayName: 'Result A, Paris', lat: 1.1, lng: 2.2 },
	'result b': { name: 'Result B', displayName: 'Result B, Lyon', lat: 3.3, lng: 4.4 },
	'result c': { name: 'Result C', displayName: 'Result C, Nice', lat: 5.5, lng: 6.6 }
};

function buildData() {
	return {
		filters: { q: '', status: '', favorite: false, categoryId: null },
		categories: [{ id: 7, name: 'Museums', color: '#ff0000' }],
		places: [],
		markers: [],
		gpxTracks: [],
		galleries: {},
		linksByPlace: {},
		citiesById: {},
		map: null,
		mapsEnabled: false,
		placeSearchProvider: 'nominatim'
	} as any;
}

describe('places page search and category editing (client)', () => {
	const mounted: unknown[] = [];
	const originalFetch = globalThis.fetch;

	afterEach(() => {
		for (const app of mounted) unmount(app);
		mounted.length = 0;
		document.body.innerHTML = '';
		globalThis.fetch = originalFetch;
	});

	function mountPage() {
		const app = mount(PlacesPage, {
			target: document.body,
			props: { data: buildData(), form: undefined } as any
		});
		flushSync();
		mounted.push(app);
		return app;
	}

	function placeForm() {
		const form = document.querySelector('form[action="?/savePlace"]') as HTMLFormElement | null;
		expect(form).toBeTruthy();
		return form!;
	}

	function field(name: string) {
		const input = placeForm().querySelector(`[name="${name}"]`) as HTMLInputElement | null;
		expect(input).toBeTruthy();
		return input!;
	}

	async function openCreate() {
		const button = Array.from(document.querySelectorAll('button')).find((el) => el.textContent?.trim() === 'Add place');
		expect(button).toBeTruthy();
		button!.click();
		await tick();
		flushSync();
	}

	async function searchAndPick(query: string, resultName: string) {
		const search = document.querySelector('#place-search') as HTMLInputElement;
		expect(search).toBeTruthy();
		search.value = query;
		search.dispatchEvent(new Event('input', { bubbles: true }));
		const searchButton = Array.from(document.querySelectorAll('button')).find(
			(el) => el.textContent?.trim() === 'Search'
		);
		expect(searchButton).toBeTruthy();
		searchButton!.click();
		await tick();
		await vi.waitFor(() => {
			const hit = Array.from(document.querySelectorAll('button')).find((el) => el.textContent?.includes(resultName));
			expect(hit).toBeTruthy();
		});
		const hit = Array.from(document.querySelectorAll('button')).find((el) => el.textContent?.includes(resultName))!;
		return hit;
	}

	it('replaces a prefilled name when a later search result is picked', async () => {
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
			const q = new URL(String(input), 'http://localhost').searchParams.get('q') ?? '';
			return new Response(JSON.stringify({ results: [HITS[q]] }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			});
		}) as typeof fetch;

		mountPage();
		await openCreate();

		const first = await searchAndPick('result a', 'Result A');
		expect(first.className).toContain('hover:bg-[var(--theme-subtle-hover)]');
		expect(first.className).not.toContain('hover:bg-muted/40');
		first.click();
		await tick();
		flushSync();

		expect(field('name').value).toBe('Result A');
		expect(field('address').value).toBe('Result A, Paris');
		expect(field('lat').value).toBe('1.1');
		expect(field('lng').value).toBe('2.2');

		const second = await searchAndPick('result b', 'Result B');
		second.click();
		await tick();
		flushSync();

		expect(field('name').value).toBe('Result B');
		expect(field('address').value).toBe('Result B, Lyon');
		expect(field('lat').value).toBe('3.3');
		expect(field('lng').value).toBe('4.4');
	});

	it('keeps a manually typed name when a search result is picked', async () => {
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
			const q = new URL(String(input), 'http://localhost').searchParams.get('q') ?? '';
			return new Response(JSON.stringify({ results: [HITS[q]] }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			});
		}) as typeof fetch;

		mountPage();
		await openCreate();

		const name = field('name');
		name.value = 'My custom place';
		name.dispatchEvent(new Event('input', { bubbles: true }));
		await tick();

		const hit = await searchAndPick('result c', 'Result C');
		hit.click();
		await tick();
		flushSync();

		expect(field('name').value).toBe('My custom place');
		expect(field('address').value).toBe('Result C, Nice');
		expect(field('lat').value).toBe('5.5');
		expect(field('lng').value).toBe('6.6');
	});

	it('opens an inline category editor and closes it on cancel', async () => {
		mountPage();
		const edit = document.querySelector('button[aria-label="Edit category Museums"]') as HTMLButtonElement | null;
		expect(edit).toBeTruthy();
		edit!.click();
		await tick();
		flushSync();

		const form = document.querySelector('form[action="?/updateCategory"]') as HTMLFormElement | null;
		expect(form).toBeTruthy();
		expect((form!.querySelector('input[name="id"]') as HTMLInputElement).value).toBe('7');
		expect((form!.querySelector('input[name="returnTo"]') as HTMLInputElement).value).toBe('/places');
		expect((form!.querySelector('input[name="name"]') as HTMLInputElement).value).toBe('Museums');
		expect((form!.querySelector('input[name="color"]') as HTMLInputElement).value).toBe('#ff0000');

		const cancel = Array.from(form!.querySelectorAll('button')).find((el) => el.textContent?.trim() === 'Cancel');
		expect(cancel).toBeTruthy();
		cancel!.click();
		await tick();
		flushSync();

		expect(document.querySelector('form[action="?/updateCategory"]')).toBeNull();
		expect(document.querySelector('button[aria-label="Edit category Museums"]')).toBeTruthy();
		expect(document.querySelector('button[aria-label="Delete category Museums"]')).toBeTruthy();
	});
});
