import { error, fail, redirect, type RequestEvent } from '@sveltejs/kit';
import * as usersRepo from './repositories/usersRepo';
import * as expensesRepo from './repositories/expensesRepo';
import { withTripAction } from './actions';
import { requireEditableTrip } from './ownership';
import { Validator } from './validation';
import { logAudit } from './audit';
import { publishTripChanged } from './eventBus';

export const BUDGET_CATEGORIES = ['lodging', 'transport', 'food', 'activities', 'other'] as const;
type BudgetCategory = (typeof BUDGET_CATEGORIES)[number];
type BudgetAlertLevel = 'ok' | 'near' | 'over';

interface BudgetWithSpent {
	category: BudgetCategory;
	amount: number | null;
	currency: string;
	spent: number;
	remaining: number | null;
	alert: BudgetAlertLevel;
	unconvertedCount: number;
}

interface BudgetExpense {
	amount: number;
	currency?: string | null;
	category?: string | null;
	baseAmount?: number | null;
	exchangeRate?: number | null;
}

function assertCategory(category: string): BudgetCategory {
	if (!BUDGET_CATEGORIES.includes(category as BudgetCategory)) {
		throw error(400, `Invalid budget category: ${category}`);
	}
	return category as BudgetCategory;
}

function assertAmount(amount: number): number {
	if (!Number.isFinite(amount) || !Number.isInteger(amount) || amount <= 0) {
		throw error(400, 'Budget amount must be positive');
	}
	return amount;
}

function normalizeCurrency(currency: string | null | undefined): string {
	const normalized = (currency ?? 'USD').trim().toUpperCase();
	return /^[A-Z]{3}$/.test(normalized) ? normalized : 'USD';
}

function assertCurrency(currency: string): string {
	const normalized = normalizeCurrency(currency);
	if (normalized !== currency.trim().toUpperCase()) {
		throw error(400, 'Currency must be a 3-letter currency code');
	}
	return normalized;
}

function parseCurrencyAmount(raw: FormDataEntryValue | null): number | undefined {
	const value = String(raw ?? '').trim();
	if (!/^\d+(\.\d{1,2})?$/.test(value)) return undefined;
	const [whole, fraction = ''] = value.split('.');
	const dollars = Number(whole);
	if (!Number.isSafeInteger(dollars)) return undefined;
	const cents = Number(fraction.padEnd(2, '0'));
	const total = dollars * 100 + cents;
	return total > 0 && Number.isSafeInteger(total) ? total : undefined;
}

function bucketForExpense(expense: BudgetExpense): BudgetCategory {
	const c = expense.category;
	if (c && BUDGET_CATEGORIES.includes(c as BudgetCategory)) return c as BudgetCategory;
	return 'other';
}

function computeAlert(spent: number, amount: number | null): BudgetAlertLevel {
	if (amount == null) return 'ok';
	if (spent >= amount) return 'over';
	if (spent >= amount * 0.8) return 'near';
	return 'ok';
}

export function setBudget(tripId: number, category: BudgetCategory, amount: number, currency = 'USD') {
	assertCategory(category);
	assertAmount(amount);
	const normalizedCurrency = assertCurrency(currency);

	const existing = expensesRepo.getBudgetCategoryByTripAndCategory(tripId, category);
	const row = existing
		? expensesRepo.updateBudgetCategory(existing.id, { amount, currency: normalizedCurrency })!
		: expensesRepo.createBudgetCategory({ tripId, category, amount, currency: normalizedCurrency });
	publishTripChanged(tripId);
	return row;
}

export function deleteBudget(tripId: number, category: BudgetCategory): boolean {
	assertCategory(category);
	const existing = expensesRepo.getBudgetCategoryByTripAndCategory(tripId, category);
	if (!existing) return false;
	if (!expensesRepo.deleteBudgetCategory(existing.id)) return false;
	publishTripChanged(tripId);
	return true;
}

export function listBudgetsWithSpent(
	tripId: number,
	expenses: readonly BudgetExpense[],
	fallbackCurrency = 'USD'
): BudgetWithSpent[] {
	const defaultCurrency = normalizeCurrency(fallbackCurrency);
	const rows = expensesRepo.listBudgetCategoriesForTrip(tripId);
	const capByCategory = new Map<BudgetCategory, { amount: number; currency: string }>();
	for (const r of rows) {
		if (BUDGET_CATEGORIES.includes(r.category as BudgetCategory)) {
			capByCategory.set(r.category as BudgetCategory, {
				amount: r.amount,
				currency: normalizeCurrency(r.currency)
			});
		}
	}

	const spentByCategory = new Map<BudgetCategory, number>();
	const unconvertedByCategory = new Map<BudgetCategory, number>();
	for (const e of expenses) {
		const bucket = bucketForExpense(e);
		const capCurrency = capByCategory.get(bucket)?.currency ?? defaultCurrency;
		const expenseCurrency = normalizeCurrency(e.currency ?? defaultCurrency);
		if (expenseCurrency === capCurrency) {
			spentByCategory.set(bucket, (spentByCategory.get(bucket) ?? 0) + e.amount);
		} else if (
			capCurrency === defaultCurrency &&
			e.exchangeRate != null &&
			e.exchangeRate !== 10000 &&
			e.baseAmount != null
		) {
			spentByCategory.set(bucket, (spentByCategory.get(bucket) ?? 0) + e.baseAmount);
		} else {
			unconvertedByCategory.set(bucket, (unconvertedByCategory.get(bucket) ?? 0) + 1);
		}
	}

	return BUDGET_CATEGORIES.map((category) => {
		const cap = capByCategory.get(category);
		const amount = cap?.amount ?? null;
		const currency = cap?.currency ?? defaultCurrency;
		const spent = spentByCategory.get(category) ?? 0;
		const remaining = amount != null ? amount - spent : null;
		return {
			category,
			amount,
			currency,
			spent,
			remaining,
			alert: computeAlert(spent, amount),
			unconvertedCount: unconvertedByCategory.get(category) ?? 0
		};
	});
}

export function setTripBudget(
	userId: number,
	tripId: number,
	category: BudgetCategory,
	amount: number
) {
	const trip = requireEditableTrip(userId, tripId);
	const u = usersRepo.getUserById(userId);
	const row = setBudget(tripId, category, amount, trip.baseCurrency || u?.default_currency || 'USD');
	logAudit(userId, 'set', 'trip_budget_category', row.id, {
		tripId,
		category,
		amount,
		currency: row.currency
	});
	return row;
}

export function deleteTripBudget(userId: number, tripId: number, category: BudgetCategory) {
	requireEditableTrip(userId, tripId);
	const deleted = deleteBudget(tripId, category);
	if (!deleted) return;
	logAudit(userId, 'delete', 'trip_budget_category', tripId, { tripId, category });
}

export async function setBudgetAction(event: RequestEvent) {
	const { user: u, tripId, formData: f } = await withTripAction(event);
	const v = new Validator();
	const category = v.enumValue(f.get('category'), BUDGET_CATEGORIES as readonly string[], 'category');
	const amount = parseCurrencyAmount(f.get('amount'));
	if (amount == null) {
		v.addError('amount', 'Amount must be a positive currency amount');
	}

	if (!v.ok()) {
		return fail(400, { error: v.failMessage(), errors: v.errors });
	}

	setTripBudget(u.id, tripId, category as BudgetCategory, amount!);
	throw redirect(303, `/trips/${tripId}?tab=money#money`);
}

export async function deleteBudgetAction(event: RequestEvent) {
	const { user: u, tripId, formData: f } = await withTripAction(event);
	requireEditableTrip(u.id, tripId);
	const v = new Validator();
	const category = v.enumValue(f.get('category'), BUDGET_CATEGORIES, 'category');
	if (!v.ok() || !category) return fail(400, { error: v.failMessage(), errors: v.errors });

	deleteTripBudget(u.id, tripId, category);
	throw redirect(303, `/trips/${tripId}?tab=money#money`);
}
