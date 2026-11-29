import type { Transaction } from '@visorcraft/mongreldb/native.js';
import {
	eq,
	and,
	ne,
	desc,
	runSyncTxn,
	validateRow,
	toCells,
	enforceForeignKeys,
	stageUniqueGuards,
	stagePkGuard,
	deleteUniqueGuards
} from '@visorcraft/mongreldb-kit';
import { error } from '@sveltejs/kit';
import { kit } from '../db';
import { insurancePolicies, emergencyContacts } from '../db/mongrelSchema';
import { logAudit } from '../audit';
import { compareRows } from '../sortUtils';
import { nowIso } from '../tz';
import { publishTripChanged } from '../eventBus';
import type { Row, Insert, Update } from '@visorcraft/mongreldb-kit';
import { toBigInt, idFromBigInt, optionalBigInt, optionalNumber, optionalFkNumber, nullableText, getConstraintKit } from './kitHelpers';

// ============================================================================
// Insurance policies
// ============================================================================

export interface InsurancePolicy {
	id: number;
	userId: number;
	provider: string;
	policyNumber: string | null;
	coverageSummary: string | null;
	coverageAmount: number | null;
	currency: string;
	startDate: string | null;
	endDate: string | null;
	tripId: number | null;
	notes: string | null;
}

export interface InsurancePolicyInput {
	provider: string;
	policyNumber?: string | null;
	coverageSummary?: string | null;
	coverageAmount?: number | null;
	currency?: string | null;
	startDate?: string | null;
	endDate?: string | null;
	tripId?: number | null;
	notes?: string | null;
}

function toInsurancePolicy(row: Row<typeof insurancePolicies>): InsurancePolicy {
	return {
		id: idFromBigInt(row.id),
		userId: idFromBigInt(row.user_id),
		provider: row.provider,
		policyNumber: nullableText(row.policy_number),
		coverageSummary: nullableText(row.coverage_summary),
		coverageAmount: optionalNumber(row.coverage_amount),
		currency: row.currency,
		startDate: nullableText(row.start_date),
		endDate: nullableText(row.end_date),
		tripId: optionalFkNumber(row.trip_id),
		notes: nullableText(row.notes)
	};
}

function toKitInsurancePolicyInput(
	input: InsurancePolicyInput
): Update<typeof insurancePolicies> {
	return {
		provider: input.provider.trim(),
		policy_number: input.policyNumber?.trim() || null,
		coverage_summary: input.coverageSummary?.trim() || null,
		coverage_amount: optionalBigInt(input.coverageAmount),
		currency: input.currency ?? 'USD',
		start_date: input.startDate?.trim() || null,
		end_date: input.endDate?.trim() || null,
		trip_id: optionalBigInt(input.tripId),
		notes: input.notes?.trim() || null
	};
}




export function listInsurancePolicies(userId: number): InsurancePolicy[] {
	const rows = kit
		.selectFrom(insurancePolicies)
		.where(eq(insurancePolicies.user_id, toBigInt(userId)))
		.orderBy(desc(insurancePolicies.id))
		
		.executeSync();
	return rows.map(toInsurancePolicy);
}

export interface ListInsurancePoliciesOptions {
	search?: string;
	sortBy?: 'provider' | 'policyNumber' | 'startDate' | 'endDate';
	sortDir?: 'asc' | 'desc';
	limit?: number;
	offset?: number;
	from?: string;
	to?: string;
}

function matchesInsuranceDateRange(
	policy: { startDate: string | null; endDate: string | null },
	from?: string,
	to?: string
): boolean {
	if (!from && !to) return true;
	if (!policy.startDate && !policy.endDate) return false;
	const start = policy.startDate?.slice(0, 10) ?? null;
	const end = policy.endDate?.slice(0, 10) ?? null;
	// A missing end date is open-ended: the policy never ends before `from`.
	const endsOnOrAfterFrom = !from || !end || end >= from;
	const startsOnOrBeforeTo = !to || !start || start <= to;
	return endsOnOrAfterFrom && startsOnOrBeforeTo;
}

export function listInsurancePoliciesPaginated(
	userId: number,
	opts: ListInsurancePoliciesOptions = {}
): InsurancePolicy[] {
	let rows = listInsurancePolicies(userId);
	const q = opts.search?.trim().toLowerCase();
	if (q) {
		rows = rows.filter(
			(p) =>
				p.provider.toLowerCase().includes(q) ||
				(p.policyNumber?.toLowerCase().includes(q) ?? false) ||
				(p.coverageSummary?.toLowerCase().includes(q) ?? false) ||
				(p.notes?.toLowerCase().includes(q) ?? false)
		);
	}
	rows = rows.filter((p) => matchesInsuranceDateRange(p, opts.from, opts.to));
	const sortBy = opts.sortBy ?? 'provider';
	const sortDir = opts.sortDir ?? 'asc';
	rows = rows.slice().sort((a, b) => compareRows(a, b, sortBy, sortDir));
	const offset = opts.offset ?? 0;
	const limit = opts.limit ?? rows.length;
	return rows.slice(offset, offset + limit);
}

export function countInsurancePolicies(
	userId: number,
	search?: string,
	from?: string,
	to?: string
): number {
	if (!search?.trim() && !from && !to) {
		return Number(
			kit
				.selectFrom(insurancePolicies)
				.where(eq(insurancePolicies.user_id, toBigInt(userId)))
				.selectCount()
				.executeSync()
		);
	}
	const q = search?.trim().toLowerCase();
	return listInsurancePolicies(userId).filter(
		(p) =>
			matchesInsuranceDateRange(p, from, to) &&
			(!q ||
				p.provider.toLowerCase().includes(q) ||
				(p.policyNumber?.toLowerCase().includes(q) ?? false) ||
				(p.coverageSummary?.toLowerCase().includes(q) ?? false) ||
				(p.notes?.toLowerCase().includes(q) ?? false))
	).length;
}

export function getInsurancePolicyById(id: number, userId: number): InsurancePolicy | null {
	const rows = kit
		.selectFrom(insurancePolicies)
		.where(
			and(
				eq(insurancePolicies.id, toBigInt(id)),
				eq(insurancePolicies.user_id, toBigInt(userId))
			)
		)
		.executeSync();
	return rows[0] ? toInsurancePolicy(rows[0]) : null;
}

export function createInsurancePolicy(
	userId: number,
	input: InsurancePolicyInput
): InsurancePolicy {
	const row = kit
		.insertInto(insurancePolicies)
		.values({
			user_id: toBigInt(userId),
			...toKitInsurancePolicyInput(input)
		} as Insert<typeof insurancePolicies>)
		.executeSync();
	return toInsurancePolicy(row);
}

export function updateInsurancePolicy(
	id: number,
	userId: number,
	input: InsurancePolicyInput
): InsurancePolicy | null {
	const existing = getInsurancePolicyById(id, userId);
	if (!existing) throw error(404, 'Not found');

	const patch = toKitInsurancePolicyInput(input);
	const rows = kit
		.updateTable(insurancePolicies)
		.set(patch)
		.where(and(eq(insurancePolicies.id, toBigInt(id)), eq(insurancePolicies.user_id, toBigInt(userId))))
		.executeSync();
	if (rows.length === 0) throw error(404, 'Not found');
	return toInsurancePolicy(rows[0]!);
}

export function deleteInsurancePolicy(id: number, userId: number): bigint {
	const existing = getInsurancePolicyById(id, userId);
	if (!existing) throw error(404, 'Not found');
	return kit
		.deleteFrom(insurancePolicies)
		.where(eq(insurancePolicies.id, toBigInt(id)))
		.executeSync();
}

export function attachInsurancePolicyToTrip(userId: number, policyId: number, tripId: number) {
	const existing = getInsurancePolicyById(policyId, userId);
	if (!existing) throw error(404, 'Not found');
	const previousTripId = existing.tripId;
	kit
		.updateTable(insurancePolicies)
		.set({ trip_id: toBigInt(tripId) })
		.where(eq(insurancePolicies.id, toBigInt(policyId)))
		.executeSync();
	publishTripChanged(tripId);
	if (previousTripId != null && previousTripId !== tripId) publishTripChanged(previousTripId);
}

export function detachInsurancePolicyFromTrip(userId: number, policyId: number) {
	const existing = getInsurancePolicyById(policyId, userId);
	if (!existing) throw error(404, 'Not found');
	const previousTripId = existing.tripId;
	const rows = kit
		.updateTable(insurancePolicies)
		.set({ trip_id: null })
		.where(and(eq(insurancePolicies.id, toBigInt(policyId)), eq(insurancePolicies.user_id, toBigInt(userId))))
		.executeSync();
	if (rows.length === 0) throw error(404, 'Not found');
	if (previousTripId != null) publishTripChanged(previousTripId);
}

// ============================================================================
// Emergency contacts
// ============================================================================

export interface EmergencyContact {
	id: number;
	userId: number;
	name: string;
	relationship: string | null;
	phone: string | null;
	email: string | null;
	isPrimary: boolean;
	createdAt: string;
}

export interface EmergencyContactInput {
	name: string;
	relationship?: string | null;
	phone?: string | null;
	email?: string | null;
	isPrimary?: boolean;
}

function toEmergencyContact(row: Row<typeof emergencyContacts>): EmergencyContact {
	return {
		id: idFromBigInt(row.id),
		userId: idFromBigInt(row.user_id),
		name: row.name,
		relationship: nullableText(row.relationship),
		phone: nullableText(row.phone),
		email: nullableText(row.email),
		isPrimary: row.is_primary,
		createdAt: row.created_at
	};
}

function toKitEmergencyContactInput(
	input: EmergencyContactInput
): Update<typeof emergencyContacts> {
	return {
		name: input.name.trim(),
		relationship: input.relationship?.trim() || null,
		phone: input.phone?.trim() || null,
		email: input.email?.trim() || null,
		is_primary: input.isPrimary ?? false
	};
}




function clearOtherPrimaryInTxn(txn: Transaction, userId: number, exceptId?: number) {
	const conditions = [
		eq(emergencyContacts.user_id, toBigInt(userId)),
		eq(emergencyContacts.is_primary, true)
	];
	if (exceptId != null) {
		conditions.push(ne(emergencyContacts.id, toBigInt(exceptId)));
	}
	const rows = kit
		.selectFrom(emergencyContacts)
		.where(and(...conditions))
		.executeSync();
	for (const row of rows) {
		const rowJs = kit.nativeDb.table(emergencyContacts.name).getByPkInt64(row.id as bigint);
		if (!rowJs) throw new Error('Emergency contact row missing during primary clear');
		const updatedRow = { ...row, is_primary: false };
		validateRow(emergencyContacts, updatedRow);
		txn.delete(emergencyContacts.name, rowJs.rowId);
		txn.put(emergencyContacts.name, toCells(emergencyContacts, updatedRow));
	}
}

export function listEmergencyContacts(userId: number): EmergencyContact[] {
	const rows = kit
		.selectFrom(emergencyContacts)
		.where(eq(emergencyContacts.user_id, toBigInt(userId)))
		.executeSync();
	return rows
		.map(toEmergencyContact)
		.sort((a, b) => {
			if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
			return a.name.localeCompare(b.name);
		});
}

export function getEmergencyContactById(id: number, userId: number): EmergencyContact | null {
	const rows = kit
		.selectFrom(emergencyContacts)
		.where(
			and(
				eq(emergencyContacts.id, toBigInt(id)),
				eq(emergencyContacts.user_id, toBigInt(userId))
			)
		)
		.executeSync();
	return rows[0] ? toEmergencyContact(rows[0]) : null;
}

export function createEmergencyContact(
	userId: number,
	input: EmergencyContactInput
): EmergencyContact {
	const name = input.name.trim();
	if (!name) throw error(400, 'Name is required');
	const isPrimary = input.isPrimary ?? false;
	const id = kit.reserveAutoIncSync(emergencyContacts.name)!;
	const fields = toKitEmergencyContactInput({ ...input, name, isPrimary });
	const row: Row<typeof emergencyContacts> = {
		id,
		user_id: toBigInt(userId),
		name,
		relationship: fields.relationship ?? null,
		phone: fields.phone ?? null,
		email: fields.email ?? null,
		is_primary: isPrimary,
		created_at: nowIso()
	};
	const ck = getConstraintKit();
	runSyncTxn(kit, (txn) => {
		if (isPrimary) clearOtherPrimaryInTxn(txn, userId);
		validateRow(emergencyContacts, row);
		enforceForeignKeys(ck, txn, emergencyContacts, row);
		stageUniqueGuards(ck, txn, emergencyContacts, row, id);
		stagePkGuard(ck, txn, emergencyContacts, id, true);
		txn.put(emergencyContacts.name, toCells(emergencyContacts, row));
	});
	logAudit(userId, 'emergency_contact_create', 'emergency_contact', idFromBigInt(row.id), {
		name,
		isPrimary
	});
	return toEmergencyContact(row);
}

export function updateEmergencyContact(
	id: number,
	userId: number,
	input: EmergencyContactInput
): EmergencyContact {
	const existingRow = kit
		.selectFrom(emergencyContacts)
		.where(
			and(eq(emergencyContacts.id, toBigInt(id)), eq(emergencyContacts.user_id, toBigInt(userId)))
		)
		.executeSync()[0];
	if (!existingRow) throw error(404, 'Not found');
	const name = input.name.trim();
	if (!name) throw error(400, 'Name is required');
	const isPrimary = input.isPrimary ?? false;
	const ck = getConstraintKit();
	let nextRow: Row<typeof emergencyContacts> = existingRow;
	runSyncTxn(kit, (txn) => {
		const existingNative = kit.nativeDb.table(emergencyContacts.name).getByPkInt64(toBigInt(id));
		if (!existingNative) throw error(404, 'Not found');
		if (isPrimary) clearOtherPrimaryInTxn(txn, userId, id);
		nextRow = { ...existingRow, ...toKitEmergencyContactInput({ ...input, name }) };
		validateRow(emergencyContacts, nextRow);
		enforceForeignKeys(ck, txn, emergencyContacts, nextRow);
		deleteUniqueGuards(ck, txn, emergencyContacts, toBigInt(id));
		txn.delete(emergencyContacts.name, existingNative.rowId);
		txn.put(emergencyContacts.name, toCells(emergencyContacts, nextRow));
		stageUniqueGuards(ck, txn, emergencyContacts, nextRow, toBigInt(id));
	});
	logAudit(userId, 'emergency_contact_update', 'emergency_contact', id, { name, isPrimary });
	return toEmergencyContact(nextRow);
}

export function deleteEmergencyContact(id: number, userId: number): bigint {
	const existing = getEmergencyContactById(id, userId);
	if (!existing) throw error(404, 'Not found');
		logAudit(userId, 'emergency_contact_delete', 'emergency_contact', id);
	return kit
		.deleteFrom(emergencyContacts)
		.where(eq(emergencyContacts.id, toBigInt(id)))
		.executeSync();
}
