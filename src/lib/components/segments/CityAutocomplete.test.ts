// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
// @ts-ignore — internal Svelte client runtime, used by the inline DOM test helper
import { mount, unmount } from '../../../../node_modules/svelte/src/internal/client/render.js';
// @ts-ignore — internal Svelte client runtime
import { flushSync } from '../../../../node_modules/svelte/src/internal/client/reactivity/batch.js';
// @ts-ignore Internal Svelte client runtime for reactive mount props.
import { proxy } from '../../../../node_modules/svelte/src/internal/client/proxy.js';
import CityAutocomplete from './CityAutocomplete.svelte';

type City = {
	geonameId?: number;
	name: string;
	lat: number;
	lng: number;
	admin1Code?: string;
	admin1Name?: string;
};
type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e?: unknown) => void };

function deferred<T>(): Deferred<T> {
	let resolve!: (v: T) => void;
	let reject!: (e?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

describe('CityAutocomplete', () => {
	const mounted: unknown[] = [];
	const calls: Array<{
		url: string;
		d: Deferred<{ ok: boolean; json: () => Promise<{ cities: City[] }> }>;
	}> = [];
	const fetchMock = vi.fn((url: string) => {
		const d = deferred<{ ok: boolean; json: () => Promise<{ cities: City[] }> }>();
		calls.push({ url, d });
		return d.promise;
	});

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		vi.stubGlobal('fetch', fetchMock);
		calls.length = 0;
		fetchMock.mockClear();
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.useRealTimers();
		for (const app of mounted) unmount(app);
		mounted.length = 0;
		document.body.innerHTML = '';
	});

	const scrollIntoView = vi.fn();
	beforeEach(() => {
		Element.prototype.scrollIntoView = scrollIntoView;
	});
	afterEach(() => {
		vi.restoreAllMocks();
		delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
	});

	function mountAutocomplete(extra: Record<string, unknown> = {}) {
		const props: { countryCode: string; admin1Code: string } = proxy({
			countryCode: 'FR', admin1Code: '', name: 'city', value: '', latName: 'lat', lngName: 'lng', ...extra
		});
		const app = mount(CityAutocomplete, {
			target: document.body,
			props
		});
		flushSync();
		mounted.push(app);
		return props;
	}

	function getInput(): HTMLInputElement {
		const el = document.querySelector('input[type="text"]');
		if (!el) throw new Error('text input not found');
		return el as HTMLInputElement;
	}

	function type(value: string) {
		const input = getInput();
		input.value = value;
		input.dispatchEvent(new Event('input', { bubbles: true }));
	}

	async function flushLookup() {
		await vi.advanceTimersByTimeAsync(0);
		flushSync();
	}

	function listbox() {
		return document.querySelector('[role="listbox"]');
	}

	function resolveWith(cities: City[]) {
		return { ok: true, json: async () => ({ cities }) };
	}

	it.each([
		{ admin1Code: '', labels: ['Dallas · Texas', 'Dallas · GA'] },
		{ admin1Code: 'TX', labels: ['Dallas', 'Dallas'] }
	])('uses region context only in unscoped suggestions (admin1 "$admin1Code")', async ({ admin1Code, labels }) => {
		mountAutocomplete({ countryCode: 'US', admin1Code });
		const input = getInput();
		expect(input.getAttribute('aria-controls')).toBeNull();

		type('dal');
		await vi.advanceTimersByTimeAsync(150);
		calls[0].d.resolve(resolveWith([
			{ geonameId: 1, name: 'Dallas', lat: 32.78, lng: -96.8, admin1Code: 'TX', admin1Name: 'Texas' },
			{ geonameId: 2, name: 'Dallas', lat: 32.78, lng: -96.8, admin1Code: 'GA' }
		]));
		await flushLookup();

		expect(input.getAttribute('aria-controls')).toBe('city-listbox');
		expect(listbox()?.id).toBe('city-listbox');
		const buttons = [...document.querySelectorAll<HTMLButtonElement>('[role="option"] button')];
		expect(buttons.map((button) => button.textContent?.replace(/\s+/g, ' ').trim())).toEqual(labels);
		buttons[0].click();
		flushSync();
		expect(input.value).toBe('Dallas');
		expect(input.getAttribute('aria-controls')).toBeNull();
		expect(listbox()).toBeNull();
	});

	it.each(['countryCode', 'admin1Code'] as const)('drops stale suggestions when %s changes', async (scope) => {
		const props = mountAutocomplete();
		type('pa');
		await vi.advanceTimersByTimeAsync(150);
		calls[0].d.resolve(resolveWith([{ name: 'Paris', lat: 48.85, lng: 2.35 }]));
		await flushLookup();
		expect(listbox()?.textContent).toContain('Paris');

		type('par');
		await vi.advanceTimersByTimeAsync(150);
		expect(calls).toHaveLength(2);
		flushSync(() => { props[scope] = scope === 'countryCode' ? 'US' : '11'; });
		expect(listbox()).toBeNull();
		keydown('ArrowDown');
		expect(listbox()).toBeNull();

		calls[1].d.resolve(resolveWith([{ name: 'Paris', lat: 48.85, lng: 2.35 }]));
		await flushLookup();
		expect(listbox()).toBeNull();

		type('pari');
		flushSync(() => { props[scope] = scope === 'countryCode' ? 'CA' : '24'; });
		await vi.advanceTimersByTimeAsync(150);
		expect(calls).toHaveLength(2);
	});

	it('keeps the newest result when an older lookup resolves last', async () => {
		mountAutocomplete();
		type('pa');
		await vi.advanceTimersByTimeAsync(150);
		flushSync();
		type('par');
		await vi.advanceTimersByTimeAsync(150);
		flushSync();
		expect(calls).toHaveLength(2);
		expect(calls[0].url).toContain('q=pa');
		expect(calls[1].url).toContain('q=par');

		calls[1].d.resolve(resolveWith([{ name: 'Paris', lat: 48.85, lng: 2.35 }]));
		await flushLookup();
		expect(listbox()?.textContent).toContain('Paris');

		calls[0].d.resolve(resolveWith([{ name: 'Palma', lat: 39.57, lng: -0.38 }]));
		await flushLookup();
		expect(listbox()?.textContent).toContain('Paris');
		expect(listbox()?.textContent).not.toContain('Palma');
	});

	it('does not reopen the list when a lookup resolves after blur', async () => {
		mountAutocomplete();
		type('par');
		await vi.advanceTimersByTimeAsync(150);
		flushSync();
		expect(calls).toHaveLength(1);

		getInput().dispatchEvent(new Event('blur'));
		await vi.advanceTimersByTimeAsync(150);
		flushSync();

		calls[0].d.resolve(resolveWith([{ name: 'Paris', lat: 48.85, lng: 2.35 }]));
		await flushLookup();
		expect(listbox()).toBeNull();
		expect(getInput().getAttribute('aria-expanded')).toBe('false');
	});

	it('cancels a queued lookup when the input blurs before the debounce elapses', async () => {
		mountAutocomplete();
		type('par');

		getInput().dispatchEvent(new Event('blur'));
		await vi.advanceTimersByTimeAsync(500);
		flushSync();

		expect(calls).toHaveLength(0);
		expect(listbox()).toBeNull();
	});

	it('a lookup resolving after a selection does not reopen the list', async () => {
		mountAutocomplete();
		type('pa');
		await vi.advanceTimersByTimeAsync(150);
		flushSync();
		expect(calls).toHaveLength(1);

		calls[0].d.resolve(resolveWith([{ name: 'Paris', lat: 48.85, lng: 2.35 }]));
		await flushLookup();
		expect(listbox()?.textContent).toContain('Paris');

		type('pal');
		await vi.advanceTimersByTimeAsync(150);
		flushSync();
		expect(calls).toHaveLength(2);

		const optionButton = Array.from(
			document.querySelectorAll<HTMLElement>('[role="option"] button')
		).find((b) => b.textContent?.trim() === 'Paris');
		expect(optionButton).toBeTruthy();
		optionButton!.click();
		flushSync();

		const latInput = document.querySelector('#lat') as HTMLInputElement;
		expect(latInput.value).toBe('48.85');
		expect(listbox()).toBeNull();

		calls[1].d.resolve(resolveWith([{ name: 'Palermo', lat: 38.12, lng: 13.36 }]));
		await flushLookup();
		expect(listbox()).toBeNull();
	});

	it('wires aria-invalid and describedby when the field has an error', () => {
		mountAutocomplete({ errors: { city: 'Enter a city.' } });
		const input = getInput();
		expect(input.getAttribute('aria-invalid')).toBe('true');
		expect(input.getAttribute('aria-describedby')).toBe('city-error');
		expect(document.getElementById('city-error')?.textContent).toContain('Enter a city.');
	});

	it('omits invalid/describedby without an error', () => {
		mountAutocomplete();
		const input = getInput();
		expect(input.getAttribute('aria-invalid')).toBeNull();
		expect(input.getAttribute('aria-describedby')).toBeNull();
	});

	it('an empty-string error renders no message or aria attributes', () => {
		mountAutocomplete({ errors: { city: '' } });
		const input = getInput();
		expect(input.getAttribute('aria-invalid')).toBeNull();
		expect(input.getAttribute('aria-describedby')).toBeNull();
		expect(document.getElementById('city-error')).toBeNull();
	});

	function keydown(key: string) {
		getInput().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
		flushSync();
	}

	function activeOptionId(): string | null {
		return getInput().getAttribute('aria-activedescendant');
	}

	function lastScrollTargetId(): string | undefined {
		const contexts = (scrollIntoView as { mock?: { instances?: unknown[] } }).mock?.instances;
		const last = contexts?.at(-1) as HTMLElement | undefined;
		return last?.id;
	}

	const threeCities: City[] = [
		{ name: 'Paris', lat: 48.85, lng: 2.35 },
		{ name: 'Parma', lat: 44.8, lng: 10.33 },
		{ name: 'Pisa', lat: 43.72, lng: 10.4 }
	];

	it('scrolls the active option into view as the highlight moves down', async () => {
		mountAutocomplete();
		type('par');
		await vi.advanceTimersByTimeAsync(150);
		flushSync();
		calls[0].d.resolve(resolveWith(threeCities));
		await flushLookup();
		expect(listbox()).not.toBeNull();
		scrollIntoView.mockClear();

		keydown('ArrowDown');
		expect(activeOptionId()).toBe('city-option-1');
		expect(scrollIntoView).toHaveBeenLastCalledWith({ block: 'nearest' });
		expect(lastScrollTargetId()).toBe('city-option-1');

		keydown('ArrowDown');
		expect(activeOptionId()).toBe('city-option-2');
		expect(scrollIntoView).toHaveBeenLastCalledWith({ block: 'nearest' });
		expect(lastScrollTargetId()).toBe('city-option-2');
	});

	it('ArrowUp from the first option scrolls to the wrapped last option', async () => {
		mountAutocomplete();
		type('par');
		await vi.advanceTimersByTimeAsync(150);
		flushSync();
		calls[0].d.resolve(resolveWith(threeCities));
		await flushLookup();
		scrollIntoView.mockClear();

		keydown('ArrowUp');
		expect(activeOptionId()).toBe('city-option-2');
		expect(scrollIntoView).toHaveBeenLastCalledWith({ block: 'nearest' });
		expect(lastScrollTargetId()).toBe('city-option-2');
	});

	it('End and Home move the scroll target', async () => {
		mountAutocomplete();
		type('par');
		await vi.advanceTimersByTimeAsync(150);
		flushSync();
		calls[0].d.resolve(resolveWith(threeCities));
		await flushLookup();
		scrollIntoView.mockClear();

		keydown('End');
		expect(activeOptionId()).toBe('city-option-2');
		expect(scrollIntoView).toHaveBeenLastCalledWith({ block: 'nearest' });
		expect(lastScrollTargetId()).toBe('city-option-2');

		keydown('Home');
		expect(activeOptionId()).toBe('city-option-0');
		expect(scrollIntoView).toHaveBeenLastCalledWith({ block: 'nearest' });
		expect(lastScrollTargetId()).toBe('city-option-0');
	});

	it('does not scroll while the list is closed', async () => {
		mountAutocomplete();
		expect(scrollIntoView).not.toHaveBeenCalled();
		type('par');
		await vi.advanceTimersByTimeAsync(150);
		flushSync();
		expect(scrollIntoView).not.toHaveBeenCalled();

		calls[0].d.resolve(resolveWith(threeCities));
		await flushLookup();
		expect(listbox()).not.toBeNull();
		const callsAfterOpen = scrollIntoView.mock.calls.length;
		expect(callsAfterOpen).toBeGreaterThan(0);

		keydown('Escape');
		expect(listbox()).toBeNull();
		expect(scrollIntoView.mock.calls.length).toBe(callsAfterOpen);
	});

	it('works when scrollIntoView is unavailable', async () => {
		delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
		mountAutocomplete();
		type('par');
		await vi.advanceTimersByTimeAsync(150);
		flushSync();
		calls[0].d.resolve(resolveWith(threeCities));
		await flushLookup();
		expect(listbox()).not.toBeNull();

		keydown('ArrowDown');
		keydown('Enter');

		const latInput = document.querySelector('#lat') as HTMLInputElement;
		const lngInput = document.querySelector('#lng') as HTMLInputElement;
		expect(latInput.value).toBe('44.8');
		expect(lngInput.value).toBe('10.33');
		expect(listbox()).toBeNull();
	});

	it('listbox uses the panel and border tokens', async () => {
		mountAutocomplete();
		type('par');
		await vi.advanceTimersByTimeAsync(150);
		flushSync();
		calls[0].d.resolve(resolveWith([{ name: 'Paris', lat: 48.85, lng: 2.35 }]));
		await flushLookup();
		const box = listbox();
		expect(box).not.toBeNull();
		expect(box!.className).toContain('border-line');
		expect(box!.className).toContain('bg-[var(--theme-panel-solid)]');
		expect(box!.className).toContain('top-full');
	});

	it('ignores Enter while an IME composition is in progress', async () => {
		mountAutocomplete();
		type('par');
		await vi.advanceTimersByTimeAsync(150);
		flushSync();
		calls[0].d.resolve(
			resolveWith([
				{ name: 'Paris', lat: 48.85, lng: 2.35 },
				{ name: 'Parma', lat: 44.8, lng: 10.33 }
			])
		);
		await flushLookup();
		expect(listbox()).not.toBeNull();
		expect(activeOptionId()).toBe('city-option-0');

		getInput().dispatchEvent(
			new KeyboardEvent('keydown', { key: 'ArrowDown', isComposing: true, bubbles: true, cancelable: true })
		);
		flushSync();
		expect(activeOptionId()).toBe('city-option-0');

		const composingEnter = new KeyboardEvent('keydown', {
			key: 'Enter',
			isComposing: true,
			bubbles: true,
			cancelable: true
		});
		getInput().dispatchEvent(composingEnter);
		flushSync();
		expect(composingEnter.defaultPrevented).toBe(false);
		expect((document.querySelector('#lat') as HTMLInputElement).value).toBe('');
		expect((document.querySelector('#lng') as HTMLInputElement).value).toBe('');
		expect(listbox()).not.toBeNull();

		keydown('Enter');
		expect((document.querySelector('#lat') as HTMLInputElement).value).toBe('48.85');
		expect((document.querySelector('#lng') as HTMLInputElement).value).toBe('2.35');
	});

	it('a held option press keeps the list open and still selects', async () => {
		mountAutocomplete();
		type('par');
		await vi.advanceTimersByTimeAsync(150);
		flushSync();
		calls[0].d.resolve(
			resolveWith([
				{ name: 'Paris', lat: 48.85, lng: 2.35 },
				{ name: 'Parma', lat: 44.8, lng: 10.33 }
			])
		);
		await flushLookup();
		expect(listbox()).not.toBeNull();

		const optionButton = Array.from(
			document.querySelectorAll<HTMLElement>('[role="option"] button')
		)[0];
		const mousedown = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
		optionButton.dispatchEvent(mousedown);
		expect(mousedown.defaultPrevented).toBe(true);

		await vi.advanceTimersByTimeAsync(500);
		flushSync();
		expect(listbox()).not.toBeNull();

		optionButton.click();
		flushSync();
		expect((document.querySelector('#lat') as HTMLInputElement).value).toBe('48.85');
	});

	it('a quick blur then refocus does not close the list', async () => {
		mountAutocomplete();
		type('par');
		await vi.advanceTimersByTimeAsync(150);
		flushSync();
		calls[0].d.resolve(resolveWith([{ name: 'Paris', lat: 48.85, lng: 2.35 }]));
		await flushLookup();
		expect(listbox()).not.toBeNull();

		getInput().dispatchEvent(new Event('blur'));
		getInput().dispatchEvent(new Event('focus'));
		await vi.advanceTimersByTimeAsync(150);
		flushSync();

		expect(listbox()).not.toBeNull();
		expect(getInput().getAttribute('aria-expanded')).toBe('true');
	});
});
