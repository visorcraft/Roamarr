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

// Stub the kit modules the page imports but never calls in this flow.
vi.mock('$app/forms', () => ({ enhance: () => {} }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
// The modal components gate mount work on `$app/env` browser.
vi.mock('$app/env', () => ({ browser: true, dev: false, building: false, version: '0.0.0' }));

import { tick } from 'svelte';
import EditCardPage from './[id]/edit/+page.svelte';

function buildData() {
	return {
		card: { id: 1, nickname: 'Sapphire Reserve', network: 'visa', last4: '1234', notes: null },
		benefits: [],
		templates: [{
			id: 3,
			name: 'Airport Lounge',
			benefitType: 'trip_delay',
			coverageAmount: 50000,
			currency: 'EUR',
			description: 'Lounge access after a delay'
		}],
		user: { defaultCurrency: 'USD' }
	} as any;
}

describe('cards/[id]/edit template select (client)', () => {
	const mounted: unknown[] = [];

	afterEach(() => {
		for (const app of mounted) {
			unmount(app);
		}
		mounted.length = 0;
		document.body.innerHTML = '';
	});

	it('keeps the chosen template selected, shows the hint, and prefills editable fields', async () => {
		const app = mount(EditCardPage, {
			target: document.body,
			props: { data: buildData(), form: undefined } as any
		});
		flushSync();
		mounted.push(app);

		const select = document.querySelector('select#templateId') as HTMLSelectElement;
		expect(select).toBeTruthy();
		const addForm = document.querySelector('form[action="?/addBenefit"]') as HTMLFormElement;

		select.value = '3';
		select.dispatchEvent(new Event('change', { bubbles: true }));
		await tick();
		flushSync();

		expect(select.value).toBe('3');
		expect(document.body.textContent).toContain('Using Airport Lounge');
		const benefitType = addForm.querySelector('select#benefitType') as HTMLSelectElement;
		const coverage = addForm.querySelector('input[name="coverageAmount"]') as HTMLInputElement;
		const currency = addForm.querySelector('input[name="currency"]') as HTMLInputElement;
		const notes = addForm.querySelector('input[name="notes"]') as HTMLInputElement;
		expect(benefitType.value).toBe('trip_delay');
		expect(coverage.value).toBe('500.00');
		expect(currency.value).toBe('EUR');
		expect(notes.value).toBe('Lounge access after a delay');
		expect(benefitType.disabled).toBe(false);
		expect(coverage.disabled).toBe(false);
		expect(currency.disabled).toBe(false);
		expect(notes.disabled).toBe(false);

		select.value = '';
		select.dispatchEvent(new Event('change', { bubbles: true }));
		await tick();
		flushSync();

		expect(select.value).toBe('');
		expect(document.body.textContent).not.toContain('Using Airport Lounge');
		expect(benefitType.value).toBe('');
		expect(coverage.value).toBe('');
		expect(currency.value).toBe('USD');
		expect(notes.value).toBe('');
		expect(benefitType.disabled).toBe(false);
	});
});
