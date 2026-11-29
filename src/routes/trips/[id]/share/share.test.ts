import { test, expect, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { render } from 'svelte/server';

const ctx = vi.hoisted(() => ({ kit: null as never, sendMail: vi.fn(async () => true) }));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});
vi.mock('$lib/server/notify', () => ({ sendMail: ctx.sendMail }));

import {
	actions,
	load,
	_shareWithUserEmail as shareWithUserEmail,
	_shareWithGroup as shareWithGroup,
	_unshareUser as unshareUser,
	_unshareGroup as unshareGroup,
	_mintPublicToken as mintPublicToken,
	_setShowDetails as setShowDetails,
	_setPublicShowDetails as setPublicShowDetails,
	_setPermission as setPermission
} from './+page.server';
import SharePage from './+page.svelte';
import { canView, canEdit, listGroupsForUser } from '$lib/server/sharing';
import { subscribeUser } from '$lib/server/eventBus';
import { tripShares, auditLogs } from '$lib/server/db/mongrelSchema';
import { eq, type KitDatabase } from '@visorcraft/mongreldb-kit';
import * as usersRepo from '$lib/server/repositories/usersRepo';
import * as tripsRepo from '$lib/server/repositories/tripsRepo';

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

test('share page grants access and emails the trip link', async () => {
	const owner = makeUser('mail-owner@x.c');
	const guest = makeUser('mail-guest@x.c');
	const trip = makeTrip(owner.id, 'Mail trip');
	const form = new FormData();
	form.set('email', guest.email);
	form.set('permission', 'edit');

	await expect(
		actions.shareUser({
			locals: { user: { id: owner.id } },
			params: { id: String(trip.id) },
			url: new URL(`https://roamarr.test/trips/${trip.id}/share`),
			cookies: { set: vi.fn() },
			request: new Request('https://roamarr.test', { method: 'POST', body: form })
		} as any)
	).rejects.toMatchObject({ status: 303, location: `/trips/${trip.id}/share` });

	expect(canEdit(guest.id, trip)).toBe(true);
	expect(ctx.sendMail).toHaveBeenCalledWith(
		guest.email,
		expect.objectContaining({ link: `https://roamarr.test/trips/${trip.id}` }),
		owner.id
	);
});

test('calendar feed is loaded and managed from the share page', async () => {
	const owner = makeUser('calendar-o@x.c');
	const trip = makeTrip(owner.id, 'T');
	const locals = { user: { id: owner.id } } as App.Locals;
	const params = { id: String(trip.id) };
	const data = load({ locals, params, url: new URL(`https://roamarr.test/trips/${trip.id}/share`) } as any) as {
		feedUrl: string;
	};
	expect(data.feedUrl).toContain(`/trips/${trip.id}/calendar/feed?token=`);

	const cookies = { set: vi.fn() };
	const oldToken = tripsRepo.getTripById(trip.id)!.calendarToken;
	await expect(
		actions.regenerateCalendarFeed({
			locals,
			params,
			cookies,
			request: new Request('https://roamarr.test', { method: 'POST', body: new FormData() })
		} as any)
	).rejects.toMatchObject({ status: 303, location: `/trips/${trip.id}/share` });
	expect(tripsRepo.getTripById(trip.id)!.calendarToken).not.toBe(oldToken);

	await expect(actions.revokeCalendarFeed({ locals, params, cookies } as any)).rejects.toMatchObject({
		status: 303,
		location: `/trips/${trip.id}/share`
	});
	expect(tripsRepo.getTripById(trip.id)!.calendarToken).toBeNull();
});

test('owner can revoke a user share', () => {
	const kit = kitDb();
	const a = makeUser('a@x.c');
	const b = makeUser('b@x.c');
	const t = makeTrip(a.id, 'T');
	shareWithUserEmail(a.id, t.id, 'b@x.c');
	expect(canView(b.id, t)).toBe(true);
	const share = kit.selectFrom(tripShares).where(eq(tripShares.trip_id, BigInt(t.id))).executeSync()[0]!;
	const shareId = Number(share.id);
	unshareUser(a.id, t.id, shareId);
	expect(kit.selectFrom(tripShares).where(eq(tripShares.trip_id, BigInt(t.id))).executeSync().length).toBe(0);
	expect(canView(b.id, t)).toBe(false);

	const logs = kit.selectFrom(auditLogs).where(eq(auditLogs.user_id, BigInt(a.id))).executeSync();
	expect(logs).toHaveLength(2);
	expect(logs[0].action).toBe('trip_share_user');
	expect(JSON.parse(logs[0].meta_json as string).sharedWithUserId).toBe(b.id);
	expect(logs[1].action).toBe('trip_unshare_user');
	expect(JSON.parse(logs[1].meta_json as string).shareId).toBe(shareId);
});

test('owner can revoke a group share', () => {
	const kit = kitDb();
	const owner = makeUser('o@x.c');
	const member = makeUser('m@x.c');
	const t = makeTrip(owner.id, 'T');
	const g = tripsRepo.createGroup({ ownerId: owner.id, name: 'fam' });
	tripsRepo.addGroupMember(g.id, member.id);
	shareWithGroup(owner.id, t.id, g.id);
	expect(canView(member.id, t)).toBe(true);

	const share = kit.selectFrom(tripShares).where(eq(tripShares.trip_id, BigInt(t.id))).executeSync()[0]!;
	unshareGroup(owner.id, t.id, Number(share.id));
	expect(kit.selectFrom(tripShares).where(eq(tripShares.trip_id, BigInt(t.id))).executeSync().length).toBe(0);
	expect(canView(member.id, t)).toBe(false);

	const logs = kit.selectFrom(auditLogs).where(eq(auditLogs.user_id, BigInt(owner.id))).executeSync();
	expect(logs).toHaveLength(2);
	expect(logs[0].action).toBe('trip_share_group');
	expect(JSON.parse(logs[0].meta_json as string).sharedWithGroupId).toBe(g.id);
	expect(logs[1].action).toBe('trip_unshare_group');
});

test('non-owner cannot revoke a share', () => {
	const kit = kitDb();
	const a = makeUser('no-a@x.c');
	const b = makeUser('no-b@x.c');
	const t = makeTrip(a.id, 'T');
	shareWithUserEmail(a.id, t.id, 'no-b@x.c');
	const share = kit.selectFrom(tripShares).where(eq(tripShares.trip_id, BigInt(t.id))).executeSync()[0]!;
	expect(() => unshareUser(b.id, t.id, Number(share.id))).toThrow();
	expect(kit.selectFrom(tripShares).where(eq(tripShares.trip_id, BigInt(t.id))).executeSync().length).toBe(1);

	const logs = kit.selectFrom(auditLogs).where(eq(auditLogs.user_id, BigInt(a.id))).executeSync();
	expect(logs).toHaveLength(1);
	expect(logs[0].action).toBe('trip_share_user');
	expect(kit.selectFrom(auditLogs).where(eq(auditLogs.user_id, BigInt(b.id))).executeSync()).toHaveLength(0);
});

test('user unshare does not delete group shares and vice versa', () => {
	const kit = kitDb();
	const owner = makeUser('mix-o@x.c');
	const friend = makeUser('mix-f@x.c');
	const t = makeTrip(owner.id, 'T');
	const g = tripsRepo.createGroup({ ownerId: owner.id, name: 'fam' });

	shareWithUserEmail(owner.id, t.id, 'mix-f@x.c');
	shareWithGroup(owner.id, t.id, g.id);
	const allShares = kit
		.selectFrom(tripShares)
		.where(eq(tripShares.trip_id, BigInt(t.id)))
		.executeSync();
	const userShare = allShares.find((s) => Number(s.shared_with_user_id) === friend.id)!;
	const groupShare = allShares.find((s) => Number(s.shared_with_group_id) === g.id)!;

	unshareUser(owner.id, t.id, Number(userShare.id));
	expect(
		kit
			.selectFrom(tripShares)
			.where(eq(tripShares.trip_id, BigInt(t.id)))
			.executeSync()
			.map((s) => Number(s.id))
	).toEqual([Number(groupShare.id)]);
	unshareGroup(owner.id, t.id, Number(groupShare.id));
	expect(kit.selectFrom(tripShares).where(eq(tripShares.trip_id, BigInt(t.id))).executeSync().length).toBe(0);
});

test('minting a public token is audited', () => {
	const kit = kitDb();
	const owner = makeUser('pub-o@x.c');
	const t = makeTrip(owner.id, 'T');
	mintPublicToken(owner.id, t.id);
	const logs = kit.selectFrom(auditLogs).where(eq(auditLogs.user_id, BigInt(owner.id))).executeSync();
	expect(logs).toHaveLength(1);
	expect(logs[0].action).toBe('trip_public_token_mint');
	expect(logs[0].entity_type).toBe('trip');
	expect(Number(logs[0].entity_id)).toBe(t.id);
});

test('share functions default to read and accept edit permission', () => {
	const kit = kitDb();
	const owner = makeUser('perm-o@x.c');
	const reader = makeUser('perm-r@x.c');
	const editor = makeUser('perm-e@x.c');
	const t = makeTrip(owner.id, 'T');

	shareWithUserEmail(owner.id, t.id, reader.email);
	shareWithUserEmail(owner.id, t.id, editor.email, 'edit');

	const shares = kit.selectFrom(tripShares).where(eq(tripShares.trip_id, BigInt(t.id))).executeSync();
	expect(shares.find((s) => Number(s.shared_with_user_id) === reader.id)?.permission).toBe('read');
	expect(shares.find((s) => Number(s.shared_with_user_id) === editor.id)?.permission).toBe('edit');
	expect(canEdit(reader.id, t)).toBe(false);
	expect(canEdit(editor.id, t)).toBe(true);

	shareWithUserEmail(owner.id, t.id, reader.email, 'edit');
	expect(tripsRepo.getDirectShareForTrip(t.id, reader.id)?.permission).toBe('edit');
});

test('group share can be created with edit permission', () => {
	const kit = kitDb();
	const owner = makeUser('gperm-o@x.c');
	const member = makeUser('gperm-m@x.c');
	const t = makeTrip(owner.id, 'T');
	const g = tripsRepo.createGroup({ ownerId: owner.id, name: 'editors' });
	tripsRepo.addGroupMember(g.id, member.id);

	shareWithGroup(owner.id, t.id, g.id, 'edit');
	const share = kit.selectFrom(tripShares).where(eq(tripShares.trip_id, BigInt(t.id))).executeSync()[0]!;
	expect(share.permission).toBe('edit');
	expect(canEdit(member.id, t)).toBe(true);
});

test('owner can toggle showDetails on a share; non-owner cannot', () => {
	const kit = kitDb();
	const owner = makeUser('details-o@x.c');
	const friend = makeUser('details-f@x.c');
	const t = makeTrip(owner.id, 'T');
	shareWithUserEmail(owner.id, t.id, friend.email);
	const share = kit.selectFrom(tripShares).where(eq(tripShares.trip_id, BigInt(t.id))).executeSync()[0]!;
	const shareId = Number(share.id);
	expect(share.show_details).toBe(false);

	setShowDetails(owner.id, t.id, shareId, true);
	const updated = kit.selectFrom(tripShares).where(eq(tripShares.id, share.id)).executeSync()[0]!;
	expect(updated.show_details).toBe(true);

	expect(() => setShowDetails(friend.id, t.id, shareId, false)).toThrow();
	expect(kit.selectFrom(tripShares).where(eq(tripShares.id, share.id)).executeSync()[0]!.show_details).toBe(true);

	const logs = kit.selectFrom(auditLogs).where(eq(auditLogs.user_id, BigInt(owner.id))).executeSync();
	expect(logs.some((l) => l.action === 'trip_share_set_show_details')).toBe(true);
});


test('member can share their own trip into a group they belong to', () => {
	const kit = kitDb();
	const owner = makeUser('mem-o@x.c');
	const member = makeUser('mem-m@x.c');
	const other = makeUser('mem-other@x.c');
	const g = tripsRepo.createGroup({ ownerId: owner.id, name: 'fam' });
	tripsRepo.addGroupMember(g.id, member.id);
	tripsRepo.addGroupMember(g.id, other.id);
	const t = makeTrip(member.id, 'Member Trip');

	shareWithGroup(member.id, t.id, g.id);
	const share = kit.selectFrom(tripShares).where(eq(tripShares.trip_id, BigInt(t.id))).executeSync()[0]!;
	expect(Number(share.shared_with_group_id)).toBe(g.id);
	expect(canView(other.id, t)).toBe(true);
});

test('user cannot share into a group they do not belong to', () => {
	const kit = kitDb();
	const a = makeUser('no-mem-a@x.c');
	const b = makeUser('no-mem-b@x.c');
	const g = tripsRepo.createGroup({ ownerId: a.id, name: 'private' });
	const t = makeTrip(b.id, 'B Trip');

	expect(() => shareWithGroup(b.id, t.id, g.id)).toThrow();
	expect(kit.selectFrom(tripShares).where(eq(tripShares.trip_id, BigInt(t.id))).executeSync()).toHaveLength(0);
});

test('listGroupsForUser returns owned and member groups', () => {
	const a = makeUser('lg-a@x.c');
	const b = makeUser('lg-b@x.c');
	tripsRepo.createGroup({ ownerId: a.id, name: 'Owned' });
	const memberGroup = tripsRepo.createGroup({ ownerId: b.id, name: 'Member' });
	tripsRepo.addGroupMember(memberGroup.id, a.id);
	tripsRepo.createGroup({ ownerId: b.id, name: 'Other' });

	const list = listGroupsForUser(a.id);
	expect(list.map((g) => g.name).sort()).toEqual(['Member', 'Owned']);
});

test('minting a public token keeps the legacy signature but never enables public details', () => {
	const kit = kitDb();
	const owner = makeUser('pub-det-o@x.c');
	const other = makeUser('pub-det-x@x.c');
	const t = makeTrip(owner.id, 'T');

	mintPublicToken(owner.id, t.id, true);
	const updated = tripsRepo.getTripById(t.id)!;
	expect(updated.publicToken).toBeTruthy();
	expect(updated.publicShowDetails).toBe(false);

	const logs = kit.selectFrom(auditLogs).where(eq(auditLogs.user_id, BigInt(owner.id))).executeSync();
	expect(logs.some((l) => l.action === 'trip_public_token_mint' && JSON.parse(String(l.meta_json)).publicShowDetails === false)).toBe(true);

	expect(() => mintPublicToken(other.id, t.id, true)).toThrow();
	expect(tripsRepo.getTripById(t.id)!.publicToken).toBe(updated.publicToken);
	expect(tripsRepo.getTripById(t.id)!.publicShowDetails).toBe(false);
});

test('setPublicShowDetails keeps the legacy signature but never enables public details', () => {
	const owner = makeUser('pub-toggle-o@x.c');
	const other = makeUser('pub-toggle-x@x.c');
	const t = makeTrip(owner.id, 'T');

	setPublicShowDetails(owner.id, t.id, true);
	expect(tripsRepo.getTripById(t.id)!.publicShowDetails).toBe(false);

	expect(() => setPublicShowDetails(other.id, t.id, false)).toThrow();
	expect(tripsRepo.getTripById(t.id)!.publicShowDetails).toBe(false);

	const kit = kitDb();
	const logs = kit.selectFrom(auditLogs).where(eq(auditLogs.user_id, BigInt(owner.id))).executeSync();
	const entry = logs.find((l) => l.action === 'trip_public_set_show_details');
	expect(entry).toBeTruthy();
	expect(JSON.parse(String(entry!.meta_json)).publicShowDetails).toBe(false);
});

function auditCount(userId: number) {
	return kitDb().selectFrom(auditLogs).where(eq(auditLogs.user_id, BigInt(userId))).executeSync().length;
}

function expectStatus(fn: () => void, status: number) {
	try {
		fn();
		expect.fail(`expected ${status}`);
	} catch (e: any) {
		expect(e.status).toBe(status);
	}
}

function post(action: (event: any) => any, userId: number, tripId: number, fields: Record<string, string>) {
	const form = new FormData();
	for (const [key, value] of Object.entries(fields)) form.set(key, value);
	return action({
		locals: { user: { id: userId } },
		params: { id: String(tripId) },
		cookies: { set: vi.fn() },
		url: new URL(`https://roamarr.test/trips/${tripId}/share`),
		request: new Request('https://roamarr.test', { method: 'POST', body: form })
	} as any);
}

test('unshare rejects a share from another trip', () => {
	const owner = makeUser('idor-o@x.c');
	const friend = makeUser('idor-f@x.c');
	const trip = makeTrip(owner.id, 'Mine');
	const other = makeTrip(owner.id, 'Other');
	const group = tripsRepo.createGroup({ ownerId: owner.id, name: 'idor-fam' });
	tripsRepo.addGroupMember(group.id, friend.id);
	shareWithUserEmail(owner.id, other.id, friend.email);
	shareWithGroup(owner.id, other.id, group.id);
	const foreignUser = tripsRepo.listSharesForTrip(other.id).find((s) => s.sharedWithUserId === friend.id)!;
	const foreignGroup = tripsRepo.listSharesForTrip(other.id).find((s) => s.sharedWithGroupId === group.id)!;
	const before = auditCount(owner.id);

	expectStatus(() => unshareUser(owner.id, trip.id, foreignUser.id), 404);
	expectStatus(() => unshareGroup(owner.id, trip.id, foreignGroup.id), 404);

	expect(tripsRepo.getShareById(foreignUser.id)?.tripId).toBe(other.id);
	expect(tripsRepo.getShareById(foreignGroup.id)?.tripId).toBe(other.id);
	expect(auditCount(owner.id)).toBe(before);
});

test('unshare rejects the wrong share kind on the same trip', () => {
	const owner = makeUser('kind-o@x.c');
	const friend = makeUser('kind-f@x.c');
	const trip = makeTrip(owner.id, 'Mine');
	const group = tripsRepo.createGroup({ ownerId: owner.id, name: 'kind-fam' });
	shareWithUserEmail(owner.id, trip.id, friend.email);
	shareWithGroup(owner.id, trip.id, group.id);
	const userShare = tripsRepo.listSharesForTrip(trip.id).find((s) => s.sharedWithUserId === friend.id)!;
	const groupShare = tripsRepo.listSharesForTrip(trip.id).find((s) => s.sharedWithGroupId === group.id)!;
	const before = auditCount(owner.id);

	expectStatus(() => unshareUser(owner.id, trip.id, groupShare.id), 404);
	expectStatus(() => unshareGroup(owner.id, trip.id, userShare.id), 404);

	expect(tripsRepo.getShareById(userShare.id)?.sharedWithUserId).toBe(friend.id);
	expect(tripsRepo.getShareById(groupShare.id)?.sharedWithGroupId).toBe(group.id);
	expect(auditCount(owner.id)).toBe(before);
});

test('unshare of a missing share throws 404 and writes no audit log', () => {
	const owner = makeUser('missing-o@x.c');
	const trip = makeTrip(owner.id, 'Mine');
	const before = auditCount(owner.id);

	expectStatus(() => unshareUser(owner.id, trip.id, 1_000_000_000), 404);
	expectStatus(() => unshareGroup(owner.id, trip.id, 1_000_000_001), 404);
	expect(auditCount(owner.id)).toBe(before);
});

test('invalid share ids posted to unshare actions do not delete or audit', async () => {
	const owner = makeUser('bad-id-o@x.c');
	const friend = makeUser('bad-id-f@x.c');
	const trip = makeTrip(owner.id, 'Mine');
	const group = tripsRepo.createGroup({ ownerId: owner.id, name: 'bad-fam' });
	shareWithUserEmail(owner.id, trip.id, friend.email);
	shareWithGroup(owner.id, trip.id, group.id);
	const beforeShares = tripsRepo.listSharesForTrip(trip.id).map((s) => s.id).sort((a, b) => a - b);
	const before = auditCount(owner.id);

	for (const shareId of ['', '0', '-1', 'abc', '9007199254740993']) {
		const userResult = await post(actions.unshareUser, owner.id, trip.id, { shareId });
		const groupResult = await post(actions.unshareGroup, owner.id, trip.id, { shareId });
		expect(userResult).toMatchObject({ status: 400, data: { error: 'Invalid share' } });
		expect(groupResult).toMatchObject({ status: 400, data: { error: 'Invalid share' } });
	}

	expect(tripsRepo.listSharesForTrip(trip.id).map((s) => s.id).sort((a, b) => a - b)).toEqual(beforeShares);
	expect(auditCount(owner.id)).toBe(before);
});

test('re-sharing a group updates permission, preserves showDetails, and does not duplicate the row', () => {
	const owner = makeUser('reshare-o@x.c');
	const member = makeUser('reshare-m@x.c');
	const trip = makeTrip(owner.id, 'Reshare');
	const group = tripsRepo.createGroup({ ownerId: owner.id, name: 'reshare-fam' });
	tripsRepo.addGroupMember(group.id, member.id);
	shareWithGroup(owner.id, trip.id, group.id, 'read');
	const created = tripsRepo.getGroupShareByGroupForTrip(trip.id, group.id)!;
	tripsRepo.updateShare(created.id, { showDetails: true });

	const events: Array<{ type: string; kind?: string }> = [];
	const unsubscribe = subscribeUser(member.id, (event) => events.push(event as { type: string; kind?: string }));
	shareWithGroup(owner.id, trip.id, group.id, 'edit');
	unsubscribe?.();

	const upgraded = tripsRepo.listSharesForTrip(trip.id);
	expect(upgraded).toHaveLength(1);
	expect(upgraded[0]).toMatchObject({ id: created.id, permission: 'edit', showDetails: true, sharedWithGroupId: group.id });
	expect(events).toContainEqual({ type: 'user', kind: 'shares' });

	shareWithGroup(owner.id, trip.id, group.id, 'read');
	const downgraded = tripsRepo.listSharesForTrip(trip.id);
	expect(downgraded).toHaveLength(1);
	expect(downgraded[0]).toMatchObject({ id: created.id, permission: 'read', showDetails: true });
});

test('setPermission updates user and group shares and rejects invalid callers', async () => {
	const owner = makeUser('permset-o@x.c');
	const friend = makeUser('permset-f@x.c');
	const stranger = makeUser('permset-s@x.c');
	const trip = makeTrip(owner.id, 'Perm');
	const other = makeTrip(owner.id, 'Other perm');
	const group = tripsRepo.createGroup({ ownerId: owner.id, name: 'perm-fam' });
	shareWithUserEmail(owner.id, trip.id, friend.email);
	shareWithGroup(owner.id, trip.id, group.id, 'read');
	shareWithUserEmail(owner.id, other.id, friend.email);
	const userShare = tripsRepo.listSharesForTrip(trip.id).find((s) => s.sharedWithUserId === friend.id)!;
	const groupShare = tripsRepo.listSharesForTrip(trip.id).find((s) => s.sharedWithGroupId === group.id)!;
	const foreign = tripsRepo.listSharesForTrip(other.id)[0]!;
	tripsRepo.updateShare(userShare.id, { showDetails: true });
	tripsRepo.updateShare(groupShare.id, { showDetails: true });
	tripsRepo.updateShare(foreign.id, { permission: 'edit', showDetails: true });

	setPermission(owner.id, trip.id, userShare.id, 'edit');
	expect(tripsRepo.getShareById(userShare.id)).toMatchObject({ permission: 'edit', showDetails: true });
	setPermission(owner.id, trip.id, groupShare.id, 'edit');
	expect(tripsRepo.getShareById(groupShare.id)).toMatchObject({ permission: 'edit', showDetails: true });

	const logs = kitDb().selectFrom(auditLogs).where(eq(auditLogs.user_id, BigInt(owner.id))).executeSync();
	expect(logs.filter((l) => l.action === 'trip_share_set_permission')).toHaveLength(2);

	expectStatus(() => setPermission(stranger.id, trip.id, userShare.id, 'read'), 404);
	expect(tripsRepo.getShareById(userShare.id)?.permission).toBe('edit');

	const before = auditCount(owner.id);
	expectStatus(() => setPermission(owner.id, trip.id, foreign.id, 'read'), 404);
	expect(tripsRepo.getShareById(foreign.id)).toMatchObject({ permission: 'edit', showDetails: true });
	expect(auditCount(owner.id)).toBe(before);

	for (const shareId of ['', '0', '-1', 'abc', '9007199254740993']) {
		const result = await post(actions.setPermission, owner.id, trip.id, { shareId, permission: 'read' });
		expect(result).toMatchObject({ status: 400, data: { error: 'Invalid share' } });
	}
	const missing = await post(actions.setPermission, owner.id, trip.id, { shareId: String(userShare.id) });
	const invalid = await post(actions.setPermission, owner.id, trip.id, { shareId: String(userShare.id), permission: 'admin' });
	expect(missing).toMatchObject({ status: 400, data: { error: 'Invalid permission' } });
	expect(invalid).toMatchObject({ status: 400, data: { error: 'Invalid permission' } });
	expect(tripsRepo.getShareById(userShare.id)?.permission).toBe('edit');
	expect(auditCount(owner.id)).toBe(before);

	await expect(
		post(actions.setPermission, stranger.id, trip.id, { shareId: String(userShare.id), permission: 'read' })
	).rejects.toMatchObject({ status: 404 });
	await expect(
		post(actions.setPermission, owner.id, trip.id, { shareId: String(foreign.id), permission: 'read' })
	).rejects.toMatchObject({ status: 404 });
	expect(tripsRepo.getShareById(foreign.id)).toMatchObject({ permission: 'edit', showDetails: true });

	await expect(
		post(actions.setPermission, owner.id, trip.id, { shareId: String(groupShare.id), permission: 'read' })
	).rejects.toMatchObject({ status: 303, location: `/trips/${trip.id}/share` });
	expect(tripsRepo.getShareById(groupShare.id)).toMatchObject({ permission: 'read', showDetails: true });
	const after = kitDb().selectFrom(auditLogs).where(eq(auditLogs.user_id, BigInt(owner.id))).executeSync();
	expect(after.some((l) => l.action === 'trip_share_set_permission' && JSON.parse(String(l.meta_json)).permission === 'read')).toBe(true);
});

test('share expiry converts the owner timezone and does not rotate credentials when invalid', async () => {
	const owner = makeUser('expiry-o@x.c');
	usersRepo.updateUser(owner.id, { timezone: 'Asia/Tokyo' });
	const trip = makeTrip(owner.id, 'Expiry');
	const calendarBefore = tripsRepo.getTripById(trip.id)!.calendarToken;

	const form = new FormData();
	form.set('publicExpiresAt', '2027-07-01T14:30');
	form.set('publicShowDetails', '1');
	await expect(
		actions.makePublic({
			locals: { user: { id: owner.id } },
			params: { id: String(trip.id) },
			request: new Request('https://roamarr.test', { method: 'POST', body: form })
		} as any)
	).rejects.toMatchObject({ status: 303, location: `/trips/${trip.id}/share` });
	const minted = tripsRepo.getTripById(trip.id)!;
	expect(minted.publicTokenExpiresAt).toBe('2027-07-01T05:30:00.000Z');
	expect(minted.publicShowDetails).toBe(false);

	const zoned = new FormData();
	zoned.set('publicExpiresAt', '2027-07-01T14:30:00Z');
	await expect(
		actions.makePublic({
			locals: { user: { id: owner.id } },
			params: { id: String(trip.id) },
			request: new Request('https://roamarr.test', { method: 'POST', body: zoned })
		} as any)
	).rejects.toMatchObject({ status: 303 });
	expect(tripsRepo.getTripById(trip.id)!.publicTokenExpiresAt).toBe('2027-07-01T14:30:00.000Z');

	const invalidPublic = new FormData();
	invalidPublic.set('publicExpiresAt', 'not-a-date');
	const tokenBefore = tripsRepo.getTripById(trip.id)!.publicToken;
	const publicResult = await actions.makePublic({
		locals: { user: { id: owner.id } },
		params: { id: String(trip.id) },
		request: new Request('https://roamarr.test', { method: 'POST', body: invalidPublic })
	} as any);
	expect(publicResult).toMatchObject({
		status: 400,
		data: { errors: { publicExpiresAt: expect.any(String) } }
	});
	expect(tripsRepo.getTripById(trip.id)!.publicToken).toBe(tokenBefore);
	expect(tripsRepo.getTripById(trip.id)!.publicTokenExpiresAt).toBe('2027-07-01T14:30:00.000Z');

	usersRepo.updateUser(owner.id, { timezone: 'America/New_York' });
	const calendarForm = new FormData();
	calendarForm.set('calendarExpiresAt', '2027-07-01T14:30');
	await expect(
		actions.regenerateCalendarFeed({
			locals: { user: { id: owner.id } },
			params: { id: String(trip.id) },
			cookies: { set: vi.fn() },
			request: new Request('https://roamarr.test', { method: 'POST', body: calendarForm })
		} as any)
	).rejects.toMatchObject({ status: 303, location: `/trips/${trip.id}/share` });
	const rotated = tripsRepo.getTripById(trip.id)!;
	expect(rotated.calendarToken).not.toBe(calendarBefore);
	expect(rotated.calendarTokenExpiresAt).toBe('2027-07-01T18:30:00.000Z');

	const invalidCalendar = new FormData();
	invalidCalendar.set('calendarExpiresAt', 'not-a-date');
	const calendarToken = tripsRepo.getTripById(trip.id)!.calendarToken;
	const calendarResult = await actions.regenerateCalendarFeed({
		locals: { user: { id: owner.id } },
		params: { id: String(trip.id) },
		cookies: { set: vi.fn() },
		request: new Request('https://roamarr.test', { method: 'POST', body: invalidCalendar })
	} as any);
	expect(calendarResult).toMatchObject({
		status: 400,
		data: { errors: { calendarExpiresAt: expect.any(String) } }
	});
	expect(tripsRepo.getTripById(trip.id)!.calendarToken).toBe(calendarToken);
	expect(tripsRepo.getTripById(trip.id)!.calendarTokenExpiresAt).toBe('2027-07-01T18:30:00.000Z');
});

test('shareGroup and revokePublic redirect back to the share page', async () => {
	const owner = makeUser('redir-o@x.c');
	const trip = makeTrip(owner.id, 'Redirect');
	const group = tripsRepo.createGroup({ ownerId: owner.id, name: 'redir-fam' });
	mintPublicToken(owner.id, trip.id);

	await expect(
		post(actions.shareGroup, owner.id, trip.id, { groupId: String(group.id), permission: 'read' })
	).rejects.toMatchObject({ status: 303, location: `/trips/${trip.id}/share` });
	const invalidGroup = await post(actions.shareGroup, owner.id, trip.id, { groupId: '0', permission: 'read' });
	expect(invalidGroup).toMatchObject({ status: 400, data: { error: 'Invalid group' } });

	await expect(actions.revokePublic({ locals: { user: { id: owner.id } }, params: { id: String(trip.id) } } as any)).rejects.toMatchObject({
		status: 303,
		location: `/trips/${trip.id}/share`
	});
	expect(tripsRepo.getTripById(trip.id)!.publicToken).toBeNull();

	const invalidInvitation = await post(actions.revokeInvitation, owner.id, trip.id, { invitationId: '-1' });
	expect(invalidInvitation).toMatchObject({ status: 400, data: { error: 'Invalid invitation' } });
	const invalidDetails = await post(actions.setShowDetails, owner.id, trip.id, { shareId: 'abc', showDetails: '1' });
	expect(invalidDetails).toMatchObject({ status: 400, data: { error: 'Invalid share' } });
});

test('share page renders expiry in the owner timezone and inline permission controls', () => {
	const { body } = render(SharePage, {
		props: {
			data: {
				trip: {
					id: 7,
					name: 'Lisbon',
					publicToken: 'tok',
					publicTokenExpiresAt: '2027-07-01T18:30:00.000Z',
					calendarTokenExpiresAt: '2020-01-15T15:00:00.000Z',
					publicShowDetails: true
				},
				shares: [
					{ id: 1, email: 'ada@x.c', displayName: 'Ada', permission: 'read', showDetails: false, groupName: null },
					{ id: 2, email: null, displayName: null, permission: 'edit', showDetails: true, groupName: 'Family' }
				],
				invitations: [],
				groups: [],
				publicShareUrl: 'https://roamarr.test/share/tok',
				feedUrl: 'https://roamarr.test/trips/7/calendar/feed?token=abc',
				ownerTimezone: 'America/New_York',
				publicTokenExpired: false,
				calendarTokenExpired: true
			},
			form: null
		}
	} as any);

	expect(body).toContain('badge-green');
	expect(body).toContain('Active');
	expect(body).toContain('Expires 2027-07-01 2:30 PM (EDT)');
	expect(body).toContain('badge-amber');
	expect(body).toContain('Expired 2020-01-15 10:00 AM (EST)');
	expect(body.match(/action="\?\/setPermission"/g)).toHaveLength(2);
	expect(body).toContain('aria-label="Permission"');
	expect(body).toContain('name="shareId"');
	expect(body).not.toContain('setPublicShowDetails');
	expect(body).not.toContain('publicShowDetails');
	expect(body).not.toContain('Show confirmation numbers and details');
	expect(body).not.toContain('Show details on public link');
	expect(body).toContain('Private details and confirmation numbers are never included on public links.');
});
