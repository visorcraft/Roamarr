import { DateTime } from 'luxon';
import { fail } from '@sveltejs/kit';
import { m } from '$lib/paraglide/messages';

type FieldErrors = Record<string, string>;
type CatalogMessage = { text: string; render: () => string };
type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string };

export function sanitizeLast4(raw?: string): string | null {
	if (!raw) return null;
	const digits = raw.replace(/\D/g, '').slice(-4);
	return digits || null;
}

/**
 * `errors` always holds the English messages, so JSON API, MCP and import
 * callers that read it keep returning English whatever the browser language.
 * Form actions return `formFail(v)` instead, which renders the same errors
 * from the message catalog in the request's locale.
 */
export class Validator {
	errors: FieldErrors = {};
	private catalog: Record<string, CatalogMessage> = {};

	private set(field: string, text: string, render: () => string): void {
		this.errors[field] = text;
		this.catalog[field] = { text, render };
	}

	/** Field errors for a form response, from the catalog in the request's locale. */
	formErrors(): FieldErrors {
		const out: FieldErrors = {};
		for (const [field, text] of Object.entries(this.errors)) {
			const entry = this.catalog[field];
			// A message written straight into `errors` (or via addError) has no catalog entry: keep it.
			out[field] = entry && entry.text === text ? entry.render() : text;
		}
		return out;
	}

	ok(): boolean {
		return Object.keys(this.errors).length === 0;
	}

	failMessage(): string {
		return 'Please fix the highlighted fields.';
	}

	/** `failMessage()` from the catalog in the request's locale, for form responses. */
	formMessage(): string {
		return m.validation_error_fix_fields();
	}

	requiredString(raw: unknown, field: string, opts?: { max?: number }): string | undefined {
		const v = typeof raw === 'string' ? raw.trim() : '';
		if (!v) {
			this.set(field, `${field} is required`, () => m.validation_error_required({ field }));
		} else if (opts?.max != null && v.length > opts.max) {
			this.set(field, `${field} must be at most ${opts.max} characters`, () => m.validation_error_too_long({ field, max: String(opts.max) }));
		}
		return v || undefined;
	}

	optionalString(raw: unknown, field: string, opts?: { max?: number }): string | undefined {
		if (raw == null || raw === '') return undefined;
		if (typeof raw !== 'string') {
			this.set(field, `${field} must be a string`, () => m.validation_error_not_text({ field }));
			return undefined;
		}
		const v = raw.trim();
		if (opts?.max != null && v.length > opts.max) {
			this.set(field, `${field} must be at most ${opts.max} characters`, () => m.validation_error_too_long({ field, max: String(opts.max) }));
		}
		return v || undefined;
	}

	enumValue<T extends string>(raw: unknown, allowed: readonly T[], field: string): T | undefined {
		const v = typeof raw === 'string' ? raw : '';
		if (!allowed.includes(v as T)) {
			this.set(field, `${field} must be one of: ${allowed.join(', ')}`, () => m.validation_error_one_of({ field, allowed: allowed.join(', ') }));
			return undefined;
		}
		return v as T;
	}

	timezone(raw: unknown, field: string): string | undefined {
		const v = typeof raw === 'string' ? raw.trim() : '';
		if (!v) {
			this.set(field, `${field} is required`, () => m.validation_error_required({ field }));
			return undefined;
		}
		if (!DateTime.now().setZone(v).isValid) {
			this.set(field, `${field} must be a valid IANA timezone`, () => m.validation_error_timezone({ field }));
			return undefined;
		}
		return v;
	}

	date(raw: unknown, field: string): string | undefined {
		const v = typeof raw === 'string' ? raw.trim() : '';
		if (!v) return undefined;
		const dt = DateTime.fromISO(v, { zone: 'utc' });
		if (!dt.isValid || dt.toFormat('yyyy-MM-dd') !== v) {
			this.set(field, `${field} must be a valid date (YYYY-MM-DD)`, () => m.validation_error_date({ field }));
			return undefined;
		}
		return v;
	}

	requiredDate(raw: unknown, field: string): string | undefined {
		const v = this.date(raw, field);
		if (v == null && !this.errors[field]) {
			this.set(field, `${field} is required`, () => m.validation_error_required({ field }));
		}
		return v;
	}

	dateTime(raw: unknown, field: string): string | undefined {
		const v = typeof raw === 'string' ? raw.trim() : '';
		if (!v) return undefined;
		const dt = DateTime.fromISO(v);
		if (!dt.isValid) {
			this.set(field, `${field} must be a valid datetime`, () => m.validation_error_datetime({ field }));
			return undefined;
		}
		return v;
	}

	requiredDateTime(raw: unknown, field: string): string | undefined {
		const v = this.dateTime(raw, field);
		if (v == null && !this.errors[field]) {
			this.set(field, `${field} is required`, () => m.validation_error_required({ field }));
		}
		return v;
	}

	positiveId(raw: unknown, field: string): number | undefined {
		if (raw == null || raw === '') {
			this.set(field, `${field} is required`, () => m.validation_error_required({ field }));
			return undefined;
		}
		const n = Number(raw);
		if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) {
			this.set(field, `${field} must be a positive integer`, () => m.validation_error_positive_integer({ field }));
			return undefined;
		}
		return n;
	}

	countryCode(raw: unknown, field: string): string | undefined {
		const v = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
		if (!/^[A-Z]{2}$/.test(v)) {
			this.set(field, `${field} must be a 2-letter country code`, () => m.validation_error_country_code({ field }));
			return undefined;
		}
		return v;
	}

	currency(raw: unknown, field: string): string | undefined {
		const result = currency(typeof raw === 'string' ? raw : null, field);
		if (!result.ok) {
			this.set(field, result.error, () => m.validation_error_currency({ field }));
			return undefined;
		}
		return result.value;
	}

	latitude(raw: unknown, field: string): number | undefined {
		const n = Number(raw);
		if (!Number.isFinite(n) || n < -90 || n > 90) {
			this.set(field, `${field} must be a valid latitude`, () => m.validation_error_latitude({ field }));
			return undefined;
		}
		return n;
	}

	longitude(raw: unknown, field: string): number | undefined {
		const n = Number(raw);
		if (!Number.isFinite(n) || n < -180 || n > 180) {
			this.set(field, `${field} must be a valid longitude`, () => m.validation_error_longitude({ field }));
			return undefined;
		}
		return n;
	}

	dateRange(
		start: string | undefined,
		end: string | undefined,
		startField = 'startDate',
		endField = 'endDate'
	): void {
		if (start == null || end == null) return;
		if (start > end) {
			this.set(startField, `${startField} must be on or before ${endField}`, () => m.validation_error_date_order({ startField, endField }));
		}
	}

	addError(field: string, message: string): void {
		this.errors[field] = message;
		delete this.catalog[field];
	}
}

export function positiveIdFromForm(raw: FormDataEntryValue | null, field: string): ValidationResult<number> {
	const str = String(raw ?? '').trim();
	const n = Number(str);
	if (!str || !Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) {
		return { ok: false, error: `${field} must be a positive integer` };
	}
	return { ok: true, value: n };
}

export function httpUrl(raw: FormDataEntryValue | null, field: string): ValidationResult<string> {
	const str = String(raw ?? '').trim();
	try {
		const url = new URL(str);
		if (url.protocol !== 'http:' && url.protocol !== 'https:') {
			return { ok: false, error: `${field} must be an http or https URL` };
		}
		return { ok: true, value: str };
	} catch {
		return { ok: false, error: `${field} must be a valid URL` };
	}
}

export function currency(raw: FormDataEntryValue | null, field: string): ValidationResult<string> {
	const str = String(raw ?? '').trim().toUpperCase();
	if (!/^[A-Z]{3}$/.test(str)) {
		return { ok: false, error: `${field} must be a 3-letter currency code` };
	}
	return { ok: true, value: str };
}

export function nonNegativeInteger(n: number): boolean {
	return Number.isInteger(n) && n >= 0;
}

/** Form action failure with the errors in the request's locale; `extra` adds fields such as `values`. */
export function formFail<T extends Record<string, unknown> = Record<never, never>>(validator: Validator, extra?: T) {
	return fail(400, {
		...(extra as T),
		error: validator.formMessage(),
		errors: validator.formErrors()
	});
}
