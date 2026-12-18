import { fail, redirect, error, type Actions } from '@sveltejs/kit';
import { requireUser } from '$lib/server/auth';
import {
	getCardById,
	updateCard,
	createCardBenefit,
	updateCardBenefit,
	deleteCardBenefit,
	listBenefitsForCard
} from '$lib/server/repositories/profileRepo';
import { listBenefitTemplates, getBenefitTemplate } from '$lib/server/benefitTemplates';
import { Validator, sanitizeLast4, positiveIdFromForm, currency } from '$lib/server/validation';
import { logAudit } from '$lib/server/audit';
import { checkRateLimit } from '$lib/server/rateLimit';
import type { PageServerLoad } from './$types';
import { requirePositiveId } from '$lib/server/params';

const allowedNetworks = ['visa', 'mc', 'amex', 'disc', 'other'] as const;
const allowedBenefitTypes = ['trip_delay', 'baggage_delay', 'trip_cancellation', 'other'] as const;

function parseCoverageAmount(raw: FormDataEntryValue | null, v: Validator): number | null {
	const str = String(raw ?? '').trim();
	if (!str) return null;
	if (Number(str) < 0) {
		v.addError('coverageAmount', 'Coverage amount cannot be negative');
		return null;
	}
	if (!/^\d+(\.\d{1,2})?$/.test(str)) {
		v.addError('coverageAmount', 'Coverage amount must be a number with up to two decimal places');
		return null;
	}
	const [whole, fraction = ''] = str.split('.');
	const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
	if (!Number.isSafeInteger(cents) || cents < 0) {
		v.addError('coverageAmount', 'Coverage amount is too large');
		return null;
	}
	return cents;
}

export const load: PageServerLoad = ({ params, locals }) => {
	const u = requireUser(locals);
	const id = requirePositiveId(params.id);
	const card = getCardById(id, u.id);
	if (!card) throw error(404, 'Not found');
	return {
		card,
		benefits: listBenefitsForCard(card.id),
		templates: listBenefitTemplates()
	};
};

export const actions: Actions = {
	updateCard: async ({ params, request, locals, getClientAddress }) => {
		const u = requireUser(locals);
		const id = requirePositiveId(params.id);

		const limit = checkRateLimit(getClientAddress(), 'cards:update');
		if (!limit.allowed) {
			return fail(429, { error: 'Too many attempts. Try again later.', retryAfter: limit.retryAfter });
		}

		const f = await request.formData();
		const v = new Validator();
		const nickname = v.requiredString(f.get('nickname'), 'nickname', { max: 200 });
		const network = v.enumValue(f.get('network'), allowedNetworks, 'network');
		const last4Raw = v.optionalString(f.get('last4'), 'last4');
		const notes = v.optionalString(f.get('notes'), 'notes', { max: 2000 });
		if (last4Raw && !/^\d{4}$/.test(last4Raw)) {
			v.addError('last4', 'last4 must be exactly 4 digits');
		}
		if (!v.ok()) {
			return fail(400, {
				error: v.formMessage(),
				errors: v.formErrors(),
				values: {
					nickname: String(f.get('nickname') || '').trim(),
					network: String(f.get('network') || ''),
					last4: last4Raw && last4Raw.length <= 4 ? last4Raw : '',
					notes: String(f.get('notes') || '').trim()
				}
			});
		}
		updateCard(id, u.id, {
			nickname: nickname!,
			network: network!,
			last4: sanitizeLast4(last4Raw),
			notes
		});
		logAudit(u.id, 'card_update', 'card', id);
		throw redirect(303, '/cards');
	},
	addBenefit: async ({ params, request, locals, getClientAddress }) => {
		const u = requireUser(locals);
		const cardId = requirePositiveId(params.id);

		const limit = checkRateLimit(getClientAddress(), 'cards:addBenefit');
		if (!limit.allowed) {
			return fail(429, { error: 'Too many attempts. Try again later.', retryAfter: limit.retryAfter });
		}

		const f = await request.formData();

		const templateIdRaw = f.get('templateId');
		let templateId: number | undefined;
		if (templateIdRaw) {
			const templateResult = positiveIdFromForm(templateIdRaw, 'templateId');
			if (!templateResult.ok) return fail(400, { error: templateResult.error });
			templateId = templateResult.value;
		}

		let template: ReturnType<typeof getBenefitTemplate> | null = null;
		if (templateId != null) {
			template = getBenefitTemplate(templateId);
			if (!template) return fail(404, { error: 'Template not found' });
		}

		const v = new Validator();
		const notes = v.optionalString(f.get('notes'), 'notes', { max: 2000 });
		const postedBenefitType = String(f.get('benefitType') ?? '').trim();
		const coverageRaw = f.get('coverageAmount');
		let benefitType: string | undefined;
		let coverageAmount: number | null = null;
		let currencyValue: string | undefined;

		// Template id alone (no posted benefit type) copies the template. A posted
		// benefit type is an editable override of that template.
		if (template && !postedBenefitType) {
			if (!v.ok()) {
				return fail(400, {
					error: v.formMessage(),
					errors: v.formErrors(),
					values: {
						benefitType: template.benefitType,
						coverageAmount:
							template.coverageAmount != null ? (template.coverageAmount / 100).toFixed(2) : '',
						currency: template.currency,
						notes: String(f.get('notes') || '').trim()
					}
				});
			}
			benefitType = template.benefitType;
			coverageAmount = template.coverageAmount ?? null;
			currencyValue = template.currency;
		} else {
			benefitType = v.enumValue(f.get('benefitType'), allowedBenefitTypes, 'benefitType');
			coverageAmount = parseCoverageAmount(coverageRaw, v);
			const currencyResult = currency(f.get('currency'), 'currency');
			if (!currencyResult.ok) {
				v.addError('currency', currencyResult.error);
			} else {
				currencyValue = currencyResult.value;
			}
			if (!v.ok()) {
				return fail(400, {
					error: v.formMessage(),
					errors: v.formErrors(),
					values: {
						benefitType,
						coverageAmount: String(coverageRaw ?? ''),
						currency: String(f.get('currency') || ''),
						notes: String(f.get('notes') || '').trim()
					}
				});
			}
		}

		const storedNotes = template && !postedBenefitType ? notes ?? template.description ?? undefined : notes;
		const benefit = createCardBenefit(u.id, cardId, {
			benefitType: benefitType!,
			coverageAmount: coverageAmount ?? undefined,
			currency: currencyValue,
			notes: storedNotes
		});
		logAudit(u.id, 'card_benefit_create', 'card_benefit', benefit.id);
		throw redirect(303, `/cards/${cardId}/edit`);
	},
	updateBenefit: async ({ params, request, locals, getClientAddress }) => {
		const u = requireUser(locals);
		const cardId = requirePositiveId(params.id);

		const limit = checkRateLimit(getClientAddress(), 'cards:updateBenefit');
		if (!limit.allowed) {
			return fail(429, { error: 'Too many attempts. Try again later.', retryAfter: limit.retryAfter });
		}

		const f = await request.formData();
		const idResult = positiveIdFromForm(f.get('id'), 'id');
		if (!idResult.ok) return fail(400, { error: idResult.error });
		if (!getCardById(cardId, u.id)) throw error(404, 'Not found');

		const v = new Validator();
		const benefitType = v.enumValue(f.get('benefitType'), allowedBenefitTypes, 'benefitType');
		const coverageRaw = f.get('coverageAmount');
		const coverageAmount = parseCoverageAmount(coverageRaw, v);
		const currencyResult = currency(f.get('currency'), 'currency');
		let currencyValue: string | undefined;
		if (!currencyResult.ok) {
			v.addError('currency', currencyResult.error);
		} else {
			currencyValue = currencyResult.value;
		}
		const notes = v.optionalString(f.get('notes'), 'notes', { max: 2000 });
		if (!v.ok()) {
			return fail(400, {
				error: v.formMessage(),
				errors: v.formErrors(),
				values: {
					id: idResult.value,
					benefitType,
					coverageAmount: String(coverageRaw ?? ''),
					currency: String(f.get('currency') || ''),
					notes
				}
			});
		}
		updateCardBenefit(idResult.value, cardId, {
			benefitType: benefitType!,
			coverageAmount,
			currency: currencyValue,
			notes
		});
		logAudit(u.id, 'card_benefit_update', 'card_benefit', idResult.value);
		throw redirect(303, `/cards/${cardId}/edit`);
	},
	deleteBenefit: async ({ params, request, locals, getClientAddress }) => {
		const u = requireUser(locals);
		const cardId = requirePositiveId(params.id);

		const limit = checkRateLimit(getClientAddress(), 'cards:deleteBenefit');
		if (!limit.allowed) {
			return fail(429, { error: 'Too many attempts. Try again later.', retryAfter: limit.retryAfter });
		}

		const f = await request.formData();
		const idResult = positiveIdFromForm(f.get('id'), 'id');
		if (!idResult.ok) return fail(400, { error: idResult.error });
		if (!getCardById(cardId, u.id)) throw error(404, 'Not found');
		deleteCardBenefit(idResult.value, cardId);
		logAudit(u.id, 'card_benefit_delete', 'card_benefit', idResult.value);
		throw redirect(303, `/cards/${cardId}/edit`);
	}
};
