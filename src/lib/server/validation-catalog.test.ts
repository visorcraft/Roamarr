import { describe, it, expect } from 'vitest';
import { Validator, formFail } from './validation';

// `errors` is what JSON API, MCP and import callers read, and it must stay English.
// `formErrors()`, `formMessage()` and `formFail()` read the message catalog instead.
describe('Validator messages for forms vs API', () => {
	it('keeps English in errors and renders the same form errors from the catalog', () => {
		const v = new Validator();
		v.requiredString('', 'name');
		v.optionalString('x'.repeat(5), 'notes', { max: 2 });
		v.enumValue('secret', ['private', 'public'] as const, 'visibility');
		v.dateRange('2026-02-01', '2026-01-01');
		v.currency('US', 'currency');

		const english = {
			name: 'name is required',
			notes: 'notes must be at most 2 characters',
			visibility: 'visibility must be one of: private, public',
			startDate: 'startDate must be on or before endDate',
			currency: 'currency must be a 3-letter currency code'
		};
		expect(v.errors).toEqual(english);
		expect(v.formErrors()).toEqual(english);
		expect(v.failMessage()).toBe('Please fix the highlighted fields.');
		expect(v.formMessage()).toBe('Please fix the highlighted fields.');
	});

	it('passes messages without a catalog entry through unchanged', () => {
		const v = new Validator();
		v.addError('last4', 'last4 must be exactly 4 digits');
		v.requiredString('', 'name');
		v.addError('name', 'Name is taken');
		v.requiredString('', 'title');
		v.errors.title = 'title written directly';

		expect(v.formErrors()).toEqual({
			last4: 'last4 must be exactly 4 digits',
			name: 'Name is taken',
			title: 'title written directly'
		});
	});

	it('formFail returns the form messages and keeps extra fields', () => {
		const v = new Validator();
		v.requiredString('', 'name');
		const res = formFail(v, { values: { name: '' } });
		expect(res.status).toBe(400);
		expect(res.data).toEqual({
			values: { name: '' },
			error: 'Please fix the highlighted fields.',
			errors: { name: 'name is required' }
		});
	});
});
