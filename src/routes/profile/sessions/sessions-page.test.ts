import { render } from 'svelte/server';
import { test, expect, vi } from 'vitest';
import SessionsPage from './+page.svelte';

const mockPage = vi.hoisted(() => ({ url: new URL('http://localhost/profile/sessions') }));
vi.mock('$app/state', () => ({ page: mockPage }));

test('session line keeps the spaces around the separator', () => {
	const { body } = render(SessionsPage, {
		props: {
			data: {
				sessions: [
					{
						id: 3,
						createdAt: '2026-12-01T10:00:00.000Z',
						expiresAt: '2026-12-08T10:00:00.000Z',
						lastIp: '203.0.113.4',
						userAgent: 'Mozilla/5.0',
						current: false
					}
				]
			},
			form: undefined
		} as any
	});
	// Svelte 5 trims whitespace at the start and end of an {#if} block, so both
	// spaces around this separator must be explicit.
	const text = body.replace(/<!--[^>]*-->/g, '');
	expect(text).toContain('Mozilla/5.0 · 203.0.113.4');
	expect(text).not.toContain('Mozilla/5.0·');
	expect(text).not.toContain('·203.0.113.4');
});
