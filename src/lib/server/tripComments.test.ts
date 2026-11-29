import { test, expect, vi } from 'vitest';

const ctx = vi.hoisted(() => ({ kit: null as never }));
vi.mock('./db', async () => {
	const { freshDb } = await import('../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});
import { kit } from './db';

import { makeUser, makeTrip, makeShare } from '../../../tests/helpers';
import { listComments, addComment, updateComment, deleteComment } from './tripComments';
import { deleteShare, getCommentById } from './repositories/tripsRepo';
import { listAuditLogs } from './audit';

function setupComment() {
	const owner = makeUser(kit);
	const author = makeUser(kit);
	const trip = makeTrip(kit, owner.id);
	const share = makeShare(kit, { tripId: trip.id, sharedWithUserId: author.id, permission: 'edit' });
	const comment = addComment(author.id, trip.id, ' Hello ');
	return { owner, author, trip, share, comment };
}

test('an active collaborator can add, update, and delete their own comment', () => {
	const { author, trip, comment } = setupComment();
	expect(listComments(trip.id).map((c) => c.body)).toEqual(['Hello']);
	expect(() => updateComment(author.id, trip.id, comment.id, '  ')).toThrow(expect.objectContaining({ status: 400 }));
	expect(updateComment(author.id, trip.id, comment.id, ' Updated ').body).toBe('Updated');
	expect(deleteComment(author.id, trip.id, comment.id)).toBe(1);
	expect(getCommentById(comment.id)).toBeNull();
	expect(() => deleteComment(author.id, trip.id, comment.id)).toThrow(expect.objectContaining({ status: 404 }));
});

test.each(['revoked author', 'wrong trip', 'other collaborator'])('%s cannot update or delete the comment', (scenario) => {
	const { owner, author, trip, share, comment } = setupComment();
	let userId = author.id;
	let tripId = trip.id;
	if (scenario === 'revoked author') {
		deleteShare(share.id);
		expect(() => addComment(author.id, trip.id, 'Again')).toThrow(expect.objectContaining({ status: 404 }));
	} else if (scenario === 'wrong trip') {
		tripId = makeTrip(kit, author.id).id;
	} else {
		userId = makeUser(kit).id;
		makeShare(kit, { tripId: trip.id, sharedWithUserId: userId, permission: 'edit' });
	}
	expect(() => updateComment(userId, tripId, comment.id, 'Changed')).toThrow(expect.objectContaining({ status: 404 }));
	expect(() => deleteComment(userId, tripId, comment.id)).toThrow(expect.objectContaining({ status: 404 }));
	expect(getCommentById(comment.id)).toMatchObject({ userId: author.id, body: 'Hello' });
	expect(listAuditLogs({ userId: owner.id, action: 'trip_comment_moderate_delete' }).logs).toEqual([]);
});

test('the trip owner can moderate another author’s comment and the deletion is audited', () => {
	const { owner, author, trip, comment } = setupComment();
	expect(() => updateComment(owner.id, trip.id, comment.id, 'Changed')).toThrow(expect.objectContaining({ status: 404 }));
	expect(deleteComment(owner.id, trip.id, comment.id)).toBe(1);
	expect(getCommentById(comment.id)).toBeNull();
	expect(listAuditLogs({ userId: owner.id, action: 'trip_comment_moderate_delete' }).logs).toMatchObject([
		{ entityType: 'trip_comment', entityId: comment.id, meta: { tripId: trip.id, authorUserId: author.id } }
	]);
});
