import { test, expect, vi } from 'vitest';

const ctx = vi.hoisted(() => ({ kit: null as never }));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});
// A parser failure without a message falls back to the page's own text.
vi.mock('$lib/server/geoImport', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/server/geoImport')>()),
	parseGeoImport: async () => {
		throw {};
	}
}));

import { actions } from './+page.server';
import { makeLocals } from '../../../../tests/eventHelpers';

test('preview falls back to a generic message when the parser error has none', async () => {
	const f = new FormData();
	f.append('file', new File(['x'], 'Saved.csv', { type: 'text/csv' }));
	const result = (await actions.preview({
		locals: makeLocals({ id: 1 }),
		request: new Request('http://localhost/places/import', { method: 'POST', body: f }),
		url: new URL('http://localhost/places/import'),
		getClientAddress: () => '127.0.0.1'
	} as any)) as any;
	expect(result.status).toBe(400);
	expect(result.data.error).toBe('Could not parse the import.');
});
