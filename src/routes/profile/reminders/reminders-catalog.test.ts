import { describe, it, expect } from 'vitest';
import { m } from '$lib/paraglide/messages';

describe('reminders pages catalog', () => {
	const expectedMessages: Record<string, string> = {
		reminders_kind_flight_checkin: 'Flight check-in',
		reminders_kind_document_expiry: 'Document expiry',
		reminders_kind_custom: 'Custom',
		reminders_kind_mail_hold: 'Mail hold',
		reminders_ref_trip: 'Trip',
		reminders_ref_segment: 'Segment',
		reminders_ref_document: 'Document',
		reminders_ref_mail_hold: 'Mail hold',
		reminders_status_pending: 'Pending',
		reminders_status_sending: 'Sending',
		reminders_status_sent: 'Sent',
		reminders_unnamed: '(unnamed)',
		reminders_trip_label: 'Trip (optional)',
		reminders_trip_placeholder: 'Search trips by name or destination',
		reminders_document_label: 'Document (optional)',
		reminders_document_placeholder: 'Search documents by type',
		reminders_name_label: 'Name',
		reminders_when_label: 'When',
		reminders_description_label: 'Description',
		reminders_description_placeholder: 'Optional notes',
		reminders_title: 'Reminders',
		reminders_subtitle: 'Scheduled alerts for trips, flights, and travel documents.',
		reminders_filter_from: 'From',
		reminders_filter_to: 'To',
		reminders_col_name: 'Reminder',
		reminders_col_for: 'For',
		reminders_col_type: 'Type',
		reminders_col_status: 'Status',
		reminders_col_when: 'When',
		reminders_action_edit: 'Edit',
		reminders_action_delete: 'Delete',
		reminders_delete_title: 'Delete reminder',
		reminders_delete_confirm_unnamed: 'Delete this reminder? This cannot be undone.',
		reminders_delete_failed: 'Delete failed.',
		reminders_add: 'Add reminder',
		reminders_empty: 'No reminders scheduled.',
		reminders_new_title: 'Add reminder',
		reminders_new_subtitle: 'Schedule an alert for a trip or an expiring document.',
		reminders_new_type_label: 'Type',
		reminders_new_type_trip: 'Trip reminder',
		reminders_new_type_document: 'Document reminder',
		reminders_new_name_placeholder_trip: 'e.g. Pack for Tokyo',
		reminders_new_name_placeholder_document: 'e.g. Renew passport',
		reminders_new_submit: 'Add reminder',
		reminders_edit_title: 'Edit reminder',
		reminders_edit_fired_notice_emphasis: 'will not',
		reminders_edit_fired_notice_end:
			'make it fire again — only future-scheduled reminders fire. To fire again, delete this one and create a new reminder.',
		reminders_edit_system_link_trip: 'System-managed link (from a trip). Cannot be re-pointed.',
		reminders_edit_system_link_segment: 'System-managed link (from a segment). Cannot be re-pointed.',
		reminders_edit_system_link_document: 'System-managed link (from a document). Cannot be re-pointed.',
		reminders_edit_system_link_mail_hold: 'System-managed link (from a mail hold). Cannot be re-pointed.',
		reminders_edit_linked_segment: 'Stays linked to this segment. Saving does not change the link.',
		reminders_edit_linked_mail_hold: 'Stays linked to this mail hold. Saving does not change the link.',
		reminders_edit_status_label: 'Status',
		reminders_edit_status_help: 'Status is set by the scheduler. Edits never re-arm a fired reminder.',
		reminders_edit_name_placeholder: 'Reminder name',
		reminders_edit_submit: 'Save reminder',
		common_error_rate_limited: 'Too many attempts. Try again later.',
		reminders_error_type_invalid: 'Pick Trip or Document',
		reminders_error_fire_at_required: 'fireAt is required',
		reminders_error_fire_at_invalid: 'fireAt must be a valid date and time'
	};

	it.each(Object.entries(expectedMessages))(
		'catalog message %s matches the English string',
		(key, expected) => {
			const fn = (m as Record<string, (i?: unknown) => string>)[key];
			expect(typeof fn).toBe('function');
			expect(fn()).toBe(expected);
		}
	);

	it('reminders_delete_confirm_named matches the English string', () => {
		expect(m.reminders_delete_confirm_named({ name: 'Pack bags' })).toBe(
			'Delete "Pack bags"? This cannot be undone.'
		);
	});

	it('reminders_edit_fired_notice_start matches the English string', () => {
		expect(m.reminders_edit_fired_notice_start({ date: 'Dec 1, 2026, 9:00 AM' })).toBe(
			'This reminder already fired on Dec 1, 2026, 9:00 AM. Editing it'
		);
	});
});
