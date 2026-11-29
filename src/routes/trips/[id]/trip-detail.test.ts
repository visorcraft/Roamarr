import { test, expect, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ctx = vi.hoisted(() => ({ kit: null as never }));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});
import { kit } from '$lib/server/db';

import {
	makeUser,
	makeTrip,
	makeSegment,
	makeCompanion,
	makeShare,
	makeInsurancePolicy,
	makeFareProvider,
	makeExpense,
	makeCard
} from '../../../../tests/helpers';
import { mergeTrips } from '$lib/server/tripMerge';
import { attachmentPath } from '$lib/server/attachments/attachmentStorage';


import { load, actions } from './+page.server';
import { _deleteTrip } from './edit/+page.server';
import { addComment } from '$lib/server/tripComments';
import { subscribeUser, currentTripRev, type LiveEvent } from '$lib/server/eventBus';
import { listAuditLogs } from '$lib/server/audit';
import {
	trips,
	segments,
	insurancePolicies,
	reminders,
	tripComments,
	auditLogs,
	tripTemplates,
	tripHomeTasks,
	tripMedications,
	tripEntryRequirements,
	tripImportantItems,
	tripExpenseAttachments,
	tripDocuments,
	galleryImages,
	attachments,
	tripDocumentLinks,
	tripShares
} from '$lib/server/db/mongrelSchema';
import * as usersRepo from '$lib/server/repositories/usersRepo';
import * as tripsRepo from '$lib/server/repositories/tripsRepo';
import { upsertCustomReminder } from '$lib/server/reminders';
import { setDayNote } from '$lib/server/tripDayNotes';
import { createDocumentLink } from '$lib/server/tripDocumentLinks';
import { addTripDocument } from '$lib/server/tripDocuments';
import { addHomeTask } from '$lib/server/tripHomeTasks';
import { upsertAttendee } from '$lib/server/segmentAttendees';
import { tripDayNotes } from '$lib/server/db/mongrelSchema';
import { eq } from '@visorcraft/mongreldb-kit';
import * as attachmentService from '$lib/server/attachments/attachmentService';
import { addGalleryImages } from '$lib/server/gallery';
import { createPlace } from '$lib/server/places';
import { removeTripPoster } from '$lib/server/tripPoster';
import { GET as getTripPoster } from './poster/+server';
import { GET as getTripGalleryImage } from './gallery/[imageId]/+server';
import { GET as getPlaceGalleryImage } from '../../places/[id]/gallery/[imageId]/+server';

function event(user: { id: number }, tripId: number) {
	return {
		locals: { user } as App.Locals,
		params: { id: String(tripId) },
		url: new URL(`http://localhost/trips/${tripId}`)
	} as any;
}

function formEvent(user: { id: number }, tripId: number, body: FormData) {
	return {
		locals: { user } as App.Locals,
		params: { id: String(tripId) },
		request: new Request(`http://localhost/trips/${tripId}`, { method: 'POST', body })
	} as any;
}

test('load includes fare watches with segment titles', async () => {
	const u = makeUser(kit, { email: 'td-fw@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeTrip(kit, u.id, { name: 'T' });
	makeFareProvider(kit, u.id, { providerKey: 'stub', label: 'Stub', enabled: true });
	kit.insertInto(insurancePolicies).values({ user_id: BigInt(u.id), provider: 'X', trip_id: BigInt(t.id) }).executeSync();

	const result = await load(event(u, t.id)) as { watches: unknown[] };
	expect(Array.isArray(result.watches)).toBe(true);
});


test('load includes attached insurance policies and user cards for the owner', async () => {
	const u = makeUser(kit, { email: 'td@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeTrip(kit, u.id, { name: 'T' });
	makeFareProvider(kit, u.id, { providerKey: 'stub', label: 'Stub', enabled: true });
	makeInsurancePolicy(kit, u.id, {
		provider: 'Acme Insurance',
		policyNumber: 'ACME-123',
		coverageSummary: 'Trip cancellation',
		tripId: t.id
	});

	const result = await load(event(u, t.id)) as {
		policies: { provider: string; policyNumber: string }[];
		availablePolicies: { provider: string }[];
		cards: unknown[];
	};
	expect(result.policies).toHaveLength(1);
	expect(result.policies[0].provider).toBe('Acme Insurance');
	expect(result.availablePolicies).toHaveLength(0);
	expect(Array.isArray(result.cards)).toBe(true);
});

test('load projects only the viewer card fields', async () => {
	const owner = makeUser(kit, { email: 'cards-owner@x.c', passwordHash: 'x', displayName: 'O' });
	const editor = makeUser(kit, { email: 'cards-editor@x.c', passwordHash: 'x', displayName: 'E' });
	const reader = makeUser(kit, { email: 'cards-reader@x.c', passwordHash: 'x', displayName: 'R' });
	const t = makeTrip(kit, owner.id, { name: 'T' });
	makeShare(kit, { tripId: t.id, sharedWithUserId: editor.id, permission: 'edit' });
	makeShare(kit, { tripId: t.id, sharedWithUserId: reader.id, permission: 'read' });
	const ownerCard = makeCard(kit, owner.id, { nickname: 'Owner Card', network: 'visa', last4: '1111', notes: 'owner-secret' });
	const editorCard = makeCard(kit, editor.id, { nickname: 'Editor Card', network: 'mc', last4: '2222', notes: 'editor-secret' });
	makeCard(kit, reader.id, { nickname: 'Reader Card', network: 'amex', last4: '3333', notes: 'reader-secret' });

	const ownerResult = await load(event(owner, t.id)) as { cards: Record<string, unknown>[] };
	expect(ownerResult.cards).toEqual([{ id: ownerCard.id, nickname: 'Owner Card', network: 'visa', last4: '1111' }]);
	expect(ownerResult.cards[0]).not.toHaveProperty('notes');
	expect(ownerResult.cards[0]).not.toHaveProperty('userId');
	expect(JSON.stringify(ownerResult.cards)).not.toContain('owner-secret');

	const editorResult = await load(event(editor, t.id)) as { cards: Record<string, unknown>[] };
	expect(editorResult.cards).toEqual([{ id: editorCard.id, nickname: 'Editor Card', network: 'mc', last4: '2222' }]);
	expect(JSON.stringify(editorResult.cards)).not.toContain('Owner Card');
	expect(JSON.stringify(editorResult.cards)).not.toContain('owner-secret');
	expect(JSON.stringify(editorResult.cards)).not.toContain('editor-secret');
	expect(editorResult.cards[0]).not.toHaveProperty('notes');
	expect(editorResult.cards[0]).not.toHaveProperty('userId');

	const readerResult = await load(event(reader, t.id)) as { cards: unknown[] };
	expect(readerResult.cards).toEqual([]);
});

test('load separates available unattached policies from attached policies', async () => {
	const u = makeUser(kit, { email: 'td2@x.c', passwordHash: 'x', displayName: 'U' });
	const t1 = makeTrip(kit, u.id, { name: 'T1' });
	const t2 = makeTrip(kit, u.id, { name: 'T2' });
	makeInsurancePolicy(kit, u.id, { provider: 'Attached', tripId: t1.id });
	makeInsurancePolicy(kit, u.id, { provider: 'Free', tripId: t2.id });

	const result = await load(event(u, t1.id)) as {
		policies: { provider: string }[];
		availablePolicies: { provider: string }[];
	};
	expect(result.policies.map((p) => p.provider)).toEqual(['Attached']);
	expect(result.availablePolicies.map((p) => p.provider)).toEqual(['Free']);
});

test('attachPolicy action links an existing policy to the trip', async () => {
	const u = makeUser(kit, { email: 'ap@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeTrip(kit, u.id, { name: 'T' });
	const pol = makeInsurancePolicy(kit, u.id, { provider: 'P', tripId: null });

	const request = new Request('http://localhost/trips/' + t.id, {
		method: 'POST',
		body: new URLSearchParams({ policyId: String(pol.id) })
	});
	await expect(actions.attachPolicy({ ...event(u, t.id), request })).rejects.toMatchObject({
		status: 303,
		location: `/trips/${t.id}`
	});

	const row = kit.selectFrom(insurancePolicies).where(eq(insurancePolicies.id, BigInt(pol.id))).executeSync()[0];
	expect(Number(row?.trip_id)).toBe(t.id);
});

test('attachPolicy action rejects a policy owned by another user', async () => {
	const owner = makeUser(kit, { email: 'ap-owner@x.c', passwordHash: 'x', displayName: 'O' });
	const other = makeUser(kit, { email: 'ap-other@x.c', passwordHash: 'x', displayName: 'X' });
	const t = makeTrip(kit, owner.id, { name: 'T' });
	const pol = makeInsurancePolicy(kit, other.id, { provider: 'P', tripId: null });

	const request = new Request('http://localhost/trips/' + t.id, {
		method: 'POST',
		body: new URLSearchParams({ policyId: String(pol.id) })
	});
	await expect(actions.attachPolicy({ ...event(owner, t.id), request })).rejects.toMatchObject({ status: 404 });
});

test('detachPolicy action unlinks a policy from the trip', async () => {
	const u = makeUser(kit, { email: 'dp@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeTrip(kit, u.id, { name: 'T' });
	const pol = makeInsurancePolicy(kit, u.id, { provider: 'P', tripId: t.id });

	const request = new Request('http://localhost/trips/' + t.id, {
		method: 'POST',
		body: new URLSearchParams({ policyId: String(pol.id) })
	});
	await expect(actions.detachPolicy({ ...event(u, t.id), request })).rejects.toMatchObject({
		status: 303,
		location: `/trips/${t.id}`
	});

	const row = kit.selectFrom(insurancePolicies).where(eq(insurancePolicies.id, BigInt(pol.id))).executeSync()[0];
	expect(row?.trip_id).toBeNull();
});

test('attachPolicy and detachPolicy publish trip-changed for the old and new trips', async () => {
	const u = makeUser(kit, { email: 'pol-live@x.c', passwordHash: 'x', displayName: 'U' });
	const tripA = makeTrip(kit, u.id, { name: 'A' });
	const tripB = makeTrip(kit, u.id, { name: 'B' });
	const pol = makeInsurancePolicy(kit, u.id, { provider: 'P', tripId: tripA.id });
	const seen: LiveEvent[] = [];
	const unsub = subscribeUser(u.id, (e) => seen.push(e))!;
	try {
		const revA = currentTripRev(tripA.id);
		const revB = currentTripRev(tripB.id);
		const move = new Request('http://localhost/trips/' + tripB.id, {
			method: 'POST',
			body: new URLSearchParams({ policyId: String(pol.id) })
		});
		await expect(actions.attachPolicy({ ...event(u, tripB.id), request: move })).rejects.toMatchObject({
			status: 303
		});
		expect(currentTripRev(tripB.id)).toBe(revB + 1);
		expect(currentTripRev(tripA.id)).toBe(revA + 1);
		expect(seen.filter((e) => e.type === 'trip').map((e) => e.id)).toEqual([tripB.id, tripA.id]);

		seen.length = 0;
		const detach = new Request('http://localhost/trips/' + tripB.id, {
			method: 'POST',
			body: new URLSearchParams({ policyId: String(pol.id) })
		});
		await expect(actions.detachPolicy({ ...event(u, tripB.id), request: detach })).rejects.toMatchObject({
			status: 303
		});
		expect(seen.filter((e) => e.type === 'trip').map((e) => e.id)).toEqual([tripB.id]);
		expect(currentTripRev(tripA.id)).toBe(revA + 1);
	} finally {
		unsub();
	}
});

test('addComment action creates a comment on the trip', async () => {
	const u = makeUser(kit, { email: 'cc@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeTrip(kit, u.id, { name: 'T' });

	const request = new Request('http://localhost/trips/' + t.id, {
		method: 'POST',
		body: new URLSearchParams({ body: 'Nice trip' })
	});
	await expect(actions.addComment({ ...event(u, t.id), request })).rejects.toMatchObject({
		status: 303,
		location: `/trips/${t.id}?tab=notes#notes`
	});

	const rows = kit.selectFrom(tripComments).where(eq(tripComments.trip_id, BigInt(t.id))).executeSync();
	expect(rows).toHaveLength(1);
	expect(rows[0].body).toBe('Nice trip');
});

test('deleteComment action removes the users own comment', async () => {
	const u = makeUser(kit, { email: 'dc@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeTrip(kit, u.id, { name: 'T' });
	const c = addComment(u.id, t.id, 'X');

	const request = new Request('http://localhost/trips/' + t.id, {
		method: 'POST',
		body: new URLSearchParams({ commentId: String(c.id) })
	});
	await expect(actions.deleteComment({ ...event(u, t.id), request })).rejects.toMatchObject({
		status: 303,
		location: `/trips/${t.id}?tab=notes#notes`
	});

	expect(kit.selectFrom(tripComments).where(eq(tripComments.id, BigInt(c.id))).executeSync()[0]).toBeUndefined();
});

test('updateComment action saves the users edited note', async () => {
	const u = makeUser(kit, { email: 'uc@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeTrip(kit, u.id, { name: 'T' });
	const c = addComment(u.id, t.id, 'Before');
	const request = new Request('http://localhost/trips/' + t.id, {
		method: 'POST',
		body: new URLSearchParams({ commentId: String(c.id), body: 'After' })
	});
	await expect(actions.updateComment({ ...event(u, t.id), request })).rejects.toMatchObject({
		status: 303,
		location: `/trips/${t.id}?tab=notes#notes`
	});
	expect(kit.selectFrom(tripComments).where(eq(tripComments.id, BigInt(c.id))).executeSync()[0]?.body).toBe('After');
});

test('addComment and updateComment return inline failures for a blank body', async () => {
	const u = makeUser(kit, { email: 'blank-note@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeTrip(kit, u.id, { name: 'T' });
	const existing = addComment(u.id, t.id, 'Keep me');

	const blank = new FormData();
	blank.set('body', '   ');
	const created = await actions.addComment(formEvent(u, t.id, blank));
	expect(created).toMatchObject({
		status: 400,
		data: { error: 'Comment is required', errors: { body: 'Comment is required' } }
	});

	const form = new FormData();
	form.set('commentId', String(existing.id));
	form.set('body', '  ');
	const updated = await actions.updateComment(formEvent(u, t.id, form));
	expect(updated).toMatchObject({
		status: 400,
		data: { error: 'Comment is required', errors: { body: 'Comment is required' } }
	});
	expect(kit.selectFrom(tripComments).where(eq(tripComments.id, BigInt(existing.id))).executeSync()[0]?.body).toBe('Keep me');
});

test.each(['revoked collaborator', 'different trip'])('comment actions return 404 for a %s', async (scenario) => {
	const owner = makeUser(kit);
	const author = makeUser(kit);
	const trip = makeTrip(kit, owner.id);
	const share = makeShare(kit, { tripId: trip.id, sharedWithUserId: author.id, permission: 'edit' });
	const comment = addComment(author.id, trip.id, 'Before');
	const targetTripId = scenario === 'different trip' ? makeTrip(kit, author.id).id : trip.id;
	if (scenario === 'revoked collaborator') tripsRepo.deleteShare(share.id);

	for (const action of [actions.updateComment, actions.deleteComment]) {
		const form = new FormData();
		form.set('commentId', String(comment.id));
		form.set('body', 'After');
		await expect(action(formEvent(author, targetTripId, form))).rejects.toMatchObject({ status: 404 });
	}
	expect(tripsRepo.getCommentById(comment.id)?.body).toBe('Before');
});

test('deleteComment action allows and audits owner moderation', async () => {
	const owner = makeUser(kit);
	const author = makeUser(kit);
	const trip = makeTrip(kit, owner.id);
	makeShare(kit, { tripId: trip.id, sharedWithUserId: author.id, permission: 'edit' });
	const comment = addComment(author.id, trip.id, 'Comment');
	const form = new FormData();
	form.set('commentId', String(comment.id));

	await expect(actions.deleteComment(formEvent(owner, trip.id, form))).rejects.toMatchObject({
		status: 303,
		location: `/trips/${trip.id}?tab=notes#notes`
	});
	expect(tripsRepo.getCommentById(comment.id)).toBeNull();
	expect(listAuditLogs({ userId: owner.id, action: 'trip_comment_moderate_delete' }).logs).toMatchObject([
		{ entityType: 'trip_comment', entityId: comment.id, meta: { tripId: trip.id, authorUserId: author.id } }
	]);
});

test.each([
	['deleteJournalEntry', 'entryId'],
	['deleteComment', 'commentId'],
	['deleteDocumentLink', 'linkId']
])('%s has a confirmed delete form tied to the row ID', (action, field) => {
	const page = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
	const form = page.match(new RegExp(`<form method="POST" action="\\?/${action}"[^>]*>([\\s\\S]*?)</form>`))?.[1];
	expect(form).toContain(`<input type="hidden" name="${field}"`);
	expect(form).toMatch(/<ConfirmButton\b[^>]*type="submit"[^>]*>Delete<\/ConfirmButton>/);
});

test('delete action removes trip-level reminders', async () => {
	const u = makeUser(kit, { email: 'del@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeTrip(kit, u.id, { name: 'Del', startDate: '2099-01-01' });
	upsertCustomReminder(u.id, 'trip', t.id, `${t.startDate}T09:00:00Z`, 60);
	expect(kit.selectFrom(reminders).where(eq(reminders.ref_type, 'trip')).executeSync()).toHaveLength(1);

	await _deleteTrip(u.id, t.id);
	expect(kit.selectFrom(trips).where(eq(trips.id, BigInt(t.id))).executeSync()[0]).toBeUndefined();
	expect(kit.selectFrom(reminders).where(eq(reminders.ref_type, 'trip')).executeSync()).toHaveLength(0);
});

test('duplicateSegment action copies a segment and redirects', async () => {
	const u = makeUser(kit, { email: 'ds@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeTrip(kit, u.id, { name: 'T' });
	const s = makeSegment(kit, t.id, {
			type: 'event',
			title: 'City tour',
			startAt: '2026-09-01T14:00:00Z',
			startTz: 'UTC',
			endAt: '2026-09-01T16:00:00Z',
			confirmationNumber: 'XYZ'
		});

	const request = new Request('http://localhost/trips/' + t.id, {
		method: 'POST',
		body: new URLSearchParams({ segmentId: String(s.id) })
	});
	await expect(actions.duplicateSegment({ ...event(u, t.id), request })).rejects.toMatchObject({
		status: 303,
		location: `/trips/${t.id}`
	});

	const rows = kit.selectFrom(segments).where(eq(segments.trip_id, BigInt(t.id))).executeSync();
	expect(rows).toHaveLength(2);
	const copy = rows.find((r) => Number(r.id) !== s.id)!;
	expect(copy.title).toBe('City tour');
	expect(copy.start_at).toBe('2026-09-01T14:00:00Z');
	expect(copy.end_at).toBe('2026-09-01T16:00:00Z');
	expect(copy.confirmation_number).toBeNull();

	const logs = kit.selectFrom(auditLogs).where(eq(auditLogs.entity_id, copy.id)).executeSync();
	expect(logs).toHaveLength(1);
	expect(logs[0].action).toBe('duplicate');
});

test('duplicateSegment action rejects invalid segment id', async () => {
	const u = makeUser(kit, { email: 'ds-bad@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeTrip(kit, u.id, { name: 'T' });

	const request = new Request('http://localhost/trips/' + t.id, {
		method: 'POST',
		body: new URLSearchParams({ segmentId: 'abc' })
	});
	await expect(actions.duplicateSegment({ ...event(u, t.id), request })).rejects.toMatchObject({
		status: 400
	});
});

test('duplicateSegment action rejects a non-editor', async () => {
	const owner = makeUser(kit, { email: 'ds-owner@x.c', passwordHash: 'x', displayName: 'O' });
	const other = makeUser(kit, { email: 'ds-other@x.c', passwordHash: 'x', displayName: 'X' });
	const t = makeTrip(kit, owner.id, { name: 'T' });
	const s = makeSegment(kit, t.id, {
			type: 'flight',
			title: 'F',
			startAt: '2026-10-01T10:00:00Z',
			startTz: 'UTC'
		});

	const request = new Request('http://localhost/trips/' + t.id, {
		method: 'POST',
		body: new URLSearchParams({ segmentId: String(s.id) })
	});
	await expect(actions.duplicateSegment({ ...event(other, t.id), request })).rejects.toMatchObject({
		status: 404
	});
});

test('load strips companion notes from shared viewers', async () => {
	const owner = makeUser(kit, { email: 'co@x.c', passwordHash: 'x', displayName: 'O' });
	const reader = makeUser(kit, { email: 'cr@x.c', passwordHash: 'x', displayName: 'R' });
	const t = makeTrip(kit, owner.id, { name: 'T' });
	makeCompanion(kit, t.id, {
		name: 'Sam',
		category: 'adult',
		dietary: 'Vegetarian',
		allergies: 'Peanuts',
		medicalNotes: 'EpiPen',
		notes: 'Likes windows'
	});
	makeShare(kit, { tripId: t.id, sharedWithUserId: reader.id });

	const result = await load(event(reader, t.id)) as { companions: { name: string; dietary: string | null; allergies: string | null; medicalNotes: string | null; notes: string | null }[] };
	expect(result.companions).toHaveLength(1);
	expect(result.companions[0].name).toBe('Sam');
	expect(result.companions[0].dietary).toBeNull();
	expect(result.companions[0].allergies).toBeNull();
	expect(result.companions[0].medicalNotes).toBeNull();
	expect(result.companions[0].notes).toBeNull();
});

test('setSegmentStatus action updates segment status for an editor', async () => {
	const u = makeUser(kit, { email: 'ss@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeTrip(kit, u.id, { name: 'T' });
	const s = makeSegment(kit, t.id, {
			type: 'flight',
			title: 'F',
			startAt: '2026-01-01T10:00:00Z',
			startTz: 'UTC'
		});

	const request = new Request('http://localhost/trips/' + t.id, {
		method: 'POST',
		body: new URLSearchParams({ segmentId: String(s.id), status: 'checked_in' })
	});
	await expect(actions.setSegmentStatus({ ...event(u, t.id), request })).rejects.toMatchObject({
		status: 303,
		location: `/trips/${t.id}`
	});

	const row = kit.selectFrom(segments).where(eq(segments.id, BigInt(s.id))).executeSync()[0];
	expect(row?.status).toBe('checked_in');
});

test('setSegmentStatus action rejects invalid status', async () => {
	const u = makeUser(kit, { email: 'ss-bad@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeTrip(kit, u.id, { name: 'T' });
	const s = makeSegment(kit, t.id, {
			type: 'flight',
			title: 'F',
			startAt: '2026-01-01T10:00:00Z',
			startTz: 'UTC'
		});

	const request = new Request('http://localhost/trips/' + t.id, {
		method: 'POST',
		body: new URLSearchParams({ segmentId: String(s.id), status: 'invalid' })
	});
	await expect(actions.setSegmentStatus({ ...event(u, t.id), request })).rejects.toMatchObject({ status: 400 });
});

test('setSegmentStatus action rejects a non-editor', async () => {
	const owner = makeUser(kit, { email: 'ss-owner@x.c', passwordHash: 'x', displayName: 'O' });
	const other = makeUser(kit, { email: 'ss-other@x.c', passwordHash: 'x', displayName: 'X' });
	const t = makeTrip(kit, owner.id, { name: 'T' });
	const s = makeSegment(kit, t.id, {
			type: 'flight',
			title: 'F',
			startAt: '2026-01-01T10:00:00Z',
			startTz: 'UTC'
		});

	const request = new Request('http://localhost/trips/' + t.id, {
		method: 'POST',
		body: new URLSearchParams({ segmentId: String(s.id), status: 'completed' })
	});
	await expect(actions.setSegmentStatus({ ...event(other, t.id), request })).rejects.toMatchObject({ status: 404 });
});

test('moveSegmentDate action moves a segment to a new local date', async () => {
	const u = makeUser(kit, { email: 'move-action@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeTrip(kit, u.id, { name: 'T' });
	const s = makeSegment(kit, t.id, {
			type: 'food',
			title: 'Lunch',
			startAt: '2026-09-16T03:30:00.000Z',
			startTz: 'Asia/Tokyo',
			endAt: '2026-09-16T04:30:00.000Z',
			endTz: 'Asia/Tokyo'
		});

	const f = new FormData();
	f.set('segmentId', String(s.id));
	f.set('targetDate', '2026-09-15');
	await expect(actions.moveSegmentDate(formEvent(u, t.id, f))).rejects.toMatchObject({
		status: 303,
		location: `/trips/${t.id}`
	});

	const row = kit.selectFrom(segments).where(eq(segments.id, BigInt(s.id))).executeSync()[0];
	expect(row?.start_at).toBe('2026-09-15T03:30:00.000Z');
	expect(row?.end_at).toBe('2026-09-15T04:30:00.000Z');
});

test('optimizeTripDay action persists the optimized order and redirects', async () => {
	const u = makeUser(kit, { email: 'opt-action@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeTrip(kit, u.id, { name: 'T' });
	const a = makeSegment(kit, t.id, { type: 'poi', startAt: '2026-07-10T00:00:00Z', cityLat: 0, cityLng: 0 });
	const b = makeSegment(kit, t.id, { type: 'poi', startAt: '2026-07-10T00:00:00Z', cityLat: 0, cityLng: 1 });
	const c = makeSegment(kit, t.id, { type: 'poi', startAt: '2026-07-10T00:00:00Z', cityLat: 0, cityLng: 2 });

	const f = new FormData();
	f.set('date', '2026-07-10');
	const cookies = { set: vi.fn() };
	await expect(
		actions.optimizeTripDay({ ...formEvent(u, t.id, f), cookies })
	).rejects.toMatchObject({ status: 303, location: `/trips/${t.id}` });
	expect(cookies.set).toHaveBeenCalledWith('flash', expect.stringContaining('Optimized 3 stops'), expect.anything());

	for (const [index, s] of [a, b, c].entries()) {
		const row = kit.selectFrom(segments).where(eq(segments.id, BigInt(s.id))).executeSync()[0];
		expect(row?.day_sort_order).toBe(BigInt(index + 1));
	}
});

test('optimizeTripDay action rejects read-share viewers and invalid dates', async () => {
	const u = makeUser(kit, { email: 'opt-owner@x.c', passwordHash: 'x', displayName: 'U' });
	const viewer = makeUser(kit, { email: 'opt-viewer@x.c', passwordHash: 'x', displayName: 'V' });
	const t = makeTrip(kit, u.id, { name: 'T' });
	makeShare(kit, { tripId: t.id, sharedWithUserId: viewer.id, permission: 'read' });

	const f = new FormData();
	f.set('date', '2026-07-10');
	await expect(
		actions.optimizeTripDay({ ...formEvent(viewer, t.id, f), cookies: { set: vi.fn() } })
	).rejects.toMatchObject({ status: 404 });

	const bad = new FormData();
	bad.set('date', 'not-a-date');
	await expect(
		actions.optimizeTripDay({ ...formEvent(u, t.id, bad), cookies: { set: vi.fn() } })
	).rejects.toMatchObject({ status: 400 });
});

test('saveTripTemplate action saves a template and redirects', async () => {
	const u = usersRepo.createUser({
		email: 'stpl@x.c',
		password_hash: 'x',
		display_name: 'U',
		calendar_token: null,
		calendar_token_expires_at: null
	});
	const t = tripsRepo.createTrip(Number(u.id), { name: 'T' });

	const templateForm = new FormData();
	templateForm.set('name', 'Template');
	await expect(
		actions.saveTripTemplate(formEvent({ id: Number(u.id) }, t.id, templateForm))
	).rejects.toMatchObject({
		status: 303,
		location: `/trips/${t.id}`
	});

	expect(kit.selectFrom(tripTemplates).where(eq(tripTemplates.user_id, u.id)).executeSync()).toHaveLength(1);
});

test('addHomeTask action creates a task and redirects', async () => {
	const u = makeUser(kit, { email: 'ht-act@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeTrip(kit, u.id, { name: 'T' });

	const f = new FormData();
	f.set('text', 'Stop mail');
	f.set('dueDate', '2026-07-01');
	await expect(actions.addHomeTask(formEvent(u, t.id, f))).rejects.toMatchObject({
		status: 303,
		location: `/trips/${t.id}?tab=prep#prep`
	});

	expect(kit.selectFrom(tripHomeTasks).where(eq(tripHomeTasks.trip_id, BigInt(t.id))).executeSync()).toHaveLength(1);
});

test('addMedication action creates a schedule and redirects', async () => {
	const u = makeUser(kit, { email: 'med-act@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeTrip(kit, u.id, { name: 'T' });

	const f = new FormData();
	f.set('name', 'Claritin');
	f.set('dosage', '5mg');
	await expect(actions.addMedication(formEvent(u, t.id, f))).rejects.toMatchObject({
		status: 303,
		location: `/trips/${t.id}?tab=prep#prep`
	});

	expect(kit.selectFrom(tripMedications).where(eq(tripMedications.trip_id, BigInt(t.id))).executeSync()).toHaveLength(1);
});

test('addEntryRequirement action creates a requirement and redirects', async () => {
	const u = makeUser(kit, { email: 'er-act@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeTrip(kit, u.id, { name: 'T' });

	const f = new FormData();
	f.set('country', 'Japan');
	f.set('requirementType', 'visa');
	f.set('status', 'in_progress');
	await expect(actions.addEntryRequirement(formEvent(u, t.id, f))).rejects.toMatchObject({
		status: 303,
		location: `/trips/${t.id}?tab=prep#prep`
	});

	const rows = kit.selectFrom(tripEntryRequirements).where(eq(tripEntryRequirements.trip_id, BigInt(t.id))).executeSync();
	expect(rows).toHaveLength(1);
	expect(rows[0].status).toBe('in_progress');
});

test('addImportantItem action creates an item and redirects', async () => {
	const u = makeUser(kit, { email: 'ii-act@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeTrip(kit, u.id, { name: 'T' });

	const f = new FormData();
	f.set('name', 'Passport');
	f.set('serialNumber', 'ABC123');
	await expect(actions.addImportantItem(formEvent(u, t.id, f))).rejects.toMatchObject({
		status: 303,
		location: `/trips/${t.id}?tab=prep#prep`
	});

	const rows = kit.selectFrom(tripImportantItems).where(eq(tripImportantItems.trip_id, BigInt(t.id))).executeSync();
	expect(rows).toHaveLength(1);
	expect(rows[0].serial_number).toBe('ABC123');
});

test('prep actions return inline validation failures', async () => {
	const u = makeUser(kit, { email: 'prep-400@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeTrip(kit, u.id, { name: 'T' });

	const home = new FormData();
	home.set('text', ' ');
	expect(await actions.addHomeTask(formEvent(u, t.id, home))).toMatchObject({
		status: 400,
		data: { errors: { text: expect.any(String) } }
	});

	const medication = new FormData();
	medication.set('name', 'Claritin');
	medication.set('startsAt', 'not-a-time');
	expect(await actions.addMedication(formEvent(u, t.id, medication))).toMatchObject({
		status: 400,
		data: { errors: { startsAt: expect.any(String) } }
	});

	const requirement = new FormData();
	requirement.set('country', 'Japan');
	requirement.set('requirementType', 'nope');
	expect(await actions.addEntryRequirement(formEvent(u, t.id, requirement))).toMatchObject({
		status: 400,
		data: { errors: { requirementType: expect.any(String) } }
	});

	const item = new FormData();
	item.set('name', ' ');
	expect(await actions.addImportantItem(formEvent(u, t.id, item))).toMatchObject({
		status: 400,
		data: { errors: { name: expect.any(String) } }
	});
});

test('removeAttendee action removes a segment traveler and redirects', async () => {
	const u = makeUser(kit, { email: 'rm-att@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeTrip(kit, u.id, { name: 'T' });
	const s = makeSegment(kit, t.id, { type: 'flight', title: 'F', startAt: '2026-08-01T10:00:00Z', startTz: 'UTC' });
	const c = makeCompanion(kit, t.id, { name: 'Pat' });
	upsertAttendee(u.id, t.id, s.id, c.id, 'going');

	const bad = new FormData();
	bad.set('segmentId', '0');
	bad.set('companionId', String(c.id));
	expect(await actions.removeAttendee(formEvent(u, t.id, bad))).toMatchObject({
		status: 400,
		data: { error: expect.stringContaining('segmentId') }
	});

	const f = new FormData();
	f.set('segmentId', String(s.id));
	f.set('companionId', String(c.id));
	await expect(actions.removeAttendee(formEvent(u, t.id, f))).rejects.toMatchObject({
		status: 303,
		location: `/trips/${t.id}`
	});
});

test('shared editor sees trip notes and a read-only viewer does not get prep modules', async () => {
	const owner = makeUser(kit, { email: 'notes-owner@x.c', passwordHash: 'x', displayName: 'O' });
	const editor = makeUser(kit, { email: 'notes-editor@x.c', passwordHash: 'x', displayName: 'E' });
	const reader = makeUser(kit, { email: 'notes-reader@x.c', passwordHash: 'x', displayName: 'R' });
	const t = makeTrip(kit, owner.id, { name: 'Shared', notes: 'Bring adapters' });
	makeShare(kit, { tripId: t.id, sharedWithUserId: editor.id, permission: 'edit', showDetails: true });
	makeShare(kit, { tripId: t.id, sharedWithUserId: reader.id, permission: 'read' });
	addHomeTask(owner.id, t.id, { text: 'Hold mail' });

	const editorResult = (await load(event(editor, t.id))) as {
		trip: { notes?: string | null };
		homeTasks: { text: string }[];
	};
	expect(editorResult.trip.notes).toBe('Bring adapters');
	expect(editorResult.homeTasks.map((task) => task.text)).toEqual(['Hold mail']);

	const readerResult = (await load(event(reader, t.id))) as {
		trip: object;
		homeTasks: unknown[];
		medications: unknown[];
		entryRequirements: unknown[];
		importantItems: unknown[];
		checklist: { items: unknown[] };
	};
	expect(readerResult.trip).not.toHaveProperty('notes');
	expect(readerResult.homeTasks).toEqual([]);
	expect(readerResult.medications).toEqual([]);
	expect(readerResult.entryRequirements).toEqual([]);
	expect(readerResult.importantItems).toEqual([]);
	expect(readerResult.checklist.items).toEqual([]);
});

test('addAttachment action uploads a receipt and redirects', async () => {
	const u = makeUser(kit, { email: 'att-act@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeTrip(kit, u.id, { name: 'T' });
	const e = makeExpense(kit, { tripId: t.id, description: 'Dinner', amount: 5000, currency: 'USD' });

	const f = new FormData();
	f.set('expenseId', String(e.id));
	const pngMagic = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	f.set('file', new File([Buffer.concat([pngMagic, Buffer.from('hello')])], 'receipt.png', { type: 'image/png' }));
	await expect(actions.addAttachment(formEvent(u, t.id, f))).rejects.toMatchObject({
		status: 303,
		location: `/trips/${t.id}?tab=money#money`
	});

	expect(kit.selectFrom(tripExpenseAttachments).where(eq(tripExpenseAttachments.expense_id, BigInt(e.id))).executeSync()).toHaveLength(1);
});

test('deleteAttachment action removes a receipt and redirects to the money tab', async () => {
	const u = makeUser(kit, { email: 'att-del@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeTrip(kit, u.id, { name: 'T' });
	const e = makeExpense(kit, { tripId: t.id, description: 'Dinner', amount: 5000, currency: 'USD' });
	const upload = new FormData();
	upload.set('expenseId', String(e.id));
	const pngMagic = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	upload.set('file', new File([Buffer.concat([pngMagic, Buffer.from('hello')])], 'receipt.png', { type: 'image/png' }));
	await expect(actions.addAttachment(formEvent(u, t.id, upload))).rejects.toMatchObject({ status: 303 });

	const link = kit.selectFrom(tripExpenseAttachments).where(eq(tripExpenseAttachments.expense_id, BigInt(e.id))).executeSync()[0];
	const remove = new FormData();
	remove.set('attachmentId', String(link.id));
	await expect(actions.deleteAttachment(formEvent(u, t.id, remove))).rejects.toMatchObject({
		status: 303,
		location: `/trips/${t.id}?tab=money#money`
	});
	expect(kit.selectFrom(tripExpenseAttachments).where(eq(tripExpenseAttachments.expense_id, BigInt(e.id))).executeSync()).toHaveLength(0);
});

test('updateDocumentLink and updateTripDocument actions save and redirect', async () => {
	const u = makeUser(kit, { email: 'doc-upd@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeTrip(kit, u.id, { name: 'T' });
	const seg = makeSegment(kit, t.id, { title: 'Museum' });
	const link = createDocumentLink(u.id, t.id, { label: 'Old', url: 'https://old.example', notes: 'n' });
	const linkForm = new FormData();
	linkForm.set('linkId', String(link.id));
	linkForm.set('label', 'Booking');
	linkForm.set('url', 'https://booking.example/1');
	linkForm.set('notes', 'Updated');
	await expect(actions.updateDocumentLink(formEvent(u, t.id, linkForm))).rejects.toMatchObject({
		status: 303,
		location: `/trips/${t.id}?tab=documents#documents`
	});
	const storedLink = kit.selectFrom(tripDocumentLinks).where(eq(tripDocumentLinks.id, BigInt(link.id))).executeSync()[0];
	expect(storedLink.label).toBe('Booking');
	expect(storedLink.url).toBe('https://booking.example/1');

	const pngMagic = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	const { link: doc } = await addTripDocument(u.id, t.id, {
		file: new File([Buffer.concat([pngMagic, Buffer.from('pass')])], 'pass.png', { type: 'image/png' }),
		label: 'Draft'
	});
	const docForm = new FormData();
	docForm.set('documentId', String(doc.id));
	docForm.set('label', 'Boarding pass');
	docForm.set('notes', 'Gate A');
	docForm.set('segmentId', String(seg.id));
	await expect(actions.updateTripDocument(formEvent(u, t.id, docForm))).rejects.toMatchObject({
		status: 303,
		location: `/trips/${t.id}?tab=documents#documents`
	});
	const storedDoc = kit.selectFrom(tripDocuments).where(eq(tripDocuments.id, BigInt(doc.id))).executeSync()[0];
	expect(storedDoc.label).toBe('Boarding pass');
	expect(storedDoc.notes).toBe('Gate A');
	expect(Number(storedDoc.segment_id)).toBe(seg.id);
});

test('uploadTripPoster action stores the selected image and redirects', async () => {
	const u = makeUser(kit, { email: 'poster-act@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeTrip(kit, u.id, { name: 'T' });
	const pngMagic = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	const f = new FormData();
	f.set('file', new File([Buffer.concat([pngMagic, Buffer.from('hello')])], 'poster.png', { type: 'image/png' }));

	await expect(actions.uploadTripPoster(formEvent(u, t.id, f))).rejects.toMatchObject({
		status: 303,
		location: `/trips/${t.id}`
	});

	const row = kit.selectFrom(trips).where(eq(trips.id, BigInt(t.id))).executeSync()[0];
	expect(row.poster_attachment_id).not.toBeNull();
});

test('load includes day notes for the owner and for shared read viewers', async () => {
	const owner = makeUser(kit, { email: 'dn-owner@x.c', passwordHash: 'x', displayName: 'O' });
	const reader = makeUser(kit, { email: 'dn-reader@x.c', passwordHash: 'x', displayName: 'R' });
	const t = makeTrip(kit, owner.id, { name: 'T' });
	setDayNote(owner.id, t.id, '2026-06-10', { icon: 'star', body: 'Museum day' });
	makeShare(kit, { tripId: t.id, sharedWithUserId: reader.id });

	const ownerResult = await load(event(owner, t.id)) as { dayNotes: { date: string; body: string }[] };
	expect(ownerResult.dayNotes).toHaveLength(1);
	expect(ownerResult.dayNotes[0].body).toBe('Museum day');

	const readerResult = await load(event(reader, t.id)) as { dayNotes: { date: string; body: string }[] };
	expect(readerResult.dayNotes).toHaveLength(1);
});

test('setDayNote action upserts a note and redirects', async () => {
	const u = makeUser(kit, { email: 'dn-act@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeTrip(kit, u.id, { name: 'T' });

	const f = new FormData();
	f.set('date', '2026-06-10');
	f.set('icon', 'info');
	f.set('body', 'Note from action');
	await expect(actions.setDayNote(formEvent(u, t.id, f))).rejects.toMatchObject({
		status: 303,
		location: `/trips/${t.id}`
	});

	const rows = kit.selectFrom(tripDayNotes).where(eq(tripDayNotes.trip_id, BigInt(t.id))).executeSync();
	expect(rows).toHaveLength(1);
	expect(rows[0].body).toBe('Note from action');
});

test('setDayNote action rejects a non-editor', async () => {
	const owner = makeUser(kit, { email: 'dn-ne-owner@x.c', passwordHash: 'x', displayName: 'O' });
	const other = makeUser(kit, { email: 'dn-ne-other@x.c', passwordHash: 'x', displayName: 'X' });
	const t = makeTrip(kit, owner.id, { name: 'T' });

	const f = new FormData();
	f.set('date', '2026-06-10');
	f.set('body', 'Hacked');
	await expect(actions.setDayNote(formEvent(other, t.id, f))).rejects.toMatchObject({ status: 404 });
	expect(kit.selectFrom(tripDayNotes).where(eq(tripDayNotes.trip_id, BigInt(t.id))).executeSync()).toHaveLength(0);
});

test('deleteDayNote action removes the note and redirects', async () => {
	const u = makeUser(kit, { email: 'dn-del@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeTrip(kit, u.id, { name: 'T' });
	setDayNote(u.id, t.id, '2026-06-10', { body: 'Gone' });

	const f = new FormData();
	f.set('date', '2026-06-10');
	await expect(actions.deleteDayNote(formEvent(u, t.id, f))).rejects.toMatchObject({
		status: 303,
		location: `/trips/${t.id}`
	});
	expect(kit.selectFrom(tripDayNotes).where(eq(tripDayNotes.trip_id, BigInt(t.id))).executeSync()).toHaveLength(0);
});

// ---------------------------------------------------------------------------
// Gallery (Phase 5)
// ---------------------------------------------------------------------------

const GALLERY_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

function galleryPng(name = 'photo.png') {
	return new File([GALLERY_PNG], name, { type: 'image/png' });
}

async function withAttachmentsPath<T>(fn: () => Promise<T>): Promise<T> {
	const { mkdtempSync, rmSync } = await import('node:fs');
	const { tmpdir } = await import('node:os');
	const path = await import('node:path');
	const original = process.env.ATTACHMENTS_PATH;
	const dir = mkdtempSync(path.join(tmpdir(), 'roamarr-trip-gallery-'));
	process.env.ATTACHMENTS_PATH = dir;
	try {
		return await fn();
	} finally {
		if (original === undefined) delete process.env.ATTACHMENTS_PATH;
		else process.env.ATTACHMENTS_PATH = original;
		rmSync(dir, { recursive: true, force: true });
	}
}

test('load includes gallery images for editors and hides them from view shares', async () => {
	await withAttachmentsPath(async () => {
		const u = makeUser(kit, { email: 'gal@x.c', passwordHash: 'x', displayName: 'U' });
		const viewer = makeUser(kit, { email: 'gal-v@x.c', passwordHash: 'x', displayName: 'V' });
		const t = makeTrip(kit, u.id, { name: 'T' });
		makeShare(kit, { tripId: t.id, sharedWithUserId: viewer.id, permission: 'read' });

		const f = new FormData();
		f.append('images', galleryPng('one.png'));
		f.append('images', galleryPng('two.png'));
		await expect(actions.uploadGalleryImages(formEvent(u, t.id, f))).rejects.toMatchObject({
			status: 303,
			location: `/trips/${t.id}`
		});

		const owned = (await load(event(u, t.id))) as {
			gallery: { id: number; attachmentId: number; filename: string; sortOrder: number }[];
		};
		expect(owned.gallery).toHaveLength(2);
		expect(owned.gallery[0].filename).toBe('one.png');
		expect(owned.gallery.map((g) => g.sortOrder)).toEqual([0, 1]);

		const shared = (await load(event(viewer, t.id))) as { gallery: unknown[] };
		expect(shared.gallery).toEqual([]);
	});
});

function tripGalleryRows(tripId: number) {
	return kit
		.selectFrom(galleryImages)
		.where(eq(galleryImages.owner_id, BigInt(tripId)))
		.executeSync();
}

test('uploadGalleryImages rejects non-images and read-only shares', async () => {
	await withAttachmentsPath(async () => {
		const u = makeUser(kit, { email: 'gal2@x.c', passwordHash: 'x', displayName: 'U' });
		const viewer = makeUser(kit, { email: 'gal2-v@x.c', passwordHash: 'x', displayName: 'V' });
		const t = makeTrip(kit, u.id, { name: 'T' });
		makeShare(kit, { tripId: t.id, sharedWithUserId: viewer.id, permission: 'read' });

		const pdfForm = new FormData();
		pdfForm.append(
			'images',
			new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], 'doc.pdf', { type: 'application/pdf' })
		);
		await expect(actions.uploadGalleryImages(formEvent(u, t.id, pdfForm))).rejects.toMatchObject({
			status: 400
		});

		const shareForm = new FormData();
		shareForm.append('images', galleryPng());
		await expect(
			actions.uploadGalleryImages(formEvent(viewer, t.id, shareForm))
		).rejects.toMatchObject({ status: 404 });
		expect(tripGalleryRows(t.id)).toHaveLength(0);
	});
});

test('removeGalleryImage deletes the attachment; cross-trip image ids are 404', async () => {
	await withAttachmentsPath(async () => {
		const u = makeUser(kit, { email: 'gal3@x.c', passwordHash: 'x', displayName: 'U' });
		const t = makeTrip(kit, u.id, { name: 'T' });
		const other = makeTrip(kit, u.id, { name: 'T2' });

		const upload = new FormData();
		upload.append('images', galleryPng());
		await expect(actions.uploadGalleryImages(formEvent(u, t.id, upload))).rejects.toMatchObject({
			status: 303
		});
		const image = tripGalleryRows(t.id)[0]!;
		const attachmentRow = () =>
			kit
				.selectFrom(attachments)
				.where(eq(attachments.id, image.attachment_id))
				.executeSync()[0];
		expect(attachmentRow()).toBeTruthy();

		const wrongTrip = new FormData();
		wrongTrip.set('imageId', String(Number(image.id)));
		await expect(
			actions.removeGalleryImage(formEvent(u, other.id, wrongTrip))
		).rejects.toMatchObject({ status: 404 });

		const f = new FormData();
		f.set('imageId', String(Number(image.id)));
		await expect(actions.removeGalleryImage(formEvent(u, t.id, f))).rejects.toMatchObject({
			status: 303
		});
		expect(tripGalleryRows(t.id)).toHaveLength(0);
		expect(attachmentRow()).toBeUndefined();
	});
});

test('moveGalleryImage and setGalleryCaption update ordering and captions', async () => {
	await withAttachmentsPath(async () => {
		const u = makeUser(kit, { email: 'gal4@x.c', passwordHash: 'x', displayName: 'U' });
		const t = makeTrip(kit, u.id, { name: 'T' });

		const upload = new FormData();
		upload.append('images', galleryPng('a.png'));
		upload.append('images', galleryPng('b.png'));
		await expect(actions.uploadGalleryImages(formEvent(u, t.id, upload))).rejects.toMatchObject({
			status: 303
		});
		const rows = tripGalleryRows(t.id);
		const first = rows.find((r) => r.sort_order === 0n)!;

		const move = new FormData();
		move.set('imageId', String(Number(first.id)));
		move.set('direction', 'later');
		await expect(actions.moveGalleryImage(formEvent(u, t.id, move))).rejects.toMatchObject({
			status: 303
		});
		const after = tripGalleryRows(t.id);
		expect(after.find((r) => r.id === first.id)!.sort_order).toBe(1n);

		const caption = new FormData();
		caption.set('imageId', String(Number(first.id)));
		caption.set('caption', 'Beach day');
		await expect(actions.setGalleryCaption(formEvent(u, t.id, caption))).rejects.toMatchObject({
			status: 303
		});
		expect(tripGalleryRows(t.id).find((r) => r.id === first.id)!.caption).toBe(
			'Beach day'
		);
	});
});

test('_deleteTrip removes gallery rows and attachments', async () => {
	await withAttachmentsPath(async () => {
		const u = makeUser(kit, { email: 'gal5@x.c', passwordHash: 'x', displayName: 'U' });
		const t = makeTrip(kit, u.id, { name: 'T' });
		const upload = new FormData();
		upload.append('images', galleryPng());
		await expect(actions.uploadGalleryImages(formEvent(u, t.id, upload))).rejects.toMatchObject({
			status: 303
		});
		const seeded = tripGalleryRows(t.id);
		expect(seeded).toHaveLength(1);

		await _deleteTrip(u.id, t.id);
		expect(tripGalleryRows(t.id)).toHaveLength(0);
		expect(
			kit
				.selectFrom(attachments)
				.where(eq(attachments.id, seeded[0]!.attachment_id))
				.executeSync()
		).toHaveLength(0);
	});
});

function seedCipherAttachment(ownerId: number, baseDir: string) {
	const storageKey = randomUUID();
	const filePath = attachmentPath(storageKey, baseDir);
	mkdirSync(path.dirname(filePath), { recursive: true });
	writeFileSync(filePath, 'cipher');
	const row = kit
		.insertInto(attachments)
		.values({
			owner_id: BigInt(ownerId),
			storage_key: storageKey,
			filename: 'file.bin',
			content_type: 'application/octet-stream',
			size_bytes: 6n,
			context: '{}'
		} as never)
		.executeSync();
	return { id: Number(row.id), filePath };
}

async function withAttachmentsDir(fn: (dir: string) => Promise<void>) {
	const previous = process.env.ATTACHMENTS_PATH;
	const dir = mkdtempSync(path.join(tmpdir(), 'roamarr-detail-delete-'));
	process.env.ATTACHMENTS_PATH = dir;
	try {
		await fn(dir);
	} finally {
		if (previous === undefined) delete process.env.ATTACHMENTS_PATH;
		else process.env.ATTACHMENTS_PATH = previous;
		rmSync(dir, { recursive: true, force: true });
	}
}

test('_deleteTrip removes document, receipt, poster, and gallery ciphertext', async () => {
	await withAttachmentsDir(async (dir) => {
		const u = makeUser(kit, { email: 'del-files-detail@x.c', passwordHash: 'x', displayName: 'U' });
		const t = makeTrip(kit, u.id, { name: 'Files' });
		const document = seedCipherAttachment(u.id, dir);
		const receipt = seedCipherAttachment(u.id, dir);
		const poster = seedCipherAttachment(u.id, dir);
		const gallery = seedCipherAttachment(u.id, dir);
		kit.insertInto(tripDocuments)
			.values({
				trip_id: BigInt(t.id),
				segment_id: null,
				attachment_id: BigInt(document.id),
				label: 'Pass',
				notes: null
			} as never)
			.executeSync();
		const expense = makeExpense(kit, { tripId: t.id, description: 'Taxi', amount: 900 });
		kit.insertInto(tripExpenseAttachments)
			.values({ expense_id: BigInt(expense.id), attachment_id: BigInt(receipt.id) } as never)
			.executeSync();
		kit.insertInto(galleryImages)
			.values({
				owner_type: 'trip',
				owner_id: BigInt(t.id),
				attachment_id: BigInt(gallery.id),
				caption: null,
				sort_order: 0n
			} as never)
			.executeSync();
		kit.updateTable(trips)
			.set({ poster_attachment_id: BigInt(poster.id) })
			.where(eq(trips.id, BigInt(t.id)))
			.executeSync();

		await _deleteTrip(u.id, t.id);

		for (const attachmentId of [document.id, receipt.id, poster.id, gallery.id]) {
			expect(kit.selectFrom(attachments).where(eq(attachments.id, BigInt(attachmentId))).executeSync()).toHaveLength(0);
		}
		expect(existsSync(document.filePath)).toBe(false);
		expect(existsSync(receipt.filePath)).toBe(false);
		expect(existsSync(poster.filePath)).toBe(false);
		expect(existsSync(gallery.filePath)).toBe(false);
		expect(tripGalleryRows(t.id)).toHaveLength(0);
	});
});

test('mergeTrips keeps an inherited poster and removes an untransferred donor poster', async () => {
	await withAttachmentsDir(async (dir) => {
		const u = makeUser(kit, { email: 'merge-poster-detail@x.c', passwordHash: 'x', displayName: 'U' });
		const recipient = makeTrip(kit, u.id, { name: 'Recipient' });
		const donor = makeTrip(kit, u.id, { name: 'Donor' });
		const inherited = seedCipherAttachment(u.id, dir);
		kit.updateTable(trips)
			.set({ poster_attachment_id: BigInt(inherited.id) })
			.where(eq(trips.id, BigInt(donor.id)))
			.executeSync();

		mergeTrips(u.id, donor.id, recipient.id);

		const kept = kit.selectFrom(trips).where(eq(trips.id, BigInt(recipient.id))).executeSync()[0]!;
		expect(Number(kept.poster_attachment_id)).toBe(inherited.id);
		expect(existsSync(inherited.filePath)).toBe(true);

		const otherDonor = makeTrip(kit, u.id, { name: 'Other donor' });
		const dropped = seedCipherAttachment(u.id, dir);
		kit.updateTable(trips)
			.set({ poster_attachment_id: BigInt(dropped.id) })
			.where(eq(trips.id, BigInt(otherDonor.id)))
			.executeSync();

		mergeTrips(u.id, otherDonor.id, recipient.id);

		const stillKept = kit.selectFrom(trips).where(eq(trips.id, BigInt(recipient.id))).executeSync()[0]!;
		expect(Number(stillKept.poster_attachment_id)).toBe(inherited.id);
		expect(kit.selectFrom(attachments).where(eq(attachments.id, BigInt(dropped.id))).executeSync()).toHaveLength(0);
		expect(existsSync(inherited.filePath)).toBe(true);
		await vi.waitFor(() => {
			expect(existsSync(dropped.filePath)).toBe(false);
		});
	});
});

const IMAGE_CACHE = 'private, max-age=0, must-revalidate';

function posterFile() {
	return galleryPng('poster.png');
}

async function uploadedPoster(ownerId: number, tripId: number, dir: string) {
	const form = new FormData();
	form.set('file', posterFile());
	await expect(actions.uploadTripPoster(formEvent({ id: ownerId }, tripId, form))).rejects.toMatchObject({
		status: 303,
		location: `/trips/${tripId}`
	});
	const tripRow = kit.selectFrom(trips).where(eq(trips.id, BigInt(tripId))).executeSync()[0]!;
	const attachmentId = Number(tripRow.poster_attachment_id);
	const stored = kit.selectFrom(attachments).where(eq(attachments.id, BigInt(attachmentId))).executeSync()[0]!;
	const filePath = attachmentPath(stored.storage_key, dir);
	expect(existsSync(filePath)).toBe(true);
	return { attachmentId, filePath };
}

function imageRequest(
	user: { id: number },
	params: Record<string, string>,
	pathname: string,
	ifNoneMatch?: string
) {
	const headers = new Headers();
	if (ifNoneMatch) headers.set('if-none-match', ifNoneMatch);
	return {
		locals: { user },
		params,
		request: new Request(`http://localhost${pathname}`, { headers })
	} as any;
}

test('owner and editor can remove an uploaded trip poster', async () => {
	await withAttachmentsDir(async (dir) => {
		const owner = makeUser(kit);
		const editor = makeUser(kit);
		const trip = makeTrip(kit, owner.id, { name: 'Poster' });
		makeShare(kit, { tripId: trip.id, sharedWithUserId: editor.id, permission: 'edit' });

		const ownerPoster = await uploadedPoster(owner.id, trip.id, dir);
		await expect(actions.removeTripPoster(formEvent(owner, trip.id, new FormData()))).rejects.toMatchObject({
			status: 303,
			location: `/trips/${trip.id}`
		});
		expect(kit.selectFrom(trips).where(eq(trips.id, BigInt(trip.id))).executeSync()[0]!.poster_attachment_id).toBeNull();
		expect(kit.selectFrom(attachments).where(eq(attachments.id, BigInt(ownerPoster.attachmentId))).executeSync()).toHaveLength(0);
		expect(existsSync(ownerPoster.filePath)).toBe(false);
		expect(listAuditLogs({ userId: owner.id, action: 'update', entityType: 'trip' }).logs).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					entityId: trip.id,
					meta: {
						field: 'posterAttachmentId',
						attachmentId: null,
						removedAttachmentId: ownerPoster.attachmentId
					}
				})
			])
		);

		const editorPoster = await uploadedPoster(owner.id, trip.id, dir);
		await expect(removeTripPoster(editor.id, trip.id)).resolves.toEqual({
			removed: true,
			removedAttachmentId: editorPoster.attachmentId
		});
		expect(kit.selectFrom(trips).where(eq(trips.id, BigInt(trip.id))).executeSync()[0]!.poster_attachment_id).toBeNull();
		expect(kit.selectFrom(attachments).where(eq(attachments.id, BigInt(editorPoster.attachmentId))).executeSync()).toHaveLength(0);
		expect(existsSync(editorPoster.filePath)).toBe(false);
		expect(listAuditLogs({ userId: editor.id, action: 'update', entityType: 'trip' }).logs).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					entityId: trip.id,
					meta: {
						field: 'posterAttachmentId',
						attachmentId: null,
						removedAttachmentId: editorPoster.attachmentId
					}
				})
			])
		);
	});
});

test('removing a trip poster when none is set is a no-op', async () => {
	const owner = makeUser(kit);
	const trip = makeTrip(kit, owner.id, { name: 'Bare' });
	await expect(removeTripPoster(owner.id, trip.id)).resolves.toEqual({ removed: false });
	await expect(actions.removeTripPoster(formEvent(owner, trip.id, new FormData()))).rejects.toMatchObject({
		status: 303,
		location: `/trips/${trip.id}`
	});
	expect(kit.selectFrom(trips).where(eq(trips.id, BigInt(trip.id))).executeSync()[0]!.poster_attachment_id).toBeNull();
	expect(listAuditLogs({ userId: owner.id, action: 'update', entityType: 'trip' }).logs).toHaveLength(0);
});

test('a viewer or non-member cannot remove a trip poster', async () => {
	await withAttachmentsDir(async (dir) => {
		const owner = makeUser(kit);
		const viewer = makeUser(kit);
		const stranger = makeUser(kit);
		const trip = makeTrip(kit, owner.id, { name: 'Kept' });
		makeShare(kit, { tripId: trip.id, sharedWithUserId: viewer.id, permission: 'read' });
		const poster = await uploadedPoster(owner.id, trip.id, dir);

		await expect(actions.removeTripPoster(formEvent(viewer, trip.id, new FormData()))).rejects.toMatchObject({
			status: 404
		});
		await expect(removeTripPoster(stranger.id, trip.id)).rejects.toMatchObject({ status: 404 });

		const row = kit.selectFrom(trips).where(eq(trips.id, BigInt(trip.id))).executeSync()[0]!;
		expect(Number(row.poster_attachment_id)).toBe(poster.attachmentId);
		expect(kit.selectFrom(attachments).where(eq(attachments.id, BigInt(poster.attachmentId))).executeSync()).toHaveLength(1);
		expect(existsSync(poster.filePath)).toBe(true);
	});
});

test('image GETs revalidate with an attachment ETag and never 304 without access', async () => {
	await withAttachmentsDir(async () => {
		const owner = makeUser(kit);
		const viewer = makeUser(kit);
		const stranger = makeUser(kit);
		const trip = makeTrip(kit, owner.id, { name: 'Images' });
		const otherTrip = makeTrip(kit, owner.id, { name: 'Other' });
		const share = makeShare(kit, { tripId: trip.id, sharedWithUserId: viewer.id, permission: 'read' });
		const poster = await uploadedPoster(owner.id, trip.id, process.env.ATTACHMENTS_PATH!);
		const [tripImage] = await addGalleryImages(owner.id, 'trip', trip.id, [galleryPng('trip.png')]);
		const place = createPlace(owner.id, { name: 'Cafe' });
		const [placeImage] = await addGalleryImages(owner.id, 'place', place.id, [galleryPng('place.png')]);
		const posterEtag = `"att-${poster.attachmentId}"`;
		const tripEtag = `"att-${tripImage.attachmentId}"`;
		const placeEtag = `"att-${placeImage.attachmentId}"`;

		const posterOk = await getTripPoster(imageRequest(owner, { id: String(trip.id) }, `/trips/${trip.id}/poster`));
		expect(posterOk.status).toBe(200);
		expect(posterOk.headers.get('etag')).toBe(posterEtag);
		expect(posterOk.headers.get('cache-control')).toBe(IMAGE_CACHE);
		await posterOk.arrayBuffer();

		const tripOk = await getTripGalleryImage(
			imageRequest(owner, { id: String(trip.id), imageId: String(tripImage.id) }, `/trips/${trip.id}/gallery/${tripImage.id}`)
		);
		expect(tripOk.status).toBe(200);
		expect(tripOk.headers.get('etag')).toBe(tripEtag);
		expect(tripOk.headers.get('cache-control')).toBe(IMAGE_CACHE);
		expect(tripOk.headers.get('content-disposition')).toBe('inline');
		await tripOk.arrayBuffer();

		const placeOk = await getPlaceGalleryImage(
			imageRequest(
				owner,
				{ id: String(place.id), imageId: String(placeImage.id) },
				`/places/${place.id}/gallery/${placeImage.id}`
			)
		);
		expect(placeOk.status).toBe(200);
		expect(placeOk.headers.get('etag')).toBe(placeEtag);
		expect(placeOk.headers.get('cache-control')).toBe(IMAGE_CACHE);
		expect(placeOk.headers.get('content-disposition')).toBe('inline');
		await placeOk.arrayBuffer();

		const spy = vi.spyOn(attachmentService, 'readAttachmentStream');
		try {
			const posterHit = await getTripPoster(
				imageRequest(viewer, { id: String(trip.id) }, `/trips/${trip.id}/poster`, posterEtag)
			);
			expect(posterHit.status).toBe(304);
			expect(await posterHit.text()).toBe('');
			expect(posterHit.headers.get('etag')).toBe(posterEtag);
			expect(posterHit.headers.get('cache-control')).toBe(IMAGE_CACHE);

			const weakHit = await getTripPoster(
				imageRequest(owner, { id: String(trip.id) }, `/trips/${trip.id}/poster`, `W/${posterEtag}, "att-0"`)
			);
			expect(weakHit.status).toBe(304);
			expect(await weakHit.text()).toBe('');

			const starHit = await getTripPoster(
				imageRequest(owner, { id: String(trip.id) }, `/trips/${trip.id}/poster`, '*')
			);
			expect(starHit.status).toBe(304);

			const tripHit = await getTripGalleryImage(
				imageRequest(
					viewer,
					{ id: String(trip.id), imageId: String(tripImage.id) },
					`/trips/${trip.id}/gallery/${tripImage.id}`,
					tripEtag
				)
			);
			expect(tripHit.status).toBe(304);
			expect(await tripHit.text()).toBe('');
			expect(tripHit.headers.get('etag')).toBe(tripEtag);
			expect(tripHit.headers.get('cache-control')).toBe(IMAGE_CACHE);

			const placeHit = await getPlaceGalleryImage(
				imageRequest(
					owner,
					{ id: String(place.id), imageId: String(placeImage.id) },
					`/places/${place.id}/gallery/${placeImage.id}`,
					placeEtag
				)
			);
			expect(placeHit.status).toBe(304);
			expect(await placeHit.text()).toBe('');
			expect(placeHit.headers.get('etag')).toBe(placeEtag);
			expect(placeHit.headers.get('cache-control')).toBe(IMAGE_CACHE);

			await expect(
				getTripPoster(imageRequest(stranger, { id: String(trip.id) }, `/trips/${trip.id}/poster`, posterEtag))
			).rejects.toMatchObject({ status: 404 });
			await expect(
				getTripPoster(imageRequest(stranger, { id: String(trip.id) }, `/trips/${trip.id}/poster`, '*'))
			).rejects.toMatchObject({ status: 404 });
			await expect(
				getTripGalleryImage(
					imageRequest(
						stranger,
						{ id: String(trip.id), imageId: String(tripImage.id) },
						`/trips/${trip.id}/gallery/${tripImage.id}`,
						tripEtag
					)
				)
			).rejects.toMatchObject({ status: 404 });
			await expect(
				getTripGalleryImage(
					imageRequest(
						owner,
						{ id: String(otherTrip.id), imageId: String(tripImage.id) },
						`/trips/${otherTrip.id}/gallery/${tripImage.id}`,
						tripEtag
					)
				)
			).rejects.toMatchObject({ status: 404 });
			await expect(
				getPlaceGalleryImage(
					imageRequest(
						stranger,
						{ id: String(place.id), imageId: String(placeImage.id) },
						`/places/${place.id}/gallery/${placeImage.id}`,
						placeEtag
					)
				)
			).rejects.toMatchObject({ status: 404 });

			kit.deleteFrom(tripShares).where(eq(tripShares.id, BigInt(share.id))).executeSync();
			await expect(
				getTripPoster(imageRequest(viewer, { id: String(trip.id) }, `/trips/${trip.id}/poster`, posterEtag))
			).rejects.toMatchObject({ status: 404 });
			await expect(
				getTripGalleryImage(
					imageRequest(
						viewer,
						{ id: String(trip.id), imageId: String(tripImage.id) },
						`/trips/${trip.id}/gallery/${tripImage.id}`,
						tripEtag
					)
				)
			).rejects.toMatchObject({ status: 404 });
			expect(spy).not.toHaveBeenCalled();
		} finally {
			spy.mockRestore();
		}
	});
});
