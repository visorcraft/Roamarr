import { test, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { checkRateLimit, resetRateLimit, DEFAULT_MAX_ATTEMPTS } from '$lib/server/rateLimit';

const ctx = vi.hoisted(() => ({
	kit: null as unknown as import('@visorcraft/mongreldb-kit').KitDatabase,
	close: null as unknown as () => void
}));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../tests/helpers');
	const { kit, close } = freshDb();
	Object.assign(ctx, { kit, close });
	return { kit, getDb: () => kit };
});

let baseDir: string;
let originalAttachmentsPath: string | undefined;

beforeEach(() => {
	originalAttachmentsPath = process.env.ATTACHMENTS_PATH;
	baseDir = mkdtempSync(path.join(tmpdir(), 'roamarr-places-'));
	process.env.ATTACHMENTS_PATH = baseDir;
	ctx.kit.deleteFrom(galleryImages).executeSync();
	ctx.kit.deleteFrom(attachments).executeSync();
	ctx.kit.deleteFrom(placeLinks).executeSync();
	ctx.kit.deleteFrom(places).executeSync();
	ctx.kit.deleteFrom(geonamesCities).executeSync();
	ctx.kit.deleteFrom(placeCategories).executeSync();
	ctx.kit.deleteFrom(auditLogs).executeSync();
	ctx.kit.deleteFrom(users).executeSync();
	updateSettings({ mapsEnabled: false });
	resetRateLimit();
});

afterEach(() => {
	if (existsSync(baseDir)) rmSync(baseDir, { recursive: true, force: true });
	if (originalAttachmentsPath === undefined) {
		delete process.env.ATTACHMENTS_PATH;
	} else {
		process.env.ATTACHMENTS_PATH = originalAttachmentsPath;
	}
});

afterAll(() => {
	ctx.close();
});

import { load, actions, _safePlacesRedirect } from './+page.server';
import { places, placeCategories, placeLinks, galleryImages, attachments, auditLogs, users, geonamesCities } from '$lib/server/db/mongrelSchema';
import { eq as kitEq } from '@visorcraft/mongreldb-kit';
import { updateSettings } from '$lib/server/settings';
import { makeUserLocals } from '../../../tests/eventHelpers';
import { makeUser } from '../../../tests/helpers';

function event(user: { id: number } | null, body?: FormData, url = 'http://localhost/places') {
	return {
		locals: { user } as App.Locals,
		request: body ? ({ formData: async () => body } as Request) : undefined,
		url: new URL(url),
		getClientAddress: () => '127.0.0.1'
	} as any;
}

test('load requires a signed-in user', () => {
	expect(() => load(event(null))).toThrow(expect.objectContaining({ status: 401 }));
});

test('load seeds default categories and lists only the user\'s places', () => {
	const user = makeUserLocals(ctx.kit);
	// makeUserLocals hardcodes one email; the second user must be distinct.
	const other = { user: makeUser(ctx.kit) };
	ctx.kit
		.insertInto(places)
		.values({ user_id: BigInt(other.user.id), name: 'Not yours' } as any)
		.executeSync();

	const data = load(event(user.user)) as any;
	expect(data.categories.length).toBe(8);
	expect(data.places).toHaveLength(0);
	// Maps are disabled by default in tests: no map config is emitted.
	expect(data.map).toBeNull();
});

test('savePlace creates a place, logs audit, and redirects', async () => {
	const user = makeUserLocals(ctx.kit);
	const f = new FormData();
	f.set('name', 'Eiffel Tower');
	f.set('address', 'Champ de Mars, Paris');
	f.set('lat', '48.8583');
	f.set('lng', '2.2945');
	f.set('durationMin', '120');
	f.set('price', '26.80');
	f.set('status', 'planned');
	f.set('favorite', 'on');

	await expect(actions.savePlace(event(user.user, f))).rejects.toEqual(
		expect.objectContaining({ status: 303 })
	);

	const rows = ctx.kit
		.selectFrom(places)
		.where(kitEq(places.user_id, BigInt(user.user.id)))
		.executeSync();
	expect(rows).toHaveLength(1);
	expect(rows[0].name).toBe('Eiffel Tower');
	expect(Number(rows[0].price)).toBe(2680);
	expect(Number(rows[0].duration_min)).toBe(120);
	expect(rows[0].favorite).toBe(true);
	expect(rows[0].lat).toBeCloseTo(48.8583);

	const logs = ctx.kit.selectFrom(auditLogs).executeSync();
	expect(logs).toHaveLength(1);
	expect(logs[0].action).toBe('place_create');
});

test('savePlace rejects invalid input with errors object', async () => {
	const user = makeUserLocals(ctx.kit);
	const f = new FormData();
	f.set('name', '');
	f.set('price', '-4');
	f.set('durationMin', '1.5');
	const result = (await actions.savePlace(event(user.user, f))) as {
		status: number;
		data: { errors: Record<string, string> };
	};
	expect(result.status).toBe(400);
	expect(result.data.errors.name).toBe('name is required');
	expect(result.data.errors.price).toBe('price must be a non-negative number');
	expect(result.data.errors.durationMin).toBe('duration must be a non-negative whole number of minutes');
	expect(ctx.kit.selectFrom(places).executeSync()).toHaveLength(0);
});

test('savePlace with an id updates only that user\'s place', async () => {
	const user = makeUserLocals(ctx.kit);
	// makeUserLocals hardcodes one email; the second user must be distinct.
	const other = { user: makeUser(ctx.kit) };
	const row = ctx.kit
		.insertInto(places)
		.values({ user_id: BigInt(other.user.id), name: 'Foreign' } as any)
		.executeSync();

	const f = new FormData();
	f.set('id', String(Number(row.id)));
	f.set('name', 'Hijacked');
	// Ownership guard: another user's place is not found.
	const result = (await actions.savePlace(event(user.user, f))) as { status: number };
	expect(result.status).toBe(404);
	const after = ctx.kit.selectFrom(places).executeSync()[0];
	expect(after.name).toBe('Foreign');
});

test('toggleVisited and toggleFavorite flip state', async () => {
	const user = makeUserLocals(ctx.kit);
	const row = ctx.kit
		.insertInto(places)
		.values({ user_id: BigInt(user.user.id), name: 'Trail' } as any)
		.executeSync();
	const id = String(Number(row.id));

	const f = new FormData();
	f.set('id', id);
	await expect(actions.toggleVisited(event(user.user, f))).rejects.toEqual(
		expect.objectContaining({ status: 303 })
	);
	let rowAfter = ctx.kit.selectFrom(places).executeSync()[0];
	expect(rowAfter.status).toBe('visited');
	expect(rowAfter.visited_at).toBeTruthy();

	const f2 = new FormData();
	f2.set('id', id);
	await expect(actions.toggleFavorite(event(user.user, f2))).rejects.toEqual(
		expect.objectContaining({ status: 303 })
	);
	rowAfter = ctx.kit.selectFrom(places).executeSync()[0];
	expect(rowAfter.favorite).toBe(true);
});

test('deletePlace removes only the user\'s own place', async () => {
	const user = makeUserLocals(ctx.kit);
	// makeUserLocals hardcodes one email; the second user must be distinct.
	const other = { user: makeUser(ctx.kit) };
	const row = ctx.kit
		.insertInto(places)
		.values({ user_id: BigInt(other.user.id), name: 'Foreign' } as any)
		.executeSync();
	const f = new FormData();
	f.set('id', String(Number(row.id)));
	const result = (await actions.deletePlace(event(user.user, f))) as { status: number };
	expect(result.status).toBe(404);
	expect(ctx.kit.selectFrom(places).executeSync()).toHaveLength(1);
});

function gpxFile(name = 'track.gpx') {
	return new File(
		['<gpx version="1.1" creator="t"><trk><trkseg><trkpt lat="1" lon="2" /></trkseg></trk></gpx>'],
		name,
		{ type: 'application/gpx+xml' }
	);
}

test('uploadGpx requires a signed-in user', async () => {
	const f = new FormData();
	f.set('id', '1');
	f.set('file', gpxFile());
	await expect(actions.uploadGpx(event(null, f))).rejects.toEqual(
		expect.objectContaining({ status: 401 })
	);
});

test('uploadGpx attaches a track and replacing it deletes the old attachment', async () => {
	const user = makeUserLocals(ctx.kit);
	const row = ctx.kit
		.insertInto(places)
		.values({ user_id: BigInt(user.user.id), name: 'Trailhead' } as any)
		.executeSync();
	const placeId = String(Number(row.id));

	const f = new FormData();
	f.set('id', placeId);
	f.set('file', gpxFile('one.gpx'));
	await expect(actions.uploadGpx(event(user.user, f))).rejects.toEqual(
		expect.objectContaining({ status: 303 })
	);

	let place = ctx.kit.selectFrom(places).executeSync()[0];
	const firstAttachmentId = place.gpx_attachment_id;
	expect(firstAttachmentId).toBeTruthy();
	let attRows = ctx.kit.selectFrom(attachments).executeSync();
	expect(attRows).toHaveLength(1);
	expect(attRows[0]!.content_type).toBe('application/gpx+xml');

	// Replace: one GPX per place, old attachment is deleted.
	const f2 = new FormData();
	f2.set('id', placeId);
	f2.set('file', gpxFile('two.gpx'));
	await expect(actions.uploadGpx(event(user.user, f2))).rejects.toEqual(
		expect.objectContaining({ status: 303 })
	);
	place = ctx.kit.selectFrom(places).executeSync()[0];
	expect(place.gpx_attachment_id).not.toBe(firstAttachmentId);
	attRows = ctx.kit.selectFrom(attachments).executeSync();
	expect(attRows).toHaveLength(1);
	expect(attRows[0]!.filename).toBe('two.gpx');
});

test('uploadGpx rejects another user\'s place and non-GPX files', async () => {
	const user = makeUserLocals(ctx.kit);
	const other = { user: makeUser(ctx.kit) };
	const row = ctx.kit
		.insertInto(places)
		.values({ user_id: BigInt(other.user.id), name: 'Foreign' } as any)
		.executeSync();

	const f = new FormData();
	f.set('id', String(Number(row.id)));
	f.set('file', gpxFile());
	const foreign = (await actions.uploadGpx(event(user.user, f))) as { status: number };
	expect(foreign.status).toBe(404);
	expect(ctx.kit.selectFrom(attachments).executeSync()).toHaveLength(0);

	// Ownership passes for own place but the payload is not GPX.
	const own = ctx.kit
		.insertInto(places)
		.values({ user_id: BigInt(user.user.id), name: 'Mine' } as any)
		.executeSync();
	const f2 = new FormData();
	f2.set('id', String(Number(own.id)));
	f2.set('file', new File(['plain text'], 'notes.txt', { type: 'text/plain' }));
	await expect(actions.uploadGpx(event(user.user, f2))).rejects.toEqual(
		expect.objectContaining({ status: 400 })
	);
});

test('removeGpx detaches and deletes the attachment', async () => {
	const user = makeUserLocals(ctx.kit);
	const row = ctx.kit
		.insertInto(places)
		.values({ user_id: BigInt(user.user.id), name: 'Trailhead' } as any)
		.executeSync();
	const placeId = String(Number(row.id));

	const f = new FormData();
	f.set('id', placeId);
	f.set('file', gpxFile());
	await expect(actions.uploadGpx(event(user.user, f))).rejects.toEqual(
		expect.objectContaining({ status: 303 })
	);
	expect(ctx.kit.selectFrom(attachments).executeSync()).toHaveLength(1);

	const f2 = new FormData();
	f2.set('id', placeId);
	await expect(actions.removeGpx(event(user.user, f2))).rejects.toEqual(
		expect.objectContaining({ status: 303 })
	);
	const place = ctx.kit.selectFrom(places).executeSync()[0];
	expect(place.gpx_attachment_id).toBeNull();
	expect(ctx.kit.selectFrom(attachments).executeSync()).toHaveLength(0);
});

test('removeGpx on another user\'s place returns 404', async () => {
	const user = makeUserLocals(ctx.kit);
	const other = { user: makeUser(ctx.kit) };
	const row = ctx.kit
		.insertInto(places)
		.values({ user_id: BigInt(other.user.id), name: 'Foreign' } as any)
		.executeSync();
	const f = new FormData();
	f.set('id', String(Number(row.id)));
	const result = (await actions.removeGpx(event(user.user, f))) as { status: number };
	expect(result.status).toBe(404);
});

test('createCategory and deleteCategory manage categories', async () => {
	const user = makeUserLocals(ctx.kit);
	const f = new FormData();
	f.set('name', 'Hidden gems');
	f.set('color', '#123abc');
	await expect(actions.createCategory(event(user.user, f))).rejects.toEqual(
		expect.objectContaining({ status: 303 })
	);
	const cats = ctx.kit
		.selectFrom(placeCategories)
		.where(kitEq(placeCategories.user_id, BigInt(user.user.id)))
		.executeSync();
	expect(cats.map((c) => c.name)).toContain('Hidden gems');

	const target = cats.find((c) => c.name === 'Hidden gems')!;
	const f2 = new FormData();
	f2.set('id', String(Number(target.id)));
	await expect(actions.deleteCategory(event(user.user, f2))).rejects.toEqual(
		expect.objectContaining({ status: 303 })
	);
	const remaining = ctx.kit
		.selectFrom(placeCategories)
		.where(kitEq(placeCategories.user_id, BigInt(user.user.id)))
		.executeSync();
	expect(remaining.map((c) => c.name)).not.toContain('Hidden gems');
});

test('load reports the configured place search provider', () => {
	const user = makeUserLocals(ctx.kit);
	updateSettings({ placeSearchProvider: 'nominatim' });
	const nominatim = load(event(user.user)) as { placeSearchProvider: string };
	expect(nominatim.placeSearchProvider).toBe('nominatim');
	updateSettings({ placeSearchProvider: 'google' });
	const google = load(event(user.user)) as { placeSearchProvider: string };
	expect(google.placeSearchProvider).toBe('google');
	updateSettings({ placeSearchProvider: 'nominatim' });
});

test('updateCategory requires a signed-in user', async () => {
	const f = new FormData();
	f.set('id', '1');
	f.set('name', 'Museums');
	await expect(actions.updateCategory(event(null, f))).rejects.toEqual(expect.objectContaining({ status: 401 }));
});

test('updateCategory renames and recolors an owned category and preserves returnTo', async () => {
	const user = makeUserLocals(ctx.kit);
	const created = new FormData();
	created.set('name', 'Museums');
	created.set('color', '#ff0000');
	await expect(actions.createCategory(event(user.user, created))).rejects.toMatchObject({ status: 303 });
	const row = ctx.kit
		.selectFrom(placeCategories)
		.where(kitEq(placeCategories.user_id, BigInt(user.user.id)))
		.executeSync()
		.find((c) => c.name === 'Museums')!;

	const f = new FormData();
	f.set('id', String(Number(row.id)));
	f.set('name', 'Galleries');
	f.set('color', '#00aa00');
	f.set('returnTo', '/places?q=tower');
	await expect(actions.updateCategory(event(user.user, f))).rejects.toMatchObject({
		status: 303,
		location: '/places?q=tower'
	});

	const updated = ctx.kit
		.selectFrom(placeCategories)
		.where(kitEq(placeCategories.id, row.id))
		.executeSync()[0]!;
	expect(updated.name).toBe('Galleries');
	expect(updated.color).toBe('#00aa00');
	const logs = ctx.kit.selectFrom(auditLogs).executeSync();
	expect(logs.some((entry) => entry.action === 'place_category_update' && Number(entry.entity_id) === Number(row.id))).toBe(
		true
	);
});

test('updateCategory rejects blank names, bad colors, and invalid ids', async () => {
	const user = makeUserLocals(ctx.kit);
	const created = new FormData();
	created.set('name', 'Museums');
	created.set('color', '#ff0000');
	await expect(actions.createCategory(event(user.user, created))).rejects.toMatchObject({ status: 303 });
	const row = ctx.kit
		.selectFrom(placeCategories)
		.where(kitEq(placeCategories.user_id, BigInt(user.user.id)))
		.executeSync()
		.find((c) => c.name === 'Museums')!;
	const id = String(Number(row.id));

	const blank = new FormData();
	blank.set('id', id);
	blank.set('name', '   ');
	blank.set('color', '#112233');
	const blankResult = (await actions.updateCategory(event(user.user, blank))) as {
		status: number;
		data: { errors: Record<string, string> };
	};
	expect(blankResult.status).toBe(400);
	expect(blankResult.data.errors.name).toBeTruthy();

	const badColor = new FormData();
	badColor.set('id', id);
	badColor.set('name', 'Galleries');
	badColor.set('color', 'red');
	const colorResult = (await actions.updateCategory(event(user.user, badColor))) as {
		status: number;
		data: { errors: Record<string, string> };
	};
	expect(colorResult.status).toBe(400);
	expect(colorResult.data.errors.color).toBe('color must be a hex color like #2f9e44');

	const badId = new FormData();
	badId.set('id', 'nope');
	badId.set('name', 'Galleries');
	badId.set('color', '#112233');
	const idResult = (await actions.updateCategory(event(user.user, badId))) as {
		status: number;
		data: { errors: Record<string, string> };
	};
	expect(idResult.status).toBe(400);
	expect(idResult.data.errors.id).toBeTruthy();

	const unchanged = ctx.kit
		.selectFrom(placeCategories)
		.where(kitEq(placeCategories.id, row.id))
		.executeSync()[0]!;
	expect(unchanged.name).toBe('Museums');
	expect(unchanged.color).toBe('#ff0000');
});

test('updateCategory rejects another user\'s category without changing it', async () => {
	const user = makeUserLocals(ctx.kit);
	const other = makeUser(ctx.kit);
	const row = ctx.kit
		.insertInto(placeCategories)
		.values({ user_id: BigInt(other.id), name: 'Secret', color: '#112233' } as any)
		.executeSync();
	const f = new FormData();
	f.set('id', String(Number(row.id)));
	f.set('name', 'Hijacked');
	f.set('color', '#abcdef');
	const result = (await actions.updateCategory(event(user.user, f))) as { status: number };
	expect(result.status).toBe(404);
	const still = ctx.kit
		.selectFrom(placeCategories)
		.where(kitEq(placeCategories.id, row.id))
		.executeSync()[0]!;
	expect(still.name).toBe('Secret');
	expect(still.color).toBe('#112233');
});

test('updateCategory enforces the places:category rate limit', async () => {
	const user = makeUserLocals(ctx.kit);
	for (let i = 0; i < DEFAULT_MAX_ATTEMPTS; i++) checkRateLimit('127.0.0.1', 'places:category');
	const f = new FormData();
	f.set('id', '1');
	f.set('name', 'Nope');
	f.set('color', '#112233');
	const result = (await actions.updateCategory(event(user.user, f))) as {
		status: number;
		data: { error: string; retryAfter?: number };
	};
	expect(result.status).toBe(429);
	expect(result.data.error).toBe('Too many attempts. Try again later.');
	expect(result.data.retryAfter).toBeGreaterThan(0);
});

test('saveLink creates a link and load groups links by place', async () => {
	const user = makeUserLocals(ctx.kit);
	const row = ctx.kit
		.insertInto(places)
		.values({ user_id: BigInt(user.user.id), name: 'Cafe' } as any)
		.executeSync();
	const placeId = String(Number(row.id));

	const f = new FormData();
	f.set('id', placeId);
	f.set('label', 'Menu');
	f.set('url', 'https://cafe.example/menu');
	f.set('notes', 'Seasonal');
	await expect(actions.saveLink(event(user.user, f))).rejects.toEqual(
		expect.objectContaining({ status: 303 })
	);

	const links = ctx.kit.selectFrom(placeLinks).executeSync();
	expect(links).toHaveLength(1);
	expect(links[0].label).toBe('Menu');
	expect(links[0].notes).toBe('Seasonal');

	const data = load(event(user.user)) as any;
	const listed = data.linksByPlace[Number(row.id)];
	expect(listed).toHaveLength(1);
	expect(listed[0].url).toBe('https://cafe.example/menu');
});

test('saveLink requires a signed-in user', async () => {
	const f = new FormData();
	f.set('id', '1');
	f.set('label', 'X');
	f.set('url', 'https://a.example');
	await expect(actions.saveLink(event(null, f))).rejects.toEqual(
		expect.objectContaining({ status: 401 })
	);
});

test('saveLink rejects invalid URLs and foreign places', async () => {
	const user = makeUserLocals(ctx.kit);
	const own = ctx.kit
		.insertInto(places)
		.values({ user_id: BigInt(user.user.id), name: 'Mine' } as any)
		.executeSync();

	const bad = new FormData();
	bad.set('id', String(Number(own.id)));
	bad.set('label', 'X');
	bad.set('url', 'javascript:alert(1)');
	const invalid = (await actions.saveLink(event(user.user, bad))) as {
		status: number;
		data: { errors: Record<string, string> };
	};
	expect(invalid.status).toBe(400);
	expect(invalid.data.errors.url).toBeTruthy();

	// Another user's place is not found.
	const other = { user: makeUser(ctx.kit) };
	const foreign = ctx.kit
		.insertInto(places)
		.values({ user_id: BigInt(other.user.id), name: 'Foreign' } as any)
		.executeSync();
	const hijack = new FormData();
	hijack.set('id', String(Number(foreign.id)));
	hijack.set('label', 'X');
	hijack.set('url', 'https://a.example');
	expect(((await actions.saveLink(event(user.user, hijack))) as { status: number }).status).toBe(404);
	expect(ctx.kit.selectFrom(placeLinks).executeSync()).toHaveLength(0);
});

test('saveLink with a linkId edits only a link of that place', async () => {
	const user = makeUserLocals(ctx.kit);
	const placeA = ctx.kit
		.insertInto(places)
		.values({ user_id: BigInt(user.user.id), name: 'A' } as any)
		.executeSync();
	const placeB = ctx.kit
		.insertInto(places)
		.values({ user_id: BigInt(user.user.id), name: 'B' } as any)
		.executeSync();

	const create = new FormData();
	create.set('id', String(Number(placeA.id)));
	create.set('label', 'Old');
	create.set('url', 'https://old.example');
	await expect(actions.saveLink(event(user.user, create))).rejects.toEqual(
		expect.objectContaining({ status: 303 })
	);
	const link = ctx.kit.selectFrom(placeLinks).executeSync()[0]!;

	const edit = new FormData();
	edit.set('id', String(Number(placeA.id)));
	edit.set('linkId', String(Number(link.id)));
	edit.set('label', 'New');
	edit.set('url', 'https://new.example');
	await expect(actions.saveLink(event(user.user, edit))).rejects.toEqual(
		expect.objectContaining({ status: 303 })
	);
	expect(ctx.kit.selectFrom(placeLinks).executeSync()[0]!.label).toBe('New');

	// Cross-place link id is rejected.
	const cross = new FormData();
	cross.set('id', String(Number(placeB.id)));
	cross.set('linkId', String(Number(link.id)));
	cross.set('label', 'Hijack');
	cross.set('url', 'https://evil.example');
	expect(((await actions.saveLink(event(user.user, cross))) as { status: number }).status).toBe(404);
});

test('deleteLink removes only the owned place link', async () => {
	const user = makeUserLocals(ctx.kit);
	const other = { user: makeUser(ctx.kit) };
	const foreignPlace = ctx.kit
		.insertInto(places)
		.values({ user_id: BigInt(other.user.id), name: 'Foreign' } as any)
		.executeSync();
	const link = ctx.kit
		.insertInto(placeLinks)
		.values({ place_id: foreignPlace.id, label: 'L', url: 'https://a.example' } as any)
		.executeSync();

	const f = new FormData();
	f.set('id', String(Number(foreignPlace.id)));
	f.set('linkId', String(Number(link.id)));
	expect(((await actions.deleteLink(event(user.user, f))) as { status: number }).status).toBe(404);
	expect(ctx.kit.selectFrom(placeLinks).executeSync()).toHaveLength(1);

	const ownPlace = ctx.kit
		.insertInto(places)
		.values({ user_id: BigInt(user.user.id), name: 'Mine' } as any)
		.executeSync();
	const f2 = new FormData();
	f2.set('id', String(Number(ownPlace.id)));
	f2.set('linkId', String(Number(link.id)));
	// Link belongs to a different place: rejected before the row is touched.
	expect(((await actions.deleteLink(event(user.user, f2))) as { status: number }).status).toBe(404);

	const f3 = new FormData();
	f3.set('id', String(Number(foreignPlace.id)));
	f3.set('linkId', String(Number(link.id)));
	await expect(actions.deleteLink(event(other.user, f3))).rejects.toEqual(
		expect.objectContaining({ status: 303 })
	);
	expect(ctx.kit.selectFrom(placeLinks).executeSync()).toHaveLength(0);
});

// Real PNG magic bytes so the attachment store's sniffing accepts the file.
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

function pngFile(name = 'photo.png') {
	return new File([PNG_BYTES], name, { type: 'image/png' });
}

function galleryForm(placeId: number | bigint, ...files: File[]) {
	const f = new FormData();
	f.set('id', String(placeId));
	for (const file of files) f.append('images', file);
	return f;
}

test('load returns gallery view models for each place', async () => {
	const user = makeUserLocals(ctx.kit);
	const row = ctx.kit
		.insertInto(places)
		.values({ user_id: BigInt(user.user.id), name: 'Gallery spot' } as any)
		.executeSync();
	await expect(
		actions.uploadGalleryImages(
			event(user.user, galleryForm(row.id, pngFile('one.png'), pngFile('two.png')))
		)
	).rejects.toEqual(expect.objectContaining({ status: 303 }));

	const data = load(event(user.user)) as any;
	const images = data.galleries[Number(row.id)];
	expect(images).toHaveLength(2);
	expect(images[0].url).toBe(`/places/${Number(row.id)}/gallery/${images[0].id}`);
	expect(images[0].filename).toBe('one.png');
});

test('uploadGalleryImages rejects non-images and foreign places', async () => {
	const user = makeUserLocals(ctx.kit);
	const other = { user: makeUser(ctx.kit) };
	const foreign = ctx.kit
		.insertInto(places)
		.values({ user_id: BigInt(other.user.id), name: 'Foreign' } as any)
		.executeSync();

	const notFound = (await actions.uploadGalleryImages(
		event(user.user, galleryForm(foreign.id, pngFile()))
	)) as { status: number };
	expect(notFound.status).toBe(404);

	const own = ctx.kit
		.insertInto(places)
		.values({ user_id: BigInt(user.user.id), name: 'Mine' } as any)
		.executeSync();
	const pdf = new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], 'doc.pdf', {
		type: 'application/pdf'
	});
	await expect(actions.uploadGalleryImages(event(user.user, galleryForm(own.id, pdf)))).rejects.toEqual(
		expect.objectContaining({ status: 400 })
	);
	const gpx = galleryForm(own.id, gpxFile());
	await expect(actions.uploadGalleryImages(event(user.user, gpx))).rejects.toEqual(
		expect.objectContaining({ status: 400 })
	);
	expect(ctx.kit.selectFrom(galleryImages).executeSync()).toHaveLength(0);
});

test('uploadGalleryImages enforces the 50-image cap per place', async () => {
	const user = makeUserLocals(ctx.kit);
	const own = ctx.kit
		.insertInto(places)
		.values({ user_id: BigInt(user.user.id), name: 'Capped' } as any)
		.executeSync();
	// Seed 49 images directly; the action then rejects a 2-image batch.
	for (let i = 0; i < 49; i++) {
		const att = ctx.kit
			.insertInto(attachments)
			.values({
				owner_id: BigInt(user.user.id),
				storage_key: `cap-${i}`,
				filename: `cap-${i}.png`,
				content_type: 'image/png',
				size_bytes: 1n,
				context: '{}'
			} as any)
			.executeSync();
		ctx.kit
			.insertInto(galleryImages)
			.values({
				owner_type: 'place',
				owner_id: own.id,
				attachment_id: att.id,
				sort_order: BigInt(i)
			} as any)
			.executeSync();
	}
	await expect(
		actions.uploadGalleryImages(event(user.user, galleryForm(own.id, pngFile('a.png'), pngFile('b.png'))))
	).rejects.toEqual(expect.objectContaining({ status: 400 }));
	// A single image still fits exactly at the cap.
	await expect(
		actions.uploadGalleryImages(event(user.user, galleryForm(own.id, pngFile('a.png'))))
	).rejects.toEqual(expect.objectContaining({ status: 303 }));
	expect(ctx.kit.selectFrom(galleryImages).executeSync()).toHaveLength(50);
});

test('gallery image mutations require ownership and a matching place', async () => {
	const user = makeUserLocals(ctx.kit);
	const other = { user: makeUser(ctx.kit) };
	const own = ctx.kit
		.insertInto(places)
		.values({ user_id: BigInt(user.user.id), name: 'Mine' } as any)
		.executeSync();
	const foreign = ctx.kit
		.insertInto(places)
		.values({ user_id: BigInt(other.user.id), name: 'Foreign' } as any)
		.executeSync();
	await expect(
		actions.uploadGalleryImages(event(user.user, galleryForm(own.id, pngFile())))
	).rejects.toEqual(expect.objectContaining({ status: 303 }));
	const image = ctx.kit.selectFrom(galleryImages).executeSync()[0]!;

	// Cross-place image id is rejected.
	const f = new FormData();
	f.set('id', String(Number(foreign.id)));
	f.set('imageId', String(Number(image.id)));
	f.set('direction', 'later');
	expect(((await actions.removeGalleryImage(event(user.user, f))) as { status: number }).status).toBe(404);
	expect(((await actions.setGalleryCaption(event(user.user, f))) as { status: number }).status).toBe(404);
	expect(((await actions.moveGalleryImage(event(user.user, f))) as { status: number }).status).toBe(404);

	// Foreign place id is rejected before touching the image.
	const f2 = new FormData();
	f2.set('id', String(Number(foreign.id)));
	f2.set('imageId', String(Number(image.id)));
	f2.set('caption', 'hijack');
	expect(((await actions.setGalleryCaption(event(user.user, f2))) as { status: number }).status).toBe(404);
	expect(ctx.kit.selectFrom(galleryImages).executeSync()[0]!.caption).toBeNull();

	// Owner can caption, move (single image: no-op), and remove.
	const f3 = new FormData();
	f3.set('id', String(Number(own.id)));
	f3.set('imageId', String(Number(image.id)));
	f3.set('caption', 'Sunset');
	await expect(actions.setGalleryCaption(event(user.user, f3))).rejects.toEqual(
		expect.objectContaining({ status: 303 })
	);
	expect(ctx.kit.selectFrom(galleryImages).executeSync()[0]!.caption).toBe('Sunset');

	const f4 = new FormData();
	f4.set('id', String(Number(own.id)));
	f4.set('imageId', String(Number(image.id)));
	await expect(actions.removeGalleryImage(event(user.user, f4))).rejects.toEqual(
		expect.objectContaining({ status: 303 })
	);
	expect(ctx.kit.selectFrom(galleryImages).executeSync()).toHaveLength(0);
	expect(ctx.kit.selectFrom(attachments).executeSync()).toHaveLength(0);
});

function seedCity(
	geonameId: number,
	name: string,
	countryCode: string,
	lat: number,
	lng: number,
	population?: number
) {
	ctx.kit
		.insertInto(geonamesCities)
		.values({
			geoname_id: BigInt(geonameId),
			name,
			ascii_name: name,
			country_code: countryCode,
			lat,
			lng,
			...(population == null ? {} : { population: BigInt(population) })
		})
		.executeSync();
}

function seedOwnedPlace(userId: number, values: Record<string, unknown>) {
	return ctx.kit
		.insertInto(places)
		.values({ user_id: BigInt(userId), ...values } as any)
		.executeSync();
}

function cityIdOf(row: { city_id: bigint | number | null }): number | null {
	return row.city_id == null ? null : Number(row.city_id);
}

const FILTERED_PLACES = '/places?category=4&status=visited&favorite=1&q=tower';

test('load hydrates citiesById for places with a cityId', () => {
	const user = makeUserLocals(ctx.kit);
	seedCity(2988507, 'Paris', 'FR', 48.8534, 2.3488);
	seedOwnedPlace(user.user.id, { name: 'Tower', city_id: 2988507n });
	seedOwnedPlace(user.user.id, { name: 'Tower again', city_id: 2988507n });
	seedOwnedPlace(user.user.id, { name: 'No city' });
	seedOwnedPlace(user.user.id, { name: 'Missing city', city_id: 999n });

	const data = load(event(user.user)) as { citiesById: Record<number, { countryCode: string; name: string; lat: number; lng: number }> };
	expect(data.citiesById[2988507]).toEqual({
		countryCode: 'FR',
		name: 'Paris',
		lat: 48.8534,
		lng: 2.3488
	});
	expect(data.citiesById[999]).toBeUndefined();
	expect(Object.keys(data.citiesById)).toEqual(['2988507']);
});

test('savePlace update preserves cityId when city fields are blank or omitted', async () => {
	const user = makeUserLocals(ctx.kit);
	seedCity(2988507, 'Paris', 'FR', 48.8534, 2.3488);
	const row = seedOwnedPlace(user.user.id, { name: 'Tower', city_id: 2988507n, lat: 48.85, lng: 2.35 });
	const id = String(Number(row.id));

	const omitted = new FormData();
	omitted.set('id', id);
	omitted.set('name', 'Tower renamed');
	omitted.set('lat', '48.85');
	omitted.set('lng', '2.35');
	await expect(actions.savePlace(event(user.user, omitted))).rejects.toMatchObject({ status: 303, location: '/places' });
	expect(cityIdOf(ctx.kit.selectFrom(places).executeSync()[0]!)).toBe(2988507);

	const blank = new FormData();
	blank.set('id', id);
	blank.set('name', 'Tower still linked');
	blank.set('countryCode', '');
	blank.set('cityName', '');
	blank.set('cityLat', '');
	blank.set('cityLng', '');
	blank.set('lat', '48.85');
	blank.set('lng', '2.35');
	await expect(actions.savePlace(event(user.user, blank))).rejects.toMatchObject({ status: 303 });
	const after = ctx.kit.selectFrom(places).executeSync()[0]!;
	expect(after.name).toBe('Tower still linked');
	expect(cityIdOf(after)).toBe(2988507);
});

test('savePlace update keeps the linked city when hydrated fields are unchanged, even with a larger namesake and maps disabled', async () => {
	const user = makeUserLocals(ctx.kit);
	seedCity(1, 'Dallas', 'US', 33.92, -84.84, 14000);
	seedCity(2, 'Dallas', 'US', 32.78, -96.8, 1300000);
	const row = seedOwnedPlace(user.user.id, { name: 'Plaza', city_id: 1n, lat: 33.92, lng: -84.84 });

	const f = new FormData();
	f.set('id', String(Number(row.id)));
	f.set('name', 'Plaza');
	f.set('countryCode', 'US');
	f.set('cityName', 'Dallas');
	f.set('cityLat', '33.92');
	f.set('cityLng', '-84.84');
	f.set('lat', '33.92');
	f.set('lng', '-84.84');
	await expect(actions.savePlace(event(user.user, f))).rejects.toMatchObject({ status: 303 });
	expect(cityIdOf(ctx.kit.selectFrom(places).executeSync()[0]!)).toBe(1);
});

test('savePlace update keeps cityId when maps are disabled and the submitted city cannot be resolved', async () => {
	const user = makeUserLocals(ctx.kit);
	seedCity(2988507, 'Paris', 'FR', 48.8534, 2.3488);
	const row = seedOwnedPlace(user.user.id, { name: 'Tower', city_id: 2988507n, lat: 48.85, lng: 2.35 });
	const f = new FormData();
	f.set('id', String(Number(row.id)));
	f.set('name', 'Tower');
	f.set('countryCode', 'FR');
	f.set('cityName', 'Not A Real City');
	f.set('lat', '48.85');
	f.set('lng', '2.35');
	await expect(actions.savePlace(event(user.user, f))).rejects.toMatchObject({ status: 303 });
	expect(cityIdOf(ctx.kit.selectFrom(places).executeSync()[0]!)).toBe(2988507);
});

test.each(['1', 'on', 'true'])('savePlace update clears cityId only when clearCity=%s', async (clearCity) => {
	const user = makeUserLocals(ctx.kit);
	seedCity(2988507, 'Paris', 'FR', 48.8534, 2.3488);
	const row = seedOwnedPlace(user.user.id, { name: 'Tower', city_id: 2988507n, lat: 48.85, lng: 2.35 });
	const f = new FormData();
	f.set('id', String(Number(row.id)));
	f.set('name', 'Tower');
	f.set('countryCode', 'FR');
	f.set('cityName', 'Paris');
	f.set('cityLat', '48.8534');
	f.set('cityLng', '2.3488');
	f.set('clearCity', clearCity);
	f.set('lat', '48.85');
	f.set('lng', '2.35');
	await expect(actions.savePlace(event(user.user, f))).rejects.toMatchObject({ status: 303 });
	expect(cityIdOf(ctx.kit.selectFrom(places).executeSync()[0]!)).toBeNull();
});

test('savePlace update changes cityId when a different valid city is submitted', async () => {
	const user = makeUserLocals(ctx.kit);
	seedCity(2988507, 'Paris', 'FR', 48.8534, 2.3488);
	seedCity(2996944, 'Lyon', 'FR', 45.7485, 4.8467);
	const row = seedOwnedPlace(user.user.id, { name: 'Tower', city_id: 2988507n, lat: 48.85, lng: 2.35 });
	const f = new FormData();
	f.set('id', String(Number(row.id)));
	f.set('name', 'Tower');
	f.set('countryCode', 'FR');
	f.set('cityName', 'Lyon');
	f.set('cityLat', '45.7485');
	f.set('cityLng', '4.8467');
	f.set('lat', '45.7485');
	f.set('lng', '4.8467');
	await expect(actions.savePlace(event(user.user, f))).rejects.toMatchObject({ status: 303 });
	expect(cityIdOf(ctx.kit.selectFrom(places).executeSync()[0]!)).toBe(2996944);
});

test('savePlace fail(400) returns action, errors, and submitted values for a mismatched latitude', async () => {
	const user = makeUserLocals(ctx.kit);
	const row = seedOwnedPlace(user.user.id, { name: 'Tower', lat: 48.85, lng: 2.35 });
	const f = new FormData();
	f.set('id', String(Number(row.id)));
	f.set('name', 'Edited Tower');
	f.set('lat', '48.1');
	f.set('address', 'Champ de Mars');
	f.set('status', 'planned');
	const result = (await actions.savePlace(event(user.user, f))) as {
		status: number;
		data: { action: string; error: string; errors: Record<string, string>; values: Record<string, string> };
	};
	expect(result.status).toBe(400);
	expect(result.data.action).toBe('savePlace');
	expect(result.data.errors.lng).toBe('Latitude and longitude must be set together');
	expect(result.data.values).toMatchObject({
		id: String(Number(row.id)),
		name: 'Edited Tower',
		lat: '48.1',
		lng: '',
		address: 'Champ de Mars',
		status: 'planned'
	});
	expect(ctx.kit.selectFrom(places).executeSync()[0]!.name).toBe('Tower');
});

test('_safePlacesRedirect keeps places queries and rejects off-site targets', () => {
	expect(_safePlacesRedirect(FILTERED_PLACES)).toBe(FILTERED_PLACES);
	expect(_safePlacesRedirect(`${FILTERED_PLACES}#map`)).toBe(`${FILTERED_PLACES}#map`);
	expect(_safePlacesRedirect(null)).toBe('/places');
	expect(_safePlacesRedirect(undefined)).toBe('/places');
	for (const bad of [
		'https://evil.com',
		'//evil.com',
		'/\\evil.com',
		'/places/../admin',
		'/places/%2e%2e/places',
		'/trips/1',
		'/places/import',
		'',
		'/places?q=a b'
	]) {
		expect(_safePlacesRedirect(bad)).toBe('/places');
	}
});

test('place actions redirect to a safe /places returnTo and deleteCategory drops its filter', async () => {
	const user = makeUserLocals(ctx.kit);
	const row = seedOwnedPlace(user.user.id, { name: 'Tower' });
	const placeId = String(Number(row.id));

	for (const action of [actions.toggleFavorite, actions.toggleVisited] as const) {
		const f = new FormData();
		f.set('id', placeId);
		f.set('returnTo', FILTERED_PLACES);
		await expect(action(event(user.user, f))).rejects.toMatchObject({ status: 303, location: FILTERED_PLACES });
	}

	const save = new FormData();
	save.set('name', 'Created');
	save.set('lat', '48.1');
	save.set('lng', '2.3');
	save.set('returnTo', FILTERED_PLACES);
	await expect(actions.savePlace(event(user.user, save))).rejects.toMatchObject({
		status: 303,
		location: FILTERED_PLACES
	});

	for (const bad of ['https://evil.com', '//evil.com', '/\\evil.com', '/places/../admin', '/trips/1', '/places/import']) {
		const f = new FormData();
		f.set('id', placeId);
		f.set('returnTo', bad);
		await expect(actions.toggleFavorite(event(user.user, f))).rejects.toMatchObject({
			status: 303,
			location: '/places'
		});
	}

	const category = ctx.kit
		.insertInto(placeCategories)
		.values({ user_id: BigInt(user.user.id), name: 'Museums', color: '#ff0000' })
		.executeSync();
	const categoryId = String(Number(category.id));
	const remove = new FormData();
	remove.set('id', categoryId);
	remove.set('returnTo', `/places?category=${categoryId}&status=visited&favorite=1&q=tower`);
	await expect(actions.deleteCategory(event(user.user, remove))).rejects.toMatchObject({
		status: 303,
		location: '/places?status=visited&favorite=1&q=tower'
	});
});

test.each([
	['savePlace', 'places:save'],
	['uploadGpx', 'places:gpx'],
	['uploadGalleryImages', 'places:gallery'],
	['createCategory', 'places:category']
] as const)('%s returns the rate limit message', async (action, bucket) => {
	const user = makeUserLocals(ctx.kit);
	for (let i = 0; i < DEFAULT_MAX_ATTEMPTS; i++) checkRateLimit('127.0.0.1', bucket);
	const result = (await actions[action](event(user.user, new FormData()))) as {
		status: number;
		data: { error: string };
	};
	expect(result.status).toBe(429);
	expect(result.data.error).toBe('Too many attempts. Try again later.');
});

test('uploadGpx and uploadGalleryImages without a file return their messages', async () => {
	const user = makeUserLocals(ctx.kit);
	const own = ctx.kit
		.insertInto(places)
		.values({ user_id: BigInt(user.user.id), name: 'Mine' } as any)
		.executeSync();
	const gpx = new FormData();
	gpx.set('id', String(Number(own.id)));
	const gpxResult = (await actions.uploadGpx(event(user.user, gpx))) as {
		status: number;
		data: { error: string };
	};
	expect(gpxResult.status).toBe(400);
	expect(gpxResult.data.error).toBe('A GPX file is required');

	const gallery = (await actions.uploadGalleryImages(event(user.user, galleryForm(own.id)))) as {
		status: number;
		data: { error: string };
	};
	expect(gallery.status).toBe(400);
	expect(gallery.data.error).toBe('At least one image file is required');
});
