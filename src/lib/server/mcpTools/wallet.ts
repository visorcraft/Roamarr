import type { McpToolModule } from './context';
import { requireEditableTrip } from '../ownership';
import { requireViewableTrip } from '../ownership';
import { canViewDetails } from '../sharing';
import { logAudit } from '../audit';
import { CARD_NETWORKS, TRAVEL_DOCUMENT_TYPES, type TravelDocumentType } from '../db/mongrelSchema';
import { Validator } from '../validation';
import { projectCard } from '../mcpHelpers';
import { projectLoyalty } from '../mcpHelpers';
import { projectInsurance } from '../mcpHelpers';
import { projectTravelDocument } from '../mcpHelpers';
import { paginateList } from '../mcpHelpers';
import { canReadPrivateDetails, textResult } from './context';

function toolError(text: string) {
	return { content: [{ type: 'text' as const, text }], isError: true as const };
}

function docString(
	value: unknown,
	field: string,
	mode: 'create' | 'update'
): { ok: true; omit: true } | { ok: true; omit: false; value: string | null } | { ok: false; message: string } {
	if (value === undefined || (mode === 'create' && value === null)) return { ok: true, omit: true };
	if (value === null) return { ok: true, omit: false, value: null };
	if (typeof value !== 'string') return { ok: false, message: `${field} must be a string` };
	const trimmed = value.trim();
	if (trimmed.length > 200) return { ok: false, message: `${field} must be at most 200 characters` };
	return { ok: true, omit: false, value: trimmed || null };
}

function calendarDate(value: unknown, field: string): string | null {
	if (typeof value !== 'string') return null;
	const v = new Validator();
	const parsed = v.date(value, field);
	return v.ok() && parsed ? parsed : null;
}

export const walletTools: McpToolModule = {
	'roamarr_card_list': {
		scope: 'cards:read',
		handler: async ({ userId, args }) => {
			const { listCards } = await import('../repositories/profileRepo');
			const cards = listCards(userId);
			const page = paginateList(cards, args, (c) => c.id);
			return textResult({
				items: page.items.map((c) => projectCard(c)),
				nextCursor: page.nextCursor,
			});
		}
	},
	'roamarr_card_create': {
		scope: 'cards:write',
		handler: async ({ userId, args }) => {
			const { createCard } = await import('../repositories/profileRepo');
			// last4 must be exactly 4 digits. The MCP interface is
			// last4-only; never pass a full PAN.
			if (typeof args.network !== 'string' || !(CARD_NETWORKS as readonly string[]).includes(args.network)) {
				return toolError(`network must be one of: ${CARD_NETWORKS.join(', ')}`);
			}
			if (typeof args.last4 !== 'string' || !/^\d{4}$/.test(args.last4)) {
				return toolError('last4 must be exactly 4 digits');
			}
			let label = '';
			if (args.label !== undefined && args.label !== null) {
				if (typeof args.label !== 'string') return toolError('label must be a string');
				label = args.label.trim();
				if (label.length > 100) return toolError('label must be at most 100 characters');
			}
			const c = createCard(userId, { network: args.network, last4: args.last4, nickname: label });
			logAudit(userId, 'mcp_card_create', 'card', c.id, {});
			return textResult({ id: c.id });
		}
	},
	'roamarr_card_update': {
		scope: 'cards:write',
		handler: async ({ userId, args }) => {
			const { updateCard, getCardById } = await import('../repositories/profileRepo');
			const id = Number(args.cardId);
			const existing = getCardById(id, userId);
			if (!existing) return { content: [{ type: 'text' as const, text: 'Card not found' }], isError: true };
			// updateCard is a full-row replace; carry over notes so a
			// partial update (e.g. renaming) does not wipe them.
			updateCard(id, userId, {
				network: existing.network,
				last4: existing.last4,
				nickname: String(args.label ?? existing.nickname),
				notes: existing.notes
			});
			logAudit(userId, 'mcp_card_update', 'card', id, {});
			return textResult({ ok: true, cardId: id });
		}
	},
	'roamarr_card_delete': {
		scope: 'cards:write',
		confirm: true,
		handler: async ({ userId, args }) => {
			const { deleteCard, getCardById } = await import('../repositories/profileRepo');
			const id = Number(args.cardId);
			if (!getCardById(id, userId)) return { content: [{ type: 'text' as const, text: 'Card not found' }], isError: true };
			deleteCard(id, userId);
			logAudit(userId, 'mcp_card_delete', 'card', id, {});
			return textResult({ ok: true, cardId: id });
		}
	},
	'roamarr_loyalty_list': {
		scope: 'loyalty:read',
		handler: async ({ userId, args }) => {
			const { listLoyaltyPrograms } = await import('../repositories/profileRepo');
			const programs = listLoyaltyPrograms(userId);
			const page = paginateList(programs, args, (l) => l.id);
			return textResult({
				items: page.items.map((l) => projectLoyalty(l)),
				nextCursor: page.nextCursor,
			});
		}
	},
	'roamarr_loyalty_create': {
		scope: 'loyalty:write',
		handler: async ({ userId, args }) => {
			const { createLoyaltyProgram } = await import('../repositories/profileRepo');
			const l = createLoyaltyProgram(userId, {
				programName: String(args.programName ?? ''),
				membershipNumber: (args.memberNumber as string) ?? null
			});
			logAudit(userId, 'mcp_loyalty_create', 'loyalty_program', l.id, {});
			return textResult({ id: l.id });
		}
	},
	'roamarr_loyalty_update': {
		scope: 'loyalty:write',
		handler: async ({ userId, args }) => {
			const { updateLoyaltyProgram, getLoyaltyProgramById } = await import('../repositories/profileRepo');
			const id = Number(args.loyaltyId);
			const existing = getLoyaltyProgramById(id, userId);
			if (!existing) return { content: [{ type: 'text' as const, text: 'Loyalty program not found' }], isError: true };
			// updateLoyaltyProgram is a full-row replace; carry over
			// balance and notes so a partial update does not wipe the
			// tracked points balance or reset balance_updated_at.
			updateLoyaltyProgram(id, userId, {
				programName: (args.programName as string) ?? existing.programName,
				membershipNumber: (args.memberNumber as string) ?? existing.membershipNumber,
				balance: existing.balance,
				notes: existing.notes
			});
			logAudit(userId, 'mcp_loyalty_update', 'loyalty_program', id, {});
			return textResult({ ok: true, loyaltyId: id });
		}
	},
	'roamarr_loyalty_delete': {
		scope: 'loyalty:write',
		confirm: true,
		handler: async ({ userId, args }) => {
			const { deleteLoyaltyProgram, getLoyaltyProgramById } = await import('../repositories/profileRepo');
			const id = Number(args.loyaltyId);
			if (!getLoyaltyProgramById(id, userId)) return { content: [{ type: 'text' as const, text: 'Loyalty program not found' }], isError: true };
			deleteLoyaltyProgram(id, userId);
			logAudit(userId, 'mcp_loyalty_delete', 'loyalty_program', id, {});
			return textResult({ ok: true, loyaltyId: id });
		}
	},
	'roamarr_insurance_list': {
		scope: 'insurance:read',
		handler: async ({ userId, args }) => {
			const { listInsurancePolicies } = await import('../repositories/profileRepo');
			const policies = listInsurancePolicies(userId);
			const page = paginateList(policies, args, (p) => p.id);
			return textResult({
				items: page.items.map((p) => projectInsurance(p)),
				nextCursor: page.nextCursor,
			});
		}
	},
	'roamarr_insurance_create': {
		scope: 'insurance:write',
		handler: async ({ userId, args }) => {
			const { createInsurancePolicy } = await import('../repositories/profileRepo');
			const p = createInsurancePolicy(userId, {
				provider: String(args.provider ?? ''),
				policyNumber: (args.policyNumber as string) ?? null,
				coverageSummary: (args.coverageType as string) ?? null,
				notes: (args.notes as string) ?? null
			});
			logAudit(userId, 'mcp_insurance_create', 'insurance_policy', p.id, {});
			return textResult({ id: p.id });
		}
	},
	'roamarr_insurance_update': {
		scope: 'insurance:write',
		handler: async ({ userId, args }) => {
			const { updateInsurancePolicy, getInsurancePolicyById } = await import('../repositories/profileRepo');
			const id = Number(args.insuranceId);
			const existing = getInsurancePolicyById(id, userId);
			if (!existing) return { content: [{ type: 'text' as const, text: 'Insurance not found' }], isError: true };
			// updateInsurancePolicy is a full-row replace; carry over
			// coverage / date / trip linkage so a partial update does
			// not silently wipe coverage details or detach the policy.
			updateInsurancePolicy(id, userId, {
				provider: (args.provider as string) ?? existing.provider,
				policyNumber: (args.policyNumber as string) ?? existing.policyNumber ?? null,
				coverageSummary: existing.coverageSummary,
				coverageAmount: existing.coverageAmount,
				currency: existing.currency,
				startDate: existing.startDate,
				endDate: existing.endDate,
				tripId: existing.tripId,
				notes: (args.notes as string) ?? existing.notes ?? null
			});
			logAudit(userId, 'mcp_insurance_update', 'insurance_policy', id, {});
			return textResult({ ok: true, insuranceId: id });
		}
	},
	'roamarr_insurance_delete': {
		scope: 'insurance:write',
		confirm: true,
		handler: async ({ userId, args }) => {
			const { deleteInsurancePolicy, getInsurancePolicyById } = await import('../repositories/profileRepo');
			const id = Number(args.insuranceId);
			if (!getInsurancePolicyById(id, userId)) return { content: [{ type: 'text' as const, text: 'Insurance not found' }], isError: true };
			deleteInsurancePolicy(id, userId);
			logAudit(userId, 'mcp_insurance_delete', 'insurance_policy', id, {});
			return textResult({ ok: true, insuranceId: id });
		}
	},
	'roamarr_travel_doc_list': {
		scope: 'travel-docs:read',
		handler: async ({ userId, args }) => {
			const { listTravelDocuments } = await import('../repositories/profileRepo');
			const docs = listTravelDocuments(userId);
			const page = paginateList(docs, args, (d) => d.id);
			return textResult({
				items: page.items.map((d) => projectTravelDocument(d)),
				nextCursor: page.nextCursor,
			});
		}
	},
	'roamarr_travel_doc_create': {
		scope: 'travel-docs:write',
		handler: async ({ userId, args }) => {
			if (typeof args.type !== 'string' || !(TRAVEL_DOCUMENT_TYPES as readonly string[]).includes(args.type)) {
				return toolError(`type must be one of: ${TRAVEL_DOCUMENT_TYPES.join(', ')}`);
			}
			let expiresOn: string | null = null;
			if (args.expiresOn !== undefined && args.expiresOn !== null && args.expiresOn !== '') {
				expiresOn = calendarDate(args.expiresOn, 'expiresOn');
				if (!expiresOn) return toolError('expiresOn must be a valid date (YYYY-MM-DD)');
			}
			const issuer = docString(args.issuer, 'issuer', 'create');
			if (!issuer.ok) return toolError(issuer.message);
			const number = docString(args.number, 'number', 'create');
			if (!number.ok) return toolError(number.message);
			const { addDocument } = await import('../travelDocuments');
			const d = addDocument(userId, {
				type: args.type as TravelDocumentType,
				issuingAuthority: issuer.omit ? null : issuer.value,
				number: number.omit ? null : number.value,
				expiresOn
			});
			logAudit(userId, 'mcp_travel_doc_create', 'travel_document', d.id, {});
			return textResult({ id: d.id });
		}
	},
	'roamarr_travel_doc_update': {
		scope: 'travel-docs:write',
		handler: async ({ userId, args }) => {
			const { getTravelDocumentById } = await import('../repositories/profileRepo');
			const id = args.docId;
			if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
				return toolError('docId must be a positive integer');
			}
			const existing = getTravelDocumentById(id, userId);
			if (!existing) return toolError('Document not found');
			let expiresOn = existing.expiresOn;
			if (args.expiresOn !== undefined) {
				if (args.expiresOn === null || args.expiresOn === '') {
					expiresOn = null;
				} else {
					const parsed = calendarDate(args.expiresOn, 'expiresOn');
					if (!parsed) return toolError('expiresOn must be a valid date (YYYY-MM-DD)');
					expiresOn = parsed;
				}
			}
			const issuer = docString(args.issuer, 'issuer', 'update');
			if (!issuer.ok) return toolError(issuer.message);
			const number = docString(args.number, 'number', 'update');
			if (!number.ok) return toolError(number.message);
			// updateDocument is a full-row replace; carry over type, notes,
			// and companionId so a partial update does not wipe them, and
			// re-arm or cancel the document-expiry reminder.
			const { updateDocument } = await import('../travelDocuments');
			updateDocument(userId, id, {
				type: existing.type,
				issuingAuthority: issuer.omit ? existing.issuingAuthority : issuer.value,
				number: number.omit ? existing.number : number.value,
				expiresOn,
				notes: existing.notes,
				companionId: existing.companionId
			});
			logAudit(userId, 'mcp_travel_doc_update', 'travel_document', id, {});
			return textResult({ ok: true, docId: id });
		}
	},
	'roamarr_travel_doc_delete': {
		scope: 'travel-docs:write',
		confirm: true,
		handler: async ({ userId, args }) => {
			const { deleteTravelDocument, getTravelDocumentById } = await import('../repositories/profileRepo');
			const id = args.docId;
			if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
				return toolError('docId must be a positive integer');
			}
			if (!getTravelDocumentById(id, userId)) return toolError('Document not found');
			const { cancelRemindersFor } = await import('../reminders');
			cancelRemindersFor('document', id);
			deleteTravelDocument(id, userId);
			logAudit(userId, 'mcp_travel_doc_delete', 'travel_document', id, {});
			return textResult({ ok: true, docId: id });
		}
	},
	'roamarr_doc_link_list': {
		scope: 'doc-links:read',
		handler: async ({ userId, scopes, args }) => {
			const { listDocumentLinksForTrip } = await import('../repositories/tripMiscRepo');
			const tripId = Number(args.tripId);
			const trip = requireViewableTrip(userId, tripId);
			const includePrivate = canReadPrivateDetails(scopes) && canViewDetails(userId, trip);
			const links = listDocumentLinksForTrip(tripId);
			const page = paginateList(links, args, (l) => l.id);
			return textResult({
				tripId,
				items: includePrivate ? page.items : page.items.map((link) => ({ ...link, notes: null })),
				nextCursor: page.nextCursor,
			});
		}
	},
	'roamarr_doc_link_create': {
		scope: 'doc-links:write',
		handler: async ({ userId, args }) => {
			const { createDocumentLink } = await import('../tripDocumentLinks');
			const tripId = Number(args.tripId);
			// Helper enforces ownership + URL validation + audit log.
			const link = createDocumentLink(userId, tripId, {
				label: String(args.label ?? ''),
				url: String(args.url ?? ''),
				notes: (args.notes as string) ?? null
			});
			logAudit(userId, 'mcp_doc_link_create', 'trip_document_link', link.id, { tripId });
			return textResult({ id: link.id, tripId });
		}
	},
	'roamarr_doc_link_update': {
		scope: 'doc-links:write',
		handler: async ({ userId, args }) => {
			const { editDocumentLink } = await import('../tripDocumentLinks');
			const { getDocumentLinkById } = await import('../repositories/tripMiscRepo');
			const id = Number(args.linkId);
			if (!Number.isSafeInteger(id) || id <= 0) {
				return { content: [{ type: 'text' as const, text: 'linkId must be a positive integer' }], isError: true };
			}
			const existing = getDocumentLinkById(id);
			if (!existing) return { content: [{ type: 'text' as const, text: 'Link not found' }], isError: true };
			editDocumentLink(userId, existing.tripId, id, {
				label: String(args.label ?? existing.label),
				url: String(args.url ?? existing.url),
				notes: args.notes === undefined ? (existing.notes ?? null) : args.notes === null ? null : String(args.notes)
			});
			logAudit(userId, 'mcp_doc_link_update', 'trip_document_link', id, {});
			return textResult({ ok: true, linkId: id });
		}
	},
	'roamarr_doc_link_delete': {
		scope: 'doc-links:write',
		confirm: true,
		handler: async ({ userId, args }) => {
			const { deleteDocumentLink, getDocumentLinkById } = await import('../repositories/tripMiscRepo');
			const id = Number(args.linkId);
			const existing = getDocumentLinkById(id);
			if (!existing) return { content: [{ type: 'text' as const, text: 'Link not found' }], isError: true };
			requireEditableTrip(userId, existing.tripId);
			deleteDocumentLink(id);
			logAudit(userId, 'mcp_doc_link_delete', 'trip_document_link', id, {});
			return textResult({ ok: true, linkId: id });
		}
	},
};
