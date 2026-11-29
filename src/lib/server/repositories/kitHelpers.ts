import { getDb } from '../db';
import {
	runSyncTxn,
	findByPk,
	pkValueFromRow,
	pkValuesEqual,
	prepareMergedUpdateRow,
	validateRow,
	deleteUniqueGuards,
	deletePkGuard,
	enforceForeignKeys,
	toCells,
	stageUniqueGuards,
	stagePkGuard,
	KitNotFoundError,
	type TableSpec,
	type ConstraintKit
} from '@visorcraft/mongreldb-kit';

export function getConstraintKit(): ConstraintKit {
	const db = getDb();
	return { db: db.nativeDb, schema: db.schema };
}

export function toBigInt(id: number): bigint {
	return BigInt(id);
}

export function idFromBigInt(id: bigint | number): number {
	return Number(id);
}

export function optionalBigInt(value: number | null | undefined): bigint | null {
	return value == null ? null : BigInt(value);
}

export function optionalNumber(value: bigint | null | undefined): number | null {
	return value == null ? null : Number(value);
}

export function optionalFkNumber(value: bigint | null | undefined): number | null {
	return value == null || value === 0n ? null : Number(value);
}

export function nullableText(value: string | null | undefined): string | null {
	return value == null || value === '' ? null : value;
}

export function kitReinsertWithId(
	table: TableSpec,
	existing: Record<string, unknown>,
	patch: Record<string, unknown>
): Record<string, unknown> {
	const db = getDb();
	const ck: ConstraintKit = getConstraintKit();
	let merged: Record<string, unknown> | undefined;
	runSyncTxn(db, (txn) => {
		// Re-read rowId inside the transaction so a retry sees the current row.
		const oldPkValue = pkValueFromRow(table, existing);
		const rowJs = findByPk(db.nativeDb, table, oldPkValue);
		if (!rowJs) throw new KitNotFoundError(table.name, oldPkValue);
		const next = prepareMergedUpdateRow(table, existing, patch, {
			now: new Date().toISOString(),
			uuid: () => crypto.randomUUID()
		}).merged;
		validateRow(table, next);
		const newPkValue = pkValueFromRow(table, next);
		const pkChanged = !pkValuesEqual(oldPkValue, newPkValue);
		// Unchanged unique guards must stay. Deleting them and re-staging reads
		// committed state, skips the new guard, and drops the constraint on commit.
		const changedUnique = table.unique
			.filter((uq) => uq.columns.some((col) => existing[col] !== next[col]))
			.map((uq) => uq.name);
		if (changedUnique.length > 0) {
			deleteUniqueGuards(ck, txn, table, oldPkValue, changedUnique);
		}
		if (pkChanged) deletePkGuard(ck, txn, table, oldPkValue);
		enforceForeignKeys(ck, txn, table, next);
		txn.delete(table.name, rowJs.rowId);
		txn.put(table.name, toCells(table, next));
		stageUniqueGuards(ck, txn, table, next, newPkValue);
		// stagePkGuard checks committed rows and throws when the key is unchanged.
		if (pkChanged) stagePkGuard(ck, txn, table, newPkValue, true);
		merged = next;
	});
	if (!merged) throw new KitNotFoundError(table.name, pkValueFromRow(table, existing));
	return merged;
}
