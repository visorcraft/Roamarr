import { error } from '@sveltejs/kit';
import { logAudit } from './audit';
import { requireEditableTrip } from './ownership';
import * as tripsRepo from './repositories/tripsRepo';

export function listComments(tripId: number) {
	return tripsRepo.listCommentsForTrip(tripId);
}

export function addComment(userId: number, tripId: number, body: string) {
	requireEditableTrip(userId, tripId);
	const text = body.trim();
	if (!text) throw error(400, 'Comment is required');
	return tripsRepo.createComment(userId, tripId, text);
}

export function updateComment(userId: number, tripId: number, commentId: number, body: string) {
	requireEditableTrip(userId, tripId);
	const text = body.trim();
	if (!text) throw error(400, 'Comment is required');
	const comment = tripsRepo.updateComment(userId, tripId, commentId, text);
	if (!comment) throw error(404, 'Not found');
	return comment;
}

export function deleteComment(userId: number, tripId: number, commentId: number) {
	const trip = requireEditableTrip(userId, tripId);
	const isOwner = trip.ownerId === userId;
	const existing = tripsRepo.getCommentById(commentId);
	if (!existing || existing.tripId !== tripId || (existing.userId !== userId && !isOwner)) {
		throw error(404, 'Not found');
	}
	const deleted = tripsRepo.deleteComment(userId, tripId, commentId, { allowAnyAuthor: isOwner });
	if (deleted === 0) throw error(404, 'Not found');
	if (isOwner && existing.userId !== userId) {
		logAudit(userId, 'trip_comment_moderate_delete', 'trip_comment', commentId, { tripId, authorUserId: existing.userId });
	}
	return deleted;
}
