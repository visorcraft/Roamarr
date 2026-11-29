// @vitest-environment jsdom
import { afterEach, expect, test, vi } from 'vitest';
// @ts-ignore Internal Svelte client runtime for DOM tests.
import { mount, unmount } from '../../../node_modules/svelte/src/internal/client/render.js';
// @ts-ignore Internal Svelte client runtime for synchronous DOM updates.
import { flushSync } from '../../../node_modules/svelte/src/internal/client/reactivity/batch.js';
// @ts-ignore Internal Svelte client runtime for reactive mount props.
import { proxy } from '../../../node_modules/svelte/src/internal/client/proxy.js';
import Admin1Select from './Admin1Select.svelte';

let app: unknown;

afterEach(() => {
	if (app) unmount(app);
	app = undefined;
	document.body.innerHTML = '';
	vi.unstubAllGlobals();
});

function mountSelect(countryCode = 'US') {
	const props: { countryCode: string; value: string } = proxy({ countryCode, value: 'TX' });
	app = mount(Admin1Select, { target: document.body, props });
	flushSync();
	return props;
}

const usOptions = [{ code: 'TX', name: 'Texas' }, { code: 'CA', name: 'California' }];

function regions(admin1: { code: string; name: string }[]) {
	return Response.json({ admin1 });
}

function optionLabels() {
	return [...document.querySelectorAll('select option')].map((option) => option.textContent);
}

function hiddenValue() {
	return document.querySelector<HTMLInputElement>('input[type="hidden"][name="admin1Code"]')?.value;
}

test('clears prior options on country change and ignores a late response', async () => {
	const us = Promise.withResolvers<Response>();
	const canada = Promise.withResolvers<Response>();
	const fetchMock = vi.fn()
		.mockReturnValueOnce(us.promise)
		.mockReturnValueOnce(canada.promise)
		.mockResolvedValueOnce(regions([{ code: 'ENG', name: 'England' }]));
	vi.stubGlobal('fetch', fetchMock);

	const props = mountSelect('us');
	flushSync(() => { props.countryCode = 'US'; });
	us.resolve(regions(usOptions));
	await vi.waitFor(() => expect(optionLabels()).toEqual(expect.arrayContaining(['Texas', 'California'])));
	expect(fetchMock).toHaveBeenCalledExactlyOnceWith('/api/admin1?country=US');

	flushSync(() => { props.countryCode = 'CA'; });
	expect(fetchMock).toHaveBeenLastCalledWith('/api/admin1?country=CA');
	expect(document.querySelector('select')).toBeNull();
	expect(hiddenValue()).toBe('TX');

	flushSync(() => { props.countryCode = 'GB'; });
	await vi.waitFor(() => expect(optionLabels()).toContain('England'));
	canada.resolve(regions([{ code: 'ON', name: 'Ontario' }]));
	await new Promise<void>((resolve) => setTimeout(resolve, 0));
	flushSync();
	expect(optionLabels()).toContain('England');
	expect(optionLabels()).not.toContain('Ontario');
});

test.each([
	{ failure: 'HTTP error', fail: (request: ReturnType<typeof Promise.withResolvers<Response>>) =>
		request.resolve(new Response(null, { status: 503 })) },
	{ failure: 'network error', fail: (request: ReturnType<typeof Promise.withResolvers<Response>>) =>
		request.reject(new Error('Network unavailable')) }
])('preserves the stored value without retrying a $failure', async ({ fail }) => {
	const canada = Promise.withResolvers<Response>();
	const fetchMock = vi.fn().mockResolvedValueOnce(regions(usOptions)).mockReturnValueOnce(canada.promise);
	vi.stubGlobal('fetch', fetchMock);

	const props = mountSelect();
	await vi.waitFor(() => expect(optionLabels()).toContain('Texas'));
	flushSync(() => { props.countryCode = 'CA'; });
	fail(canada);
	await canada.promise.catch(() => {});
	flushSync();

	expect(document.querySelector('select')).toBeNull();
	expect(hiddenValue()).toBe('TX');
	expect(props.value).toBe('TX');
	expect(fetchMock).toHaveBeenCalledTimes(2);
});

test('clears the stored value when the next country has no subdivisions', async () => {
	vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(regions(usOptions)).mockResolvedValueOnce(regions([])));

	const props = mountSelect();
	await vi.waitFor(() => expect(optionLabels()).toContain('Texas'));
	flushSync(() => { props.countryCode = 'SG'; });
	await vi.waitFor(() => expect(props.value).toBe(''));

	expect(document.querySelector('select')).toBeNull();
	expect(hiddenValue()).toBeUndefined();
});
