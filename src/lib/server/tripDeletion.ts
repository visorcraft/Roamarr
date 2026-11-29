import { requireOwnedTrip } from './ownership';
import { cancelRemindersFor } from './reminders';
import { listSegmentsForTrip } from './repositories/segmentsRepo';
import { deleteGalleryForOwner } from './gallery';
import * as tripsRepo from './repositories/tripsRepo';
import { deleteAttachment } from './attachments/attachmentService';
import { logAudit } from './audit';

export async function deleteOwnedTrip(userId: number, tripId: number): Promise<void> {
	requireOwnedTrip(userId, tripId);
	cancelRemindersFor('trip', tripId);
	for (const s of listSegmentsForTrip(tripId)) {
		cancelRemindersFor('segment', s.id);
	}
	const deletedGalleryAttachmentIds = await deleteGalleryForOwner('trip', tripId);
	const attachmentIds = tripsRepo.collectTripAttachmentIds(tripId);
	tripsRepo.deleteTrip(tripId, { skipAttachmentCleanup: true });
	const alreadyDeleted = new Set(deletedGalleryAttachmentIds);
	for (const attachmentId of attachmentIds) {
		if (alreadyDeleted.has(attachmentId)) continue;
		try {
			await deleteAttachment(attachmentId);
		} catch (e) {
			console.warn('Failed to delete trip attachment', { tripId, attachmentId, error: e });
		}
	}
	logAudit(userId, 'trip_delete', 'trip', tripId);
}
