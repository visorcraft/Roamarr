// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
// @ts-ignore — internal Svelte client runtime, used by the inline DOM test helper
import { mount, unmount } from '../../../../node_modules/svelte/src/internal/client/render.js';
// @ts-ignore — internal Svelte client runtime
import { flushSync } from '../../../../node_modules/svelte/src/internal/client/reactivity/batch.js';

// Force the bare `svelte` specifier to its client build. Vitest runs under the
// node condition, which otherwise resolves `svelte` to index-server.js and makes
// state updates throw during this jsdom mount harness.
// @ts-ignore — internal Svelte client runtime
vi.mock('svelte', async () => await import('../../../../node_modules/svelte/src/index-client.js'));

const h = vi.hoisted(() => {
	const calls: string[] = [];
	const submitted: Array<(opts: { result: { type: string } }) => Promise<void> | void> = [];
	return {
		calls,
		submitted,
		invalidateAll: vi.fn(async () => {
			calls.push('invalidateAll');
		}),
		applyAction: vi.fn(async (result: { type: string }) => {
			calls.push(`apply:${result.type}`);
		}),
		goto: vi.fn(() => {
			calls.push('goto');
		})
	};
});

vi.mock('$app/forms', () => ({
	applyAction: h.applyAction,
	enhance: (node: HTMLFormElement, submit?: (input: unknown) => unknown) => {
		const onSubmit = (event: Event) => {
			event.preventDefault();
			const callback = submit?.({});
			if (typeof callback === 'function') h.submitted.push(callback as (typeof h.submitted)[number]);
		};
		node.addEventListener('submit', onSubmit);
		return {
			destroy() {
				node.removeEventListener('submit', onSubmit);
			}
		};
	}
}));
vi.mock('$app/navigation', () => ({
	invalidateAll: h.invalidateAll,
	goto: h.goto
}));
vi.mock('$app/env', () => ({ browser: true, dev: false, building: false, version: '0.0.0' }));

vi.mock('gridjs', () => ({
	html: (value: string) => ({ __html: value }),
	Grid: class {
		config: { server?: { url?: unknown; data?: (opts: unknown) => Promise<{ data?: Record<string, unknown>[] }> } };
		constructor(config: unknown) {
			this.config = config as typeof this.config;
		}
		render(el: HTMLElement) {
			const load = this.config.server?.data;
			void Promise.resolve(load?.({ url: this.config.server?.url ?? {} })).then((res) => {
				const rows = res?.data ?? [];
				el.innerHTML = rows
					.map(
						(row) =>
							`<select data-grid-action-select="true" data-row-id="${String(row.code)}"><option value=""></option><option value="edit">Edit</option><option value="remove">Remove</option></select>`
					)
					.join('');
			});
			return this;
		}
		updateConfig() {
			h.calls.push('reload');
			return this;
		}
		forceRender() {
			return this;
		}
		destroy() {}
	}
}));

import { COUNTRIES } from '$lib/countries';
import { countryContinent } from '$lib/countryContinents';
import VisitedPlacePage from './VisitedPlacePage.svelte';

function continentProgress(continent: string, visited: string[]) {
	const all = COUNTRIES.filter((country) => countryContinent(country.code) === continent);
	return {
		visited: all.filter((country) => visited.includes(country.code)).length,
		total: all.length
	};
}

function pageData(over: Record<string, unknown> = {}) {
	return {
		visitedCodes: [] as string[],
		rows: [] as Record<string, unknown>[],
		countryCount: 1,
		stateCount: 1,
		autoMarkVisited: false,
		tab: 'list',
		q: '',
		page: 1,
		currentPath: '/profile/visited/countries?tab=list',
		options: [],
		today: '2026-11-29',
		...over
	};
}

function badges() {
	return [...document.querySelectorAll('button.badge')];
}

function countryButton(code: string) {
	return badges().find((button) => button.querySelector('.font-mono')?.textContent === code);
}

function continentHeader(name: string) {
	return [...document.querySelectorAll('h2')].find((heading) => heading.textContent?.includes(name));
}

function setFilter(value: string) {
	const input = document.querySelector('input[type="search"]') as HTMLInputElement;
	expect(input).toBeTruthy();
	input.value = value;
	input.dispatchEvent(new Event('input', { bubbles: true }));
	flushSync();
}

describe('VisitedPlacePage', () => {
	const mounted: unknown[] = [];

	beforeEach(() => {
		h.calls.length = 0;
		h.submitted.length = 0;
		h.invalidateAll.mockClear();
		h.applyAction.mockClear();
		h.goto.mockClear();
		HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
			this.open = true;
		};
		HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
			this.open = false;
		};
	});

	afterEach(() => {
		for (const app of mounted) unmount(app);
		mounted.length = 0;
		document.body.innerHTML = '';
		vi.unstubAllGlobals();
	});

	function mountPage(kind: 'country' | 'state', data: Record<string, unknown>) {
		const app = mount(VisitedPlacePage, {
			target: document.body,
			props: { data, form: null, kind }
		});
		flushSync();
		mounted.push(app);
		return app;
	}

	test('country toggles expose pressed state and continent visited/total counts', () => {
		const visited = ['FR', 'DE', 'JP'];
		mountPage('country', pageData({ visitedCodes: visited, countryCount: 3 }));

		expect(countryButton('FR')?.getAttribute('aria-pressed')).toBe('true');
		expect(countryButton('DE')?.getAttribute('aria-pressed')).toBe('true');
		expect(countryButton('IT')?.getAttribute('aria-pressed')).toBe('false');
		expect(countryButton('JP')?.getAttribute('aria-pressed')).toBe('true');

		const europe = continentProgress('Europe', visited);
		const asia = continentProgress('Asia', visited);
		expect(europe.total).toBeGreaterThan(europe.visited);
		expect(continentHeader('Europe')?.textContent).toContain(`${europe.visited} / ${europe.total}`);
		expect(continentHeader('Asia')?.textContent).toContain(`${asia.visited} / ${asia.total}`);
		expect(document.querySelector('input[type="search"]')?.getAttribute('aria-label')).toBe('Filter countries');
	});

	test('country quick filter narrows the list and shows an empty state', () => {
		const visited = ['JP'];
		mountPage('country', pageData({ visitedCodes: visited, countryCount: 1 }));
		const asia = continentProgress('Asia', visited);

		setFilter('jP');
		expect(badges().map((button) => button.querySelector('.font-mono')?.textContent)).toEqual(['JP']);
		expect(continentHeader('Asia')?.textContent).toContain(`${asia.visited} / ${asia.total}`);
		expect(asia.total).toBeGreaterThan(1);
		expect(continentHeader('Europe')).toBeUndefined();

		setFilter('FrAnCe');
		expect(badges().map((button) => button.querySelector('.font-mono')?.textContent)).toEqual(['FR']);
		expect(continentHeader('Europe')).toBeTruthy();
		expect(continentHeader('Asia')).toBeUndefined();

		setFilter('zzzz-no-such-country');
		expect(badges()).toHaveLength(0);
		expect(document.body.textContent).toContain('No countries match this filter.');
	});

	test('state toggles expose pressed state and the full state name', () => {
		mountPage(
			'state',
			pageData({
				visitedCodes: ['US-CA'],
				stateCount: 1,
				currentPath: '/profile/visited/states?tab=list'
			})
		);

		const california = document.querySelector('button[aria-label="California"]');
		const alabama = document.querySelector('button[aria-label="Alabama"]');
		expect(california?.getAttribute('aria-pressed')).toBe('true');
		expect(california?.getAttribute('title')).toBe('California');
		expect(california?.textContent?.trim()).toBe('CA');
		expect(alabama?.getAttribute('aria-pressed')).toBe('false');
		expect(alabama?.getAttribute('aria-label')).toBe('Alabama');
		expect(document.querySelector('input[type="search"]')?.getAttribute('aria-label')).toBe('Filter U.S. states');
	});

	test('state quick filter matches name, code, and display code', () => {
		mountPage(
			'state',
			pageData({
				visitedCodes: ['US-CA', 'US-TX'],
				stateCount: 2,
				currentPath: '/profile/visited/states?tab=list'
			})
		);

		setFilter('calif');
		expect(badges().map((button) => button.getAttribute('aria-label'))).toEqual(['California']);

		setFilter('us-tx');
		expect(badges().map((button) => button.getAttribute('aria-label'))).toEqual(['Texas']);

		setFilter('tx');
		expect(badges().map((button) => button.getAttribute('aria-label'))).toEqual(['Texas']);

		setFilter('zzzz-no-such-state');
		expect(badges()).toHaveLength(0);
		expect(document.body.textContent).toContain('No U.S. states match this filter.');
	});

	test('list toggles refresh in place without navigating', async () => {
		mountPage('country', pageData({ visitedCodes: ['FR'], countryCount: 1 }));
		const form = document.querySelector('form[action="?/unmark"]') as HTMLFormElement;
		expect(form).toBeTruthy();

		async function submit(type: string) {
			h.calls.length = 0;
			h.invalidateAll.mockClear();
			h.applyAction.mockClear();
			h.goto.mockClear();
			const before = h.submitted.length;
			form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
			expect(h.submitted).toHaveLength(before + 1);
			await h.submitted[before]({ result: { type } });
		}

		await submit('success');
		expect(h.calls).toEqual(['invalidateAll']);
		expect(h.goto).not.toHaveBeenCalled();
		expect(h.applyAction).not.toHaveBeenCalled();

		await submit('redirect');
		expect(h.calls).toEqual(['invalidateAll']);
		expect(h.goto).not.toHaveBeenCalled();
		expect(h.applyAction).not.toHaveBeenCalled();

		await submit('failure');
		expect(h.calls).toEqual(['apply:failure']);
		expect(h.invalidateAll).not.toHaveBeenCalled();
		expect(h.goto).not.toHaveBeenCalled();

		await submit('error');
		expect(h.calls).toEqual(['apply:error']);
		expect(h.invalidateAll).not.toHaveBeenCalled();
		expect(h.goto).not.toHaveBeenCalled();
	});

	test('removing a visit reloads the grid after invalidating', async () => {
		const fetchMock = vi.fn(async (url: string, init: { method: string; body: FormData }) => new Response(null, { status: 200 }));
		vi.stubGlobal('fetch', fetchMock);
		mountPage('country', pageData({
			tab: 'visits',
			currentPath: '/profile/visited/countries',
			visitedCodes: ['FR'],
			rows: [
				{
					code: 'FR',
					name: 'France',
					displayCode: 'FR',
					firstVisitedOn: '2020-01-01',
					lastVisitedOn: '2020-01-02',
					source: 'manual'
				}
			]
		}));

		const select = await vi.waitFor(() => {
			const found = document.querySelector('[data-grid-action-select]') as HTMLSelectElement | null;
			expect(found).toBeTruthy();
			return found!;
		});
		h.calls.length = 0;
		select.value = 'remove';
		select.dispatchEvent(new Event('change', { bubbles: true }));
		flushSync();

		const confirm = [...document.querySelectorAll('button')].find(
			(button) => button.textContent?.trim() === 'Remove' && button.className.includes('btn-danger')
		);
		expect(confirm).toBeTruthy();
		confirm!.click();

		await vi.waitFor(() => expect(h.calls).toEqual(['invalidateAll', 'reload']));
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const call = fetchMock.mock.calls[0];
		expect(call).toBeTruthy();
		const [url, init] = call!;
		expect(url).toBe('?/unmark');
		expect(init.method).toBe('POST');
		expect(init.body.get('code')).toBe('FR');
		expect(init.body.get('returnTo')).toBe('/profile/visited/countries');
		expect(h.goto).not.toHaveBeenCalled();
	});
});
