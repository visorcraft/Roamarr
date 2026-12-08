import type { Migration } from '@visorcraft/mongreldb-kit';
import { eq } from '@visorcraft/mongreldb-kit';
import { segments } from '../mongrelSchema';
import { isLegacyDefaultQuote } from '$lib/segmentPayment';

const paymentStatus = segments.columns.find((c) => c.name === 'payment_status')!;

type DiskColumn = {
	name: string;
	nullable?: boolean;
	defaultValue?: unknown;
	defaultExpr?: string;
};

/**
 * payment_status used to default to "quoted", so every new segment looked
 * quoted. The column is now nullable with no default. Rows that are still
 * the bare default (quoted, no due date, no card) are cleared. A due date or
 * a card is kept, because that is a payment choice we can still see.
 */
export const segmentPaymentStatusMigration: Migration = {
	version: 19,
	name: 'segment_payment_status',
	ops: [{ kind: 'alterColumn', table: 'segments', column: 'payment_status' }],
	up: (ctx) => {
		const db = ctx.db as typeof ctx.db & {
			tableColumnSpecs(table: string): DiskColumn[];
			alterColumn(table: string, column: string, spec: DiskColumn): unknown;
		};
		const disk = db.tableColumnSpecs('segments').find((column) => column.name === 'payment_status');
		const needsRelax =
			!!disk && (!disk.nullable || disk.defaultExpr != null || disk.defaultValue != null);
		if (needsRelax && disk) {
			const next: DiskColumn = { ...disk, nullable: true };
			delete next.defaultValue;
			delete next.defaultExpr;
			db.alterColumn('segments', 'payment_status', next);
		}
		ctx.alterColumn('segments', 'payment_status', paymentStatus);

		const rows = ctx.kit.selectFrom(segments).executeSync();
		for (const row of rows) {
			if (
				!isLegacyDefaultQuote({
					paymentStatus: row.payment_status,
					paymentDueDate: row.payment_due_date,
					cardId: row.card_id
				})
			) {
				continue;
			}
			ctx.kit
				.updateTable(segments)
				.set({ payment_status: null })
				.where(eq(segments.id, row.id))
				.executeSync();
		}
	}
};
