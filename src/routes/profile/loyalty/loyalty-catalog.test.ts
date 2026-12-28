import { describe, it, expect, vi } from 'vitest';
import { render } from 'svelte/server';
import { m } from '$lib/paraglide/messages';
import NewProgramPage from './new/+page.svelte';
import EditProgramPage from './[id]/edit/+page.svelte';

vi.mock('$app/forms', () => ({ enhance: () => {} }));
vi.mock('$app/navigation', () => ({ goto: () => {} }));

const withoutComments = (html: string) => html.replace(/<!--[\s\S]*?-->/g, '');

describe('loyalty pages catalog', () => {
	const expectedMessages: Record<string, string> = {
		page_title_loyalty: 'Loyalty programs',
		page_title_loyalty_new: 'Add loyalty program',
		page_title_loyalty_edit: 'Edit loyalty program',
		loyalty_subtitle: 'Frequent-flyer and rewards balances. Update the balance to track when you last checked.',
		loyalty_col_program: 'Program',
		loyalty_col_last_updated: 'Last updated',
		loyalty_never: 'Never',
		loyalty_time_just_now: 'just now',
		loyalty_action_copy_membership_number: 'Copy membership number',
		loyalty_action_update_balance: 'Update balance',
		loyalty_action_edit: 'Edit',
		loyalty_action_delete: 'Delete',
		loyalty_delete_title: 'Delete program',
		loyalty_delete_failed: 'Delete failed.',
		loyalty_copy_missing: 'No membership number saved for this program.',
		loyalty_copy_failed: 'Could not copy membership number to clipboard.',
		loyalty_copy_done: 'Membership number copied.',
		loyalty_balance_invalid: 'Balance must be a non-negative integer.',
		loyalty_balance_updated: 'Balance updated.',
		loyalty_balance_update_failed: 'Failed to update balance.',
		loyalty_add: 'Add program',
		loyalty_empty: 'No loyalty programs saved yet.',
		loyalty_balance_save: 'Save balance',
		loyalty_new_subtitle: 'Track a frequent-flyer or rewards program and its current balance.',
		loyalty_new_submit: 'Add program',
		loyalty_edit_submit: 'Save program',
		loyalty_program_name_label: 'Program name',
		loyalty_program_name_placeholder: 'e.g. United MileagePlus',
		loyalty_membership_number_label: 'Membership number',
		loyalty_membership_number_placeholder: 'Membership number',
		loyalty_balance_label: 'Balance',
		loyalty_balance_placeholder: '0',
		loyalty_balance_updated_at_label: 'Balance last updated',
		loyalty_balance_updated_at_help:
			'Saving with a changed balance stamps this timestamp. Use it to remember when you last checked.',
		loyalty_notes_label: 'Notes',
		loyalty_notes_placeholder: 'Optional notes',
		loyalty_error_balance_negative: 'Balance cannot be negative',
		loyalty_error_balance_format: 'Balance must be a non-negative integer',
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

	it('messages with a program name interpolate it', () => {
		expect(m.loyalty_delete_confirm({ name: 'United' })).toBe('Delete United? This cannot be undone.');
		expect(m.loyalty_balance_dialog_title({ name: 'United' })).toBe('Update balance — United');
	});

	it.each([
		['minutes', m.loyalty_time_minutes_ago, '5m ago'],
		['hours', m.loyalty_time_hours_ago, '5h ago'],
		['days', m.loyalty_time_days_ago, '5d ago'],
		['months', m.loyalty_time_months_ago, '5mo ago'],
		['years', m.loyalty_time_years_ago, '5y ago']
	] as const)('relative time in %s for 5', (_unit, fn, expected) => {
		expect(fn({ count: 5 })).toBe(expected);
	});

	it('add page renders its strings from the catalog', () => {
		const body = withoutComments(render(NewProgramPage, { props: { data: {} as never } }).body);
		for (const text of [
			'>Add loyalty program</h1>',
			'>Track a frequent-flyer or rewards program and its current balance.</p>',
			'placeholder="e.g. United MileagePlus"',
			'placeholder="Optional notes"'
		]) {
			expect(body).toContain(text);
		}
		expect(body).toMatch(/>\s*Add program\s*<\/button>/);
		expect(body).toMatch(/>\s*Cancel\s*<\/button>/);
	});

	it('edit page renders its strings from the catalog, Never for a balance never updated', () => {
		const program = {
			id: 1,
			programName: 'United',
			membershipNumber: 'UA1',
			balance: 10,
			balanceUpdatedAt: null,
			notes: null
		};
		const body = withoutComments(render(EditProgramPage, { props: { data: { program } as never } }).body);
		expect(body).toContain('>Edit loyalty program</h1>');
		expect(body).toContain('>Balance last updated</label>');
		expect(body).toMatch(/id="balanceUpdatedAt"[^>]*value="Never"|value="Never"[^>]*id="balanceUpdatedAt"/);
		expect(body).toMatch(/>\s*Saving with a changed balance stamps this timestamp\. Use it to remember when you last checked\.\s*</);
		expect(body).toMatch(/>\s*Save program\s*<\/button>/);
	});
});
