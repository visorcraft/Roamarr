import { test, expect, vi, beforeEach } from 'vitest';

const ctx = vi.hoisted(() => ({ kit: null as never }));
vi.mock('./db', async () => {
	const { freshDb } = await import('../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

import {
	BUDGET_CATEGORIES,
	setBudget,
	deleteBudget,
	listBudgetsWithSpent,
	setTripBudget,
	deleteTripBudget
} from './tripBudgets';
import { tripBudgetCategories, auditLogs, trips, users } from './db/mongrelSchema';
import { eq, and, type KitDatabase } from '@visorcraft/mongreldb-kit';
import { makeSyncedUser, makeSyncedTrip } from '../../../tests/helpers';
import { subscribeUser, currentTripRev, type LiveEvent } from './eventBus';

function getKit(): KitDatabase {
	return (ctx as { kit: KitDatabase }).kit;
}

beforeEach(() => {
	const kit = getKit();
	kit.deleteFrom(tripBudgetCategories).executeSync();
	kit.deleteFrom(auditLogs).executeSync();
	kit.deleteFrom(trips).executeSync();
	kit.deleteFrom(users).executeSync();
});

test('setBudget upserts and listBudgetsWithSpent returns spent and remaining', () => {
	const kit = getKit();
	const u = makeSyncedUser(kit, { email: 'b1@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeSyncedTrip(kit, { ownerId: u.id, name: 'T' });

	setBudget(t.id, 'food', 10000, 'EUR');
	setBudget(t.id, 'lodging', 50000);

	const expenses = [
		{ amount: 8000, currency: 'EUR', category: 'food' },
		{ amount: 2000, currency: 'EUR', category: 'food' },
		{ amount: 9999, currency: 'USD', category: 'food' },
		{ amount: 10000, currency: 'USD', category: 'lodging' },
		{ amount: 3000, currency: 'USD' } // uncategorized -> other
	];

	const budgets = listBudgetsWithSpent(t.id, expenses);
	const food = budgets.find((b) => b.category === 'food')!;
	const lodging = budgets.find((b) => b.category === 'lodging')!;
	const other = budgets.find((b) => b.category === 'other')!;
	const transport = budgets.find((b) => b.category === 'transport')!;

	expect(food.amount).toBe(10000);
	expect(food.currency).toBe('EUR');
	expect(food.spent).toBe(10000);
	expect(food.remaining).toBe(0);
	expect(food.alert).toBe('over');

	expect(lodging.amount).toBe(50000);
	expect(lodging.currency).toBe('USD');
	expect(lodging.spent).toBe(10000);
	expect(lodging.remaining).toBe(40000);
	expect(lodging.alert).toBe('ok');

	expect(other.amount).toBeNull();
	expect(other.currency).toBe('USD');
	expect(other.spent).toBe(3000);
	expect(other.remaining).toBeNull();
	expect(other.alert).toBe('ok');

	expect(transport.amount).toBeNull();
	expect(transport.spent).toBe(0);

	expect(budgets).toHaveLength(BUDGET_CATEGORIES.length);
});

test('listBudgetsWithSpent buckets null and unknown categories into other', () => {
	const kit = getKit();
	const u = makeSyncedUser(kit, { email: 'b5@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeSyncedTrip(kit, { ownerId: u.id, name: 'T' });

	setBudget(t.id, 'other', 5000);

	const budgets = listBudgetsWithSpent(t.id, [
		{ amount: 1000 },
		{ amount: 2000, category: null },
		{ amount: 1500, category: 'not-a-category' },
		{ amount: 500, category: 'food' }
	]);

	const other = budgets.find((b) => b.category === 'other')!;
	expect(other.spent).toBe(4500);

	const food = budgets.find((b) => b.category === 'food')!;
	expect(food.spent).toBe(500);
});

test('alert levels: ok, near, over', () => {
	const kit = getKit();
	const u = makeSyncedUser(kit, { email: 'b2@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeSyncedTrip(kit, { ownerId: u.id, name: 'T' });

	setBudget(t.id, 'activities', 10000);
	setBudget(t.id, 'transport', 10000);
	setBudget(t.id, 'food', 10000);

	const budgets = listBudgetsWithSpent(t.id, [
		{ amount: 7900, category: 'activities' }, // just under 80%
		{ amount: 8000, category: 'transport' }, // exactly 80%
		{ amount: 10001, category: 'food' }
	]);

	expect(budgets.find((b) => b.category === 'activities')!.alert).toBe('ok');
	expect(budgets.find((b) => b.category === 'transport')!.alert).toBe('near');
	expect(budgets.find((b) => b.category === 'food')!.alert).toBe('over');
});

test('deleteBudget removes a cap', () => {
	const kit = getKit();
	const u = makeSyncedUser(kit, { email: 'b3@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeSyncedTrip(kit, { ownerId: u.id, name: 'T' });

	setBudget(t.id, 'other', 5000);
	deleteBudget(t.id, 'other');

	const rows = kit
		.selectFrom(tripBudgetCategories)
		.where(eq(tripBudgetCategories.trip_id, BigInt(t.id)))
		.executeSync();
	expect(rows).toHaveLength(0);
});

test('setBudget updates existing cap', () => {
	const kit = getKit();
	const u = makeSyncedUser(kit, { email: 'b4@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeSyncedTrip(kit, { ownerId: u.id, name: 'T' });

	setBudget(t.id, 'food', 10000);
	setBudget(t.id, 'food', 15000, 'EUR');

	const row = kit
		.selectFrom(tripBudgetCategories)
		.where(and(eq(tripBudgetCategories.trip_id, BigInt(t.id)), eq(tripBudgetCategories.category, 'food')))
		.executeSync()[0];
	expect(Number(row!.amount)).toBe(15000);
	expect(row!.currency).toBe('EUR');
});

test('setTripBudget anchors the cap to the trip base currency and falls back to the user default', () => {
	const kit = getKit();
	const owner = makeSyncedUser(kit, {
		email: 'bo@x.c',
		passwordHash: 'x',
		displayName: 'O',
		defaultCurrency: 'GBP'
	});
	const other = makeSyncedUser(kit, { email: 'bn@x.c', passwordHash: 'x', displayName: 'N' });
	const t = makeSyncedTrip(kit, { ownerId: owner.id, name: 'T', baseCurrency: 'EUR' });

	const revBeforeRejectedSet = currentTripRev(t.id);
	expect(() => setTripBudget(other.id, t.id, 'food', 10000)).toThrowError(
		expect.objectContaining({ status: 404 })
	);
	expect(currentTripRev(t.id)).toBe(revBeforeRejectedSet);

	setTripBudget(owner.id, t.id, 'food', 10000);
	const row = kit
		.selectFrom(tripBudgetCategories)
		.where(and(eq(tripBudgetCategories.trip_id, BigInt(t.id)), eq(tripBudgetCategories.category, 'food')))
		.executeSync()[0];
	expect(row!.currency).toBe('EUR');

	const blankBase = makeSyncedTrip(kit, { ownerId: owner.id, name: 'Blank', baseCurrency: '' });
	setTripBudget(owner.id, blankBase.id, 'lodging', 2000);
	const fallback = kit
		.selectFrom(tripBudgetCategories)
		.where(
			and(eq(tripBudgetCategories.trip_id, BigInt(blankBase.id)), eq(tripBudgetCategories.category, 'lodging'))
		)
		.executeSync()[0];
	expect(fallback!.currency).toBe('GBP');

	const revBeforeRejectedDelete = currentTripRev(t.id);
	expect(() => deleteTripBudget(other.id, t.id, 'food')).toThrowError(
		expect.objectContaining({ status: 404 })
	);
	expect(currentTripRev(t.id)).toBe(revBeforeRejectedDelete);

	deleteTripBudget(owner.id, t.id, 'food');
	const audit = kit
		.selectFrom(auditLogs)
		.where(and(eq(auditLogs.entity_type, 'trip_budget_category'), eq(auditLogs.user_id, BigInt(owner.id))))
		.executeSync();
	expect(audit.some((a: Record<string, unknown>) => a.action === 'set')).toBe(true);
	expect(audit.some((a: Record<string, unknown>) => a.action === 'delete')).toBe(true);
});

test('setBudget and deleteBudget publish exactly one trip-changed event per real mutation', () => {
	const kit = getKit();
	const u = makeSyncedUser(kit, { email: 'p1@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeSyncedTrip(kit, { ownerId: u.id, name: 'T' });
	const seen: LiveEvent[] = [];
	const unsub = subscribeUser(u.id, (e) => seen.push(e))!;
	try {
		let rev = currentTripRev(t.id);
		setBudget(t.id, 'food', 10000);
		expect(currentTripRev(t.id)).toBe(rev + 1);

		rev = currentTripRev(t.id);
		setBudget(t.id, 'food', 15000);
		expect(currentTripRev(t.id)).toBe(rev + 1);

		rev = currentTripRev(t.id);
		const deleted = deleteBudget(t.id, 'food');
		expect(deleted).toBe(true);
		expect(currentTripRev(t.id)).toBe(rev + 1);

		const tripEvents = seen.filter((e) => e.type === 'trip' && e.id === t.id);
		expect(tripEvents).toHaveLength(3);
		for (const e of tripEvents) {
			expect(e).toMatchObject({ type: 'trip', id: t.id });
		}
	} finally {
		unsub();
	}
});

test('setTripBudget publishes once; deleteTripBudget skips publish and audit when no budget row exists', () => {
	const kit = getKit();
	const owner = makeSyncedUser(kit, { email: 'p2@x.c', passwordHash: 'x', displayName: 'O' });
	const t = makeSyncedTrip(kit, { ownerId: owner.id, name: 'T' });
	const seen: LiveEvent[] = [];
	const unsub = subscribeUser(owner.id, (e) => seen.push(e))!;
	try {
		let rev = currentTripRev(t.id);
		setTripBudget(owner.id, t.id, 'food', 10000);
		expect(currentTripRev(t.id)).toBe(rev + 1);

		rev = currentTripRev(t.id);
		deleteTripBudget(owner.id, t.id, 'transport');
		expect(currentTripRev(t.id)).toBe(rev);
		expect(seen.filter((e) => e.type === 'trip' && e.id === t.id)).toHaveLength(1);

		const deleteAudits = () =>
			kit
				.selectFrom(auditLogs)
				.where(
					and(
						eq(auditLogs.entity_type, 'trip_budget_category'),
						eq(auditLogs.action, 'delete'),
						eq(auditLogs.user_id, BigInt(owner.id))
					)
				)
				.executeSync();
		expect(deleteAudits()).toHaveLength(0);

		rev = currentTripRev(t.id);
		deleteTripBudget(owner.id, t.id, 'food');
		expect(currentTripRev(t.id)).toBe(rev + 1);
		expect(deleteAudits()).toHaveLength(1);
	} finally {
		unsub();
	}
});

test('converted foreign spend counts toward a base-currency cap', () => {
	const kit = getKit();
	const u = makeSyncedUser(kit, { email: 'b6@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeSyncedTrip(kit, { ownerId: u.id, name: 'T', baseCurrency: 'USD' });

	setBudget(t.id, 'food', 10000, 'USD');
	setBudget(t.id, 'transport', 10000, 'USD');
	setBudget(t.id, 'lodging', 20000, 'EUR');

	const budgets = listBudgetsWithSpent(
		t.id,
		[
			{ amount: 8000, currency: 'EUR', category: 'food', baseAmount: 7200, exchangeRate: 11111 },
			{ amount: 1000, currency: 'USD', category: 'food' },
			{ amount: 9000, currency: 'GBP', category: 'transport', baseAmount: 10000, exchangeRate: 12500 },
			{ amount: 4000, currency: 'EUR', category: 'food', baseAmount: 3600, exchangeRate: 10000 },
			{ amount: 5000, currency: 'JPY', category: 'food', baseAmount: null, exchangeRate: 15000 },
			{ amount: 7000, currency: 'USD', category: 'lodging', baseAmount: 6400, exchangeRate: 11000 }
		],
		'USD'
	);

	const food = budgets.find((b) => b.category === 'food')!;
	expect(food.spent).toBe(8200);
	expect(food.unconvertedCount).toBe(2);
	expect(food.alert).toBe('near');
	expect(food.remaining).toBe(1800);

	const transport = budgets.find((b) => b.category === 'transport')!;
	expect(transport.spent).toBe(10000);
	expect(transport.unconvertedCount).toBe(0);
	expect(transport.alert).toBe('over');

	const lodging = budgets.find((b) => b.category === 'lodging')!;
	expect(lodging.spent).toBe(0);
	expect(lodging.unconvertedCount).toBe(1);
	expect(lodging.alert).toBe('ok');
});

test('invalid budget input throws 400 without publishing or writing', () => {
	const kit = getKit();
	const u = makeSyncedUser(kit, { email: 'p3@x.c', passwordHash: 'x', displayName: 'U' });
	const t = makeSyncedTrip(kit, { ownerId: u.id, name: 'T' });
	const seen: LiveEvent[] = [];
	const unsub = subscribeUser(u.id, (e) => seen.push(e))!;
	try {
		const rev = currentTripRev(t.id);
		expect(() => setBudget(t.id, 'not-a-category' as never, 1000)).toThrowError(
			expect.objectContaining({ status: 400 })
		);
		expect(() => setBudget(t.id, 'food', 0)).toThrowError(
			expect.objectContaining({ status: 400 })
		);
		expect(() => setBudget(t.id, 'food', 1000, 'Euro')).toThrowError(
			expect.objectContaining({ status: 400 })
		);
		expect(() => deleteBudget(t.id, 'nope' as never)).toThrowError(
			expect.objectContaining({ status: 400 })
		);
		expect(currentTripRev(t.id)).toBe(rev);
		expect(seen).toHaveLength(0);
		const rows = kit
			.selectFrom(tripBudgetCategories)
			.where(eq(tripBudgetCategories.trip_id, BigInt(t.id)))
			.executeSync();
		expect(rows).toHaveLength(0);
	} finally {
		unsub();
	}
});
