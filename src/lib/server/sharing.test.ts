import { test, expect, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

const ctx = vi.hoisted(() => ({ kit: null as never }));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

import { type KitDatabase } from '@visorcraft/mongreldb-kit';
import { canView, canEdit, canViewDetails, viewerProjection, listViewableTrips } from './sharing';
import { segments } from './db/mongrelSchema';
import * as usersRepo from './repositories/usersRepo';
import * as tripsRepo from './repositories/tripsRepo';

function kitDb(): KitDatabase {
	return (ctx as { kit: KitDatabase }).kit;
}

function makeUser(email: string) {
	const u = usersRepo.createUser({
		email,
		password_hash: 'x',
		display_name: email,
		calendar_token: null,
		calendar_token_expires_at: null
	});
	return { ...u, id: Number(u.id) };
}

function makeTrip(ownerId: number, name: string) {
	return tripsRepo.createTrip(ownerId, { name, calendarToken: randomUUID() });
}

test('view matrix + projection omits sensitive fields', () => {
	const a = makeUser('a@x.c');
	const b = makeUser('b@x.c');
	const c = makeUser('c@x.c');
	const t = makeTrip(a.id, 'T');
	tripsRepo.createShare({ tripId: t.id, sharedWithUserId: b.id });
	const g = tripsRepo.createGroup({ ownerId: a.id, name: 'fam' });
	tripsRepo.addGroupMember(g.id, c.id);
	tripsRepo.createShare({ tripId: t.id, sharedWithGroupId: g.id });

	expect(canView(a.id, t)).toBe(true);
	expect(canView(b.id, t)).toBe(true);
	expect(canView(c.id, t)).toBe(true);
	expect(canView(999, t)).toBe(false);
	expect(canEdit(b.id, t)).toBe(false);
	expect(canEdit(c.id, t)).toBe(false);

	const proj = viewerProjection(t, [
		{
			type: 'flight',
			title: 'UA1',
			startAt: '2026-07-01T15:00:00Z',
			endAt: null,
			location: 'JFK',
			confirmationNumber: 'X',
			detailsJson: null
		} as any
	]);
	expect(JSON.stringify(proj)).not.toContain('CONF ABC123');
	expect(JSON.stringify(proj)).not.toContain('"confirmationNumber"');
});

test('edit shares grant canEdit via user and group', () => {
	const owner = makeUser('edit-owner@x.c');
	const userEditor = makeUser('edit-user@x.c');
	const groupEditor = makeUser('edit-group@x.c');
	const reader = makeUser('edit-reader@x.c');
	const t = makeTrip(owner.id, 'T');

	tripsRepo.createShare({ tripId: t.id, sharedWithUserId: userEditor.id, permission: 'edit' });
	tripsRepo.createShare({ tripId: t.id, sharedWithUserId: reader.id, permission: 'read' });

	const grp = tripsRepo.createGroup({ ownerId: owner.id, name: 'editors' });
	tripsRepo.addGroupMember(grp.id, groupEditor.id);
	tripsRepo.createShare({ tripId: t.id, sharedWithGroupId: grp.id, permission: 'edit' });

	expect(canEdit(owner.id, t)).toBe(true);
	expect(canEdit(userEditor.id, t)).toBe(true);
	expect(canEdit(groupEditor.id, t)).toBe(true);
	expect(canEdit(reader.id, t)).toBe(false);
	expect(canEdit(999, t)).toBe(false);
	expect(canView(reader.id, t)).toBe(true);
});

test('showDetails gate exposes confirmation numbers and details only when enabled', () => {
	const owner = makeUser('details-owner@x.c');
	const reader = makeUser('details-reader@x.c');
	const groupMember = makeUser('details-member@x.c');
	const t = makeTrip(owner.id, 'T');

	const seg = {
		type: 'flight',
		title: 'UA1',
		startAt: '2026-07-01T15:00:00Z',
		endAt: null,
		location: 'JFK',
		confirmationNumber: 'CONF123',
		detailsJson: '{"seat":"12A"}'
	} as any;

	const withoutDetails = viewerProjection(t, [seg]);
	expect(JSON.stringify(withoutDetails)).not.toContain('CONF123');
	expect(JSON.stringify(withoutDetails)).not.toContain('12A');

	const withDetails = viewerProjection(t, [seg], true);
	expect(JSON.stringify(withDetails)).toContain('CONF123');
	expect(JSON.stringify(withDetails)).toContain('12A');

	expect(canViewDetails(owner.id, t)).toBe(true);

	const share = tripsRepo.createShare({ tripId: t.id, sharedWithUserId: reader.id, showDetails: false });
	expect(canViewDetails(reader.id, t)).toBe(false);
	tripsRepo.updateShare(share.id, { showDetails: true });
	expect(canViewDetails(reader.id, t)).toBe(true);

	const g = tripsRepo.createGroup({ ownerId: owner.id, name: 'details-fam' });
	tripsRepo.addGroupMember(g.id, groupMember.id);
	tripsRepo.createShare({ tripId: t.id, sharedWithGroupId: g.id, showDetails: true });
	expect(canViewDetails(groupMember.id, t)).toBe(true);
});

test('viewerProjection keeps scheduling fields and gates private details', () => {
	const owner = makeUser('proj-owner@x.c');
	const t = makeTrip(owner.id, 'T');
	const seg = {
		id: 4,
		type: 'flight',
		title: 'UA1',
		startAt: '2026-07-02T02:00:00.000Z',
		endAt: '2026-07-02T05:00:00.000Z',
		status: 'planned',
		location: 'JFK',
		venue: null,
		meetingPoint: null,
		meetingAt: null,
		cityName: null,
		countryCode: null,
		startTz: 'America/New_York',
		endTz: 'Europe/London',
		daySortOrder: 3,
		confirmationNumber: 'CONF123',
		detailsJson: '{"seat":"12A"}',
		notes: 'SECRETNOTE'
	};

	const hidden = viewerProjection(t, [seg]);
	expect(hidden.segments[0]).toMatchObject({
		startTz: 'America/New_York',
		endTz: 'Europe/London',
		daySortOrder: 3
	});
	expect(hidden.segments[0]).not.toHaveProperty('confirmationNumber');
	expect(hidden.segments[0]).not.toHaveProperty('detailsJson');
	expect(hidden.segments[0]).not.toHaveProperty('notes');
	expect(JSON.stringify(hidden)).not.toContain('CONF123');
	expect(JSON.stringify(hidden)).not.toContain('12A');
	expect(JSON.stringify(hidden)).not.toContain('SECRETNOTE');

	const shown = viewerProjection(t, [seg], true);
	expect(shown.segments[0]).toMatchObject({
		startTz: 'America/New_York',
		endTz: 'Europe/London',
		daySortOrder: 3,
		confirmationNumber: 'CONF123',
		detailsJson: '{"seat":"12A"}'
	});
	expect(shown.segments[0]).not.toHaveProperty('notes');

	const defaults = viewerProjection(t, [{ ...seg, startTz: null, endTz: null, daySortOrder: null }]);
	expect(defaults.segments[0]).toMatchObject({ startTz: 'UTC', endTz: null, daySortOrder: null });
	expect(defaults.segments[0]).not.toHaveProperty('confirmationNumber');
});

test('edit and detail grants combine independently across groups and direct shares', () => {
	const owner = makeUser('combo-owner@x.c');
	const member = makeUser('combo-member@x.c');
	const direct = makeUser('combo-direct@x.c');
	const trip = makeTrip(owner.id, 'Combo');

	const readGroup = tripsRepo.createGroup({ ownerId: owner.id, name: 'read-group' });
	const editGroup = tripsRepo.createGroup({ ownerId: owner.id, name: 'edit-group' });
	tripsRepo.addGroupMember(readGroup.id, member.id);
	tripsRepo.addGroupMember(editGroup.id, member.id);
	tripsRepo.createShare({
		tripId: trip.id,
		sharedWithGroupId: readGroup.id,
		permission: 'read',
		showDetails: false
	});
	tripsRepo.createShare({
		tripId: trip.id,
		sharedWithGroupId: editGroup.id,
		permission: 'edit',
		showDetails: true
	});
	expect(canView(member.id, trip)).toBe(true);
	expect(canEdit(member.id, trip)).toBe(true);
	expect(canViewDetails(member.id, trip)).toBe(true);

	const splitTrip = makeTrip(owner.id, 'Split groups');
	const editOnly = tripsRepo.createGroup({ ownerId: owner.id, name: 'edit-only' });
	const detailsOnly = tripsRepo.createGroup({ ownerId: owner.id, name: 'details-only' });
	tripsRepo.addGroupMember(editOnly.id, member.id);
	tripsRepo.addGroupMember(detailsOnly.id, member.id);
	tripsRepo.createShare({
		tripId: splitTrip.id,
		sharedWithGroupId: editOnly.id,
		permission: 'edit',
		showDetails: false
	});
	tripsRepo.createShare({
		tripId: splitTrip.id,
		sharedWithGroupId: detailsOnly.id,
		permission: 'read',
		showDetails: true
	});
	expect(canEdit(member.id, splitTrip)).toBe(true);
	expect(canViewDetails(member.id, splitTrip)).toBe(true);

	const directTrip = makeTrip(owner.id, 'Direct plus group');
	const editors = tripsRepo.createGroup({ ownerId: owner.id, name: 'editors' });
	tripsRepo.addGroupMember(editors.id, direct.id);
	tripsRepo.createShare({
		tripId: directTrip.id,
		sharedWithUserId: direct.id,
		permission: 'read',
		showDetails: true
	});
	tripsRepo.createShare({
		tripId: directTrip.id,
		sharedWithGroupId: editors.id,
		permission: 'edit',
		showDetails: false
	});
	expect(canEdit(direct.id, directTrip)).toBe(true);
	expect(canViewDetails(direct.id, directTrip)).toBe(true);

	const flipped = makeTrip(owner.id, 'Flipped direct');
	const readers = tripsRepo.createGroup({ ownerId: owner.id, name: 'readers' });
	tripsRepo.addGroupMember(readers.id, direct.id);
	tripsRepo.createShare({
		tripId: flipped.id,
		sharedWithUserId: direct.id,
		permission: 'edit',
		showDetails: false
	});
	tripsRepo.createShare({
		tripId: flipped.id,
		sharedWithGroupId: readers.id,
		permission: 'read',
		showDetails: true
	});
	expect(canEdit(direct.id, flipped)).toBe(true);
	expect(canViewDetails(direct.id, flipped)).toBe(true);
});

test('listViewableTrips searches segment titles and confirmation numbers for owners', () => {
	const kit = kitDb();
	const owner = makeUser('search@x.c');
	const t = makeTrip(owner.id, 'Trip');
	kit.insertInto(segments).values({
		trip_id: BigInt(t.id),
		type: 'flight',
		title: 'Delta 15',
		start_at: '2026-07-01T15:00:00Z',
		confirmation_number: 'ABC999'
	}).executeSync();

	expect(listViewableTrips(owner.id, { q: 'Delta' })).toHaveLength(1);
	expect(listViewableTrips(owner.id, { q: 'ABC999' })).toHaveLength(1);
	expect(listViewableTrips(owner.id, { q: 'nowhere' })).toHaveLength(0);
});

function insertSegment(
	tripId: number,
	fields: {
		title: string;
		location?: string;
		venue?: string;
		cityName?: string;
		confirmationNumber?: string;
	}
) {
	kitDb().insertInto(segments).values({
		trip_id: BigInt(tripId),
		type: 'flight',
		title: fields.title,
		start_at: '2026-07-01T15:00:00Z',
		location: fields.location ?? null,
		venue: fields.venue ?? null,
		city_name: fields.cityName ?? null,
		confirmation_number: fields.confirmationNumber ?? null
	}).executeSync();
}

test('listViewableTrips matches owned segment venue and city as well as visible shared fields', () => {
	const owner = makeUser('seg-vis-owner@x.c');
	const reader = makeUser('seg-vis-reader@x.c');
	const editor = makeUser('seg-vis-editor@x.c');
	const stranger = makeUser('seg-vis-stranger@x.c');

	const owned = makeTrip(owner.id, 'Owned Plain Name');
	insertSegment(owned.id, {
		title: 'Museum stop',
		location: 'Harbor pier',
		venue: 'Glass Atrium',
		cityName: 'Reykjavik',
		confirmationNumber: 'OWN-CONF-77'
	});

	const shared = makeTrip(owner.id, 'Shared Plain Name');
	insertSegment(shared.id, {
		title: 'Fjord Inn',
		location: 'Dock lane',
		venue: 'Blue Cabin',
		cityName: 'Akureyri',
		confirmationNumber: 'SHARE-CONF-88'
	});
	tripsRepo.createShare({
		tripId: shared.id,
		sharedWithUserId: reader.id,
		permission: 'read',
		showDetails: false
	});
	tripsRepo.createShare({
		tripId: shared.id,
		sharedWithUserId: editor.id,
		permission: 'edit',
		showDetails: true
	});

	expect(listViewableTrips(owner.id, { q: 'glass atrium' }).map((t) => t.id)).toContain(owned.id);
	expect(listViewableTrips(owner.id, { q: 'Reykjavik' }).map((t) => t.id)).toContain(owned.id);
	expect(listViewableTrips(owner.id, { q: 'Harbor pier' }).map((t) => t.id)).toContain(owned.id);
	expect(listViewableTrips(owner.id, { q: 'OWN-CONF-77' }).map((t) => t.id)).toEqual([owned.id]);

	for (const q of ['Fjord Inn', 'Dock lane', 'Blue Cabin', 'Akureyri']) {
		expect(listViewableTrips(reader.id, { q }).map((t) => t.id)).toEqual([shared.id]);
		expect(listViewableTrips(editor.id, { q }).map((t) => t.id)).toEqual([shared.id]);
	}

	expect(listViewableTrips(reader.id, { q: 'SHARE-CONF-88' })).toHaveLength(0);
	expect(listViewableTrips(editor.id, { q: 'SHARE-CONF-88' })).toHaveLength(0);

	for (const q of ['Fjord Inn', 'Blue Cabin', 'Akureyri', 'SHARE-CONF-88', 'OWN-CONF-77']) {
		expect(listViewableTrips(stranger.id, { q })).toHaveLength(0);
	}
});

test('listViewableTrips lexical search keeps the active filter and still finds shared venue and city', () => {
	const owner = makeUser('seg-lex-owner@x.c');
	const reader = makeUser('seg-lex-reader@x.c');

	const archived = makeTrip(owner.id, 'Archived Plain Name');
	tripsRepo.updateTrip(archived.id, { archived: true });
	insertSegment(archived.id, {
		title: 'Vault errand',
		venue: 'Vault Room',
		cityName: 'Husavik'
	});

	const shared = makeTrip(owner.id, 'Lexical Shared Name');
	insertSegment(shared.id, {
		title: 'Market walk',
		venue: 'Cedar Stall',
		cityName: 'Tromso'
	});
	tripsRepo.createShare({ tripId: shared.id, sharedWithUserId: reader.id, permission: 'read' });

	expect(listViewableTrips(owner.id, { q: 'Vault Room', filter: 'active' })).toHaveLength(0);
	expect(listViewableTrips(owner.id, { q: 'Husavik', filter: 'active' })).toHaveLength(0);
	expect(listViewableTrips(owner.id, { q: 'Vault Room', filter: 'archived' }).map((t) => t.id)).toEqual([
		archived.id
	]);

	expect(listViewableTrips(reader.id, { q: 'Cedar Stall', filter: 'active' }).map((t) => t.id)).toEqual([
		shared.id
	]);
	expect(listViewableTrips(reader.id, { q: 'Tromso', filter: 'active' }).map((t) => t.id)).toEqual([
		shared.id
	]);
});
