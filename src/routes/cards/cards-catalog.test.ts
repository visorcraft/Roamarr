import { describe, it, expect } from 'vitest';
import { render } from 'svelte/server';
import { m } from '$lib/paraglide/messages';
import CardSelect from '$lib/components/CardSelect.svelte';

describe('cards list, card select and card form errors catalog', () => {
	const expectedMessages: Record<string, string> = {
		page_title_cards: 'Cards',
		cards_list_subtitle: 'Payment cards and their travel benefits.',
		cards_empty: 'No cards saved yet.',
		card_action_add: 'Add card',
		card_action_edit: 'Edit',
		card_action_delete: 'Delete',
		card_delete_title: 'Delete card',
		card_delete_failed: 'Delete failed.',
		card_benefits_none: 'No benefits',
		card_error_last4_format: 'last4 must be exactly 4 digits',
		card_error_template_not_found: 'Template not found',
		card_select_label: 'Linked card',
		card_select_none: 'No card',
		common_other: 'Other',
		common_error_rate_limited: 'Too many attempts. Try again later.',
		common_error_coverage_negative: 'Coverage amount cannot be negative',
		common_error_coverage_format: 'Coverage amount must be a number with up to two decimal places',
		common_error_coverage_too_large: 'Coverage amount is too large'
	};

	it.each(Object.entries(expectedMessages))(
		'catalog message %s matches the English string',
		(key, expected) => {
			const fn = (m as Record<string, (i?: unknown) => string>)[key];
			expect(typeof fn).toBe('function');
			expect(fn()).toBe(expected);
		}
	);

	it('delete confirmation interpolates the card nickname', () => {
		expect(m.card_delete_confirm({ nickname: 'Sapphire' })).toBe(
			'Delete Sapphire? This will also remove all its benefits.'
		);
	});

	it.each([
		[1, '1 benefit'],
		[2, '2 benefits'],
		[11, '11 benefits']
	])('benefit count %i reads %s', (count, expected) => {
		expect(m.card_benefit_count({ count })).toBe(expected);
	});

	it('CardSelect renders its default label and empty option from the catalog', () => {
		const { body } = render(CardSelect, {
			props: { cards: [{ id: 1, nickname: 'Sapphire', network: 'visa', last4: '1234' }], name: 'cardId' }
		});
		expect(body).toContain('>Linked card<');
		expect(body).toMatch(/<option value=""[^>]*>No card<\/option>/);
	});
});
