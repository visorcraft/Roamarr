import { test, expect, vi } from 'vitest';

const ctx = vi.hoisted(() => ({ kit: null as unknown as KitDatabase }));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

import {
	getSettings,
	updateSettings,
	ensureDefaultBenefitTemplates,
	listBenefitTemplates,
	getBenefitTemplateById,
	createBenefitTemplate,
	updateBenefitTemplate,
	deleteBenefitTemplate
} from './settingsRepo';
import { settings } from '$lib/server/db/mongrelSchema';
import {
	eq,
	findByPk,
	KitValidationError,
	runSyncTxn,
	toCells,
	type KitDatabase
} from '@visorcraft/mongreldb-kit';

test('getSettings returns the singleton row with defaults', () => {
	const s = getSettings();
	expect(s.id).toBe(1);
	expect(s.instanceName).toBe('Roamarr');
	expect(s.setupComplete).toBe(false);
	expect(s.defaultCurrency).toBe('USD');
	expect(s.defaultFlightCheckinLeadHours).toBe(24);
	expect(s.defaultDocumentExpiryLeadDays).toBe(90);
	expect(s.sessionCookieSameSite).toBe('lax');
	expect(s.allowUserImap).toBe(true);
	expect(s.globalImapEnabled).toBe(true);
	expect(s.allowUserMcpClients).toBe(false);
	expect(s.allowUserSmtp).toBe(false);
	expect(s.allowUserParsingProviders).toBe(false);
});

test('updateSettings patches the singleton row', () => {
	updateSettings({
		instanceName: 'Trips',
		allowRegistration: true,
		defaultTimezone: 'America/New_York',
		defaultFlightCheckinLeadHours: 48,
		defaultDocumentExpiryLeadDays: 60,
		smtpHost: 'smtp.example.com',
		smtpPort: 587
	});
	const s = getSettings();
	expect(s.instanceName).toBe('Trips');
	expect(s.allowRegistration).toBe(true);
	expect(s.defaultTimezone).toBe('America/New_York');
	expect(s.defaultFlightCheckinLeadHours).toBe(48);
	expect(s.defaultDocumentExpiryLeadDays).toBe(60);
	expect(s.smtpHost).toBe('smtp.example.com');
	expect(s.smtpPort).toBe(587);

	const raw = ctx.kit
		.selectFrom(settings)
		.where(eq(settings.id, 1n))
		.executeSync()[0];
	expect(raw.instance_name).toBe('Trips');
	expect(raw.smtp_port).toBe(587n);
});

test('nullable lead defaults do not mask explicit zero', () => {
	updateSettings({ defaultFlightCheckinLeadHours: 0, defaultDocumentExpiryLeadDays: 0 });
	let s = getSettings();
	expect(s.defaultFlightCheckinLeadHours).toBe(0);
	expect(s.defaultDocumentExpiryLeadDays).toBe(0);

	ctx.kit
		.updateTable(settings)
		.set({
			default_flight_checkin_lead_hours: null,
			default_document_expiry_lead_days: null,
			default_mail_hold_lead_days: null
		})
		.executeSync();
	s = getSettings();
	expect(s.defaultFlightCheckinLeadHours).toBe(24);
	expect(s.defaultDocumentExpiryLeadDays).toBe(90);
	expect(s.defaultMailHoldLeadDays).toBe(3);
});

test('ensureDefaultBenefitTemplates seeds once and is idempotent', () => {
	ensureDefaultBenefitTemplates();
	expect(listBenefitTemplates()).toHaveLength(3);
	ensureDefaultBenefitTemplates();
	ensureDefaultBenefitTemplates();
	expect(listBenefitTemplates()).toHaveLength(3);
});

test('getBenefitTemplateById returns a template or undefined', () => {
	const templates = listBenefitTemplates();
	const first = templates[0];
	expect(getBenefitTemplateById(first.id)).toEqual(first);
	expect(getBenefitTemplateById(99999)).toBeUndefined();
});

test('create, update, and delete benefit templates', () => {
	const created = createBenefitTemplate({
		benefitType: 'other',
		name: 'Test template',
		coverageAmount: 12345,
		currency: 'GBP',
		description: 'Test description'
	});
	expect(created.benefitType).toBe('other');
	expect(created.coverageAmount).toBe(12345);
	expect(created.currency).toBe('GBP');

	const updated = updateBenefitTemplate(created.id, { name: 'Renamed', coverageAmount: null });
	expect(updated?.name).toBe('Renamed');
	expect(updated?.coverageAmount).toBeNull();

	const countBefore = listBenefitTemplates().length;
	const deleted = deleteBenefitTemplate(created.id);
	expect(deleted).toBe(1n);
	expect(listBenefitTemplates()).toHaveLength(countBefore - 1);
	expect(getBenefitTemplateById(created.id)).toBeUndefined();
});

test('updateSettings preserves omitted fields', () => {
	updateSettings({ smtpPass: 'encrypted-secret' });
	const before = getSettings().smtpPass;
	updateSettings({ instanceName: 'Preserved' });
	const after = getSettings();
	expect(after.instanceName).toBe('Preserved');
	expect(after.smtpPass).toBe(before);
});

test('sessionCookieSameSite round-trips', () => {
	updateSettings({ sessionCookieSameSite: 'strict' });
	expect(getSettings().sessionCookieSameSite).toBe('strict');
	updateSettings({ sessionCookieSameSite: 'lax' });
	expect(getSettings().sessionCookieSameSite).toBe('lax');
});

function settingsRows() {
	return ctx.kit.selectFrom(settings).executeSync();
}

function seedSettings() {
	updateSettings({ setupComplete: true, instanceName: 'My trips', smtpPass: 'encrypted-secret' });
}

function corruptSettings() {
	const row = settingsRows()[0]!;
	const db = ctx.kit.nativeDb;
	const native = findByPk(db, settings, row.id)!;
	// Allow the fixture to persist NULLs without the engine filling in defaults.
	const columns = db.tableColumnSpecs(settings.name);
	for (const name of ['default_currency', 'session_cookie_same_site']) {
		const column = columns.find((col) => col.name === name)!;
		db.alterColumn(settings.name, name, { ...column, nullable: true, defaultValue: undefined });
	}
	runSyncTxn(ctx.kit, (txn) => {
		txn.delete(settings.name, native.rowId);
		txn.put(settings.name, toCells(settings, {
			...row,
			default_currency: null,
			session_cookie_same_site: null
		}));
	});
	expect(settingsRows()[0]).toMatchObject({
		default_currency: null,
		session_cookie_same_site: null
	});
}

function withFailingSettingsPut(write: () => void) {
	const native = ctx.kit.nativeDb;
	const begin = native.begin.bind(native);
	const beginSpy = vi.spyOn(native, 'begin').mockImplementation(() => {
		const txn = begin();
		const put = txn.put.bind(txn);
		txn.put = (table, cells) => {
			const result = put(table, cells);
			if (table === settings.name) throw new Error('simulated settings put failure');
			return result;
		};
		return txn;
	});
	try {
		expect(write).toThrow('simulated settings put failure');
	} finally {
		beginSpy.mockRestore();
	}
}

test('updateSettings initializes a missing singleton before applying its patch', () => {
	ctx.kit.deleteFrom(settings).where(eq(settings.id, 1n)).executeSync();
	updateSettings({ instanceName: 'Initialized trips' });
	expect(settingsRows()).toEqual([expect.objectContaining({
		id: 1n,
		instance_name: 'Initialized trips',
		setup_complete: false
	})]);
});

test('updateSettings clears nullable columns and preserves omitted fields', () => {
	seedSettings();
	updateSettings({
		smtpHost: 'smtp.example.com',
		smtpPort: 587,
		webhookUrl: 'https://example.com/hooks',
		oauthClientAllowList: ['client'],
		globalImapHost: 'imap.example.com',
		globalImapUsername: 'traveler'
	});
	const [before] = settingsRows();
	updateSettings({
		smtpHost: null,
		smtpPort: null,
		webhookUrl: null,
		oauthClientAllowList: null,
		smtpPass: undefined,
		globalImapHost: null,
		globalImapUsername: undefined
	});
	expect(settingsRows()).toEqual([{
		...before,
		smtp_host: null,
		smtp_port: null,
		webhook_url: null,
		oauth_client_allow_list: null,
		email_processing_config: expect.any(String)
	}]);
	expect(getSettings()).toMatchObject({ globalImapHost: null, globalImapUsername: 'traveler' });
});

test('updateSettings preserves the singleton when validation fails', () => {
	seedSettings();
	const before = settingsRows();
	expect(() =>
		updateSettings({ sessionCookieSameSite: 'none' as never, smtpPass: null })
	).toThrow(KitValidationError);
	expect(settingsRows()).toEqual(before);
});

test('updateSettings rolls back when a staged put throws', () => {
	seedSettings();
	const before = settingsRows();
	withFailingSettingsPut(() => updateSettings({ instanceName: 'Lost update', smtpPass: null }));
	expect(settingsRows()).toEqual(before);
});

test('getSettings rolls back a failed repair and preserves valid fields when retried', () => {
	seedSettings();
	ctx.kit.updateTable(settings).set({ default_flight_checkin_lead_hours: null }).executeSync();
	corruptSettings();
	const [before] = settingsRows();
	withFailingSettingsPut(getSettings);
	expect(settingsRows()).toEqual([before]);

	expect(getSettings()).toMatchObject({
		defaultCurrency: 'USD',
		sessionCookieSameSite: 'lax',
		setupComplete: true,
		instanceName: 'My trips',
		smtpPass: 'encrypted-secret',
		defaultFlightCheckinLeadHours: 24
	});
	expect(settingsRows()).toEqual([{
		...before,
		default_currency: 'USD',
		session_cookie_same_site: 'lax'
	}]);
});

test('getSettings stops after one unsuccessful repair', () => {
	corruptSettings();
	const update = ctx.kit.updateTable.bind(ctx.kit);
	const repair = vi.spyOn(ctx.kit, 'updateTable').mockImplementation((table) => {
		const builder = update(table);
		vi.spyOn(builder, 'executeSync').mockReturnValue([]);
		return builder;
	});
	try {
		expect(getSettings).toThrow('Settings row remains invalid after repair');
		expect(repair).toHaveBeenCalledTimes(1);
	} finally {
		repair.mockRestore();
		getSettings();
	}
});

test('updateSettings repairs stored corruption and validates the caller patch together', () => {
	seedSettings();
	corruptSettings();
	const [before] = settingsRows();
	expect(() =>
		updateSettings({ instanceName: 'New name', sessionCookieSameSite: 'none' as never })
	).toThrow(KitValidationError);
	expect(settingsRows()).toEqual([before]);

	withFailingSettingsPut(() => updateSettings({ instanceName: 'New name' }));
	expect(settingsRows()).toEqual([before]);

	updateSettings({ instanceName: 'New name' });
	expect(settingsRows()).toEqual([{
		...before,
		instance_name: 'New name',
		default_currency: 'USD',
		session_cookie_same_site: 'lax'
	}]);
});
