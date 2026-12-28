import { describe, it, expect } from 'vitest';
import { m } from '$lib/paraglide/messages';

describe('insurance pages catalog', () => {
	const expectedMessages: Record<string, string> = {
		insurance_title: 'Insurance policies',
		insurance_subtitle: 'Travel insurance providers, coverage, and linked trips.',
		insurance_filter_from: 'From',
		insurance_filter_to: 'To',
		insurance_badge_expired: 'Expired',
		insurance_badge_expiring_soon: 'Expiring soon',
		insurance_col_provider: 'Provider',
		insurance_col_coverage: 'Coverage',
		insurance_col_trip: 'Trip',
		insurance_col_start: 'Start',
		insurance_col_end: 'End',
		insurance_action_copy_policy_number: 'Copy policy number',
		insurance_action_edit: 'Edit',
		insurance_action_delete: 'Delete',
		insurance_delete_title: 'Delete policy',
		insurance_delete_failed: 'Delete failed.',
		insurance_copy_missing: 'No policy number saved for this policy.',
		insurance_copy_failed: 'Could not copy policy number to clipboard.',
		insurance_copy_done: 'Policy number copied.',
		insurance_add: 'Add policy',
		insurance_empty: 'No insurance policies saved yet.',
		insurance_new_title: 'Add policy',
		insurance_new_subtitle: 'Save a travel insurance policy and link it to a trip.',
		insurance_new_submit: 'Add policy',
		insurance_edit_title: 'Edit policy',
		insurance_edit_submit: 'Save policy',
		insurance_provider_label: 'Provider',
		insurance_provider_placeholder: 'e.g. Allianz',
		insurance_policy_number_label: 'Policy number',
		insurance_policy_number_placeholder: 'Policy number',
		insurance_coverage_summary_label: 'Coverage summary',
		insurance_coverage_summary_placeholder: "What's covered",
		insurance_coverage_amount_label: 'Coverage amount',
		insurance_coverage_amount_placeholder: '0.00',
		insurance_currency_label: 'Currency',
		insurance_currency_placeholder: 'USD',
		insurance_trip_label: 'Trip',
		insurance_no_trip: 'No trip',
		insurance_start_date_label: 'Start date',
		insurance_end_date_label: 'End date',
		insurance_notes_label: 'Notes',
		insurance_notes_placeholder: 'Optional notes',
		insurance_error_coverage_negative: 'Coverage amount cannot be negative',
		insurance_error_coverage_format: 'Coverage amount must be a number with up to two decimal places',
		insurance_error_coverage_too_large: 'Coverage amount is too large',
		common_cancel: 'Cancel',
		common_error_rate_limited: 'Too many attempts. Try again later.'
	};

	it.each(Object.entries(expectedMessages))(
		'catalog message %s matches the English string',
		(key, expected) => {
			const fn = (m as Record<string, (i?: unknown) => string>)[key];
			expect(typeof fn).toBe('function');
			expect(fn()).toBe(expected);
		}
	);

	it('insurance_delete_confirm matches the English string', () => {
		expect(m.insurance_delete_confirm({ provider: 'Allianz' })).toBe(
			'Delete Allianz? This cannot be undone.'
		);
	});
});
