import { error, fail, redirect, type RequestEvent } from '@sveltejs/kit';
import { eq, enforceForeignKeys, runSyncTxn, stagePkGuard, stageUniqueGuards, toCells } from '@visorcraft/mongreldb-kit';
import { requireUser } from '$lib/server/auth';
import { getDb } from './db';
import { tripChecklistItems } from './db/mongrelSchema';
import * as templatesRepo from './repositories/templatesRepo';
import * as tripMiscRepo from './repositories/tripMiscRepo';
import { getOrCreateChecklist } from './tripChecklists';
import { requireEditableTrip } from './ownership';
import { logAudit } from './audit';
import { Validator } from './validation';
import { parseTripId } from './params';
import { getConstraintKit } from './repositories/kitHelpers';
import { publishTripChanged } from './eventBus';
import { setFlash } from './flash';
import { nowIso } from './tz';

const TEMPLATE_NAME_MAX = 100;
const ITEM_LABEL_MAX = 200;
const ITEM_CATEGORY_MAX = 50;

export type { PackingTemplate } from './repositories/templatesRepo';

function requireTemplateOwner(userId: number, templateId: number) {
	const template = templatesRepo.getPackingTemplateById(templateId);
	if (!template || template.userId !== userId) throw error(404, 'Template not found');
	return template;
}

function loadChecklistItems(tripId: number) {
	const checklist = tripMiscRepo.getChecklistByTripId(tripId);
	if (!checklist) return [];
	return tripMiscRepo
		.listItemsForChecklist(checklist.id)
		.map((i) => ({ text: i.text }));
}

function validateTemplateInput(name: unknown, items: { label: string; category?: string }[]) {
	const validator = new Validator();
	const templateName = validator.requiredString(name, 'name', { max: TEMPLATE_NAME_MAX });
	if (!items.length) {
		validator.addError('items', 'At least one item is required');
	}
	for (let i = 0; i < items.length; i++) {
		const prefix = `items[${i}]`;
		const label = validator.requiredString(items[i]?.label, `${prefix}.label`, { max: ITEM_LABEL_MAX });
		const category = validator.optionalString(items[i]?.category, `${prefix}.category`, {
			max: ITEM_CATEGORY_MAX
		});
		if (label != null) items[i].label = label;
		if (category != null) items[i].category = category;
	}
	if (!validator.ok()) throw error(400, validator.failMessage());
	return { templateName: templateName! };
}

function insertTemplate(
	userId: number,
	name: string,
	items: { label: string; category?: string }[],
	fromTripId?: number
) {
	const template = templatesRepo.createPackingTemplate({ userId, name });
	if (items.length) {
		for (const item of items) {
			templatesRepo.createPackingTemplateItem({
				templateId: template.id,
				label: item.label,
				category: item.category
			});
		}
	}
	logAudit(userId, 'packing_template_save', 'packing_template', template.id, {
		fromTripId,
		itemCount: items.length
	});
	return template.id;
}

export function saveTemplate(
	userId: number,
	name: string,
	items: { label: string; category?: string }[],
	fromTripId?: number
) {
	if (fromTripId != null) {
		requireEditableTrip(userId, fromTripId);
		const checklistItems = loadChecklistItems(fromTripId);
		items = checklistItems.map((i) => ({ label: i.text, category: 'general' }));
	}
	validateTemplateInput(name, items);
	return insertTemplate(userId, name.trim(), items, fromTripId);
}

export function listTemplates(userId: number): templatesRepo.PackingTemplate[] {
	return templatesRepo.listPackingTemplates(userId);
}

function applyTx(templateId: number, tripId: number, userId: number) {
	const template = requireTemplateOwner(userId, templateId);
	const items = templatesRepo.listPackingTemplateItems(templateId);
	const checklist = getOrCreateChecklist(tripId);
	const db = getDb();
	const ck = getConstraintKit();
	let added = 0;
	let skipped = 0;
	runSyncTxn(db, (txn) => {
		added = 0;
		skipped = 0;
		const existing = db
			.selectFrom(tripChecklistItems)
			.where(eq(tripChecklistItems.checklist_id, BigInt(checklist.id)))
			.executeSync();
		const seen = new Set<string>();
		for (const row of existing) {
			seen.add(String(row.text).trim().toLowerCase());
		}
		for (const item of items) {
			const label = item.label.trim();
			const key = label.toLowerCase();
			if (!key || seen.has(key)) {
				skipped += 1;
				continue;
			}
			seen.add(key);
			const id = db.reserveAutoIncSync(tripChecklistItems.name)!;
			const now = nowIso();
			const row = {
				id,
				checklist_id: BigInt(checklist.id),
				text: label,
				packed: false,
				assigned_to_companion_id: null,
				created_at: now
			};
			enforceForeignKeys(ck, txn, tripChecklistItems, row);
			stageUniqueGuards(ck, txn, tripChecklistItems, row, id);
			stagePkGuard(ck, txn, tripChecklistItems, id, true);
			txn.put(tripChecklistItems.name, toCells(tripChecklistItems, row));
			added += 1;
		}
	});
	if (added > 0) publishTripChanged(tripId);
	logAudit(userId, 'packing_template_apply', 'trip_checklist', checklist.id, {
		templateId,
		tripId,
		itemCount: added,
		added,
		skipped
	});
	return { template, itemCount: added, added, skipped };
}

export function applyTemplate(templateId: number, tripId: number, userId: number) {
	requireEditableTrip(userId, tripId);
	return applyTx(templateId, tripId, userId);
}

export function deleteTemplate(userId: number, templateId: number) {
	const deleted = templatesRepo.deletePackingTemplateForUser(templateId, userId);
	if (deleted === 0) throw error(404, 'Template not found');
	logAudit(userId, 'packing_template_delete', 'packing_template', templateId, {});
}

function applySummary(result: { added: number; skipped: number; template: { name: string } }) {
	const name = result.template.name;
	if (result.added > 0 && result.skipped > 0) {
		return `Added ${result.added} item${result.added === 1 ? '' : 's'} from "${name}" (${result.skipped} already on list).`;
	}
	if (result.added > 0) {
		return `Added ${result.added} item${result.added === 1 ? '' : 's'} from "${name}".`;
	}
	return `All ${result.skipped} item${result.skipped === 1 ? '' : 's'} from "${name}" are already on this checklist.`;
}

export async function saveChecklistTemplate({ locals, params, request, cookies }: RequestEvent) {
	const u = requireUser(locals);
	const tripId = parseTripId(params);
	requireEditableTrip(u.id, tripId);
	const f = await request.formData();
	const name = String(f.get('name') || '');
	const fromTripId = f.get('fromTripId') != null ? tripId : undefined;
	const validator = new Validator();
	validator.requiredString(name, 'name', { max: TEMPLATE_NAME_MAX });
	if (fromTripId == null || loadChecklistItems(tripId).length === 0) {
		validator.addError('items', 'At least one item is required');
	}
	if (!validator.ok()) return fail(400, { error: validator.failMessage(), errors: validator.errors });
	saveTemplate(u.id, name, [], fromTripId);
	if (cookies) setFlash(cookies, 'Packing template saved.');
	throw redirect(303, `/trips/${tripId}?tab=prep#prep`);
}

export async function applyChecklistTemplate({ locals, params, request, cookies }: RequestEvent) {
	const u = requireUser(locals);
	const tripId = parseTripId(params);
	requireEditableTrip(u.id, tripId);
	const templateIdRaw = (await request.formData()).get('templateId');
	const validator = new Validator();
	const templateId = validator.positiveId(templateIdRaw, 'templateId');
	if (templateId == null) return fail(400, { error: validator.failMessage(), errors: validator.errors });
	const result = applyTemplate(templateId, tripId, u.id);
	if (cookies) setFlash(cookies, applySummary(result));
	throw redirect(303, `/trips/${tripId}?tab=prep#prep`);
}

export async function deleteChecklistTemplate({ locals, params, request, cookies }: RequestEvent) {
	const u = requireUser(locals);
	const tripId = parseTripId(params);
	requireEditableTrip(u.id, tripId);
	const templateIdRaw = (await request.formData()).get('templateId');
	const validator = new Validator();
	const templateId = validator.positiveId(templateIdRaw, 'templateId');
	if (templateId == null) return fail(400, { error: validator.failMessage(), errors: validator.errors });
	deleteTemplate(u.id, templateId);
	if (cookies) setFlash(cookies, 'Packing template deleted.');
	throw redirect(303, `/trips/${tripId}?tab=prep#prep`);
}
