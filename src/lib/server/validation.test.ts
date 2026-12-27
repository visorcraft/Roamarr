import { test, expect } from 'vitest';
import { Validator, positiveIdFromForm, httpUrl, currency, formFail } from './validation';
import { m } from '$lib/paraglide/messages';

test('requiredString rejects empty, whitespace, non-string, and enforces max', () => {
	const v = new Validator();
	expect(v.requiredString('', 'name')).toBeUndefined();
	expect(v.errors.name).toBe('name is required');

	const v2 = new Validator();
	expect(v2.requiredString('   ', 'name')).toBeUndefined();
	expect(v2.errors.name).toBe('name is required');

	const v3 = new Validator();
	expect(v3.requiredString(null, 'name')).toBeUndefined();
	expect(v3.errors.name).toBe('name is required');

	const v4 = new Validator();
	expect(v4.requiredString('abc', 'name', { max: 2 })).toBe('abc');
	expect(v4.errors.name).toBe('name must be at most 2 characters');

	const v5 = new Validator();
	expect(v5.requiredString('  hello  ', 'name')).toBe('hello');
	expect(v5.ok()).toBe(true);
});

test('optionalString trims and ignores empty', () => {
	const v = new Validator();
	expect(v.optionalString('', 'x')).toBeUndefined();
	expect(v.optionalString('  ', 'x')).toBeUndefined();
	expect(v.optionalString('  hi  ', 'x')).toBe('hi');
	expect(v.optionalString(123 as any, 'x')).toBeUndefined();
	expect(v.errors.x).toBe('x must be a string');
});

test('enumValue validates against allowed values', () => {
	const v = new Validator();
	expect(v.enumValue('private', ['private', 'public'] as const, 'vis')).toBe('private');
	expect(v.enumValue('secret', ['private', 'public'] as const, 'vis')).toBeUndefined();
	expect(v.errors.vis).toBe('vis must be one of: private, public');
});

test('timezone validates IANA zones', () => {
	const v = new Validator();
	expect(v.timezone('America/New_York', 'tz')).toBe('America/New_York');
	expect(v.timezone('Mars/Colony', 'tz')).toBeUndefined();
	expect(v.errors.tz).toBe('tz must be a valid IANA timezone');

	const v2 = new Validator();
	expect(v2.timezone('', 'tz')).toBeUndefined();
	expect(v2.errors.tz).toBe('tz is required');
});

test('date validates YYYY-MM-DD format', () => {
	const v = new Validator();
	expect(v.date('2026-07-01', 'd')).toBe('2026-07-01');
	expect(v.date('', 'd')).toBeUndefined();
	expect(v.date('2026-7-1', 'd')).toBeUndefined();
	expect(v.date('2026-02-30', 'd')).toBeUndefined();
	expect(v.date('2026-07-01T00:00:00Z', 'd')).toBeUndefined();
	expect(v.errors.d).toBe('d must be a valid date (YYYY-MM-DD)');
});

test('requiredDate enforces presence', () => {
	const v = new Validator();
	expect(v.requiredDate('', 'd')).toBeUndefined();
	expect(v.errors.d).toBe('d is required');
});

test('dateTime validates ISO datetimes', () => {
	const v = new Validator();
	expect(v.dateTime('2026-07-01T15:00', 'dt')).toBe('2026-07-01T15:00');
	expect(v.dateTime('', 'dt')).toBeUndefined();
	expect(v.dateTime('not-a-date', 'dt')).toBeUndefined();
	expect(v.errors.dt).toBe('dt must be a valid datetime');
});

test('requiredDateTime enforces presence', () => {
	const v = new Validator();
	expect(v.requiredDateTime('', 'dt')).toBeUndefined();
	expect(v.errors.dt).toBe('dt is required');
});

test('positiveId validates positive integers', () => {
	const v = new Validator();
	expect(v.positiveId('1', 'id')).toBe(1);
	expect(v.positiveId(42, 'id')).toBe(42);
	expect(v.positiveId('0', 'id')).toBeUndefined();
	expect(v.positiveId('-1', 'id')).toBeUndefined();
	expect(v.positiveId('abc', 'id')).toBeUndefined();
	expect(v.positiveId('', 'id')).toBeUndefined();
	expect(v.positiveId('1.5', 'id')).toBeUndefined();
});

test('dateRange checks ordering', () => {
	const v = new Validator();
	v.dateRange('2026-07-01', '2026-07-10');
	expect(v.ok()).toBe(true);

	const v2 = new Validator();
	v2.dateRange('2026-07-10', '2026-07-01');
	expect(v2.errors.startDate).toBe('startDate must be on or before endDate');
});

test('validator collects multiple errors', () => {
	const v = new Validator();
	v.requiredString('', 'name');
	v.enumValue('x', ['a', 'b'] as const, 'type');
	v.timezone('Mars', 'tz');
	expect(v.ok()).toBe(false);
	expect(Object.keys(v.errors)).toHaveLength(3);
});

test('addError attaches custom field errors', () => {
	const v = new Validator();
	v.addError('detailsJson', 'Invalid JSON');
	expect(v.ok()).toBe(false);
	expect(v.errors.detailsJson).toBe('Invalid JSON');
});

test('positiveIdFromForm parses positive integers', () => {
	expect(positiveIdFromForm('42', 'id')).toEqual({ ok: true, value: 42 });
	expect(positiveIdFromForm('1', 'id')).toEqual({ ok: true, value: 1 });
	expect(positiveIdFromForm('0', 'id')).toEqual({ ok: false, error: 'id must be a positive integer' });
	expect(positiveIdFromForm('-1', 'id')).toEqual({ ok: false, error: 'id must be a positive integer' });
	expect(positiveIdFromForm('abc', 'id')).toEqual({ ok: false, error: 'id must be a positive integer' });
	expect(positiveIdFromForm(null, 'id')).toEqual({ ok: false, error: 'id must be a positive integer' });
	expect(positiveIdFromForm('', 'id')).toEqual({ ok: false, error: 'id must be a positive integer' });
});

test('httpUrl accepts http/https URLs', () => {
	expect(httpUrl('https://example.com', 'url')).toEqual({ ok: true, value: 'https://example.com' });
	expect(httpUrl('http://localhost:3000', 'url')).toEqual({ ok: true, value: 'http://localhost:3000' });
	expect(httpUrl('example.com', 'url')).toEqual({ ok: false, error: 'url must be a valid URL' });
	expect(httpUrl('ftp://files.example.com', 'url')).toEqual({ ok: false, error: 'url must be an http or https URL' });
	expect(httpUrl('', 'url')).toEqual({ ok: false, error: 'url must be a valid URL' });
});

test('currency accepts 3-letter codes', () => {
	expect(currency('USD', 'currency')).toEqual({ ok: true, value: 'USD' });
	expect(currency('eur', 'currency')).toEqual({ ok: true, value: 'EUR' });
	expect(currency('US', 'currency')).toEqual({ ok: false, error: 'currency must be a 3-letter currency code' });
	expect(currency('USDD', 'currency')).toEqual({ ok: false, error: 'currency must be a 3-letter currency code' });
	expect(currency('', 'currency')).toEqual({ ok: false, error: 'currency must be a 3-letter currency code' });
});

test('Validator.currency normalizes valid codes and records the parser message', () => {
	const v = new Validator();
	expect(v.currency(' eur ', 'currency')).toBe('EUR');
	expect(v.ok()).toBe(true);
	expect(v.currency('US', 'currency')).toBeUndefined();
	expect(v.currency(null, 'other')).toBeUndefined();
	expect(v.errors).toEqual({
		currency: 'currency must be a 3-letter currency code',
		other: 'other must be a 3-letter currency code'
	});
});

test('formFail returns fail payload', () => {
	const v = new Validator();
	v.requiredString('', 'name');
	const result = formFail(v);
	expect(result.status).toBe(400);
	expect(result.data).toMatchObject({ error: 'Please fix the highlighted fields.', errors: { name: 'name is required' } });
});

test('validation catalog messages render the English Validator wording', () => {
	expect(m.validation_error_fix_fields()).toBe('Please fix the highlighted fields.');
	expect(m.validation_error_required({ field: 'name' })).toBe('name is required');
	expect(m.validation_error_too_long({ field: 'name', max: '200' })).toBe('name must be at most 200 characters');
	expect(m.validation_error_not_text({ field: 'x' })).toBe('x must be a string');
	expect(m.validation_error_one_of({ field: 'vis', allowed: 'private, public' })).toBe('vis must be one of: private, public');
	expect(m.validation_error_timezone({ field: 'tz' })).toBe('tz must be a valid IANA timezone');
	expect(m.validation_error_date({ field: 'd' })).toBe('d must be a valid date (YYYY-MM-DD)');
	expect(m.validation_error_datetime({ field: 'dt' })).toBe('dt must be a valid datetime');
	expect(m.validation_error_positive_integer({ field: 'id' })).toBe('id must be a positive integer');
	expect(m.validation_error_country_code({ field: 'cc' })).toBe('cc must be a 2-letter country code');
	expect(m.validation_error_currency({ field: 'currency' })).toBe('currency must be a 3-letter currency code');
	expect(m.validation_error_latitude({ field: 'lat' })).toBe('lat must be a valid latitude');
	expect(m.validation_error_longitude({ field: 'lng' })).toBe('lng must be a valid longitude');
	expect(m.validation_error_date_order({ startField: 'startDate', endField: 'endDate' })).toBe(
		'startDate must be on or before endDate'
	);
});
