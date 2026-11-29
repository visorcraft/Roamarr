import { requireUser } from '$lib/server/auth';
import { buildTripDetail } from '$lib/server/tripDetail';
import { parseTripId } from '$lib/server/params';
import { addCompanion, updateCompanion } from '$lib/server/tripCompanions';
import {
	addChecklistItem,
	toggleChecklistItem,
	deleteChecklistItem,
	setAllChecklistItems
} from '$lib/server/tripChecklists';
import { addExpense, deleteExpense } from '$lib/server/tripExpenses';
import { setAttendee, removeAttendee } from '$lib/server/segmentAttendees';
import { addJournalEntry, updateJournalEntry, deleteJournalEntry } from '$lib/server/tripJournal';
import { setDayNoteAction, deleteDayNoteAction } from '$lib/server/tripDayNotes';
import { addDocumentLink, deleteDocumentLink, updateDocumentLink } from '$lib/server/tripDocumentLinks';
import {
	uploadTripDocumentAction,
	deleteTripDocumentAction,
	updateTripDocumentAction
} from '$lib/server/tripDocuments';
import {
	uploadGalleryImagesAction,
	removeGalleryImageAction,
	moveGalleryImageAction,
	setGalleryCaptionAction
} from '$lib/server/gallery';
import { createPoll, votePoll, deletePoll } from '$lib/server/tripPolls';
import { setBudgetAction, deleteBudgetAction } from '$lib/server/tripBudgets';
import { saveChecklistTemplate, applyChecklistTemplate, deleteChecklistTemplate } from '$lib/server/packingTemplates';
import {
	addHomeTaskAction,
	toggleHomeTaskAction,
	deleteHomeTaskAction
} from '$lib/server/tripHomeTasks';
import {
	addMailHoldAction,
	updateMailHoldAction,
	deleteMailHoldAction,
	addNextMailHoldAction
} from '$lib/server/tripMailHolds';
import {
	addMedicationAction,
	deleteMedicationAction
} from '$lib/server/tripMedications';
import {
	addEntryRequirementAction,
	updateEntryRequirementStatusAction,
	deleteEntryRequirementAction
} from '$lib/server/tripEntryRequirements';
import {
	addImportantItemAction,
	deleteImportantItemAction
} from '$lib/server/tripImportantItems';
import {
	duplicate,
	toggleArchive,
	toggleFavorite,
	customReminder,
	segmentReminder,
	duplicateSegmentAction,
	setSegmentStatusAction,
	moveSegmentDateAction,
	optimizeTripDayAction,
	saveSegmentToPlaceAction,
	attachPolicy,
	detachPolicy,
	addCommentAction,
	updateCommentAction,
	deleteCommentAction,
	shareItineraryWithContactAction,
	addAttachmentAction,
	deleteAttachmentAction,
	uploadTripPosterAction,
	removeTripPosterAction,
	saveTripTemplateAction,
	markVisitedPlacesAction
} from '$lib/server/tripMetaActions';
import type { Actions } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, params, url }) => {
	const u = requireUser(locals);
	const tripId = parseTripId(params);
	return { ...(await buildTripDetail(u, tripId, url)), viewerTimezone: u.timezone };
};

export const actions: Actions = {
	duplicate,
	toggleArchive,
	toggleFavorite,
	customReminder,
	segmentReminder,
	duplicateSegment: duplicateSegmentAction,
	setSegmentStatus: setSegmentStatusAction,
	moveSegmentDate: moveSegmentDateAction,
	optimizeTripDay: optimizeTripDayAction,
	saveSegmentToPlace: saveSegmentToPlaceAction,
	attachPolicy,
	detachPolicy,
	addComment: addCommentAction,
	updateComment: updateCommentAction,
	deleteComment: deleteCommentAction,
	addCompanion,
	updateCompanion,
	addChecklistItem,
	toggleChecklistItem,
	deleteChecklistItem,
	setAllChecklistItems,
	addExpense,
	deleteExpense,
	setAttendee,
	removeAttendee,
	addJournalEntry,
	updateJournalEntry,
	deleteJournalEntry,
	setDayNote: setDayNoteAction,
	deleteDayNote: deleteDayNoteAction,
	addDocumentLink,
	updateDocumentLink,
	deleteDocumentLink,
	uploadTripDocument: uploadTripDocumentAction,
	updateTripDocument: updateTripDocumentAction,
	deleteTripDocument: deleteTripDocumentAction,
	uploadGalleryImages: uploadGalleryImagesAction,
	removeGalleryImage: removeGalleryImageAction,
	moveGalleryImage: moveGalleryImageAction,
	setGalleryCaption: setGalleryCaptionAction,
	createPoll,
	votePoll,
	deletePoll,
	saveChecklistTemplate,
	applyChecklistTemplate,
	deleteChecklistTemplate,
	setBudget: setBudgetAction,
	deleteBudget: deleteBudgetAction,
	shareItineraryWithContact: shareItineraryWithContactAction,
	addAttachment: addAttachmentAction,
	deleteAttachment: deleteAttachmentAction,
	uploadTripPoster: uploadTripPosterAction,
	removeTripPoster: removeTripPosterAction,
	saveTripTemplate: saveTripTemplateAction,
	markVisitedPlaces: markVisitedPlacesAction,
	addHomeTask: addHomeTaskAction,
	toggleHomeTask: toggleHomeTaskAction,
	deleteHomeTask: deleteHomeTaskAction,
	addMailHold: addMailHoldAction,
	updateMailHold: updateMailHoldAction,
	deleteMailHold: deleteMailHoldAction,
	addNextMailHold: addNextMailHoldAction,
	addMedication: addMedicationAction,
	deleteMedication: deleteMedicationAction,
	addEntryRequirement: addEntryRequirementAction,
	updateEntryRequirementStatus: updateEntryRequirementStatusAction,
	deleteEntryRequirement: deleteEntryRequirementAction,
	addImportantItem: addImportantItemAction,
	deleteImportantItem: deleteImportantItemAction
};
