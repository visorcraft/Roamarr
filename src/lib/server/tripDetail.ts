import type { Trip } from './repositories/tripsRepo';
import { listComments } from './tripComments';
import { loadTripFor } from '../../routes/trips/shared';
import { listTripCompanions } from './tripCompanions';
import { loadChecklist } from './tripChecklists';
import { listTemplates } from './packingTemplates';
import { listTripExpenses, summarizeTripExpenses, computeSettlement } from './tripExpenses';
import { listAttendeesForSegments } from './segmentAttendees';
import { listPollsWithVotes } from './tripPolls';
import { listBudgetsWithSpent } from './tripBudgets';
import { listEmergencyContacts, listCards, listInsurancePolicies, listBenefitsForCards } from './repositories/profileRepo';
import { listAttachmentsForExpenses } from './repositories/expensesRepo';
import { listTripTemplates } from './tripTemplates';
import { tripMapCity } from './tripMap';
import { resolveTileConfig } from './mapTiles';
import { getMapSettings } from './settings';
import { listFareProvidersForUser, listFareWatchesForUser } from './repositories/travelDataRepo';
import { listRemindersForUser } from './reminders';
import { tripWeatherOverview } from './weather';
import {
	listJournalEntriesForTrip,
	listDocumentLinksForTrip,
	listHomeTasksForTrip,
	listMailHoldsForTrip,
	listMedicationsForTrip,
	listEntryRequirementsForTrip,
	listImportantItemsForTrip
} from './repositories/tripMiscRepo';
import { listTripDocuments, listDocumentsBySegment } from './tripDocuments';
import { listGalleryImages } from './gallery';
import { listDayNotesForTrip } from './tripDayNotes';
import { emptyMailHoldCoverage, coverMailHolds } from './mailHoldCoverage';
import { companionViewerProjection } from './sharing';

export const TRIP_TAB_IDS = ['itinerary', 'prep', 'money', 'people', 'notes', 'documents'] as const;
export type TripTab = (typeof TRIP_TAB_IDS)[number];

function resolveInitialTab(raw: string | null, visible: Record<TripTab, boolean>): TripTab {
	if (raw && (TRIP_TAB_IDS as readonly string[]).includes(raw) && visible[raw as TripTab]) {
		return raw as TripTab;
	}
	return 'itinerary';
}

function computeTripStats(
	segmentsList: Array<{ startAt: string | null; paymentStatus?: string | null }>,
	expenseSummary: ReturnType<typeof summarizeTripExpenses>,
	checklist: { items: Array<{ packed: boolean }> },
	budgets: ReturnType<typeof listBudgetsWithSpent>
) {
	const total = segmentsList.length;
	const scheduled = segmentsList.filter((s) => s.startAt).length;
	const paid = segmentsList.filter((s) => s.paymentStatus === 'fully_paid').length;
	const packed = checklist.items.filter((i) => i.packed).length;
	const budgeted = budgets.reduce((sum, b) => sum + (b.amount ?? 0), 0);
	return {
		totalSegments: total,
		scheduledSegments: scheduled,
		unscheduledSegments: total - scheduled,
		paidSegments: paid,
		unpaidSegments: total - paid,
		totalExpenses: expenseSummary.baseTotal?.amount ?? 0,
		totalExpensesCurrency: expenseSummary.baseTotal?.currency ?? null,
		budgetCap: budgeted,
		checklistTotal: checklist.items.length,
		checklistPacked: packed
	};
}

export async function buildTripDetail(
	u: { id: number; defaultCurrency?: string | null },
	tripId: number,
	url: URL
) {
	const view = loadTripFor(u.id, tripId);
	const weather = await tripWeatherOverview(view.trip.id, u.id);
	const baseCurrency = (view.trip as Trip).baseCurrency || u.defaultCurrency || 'USD';
	const companions = listTripCompanions(view.trip.id).map((c) =>
		view.editor ? c : companionViewerProjection(c)
	);

	// Private trip modules are only loaded for editors. Read-only viewers get the
	// public projection already returned by loadTripFor and should not see
	// expenses, journal entries, medications, document links, polls, etc.
	const checklist = view.editor ? loadChecklist(view.trip.id) : { items: [] };
	const expenseRows = view.editor ? listTripExpenses(view.trip.id) : [];
	const attachmentsByExpense = view.editor ? listAttachmentsForExpenses(expenseRows.map((e) => e.id)) : new Map<number, ReturnType<typeof listAttachmentsForExpenses> extends Map<number, infer V> ? V : never>();
	const expenses = view.editor
		? expenseRows.map((e) => ({
				...e,
				attachments: attachmentsByExpense.get(e.id) ?? []
		  }))
		: [];
	const expenseSummary = summarizeTripExpenses(expenses, companions, baseCurrency);
	const expenseSettlement = computeSettlement(expenses, companions);
	const budgets = view.editor
		? listBudgetsWithSpent(view.trip.id, expenses, baseCurrency)
		: [];
	const journalEntries = view.editor ? listJournalEntriesForTrip(view.trip.id) : [];
	const documentLinks = view.editor ? listDocumentLinksForTrip(view.trip.id) : [];
	const tripDocuments = view.editor ? listTripDocuments(view.trip.id) : [];
	// Galleries follow trip_documents: editor-only, never in shared/public views.
	const gallery = view.editor ? listGalleryImages('trip', view.trip.id) : [];
	const documentsBySegment = view.editor
		? listDocumentsBySegment(view.segments.map((s) => s.id).filter((id): id is number => id != null))
		: new Map<number, ReturnType<typeof listTripDocuments>>();
	const polls = view.editor ? listPollsWithVotes(view.trip.id) : [];
	// Day notes are visible to anyone who can view the trip (read-only render
	// for non-editors), unlike the editor-only private modules above.
	const dayNotes = listDayNotesForTrip(view.trip.id);
	const homeTasks = view.editor ? listHomeTasksForTrip(view.trip.id) : [];
	const mailHolds = view.editor ? listMailHoldsForTrip(view.trip.id) : [];
	const mailHoldCoverage = view.editor
		? coverMailHolds(view.trip.startDate, view.trip.endDate, mailHolds)
		: emptyMailHoldCoverage();
	const mailHoldIds = new Set(mailHolds.map((hold) => hold.id));
	const medications = view.editor ? listMedicationsForTrip(view.trip.id) : [];
	const entryRequirements = view.editor ? listEntryRequirementsForTrip(view.trip.id) : [];
	const importantItems = view.editor ? listImportantItemsForTrip(view.trip.id) : [];
	const segmentIdsForTrip = view.editor ? view.segments.map((s) => s.id).filter((id): id is number => !!id) : [];
	const segmentIdSet = new Set(segmentIdsForTrip);
	const reminders = view.editor
		? listRemindersForUser(u.id).filter(
				(r) =>
					(r.refType === 'trip' && r.refId === view.trip.id) ||
					(r.refType === 'segment' && segmentIdSet.has(r.refId)) ||
					(r.refType === 'mail_hold' && mailHoldIds.has(r.refId))
		  )
		: [];
	const comments = view.editor ? listComments(view.trip.id) : [];
	const packingTemplates = view.editor ? listTemplates(u.id) : [];
	const prepItemCount =
		checklist.items.length +
		homeTasks.length +
		medications.length +
		entryRequirements.length +
		importantItems.length +
		mailHolds.length;
	const budgetedCategoryCount = budgets.filter((b) => b.amount != null).length;
	const peopleItemCount = companions.length + polls.length;
	const notesItemCount = journalEntries.length + comments.length;
	const documentsBaseCount = documentLinks.length + tripDocuments.length + gallery.length;
	function initialTabFor(extra: {
		watches?: number;
		policies?: number;
		availablePolicies?: number;
		emergencyContacts?: number;
	}): TripTab {
		const moneyItemCount = expenses.length + budgetedCategoryCount + (extra.watches ?? 0);
		const documentsItemCount = documentsBaseCount + (extra.policies ?? 0);
		return resolveInitialTab(url.searchParams.get('tab'), {
			itinerary: true,
			prep: view.editor || prepItemCount > 0,
			money: view.editor || moneyItemCount > 0 || budgets.some((b) => b.amount != null),
			people: view.editor || peopleItemCount > 0 || (view.owner && (extra.emergencyContacts ?? 0) > 0),
			notes: view.editor || notesItemCount > 0,
			documents:
				view.editor || documentsItemCount > 0 || (view.owner && (extra.availablePolicies ?? 0) > 0)
		});
	}
	const stats = computeTripStats(
		view.editor ? view.segments : (view.trip as { segments: Array<{ startAt: string | null; paymentStatus?: string | null }> }).segments,
		expenseSummary,
		checklist,
		budgets
	);
	let attendeesBySegment = new Map<
		number,
		ReturnType<typeof listAttendeesForSegments> extends Map<number, infer V> ? V : never
	>();
	if (view.editor) {
		attendeesBySegment = listAttendeesForSegments(segmentIdsForTrip);
	}
	const userCards = view.editor
		? listCards(u.id).map((c) => ({
				id: c.id,
				nickname: c.nickname,
				network: c.network,
				last4: c.last4
			}))
		: [];
	if (view.owner) {
		const allProviders = listFareProvidersForUser(u.id);
		const providers = allProviders
			.filter((p) => p.enabled)
			.map(({ id, providerKey, label }) => ({ id, providerKey, label }));
		const providerById = new Map(allProviders.map((p) => [p.id, p]));
		const segmentTitleMap = new Map(view.segments.map((s) => [s.id, s.title]));
		const watches = listFareWatchesForUser(u.id)
			.filter((w) => w.tripId === view.trip.id)
			.map((w) => {
				const provider = providerById.get(w.providerId);
				return {
					id: w.id,
					status: w.status,
					segmentId: w.segmentId,
					providerKey: provider?.providerKey ?? null,
					label: provider?.label ?? null,
					providerEnabled: provider?.enabled ?? false,
					lastCheckedAt: w.lastCheckedAt,
					lastResultJson: w.lastResultJson,
					segmentTitle: w.segmentId != null ? segmentTitleMap.get(w.segmentId) ?? null : null
				};
			});
		const publicShareUrl = view.trip.publicToken
			? `${url.origin}/share/${encodeURIComponent(view.trip.publicToken)}`
			: null;
		const allPolicies = listInsurancePolicies(u.id);
		const policies = allPolicies.filter((p) => p.tripId === view.trip.id);
		const availablePolicies = allPolicies.filter((p) => p.tripId !== view.trip.id);
		const tripTemplates = listTripTemplates(u.id);
		const emergencyContacts = listEmergencyContacts(u.id);
		const cardBenefitsByCard = listBenefitsForCards(userCards.map((c) => c.id)).map((b) => ({
			id: b.id,
			cardId: b.cardId,
			benefitType: b.benefitType,
			coverageAmount: b.coverageAmount,
			currency: b.currency,
			notes: b.notes
		}));
		const mapEnabled = getMapSettings().mapsEnabled;
		const nextCity = mapEnabled ? tripMapCity(view.trip.id) : null;
		const tileConfig = mapEnabled ? resolveTileConfig() : null;
		return {
			...view,
			companions,
			checklist,
			expenses,
			expenseSummary,
			expenseSettlement,
			budgets,
			journalEntries,
			documentLinks,
			dayNotes,
			tripDocuments,
			documentsBySegment,
			gallery,
			polls,
			attendeesBySegment,
			providers,
			watches,
			cards: userCards,
			cardBenefitsByCard,
			policies,
			availablePolicies,
			publicShareUrl,
			comments,
			packingTemplates,
			initialTab: initialTabFor({
				watches: watches.length,
				policies: policies.length,
				availablePolicies: availablePolicies.length,
				emergencyContacts: emergencyContacts.length
			}),
			tripTemplates,
			emergencyContacts,
			homeTasks,
			mailHolds,
			mailHoldCoverage,
			medications,
			entryRequirements,
			importantItems,
			reminders,
			stats,
			nextCity,
			tileConfig,
			weather
		};
	}
	const mapEnabled = getMapSettings().mapsEnabled;
	return {
		...view,
		companions,
		checklist,
		expenses,
		expenseSummary,
		expenseSettlement,
		budgets,
		journalEntries,
		documentLinks,
		dayNotes,
		tripDocuments,
		documentsBySegment,
		gallery,
		polls,
		attendeesBySegment,
		cards: userCards,
		comments,
		packingTemplates,
		initialTab: initialTabFor({}),
		homeTasks,
		mailHolds,
		mailHoldCoverage,
		medications,
		entryRequirements,
		importantItems,
		reminders,
		stats,
		nextCity: mapEnabled ? tripMapCity(view.trip.id) : null,
		tileConfig: mapEnabled ? resolveTileConfig() : null,
		weather
	};
}
