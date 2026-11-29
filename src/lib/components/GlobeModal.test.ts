// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
// @ts-ignore — internal Svelte client runtime, used by the inline DOM test helper
import { mount, unmount } from '../../../node_modules/svelte/src/internal/client/render.js';
// @ts-ignore — internal Svelte client runtime
import { flushSync } from '../../../node_modules/svelte/src/internal/client/reactivity/batch.js';
// @ts-ignore Svelte client reactivity for updating the bound open prop.
import { get, set, state } from '../../../node_modules/svelte/src/internal/client/index.js';
import GlobeModal from './GlobeModal.svelte';

// Force the bare `svelte` specifier to its client build. Vitest runs under the
// node condition, which otherwise resolves `svelte` to index-server.js and makes
// onMount/onDestroy throw (no SSR context) in this jsdom mount harness.
// @ts-ignore — internal Svelte client runtime
vi.mock('svelte', async () => await import('../../../node_modules/svelte/src/index-client.js'));

const { created, disposed, selectUnsubs, createMock, GlobeClass } = vi.hoisted(() => {
	const created: FakeGlobe[] = [];
	const disposed: FakeGlobe[] = [];
	const selectUnsubs: Array<() => void> = [];
	class FakeGlobe {
		constructor() {
			created.push(this);
		}
		setCities = vi.fn();
		flyTo() {}
		on() {
			const u = vi.fn();
			selectUnsubs.push(u);
			return u;
		}
		dispose() {
			disposed.push(this);
		}
	}
	const createMock = vi.fn().mockImplementation(() => Promise.resolve(new FakeGlobe()));
	return { created, disposed, selectUnsubs, createMock, GlobeClass: FakeGlobe };
});

// The component gates mount work on `$app/env` browser. Vitest loads
// the kit virtual module under the SSR transform, which makes `browser` false;
// force it true so the client teardown paths under test actually run.
vi.mock('$app/env', () => ({ browser: true, dev: false, building: false, version: '0.0.0' }));
vi.mock('$lib/EarthCityGlobe.js', () => ({ EarthCityGlobe: { create: createMock } }));

type FakeGlobe = InstanceType<typeof GlobeClass>;

const flush = () => new Promise((r) => setTimeout(r, 0));
const destination = { lat: 1, lng: 2, cityName: 'Cairo' };
const targetCity = { id: 0, name: 'Cairo', lat: 1, lon: 2, population: Infinity };

function mountModal(props: Record<string, unknown>) {
	const app = mount(GlobeModal, { target: document.body, props });
	flushSync();
	return app;
}

function mountOpenModal() {
	const open = state(true);
	const app = mountModal({
		...destination,
		get open() {
			return get(open);
		},
		set open(value: boolean) {
			set(open, value);
		}
	});
	return {
		app,
		dialog: document.querySelector('dialog')!,
		setOpen: (value: boolean) => flushSync(() => set(open, value))
	};
}

beforeEach(() => {
	created.length = 0;
	disposed.length = 0;
	selectUnsubs.length = 0;
	createMock.mockReset().mockImplementation(() => Promise.resolve(new GlobeClass()));
	// jsdom lacks these dialog methods. The browser queues the close event.
	HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
		this.open = true;
	}) as unknown as () => void;
	HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
		if (!this.open) return;
		this.open = false;
		setTimeout(() => this.dispatchEvent(new Event('close')), 0);
	}) as unknown as () => void;
	vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }));
});

afterEach(() => {
	document.body.innerHTML = '';
	vi.unstubAllGlobals();
});

describe('GlobeModal mounting', () => {
	it.each(['button', 'backdrop', 'bound prop'] as const)(
		'disposes a globe that finishes creating after close via %s',
		async (method) => {
			const pending = Promise.withResolvers<FakeGlobe>();
			createMock.mockReturnValueOnce(pending.promise);
			const { app, dialog, setOpen } = mountOpenModal();
			await flush();
			expect(createMock).toHaveBeenCalledOnce();
			expect(dialog.querySelector('.globe-modal-loading')).not.toBeNull();

			if (method === 'button') dialog.querySelector<HTMLButtonElement>('[aria-label="Close globe"]')!.click();
			if (method === 'backdrop') dialog.click();
			if (method === 'bound prop') setOpen(false);
			flushSync();
			expect(dialog.isConnected).toBe(true);
			expect(dialog.open).toBe(false);
			expect(dialog.querySelector('.globe-modal-loading')).toBeNull();

			const late = new GlobeClass();
			pending.resolve(late);
			await flush();
			expect(disposed).toEqual([late]);
			expect(fetch).not.toHaveBeenCalled();
			expect(selectUnsubs).toHaveLength(0);
			unmount(app);
		}
	);

	it('disposes the globe when a city fetch finishes after close', async () => {
		const pending = Promise.withResolvers<Response>();
		vi.mocked(fetch).mockReturnValueOnce(pending.promise);
		const { app, dialog, setOpen } = mountOpenModal();
		await flush();
		expect(fetch).toHaveBeenCalledWith('/api/cities/globe?lat=1&lng=2');
		const [globe] = created;

		setOpen(false);
		expect(dialog.open).toBe(false);
		expect(dialog.querySelector('.globe-modal-loading')).toBeNull();
		pending.resolve(Response.json({ cities: [{ id: 1 }] }));
		await flush();

		expect(disposed).toEqual([globe]);
		expect(globe.setCities).not.toHaveBeenCalled();
		expect(selectUnsubs).toHaveLength(0);
		unmount(app);
	});

	it('keeps the reopened mount loading and active when the first create finishes late', async () => {
		const first = Promise.withResolvers<FakeGlobe>();
		const second = Promise.withResolvers<FakeGlobe>();
		createMock.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
		const { app, dialog, setOpen } = mountOpenModal();
		await flush();
		expect(createMock).toHaveBeenCalledOnce();

		setOpen(false);
		setOpen(true);
		const stale = new GlobeClass();
		first.resolve(stale);
		await flush();

		expect(createMock).toHaveBeenCalledTimes(2);
		expect(disposed).toEqual([stale]);
		expect(stale.setCities).not.toHaveBeenCalled();
		expect(selectUnsubs).toHaveLength(0);
		expect(dialog.open).toBe(true);
		expect(dialog.querySelector('.globe-modal-loading')).not.toBeNull();

		const current = new GlobeClass();
		second.resolve(current);
		await flush();

		expect(disposed).toEqual([stale]);
		expect(current.setCities).toHaveBeenCalledExactlyOnceWith([targetCity]);
		expect(selectUnsubs).toHaveLength(1);
		expect(dialog.open).toBe(true);
		expect(dialog.querySelector('.globe-modal-loading')).toBeNull();
		unmount(app);
	});

	it('prepends the destination to the fetched cities in a single update', async () => {
		const nearby = { id: 1, name: 'Giza', lat: 30, lon: 31, population: 100 };
		vi.mocked(fetch).mockResolvedValueOnce(Response.json({ cities: [nearby] }));
		const { app } = mountOpenModal();
		await flush();

		expect(created[0].setCities).toHaveBeenCalledExactlyOnceWith([targetCity, nearby]);
		unmount(app);
	});

	it.each(['network failure', 'HTTP failure', 'empty result'])(
		'keeps the destination in a single city update after a %s',
		async (result) => {
			if (result === 'network failure') vi.mocked(fetch).mockRejectedValueOnce(new Error('Offline'));
			if (result === 'empty result') vi.mocked(fetch).mockResolvedValueOnce(Response.json({ cities: [] }));
			const { app } = mountOpenModal();
			await flush();

			expect(created[0].setCities).toHaveBeenCalledExactlyOnceWith([targetCity]);
			unmount(app);
		}
	);

	it('shows a load error and mounts the globe when Retry succeeds', async () => {
		createMock.mockRejectedValueOnce(new Error('WebGL unavailable'));
		const { app, dialog } = mountOpenModal();
		await flush();

		expect(dialog.querySelector('[role="alert"]')?.textContent).toBe('Unable to load the globe.');
		expect(dialog.querySelector('.globe-modal-loading')).toBeNull();
		const retry = dialog.querySelector<HTMLButtonElement>('.globe-modal-error button')!;
		expect(retry.textContent).toBe('Retry');
		retry.click();
		await flush();

		expect(createMock).toHaveBeenCalledTimes(2);
		expect(created[0].setCities).toHaveBeenCalledExactlyOnceWith([targetCity]);
		expect(dialog.querySelector('[role="alert"]')).toBeNull();
		expect(dialog.querySelector('.globe-modal-loading')).toBeNull();
		unmount(app);
	});

	it('announces the globe readout politely', async () => {
		const { app, dialog } = mountOpenModal();
		await flush();

		expect(dialog.querySelector('.globe-modal-readout')?.getAttribute('aria-live')).toBe('polite');
		unmount(app);
	});
});

describe('GlobeModal teardown', () => {
	it('disposes the globe and unsubscribes the select listener on destroy', async () => {
		const app = mountModal({ open: true, lat: 1, lng: 2, cityName: 'Cairo' });
		await flush(); // let import + create() resolve and wire up
		expect(created.length).toBe(1);
		expect(selectUnsubs.length).toBe(1);

		unmount(app);
		flushSync();

		expect(disposed).toContain(created[0]);
		expect(selectUnsubs[0]).toHaveBeenCalledOnce();
	});

	it('disposes a globe that finishes creating after the component is gone', async () => {
		let resolveCreate!: (g: FakeGlobe) => void;
		createMock.mockImplementationOnce(
			() => new Promise<FakeGlobe>((resolve) => (resolveCreate = resolve))
		);

		const app = mountModal({ open: true, lat: 1, lng: 2, cityName: 'Cairo' });
		// Let the module import resolve and create() get invoked; create() is now
		// pending and no instance has been constructed yet.
		await flush();
		expect(created.length).toBe(0);

		// Destroy while create() is still pending (SPA navigation).
		unmount(app);
		flushSync();

		const late = new GlobeClass();
		resolveCreate(late);
		await flush();

		expect(disposed).toContain(late);
		// Wiring (the select subscription) must be skipped for the late instance.
		expect(selectUnsubs.length).toBe(0);
	});
});
