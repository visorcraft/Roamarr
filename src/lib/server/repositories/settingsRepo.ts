import { kit } from '$lib/server/db';
import {
	settings,
	benefitTemplates,
	SESSION_COOKIE_SAME_SITE_VALUES
} from '$lib/server/db/mongrelSchema';
import { eq } from '@visorcraft/mongreldb-kit';
import type { Row, Update, Insert } from '@visorcraft/mongreldb-kit';
import {
	DEFAULT_EMBEDDINGS_CONFIG,
	type EmbeddingsConfig,
	parseEmbeddingsConfig,
	serializeEmbeddingsConfig
} from '$lib/server/embeddings/config';

export type SessionCookieSameSite = (typeof SESSION_COOKIE_SAME_SITE_VALUES)[number];

export type Settings = {
	id: number;
	instanceName: string;
	setupComplete: boolean;
	allowRegistration: boolean;
	defaultTimezone: string;
	defaultCurrency: string;
	defaultDateFormat: string;
	defaultDatetimeFormat: string;
	defaultFlightCheckinLeadHours: number;
	defaultDocumentExpiryLeadDays: number;
	defaultMailHoldLeadDays: number;
	emailPollIntervalMinutes: number;
	smtpHost: string | null;
	smtpPort: number | null;
	smtpSecurity: string | null;
	smtpUser: string | null;
	smtpPass: string | null;
	smtpFrom: string | null;
	allowUserImap: boolean;
	allowUserSmtp: boolean;
	allowUserParsingProviders: boolean;
	allowUserMcpClients: boolean;
	allowMcpPii: boolean;
	globalImapEnabled: boolean;
	globalImapHost: string | null;
	globalImapPort: number | null;
	globalImapSecurity: string;
	globalImapUsername: string | null;
	globalImapPassword: string | null;
	globalImapMailbox: string;
	globalImapLastUid: number | null;
	globalImapLastPolledAt: string | null;
	globalImapLastError: string | null;
	globalAiEnabled: boolean;
	globalAiAuthMode: 'token' | 'oauth';
	globalAiBaseUrl: string | null;
	globalAiModel: string | null;
	globalAiToken: string | null;
	globalAiTokenUrl: string | null;
	globalAiClientId: string | null;
	globalAiClientSecret: string | null;
	globalAiScope: string | null;
	webhookUrl: string | null;
	mapsEnabled: boolean;
	mapsGeonamesImportedAt: string | null;
	mapsTileProvider: string;
	mapsTileUrl: string | null;
	mapsTileAttribution: string | null;
	mapsTileApiKey: string | null;
	placeSearchProvider: 'nominatim' | 'google';
	/** Encrypted at rest; null when no Google Places API key is stored. */
	placeSearchGoogleApiKey: string | null;
	sessionCookieSameSite: SessionCookieSameSite;
	oauthClientAllowList: string[] | null;
	oidcEnabled: boolean;
	oidcDiscoveryUrl: string | null;
	oidcClientId: string | null;
	/** Encrypted at rest; null when no secret is stored. */
	oidcClientSecret: string | null;
	/** Login-button label; defaults to "SSO". */
	oidcDisplayName: string;
	/** ntfy server base URL; null means the default https://ntfy.sh. */
	ntfyServerUrl: string | null;
	/** ntfy topic; null disables the ntfy channel. */
	ntfyTopic: string | null;
	/** Encrypted at rest; null when no token is stored. */
	ntfyToken: string | null;
	/** Scheduled automatic backups (admin). */
	backupAutoEnabled: boolean;
	backupIntervalHours: number;
	backupRetentionCount: number;
	backupLastAutoAt: string | null;
	/** Local MiniLM / ONNX semantic search settings (disabled by default). */
	embeddings: EmbeddingsConfig;
};

export type SettingsPatch = Partial<Omit<Settings, 'id'>>;

export type BenefitTemplate = {
	id: number;
	benefitType: string;
	name: string;
	coverageAmount: number | null;
	currency: string;
	description: string | null;
};

export type BenefitTemplateInput = Omit<BenefitTemplate, 'id'>;
export type BenefitTemplatePatch = Partial<BenefitTemplateInput>;

const SETTINGS_KEY_MAP: Record<string, string> = {
	instanceName: 'instance_name',
	setupComplete: 'setup_complete',
	allowRegistration: 'allow_registration',
	defaultTimezone: 'default_timezone',
	defaultCurrency: 'default_currency',
	defaultDateFormat: 'default_date_format',
	defaultDatetimeFormat: 'default_datetime_format',
	defaultFlightCheckinLeadHours: 'default_flight_checkin_lead_hours',
	defaultDocumentExpiryLeadDays: 'default_document_expiry_lead_days',
	defaultMailHoldLeadDays: 'default_mail_hold_lead_days',
	emailPollIntervalMinutes: 'email_poll_interval_minutes',
	smtpHost: 'smtp_host',
	smtpPort: 'smtp_port',
	smtpSecurity: 'smtp_security',
	smtpUser: 'smtp_user',
	smtpPass: 'smtp_pass',
	smtpFrom: 'smtp_from',
	webhookUrl: 'webhook_url',
	mapsEnabled: 'maps_enabled',
	mapsGeonamesImportedAt: 'maps_geonames_imported_at',
	mapsTileProvider: 'maps_tile_provider',
	mapsTileUrl: 'maps_tile_url',
	mapsTileAttribution: 'maps_tile_attribution',
	mapsTileApiKey: 'maps_tile_api_key',
	placeSearchProvider: 'place_search_provider',
	placeSearchGoogleApiKey: 'place_search_google_api_key',
	sessionCookieSameSite: 'session_cookie_same_site',
	oauthClientAllowList: 'oauth_client_allow_list',
	oidcEnabled: 'oidc_enabled',
	oidcDiscoveryUrl: 'oidc_discovery_url',
	oidcClientId: 'oidc_client_id',
	oidcClientSecret: 'oidc_client_secret',
	oidcDisplayName: 'oidc_display_name',
	ntfyServerUrl: 'ntfy_server_url',
	ntfyTopic: 'ntfy_topic',
	ntfyToken: 'ntfy_token',
	backupAutoEnabled: 'backup_auto_enabled',
	backupIntervalHours: 'backup_interval_hours',
	backupRetentionCount: 'backup_retention_count',
	backupLastAutoAt: 'backup_last_auto_at'
};

const SETTINGS_INT_FIELDS = new Set([
	'default_flight_checkin_lead_hours',
	'default_document_expiry_lead_days',
	'default_mail_hold_lead_days',
	'email_poll_interval_minutes',
	'smtp_port',
	'backup_interval_hours',
	'backup_retention_count'
]);

const EMAIL_SETTING_KEYS = [
	'allowUserImap', 'allowUserSmtp', 'allowUserParsingProviders', 'allowUserMcpClients', 'allowMcpPii', 'globalImapEnabled',
	'globalImapHost', 'globalImapPort', 'globalImapSecurity', 'globalImapUsername',
	'globalImapPassword', 'globalImapMailbox', 'globalImapLastUid', 'globalImapLastPolledAt',
	'globalImapLastError', 'globalAiEnabled', 'globalAiAuthMode', 'globalAiBaseUrl', 'globalAiModel', 'globalAiToken',
	'globalAiTokenUrl', 'globalAiClientId', 'globalAiClientSecret', 'globalAiScope'
] as const;

const EMAIL_DEFAULTS = {
	allowUserImap: true, allowUserSmtp: false, allowUserParsingProviders: false, allowUserMcpClients: false, allowMcpPii: false,
	globalImapEnabled: true, globalImapHost: null, globalImapPort: null,
	globalImapSecurity: 'ssl/tls', globalImapUsername: null, globalImapPassword: null,
	globalImapMailbox: 'INBOX', globalImapLastUid: null, globalImapLastPolledAt: null,
	globalImapLastError: null, globalAiEnabled: false, globalAiAuthMode: 'token' as const, globalAiBaseUrl: null,
	globalAiModel: null, globalAiToken: null, globalAiTokenUrl: null, globalAiClientId: null,
	globalAiClientSecret: null, globalAiScope: null
};

function nullableText(value: string | null): string | null {
	return value === '' ? null : value;
}

function toSettingsRow(row: Row<typeof settings>): Settings {
	const email = { ...EMAIL_DEFAULTS, ...(row.email_processing_config ? JSON.parse(row.email_processing_config as string) : {}) };
	return {
		id: Number(row.id),
		instanceName: row.instance_name,
		setupComplete: row.setup_complete,
		allowRegistration: row.allow_registration,
		defaultTimezone: row.default_timezone,
		defaultCurrency: row.default_currency,
		defaultDateFormat: (row.default_date_format as unknown as string) || 'yyyy-MM-dd',
		defaultDatetimeFormat: (row.default_datetime_format as unknown as string) || 'yyyy-MM-dd h:mm a',
		defaultFlightCheckinLeadHours:
			row.default_flight_checkin_lead_hours == null ? 24 : Number(row.default_flight_checkin_lead_hours),
		defaultDocumentExpiryLeadDays:
			row.default_document_expiry_lead_days == null ? 90 : Number(row.default_document_expiry_lead_days),
		defaultMailHoldLeadDays:
			row.default_mail_hold_lead_days == null ? 3 : Number(row.default_mail_hold_lead_days),
		emailPollIntervalMinutes: Number(row.email_poll_interval_minutes ?? 5n),
		smtpHost: nullableText(row.smtp_host),
		smtpPort: row.smtp_port == null || row.smtp_port === 0n ? null : Number(row.smtp_port),
		smtpSecurity: nullableText(row.smtp_security),
		smtpUser: nullableText(row.smtp_user),
		smtpPass: nullableText(row.smtp_pass),
		smtpFrom: nullableText(row.smtp_from),
		...email,
		webhookUrl: nullableText(row.webhook_url),
		mapsEnabled: row.maps_enabled,
		mapsGeonamesImportedAt: nullableText(row.maps_geonames_imported_at),
		mapsTileProvider: row.maps_tile_provider,
		mapsTileUrl: nullableText(row.maps_tile_url),
		mapsTileAttribution: nullableText(row.maps_tile_attribution),
		mapsTileApiKey: nullableText(row.maps_tile_api_key),
		placeSearchProvider: row.place_search_provider === 'google' ? 'google' : 'nominatim',
		placeSearchGoogleApiKey: nullableText(row.place_search_google_api_key),
		sessionCookieSameSite: (row.session_cookie_same_site as SessionCookieSameSite) ?? 'lax',
		oauthClientAllowList: row.oauth_client_allow_list
			? (JSON.parse(row.oauth_client_allow_list as string) as string[])
			: null,
		oidcEnabled: Boolean(row.oidc_enabled),
		oidcDiscoveryUrl: nullableText(row.oidc_discovery_url),
		oidcClientId: nullableText(row.oidc_client_id),
		oidcClientSecret: nullableText(row.oidc_client_secret),
		oidcDisplayName: nullableText(row.oidc_display_name) ?? 'SSO',
		ntfyServerUrl: nullableText(row.ntfy_server_url),
		ntfyTopic: nullableText(row.ntfy_topic),
		ntfyToken: nullableText(row.ntfy_token),
		backupAutoEnabled: Boolean(row.backup_auto_enabled),
		backupIntervalHours:
			row.backup_interval_hours == null ? 24 : Number(row.backup_interval_hours),
		backupRetentionCount:
			row.backup_retention_count == null ? 7 : Number(row.backup_retention_count),
		backupLastAutoAt: nullableText(row.backup_last_auto_at),
		embeddings: parseEmbeddingsConfig(row.embeddings_config)
	};
}

function toKitSettingsPatch(patch: SettingsPatch): Update<typeof settings> {
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(patch)) {
		if (value === undefined) continue;
		if (key === 'embeddings') {
			out.embeddings_config = serializeEmbeddingsConfig(
				value == null
					? DEFAULT_EMBEDDINGS_CONFIG
					: { ...DEFAULT_EMBEDDINGS_CONFIG, ...(value as EmbeddingsConfig) }
			);
			continue;
		}
		const kitKey = SETTINGS_KEY_MAP[key] ?? key;
		if (SETTINGS_INT_FIELDS.has(kitKey) && value !== null) {
			out[kitKey] = BigInt(value as number);
		} else if (kitKey === 'oauth_client_allow_list' && value !== null) {
			out[kitKey] = JSON.stringify(value);
		} else {
			out[kitKey] = value;
		}
	}
	return out as Update<typeof settings>;
}

function toBenefitTemplateRow(row: Row<typeof benefitTemplates>): BenefitTemplate {
	return {
		id: Number(row.id),
		benefitType: row.benefit_type,
		name: row.name,
		coverageAmount: row.coverage_amount == null ? null : Number(row.coverage_amount),
		currency: row.currency,
		description: nullableText(row.description)
	};
}

function toKitBenefitTemplateInput(input: BenefitTemplateInput): any {
	return {
		benefit_type: input.benefitType,
		name: input.name,
		coverage_amount: input.coverageAmount == null ? null : BigInt(input.coverageAmount),
		currency: input.currency,
		description: input.description ?? null
	};
}

function toKitBenefitTemplatePatch(patch: BenefitTemplatePatch): Update<typeof benefitTemplates> {
	const out: Record<string, unknown> = {};
	if (patch.benefitType !== undefined) out.benefit_type = patch.benefitType;
	if (patch.name !== undefined) out.name = patch.name;
	if (patch.coverageAmount !== undefined) {
		out.coverage_amount = patch.coverageAmount == null ? null : BigInt(patch.coverageAmount);
	}
	if (patch.currency !== undefined) out.currency = patch.currency;
	if (patch.description !== undefined) out.description = patch.description ?? null;
	return out as Update<typeof benefitTemplates>;
}

const DEFAULT_BENEFIT_TEMPLATES: BenefitTemplateInput[] = [
	{
		benefitType: 'trip_delay',
		name: 'Trip delay reimbursement',
		coverageAmount: 50000,
		currency: 'USD',
		description: 'Reimburses meals, lodging and transport when a trip is delayed.'
	},
	{
		benefitType: 'baggage_delay',
		name: 'Baggage delay reimbursement',
		coverageAmount: 10000,
		currency: 'USD',
		description: 'Reimburses essential purchases when checked baggage is delayed.'
	},
	{
		benefitType: 'trip_cancellation',
		name: 'Trip cancellation reimbursement',
		coverageAmount: 100000,
		currency: 'USD',
		description: 'Reimburses non-refundable trip costs if you cancel for a covered reason.'
	}
];

// Keep repair defaults in sync with the settings schema.
const HARDCODED_DEFAULTS: Record<string, unknown> = {
	instance_name: 'Roamarr',
	setup_complete: false,
	allow_registration: false,
	default_timezone: 'UTC',
	default_currency: 'USD',
	default_date_format: 'yyyy-MM-dd',
	default_datetime_format: 'yyyy-MM-dd h:mm a',
	default_flight_checkin_lead_hours: 24n,
	default_document_expiry_lead_days: 90n,
	default_mail_hold_lead_days: 3n,
	email_poll_interval_minutes: 5n,
	maps_enabled: false,
	maps_tile_provider: 'openstreetmap',
	session_cookie_same_site: 'lax',
	smtp_host: null,
	smtp_port: null,
	smtp_security: null,
	smtp_user: null,
	smtp_pass: null,
	smtp_from: null,
	email_processing_config: null,
	webhook_url: null,
	maps_geonames_imported_at: null,
	maps_tile_url: null,
	maps_tile_attribution: null,
	maps_tile_api_key: null,
	oauth_client_allow_list: null,
	oidc_enabled: false,
	oidc_discovery_url: null,
	oidc_client_id: null,
	oidc_client_secret: null,
	oidc_display_name: null,
	ntfy_server_url: null,
	ntfy_topic: null,
	ntfy_token: null,
	backup_auto_enabled: false,
	backup_interval_hours: 24n,
	backup_retention_count: 7n,
	backup_last_auto_at: null,
	place_search_provider: null,
	place_search_google_api_key: null,
	embeddings_config: serializeEmbeddingsConfig(DEFAULT_EMBEDDINGS_CONFIG)
};

const settingsDataColumns = settings.columns.filter((col) => !settings.primaryKey.includes(col.name));

function isValidSettingsColumnValue(col: (typeof settings.columns)[number], value: unknown): boolean {
	if (value == null) return col.nullable;
	if (col.enumValues && (typeof value !== 'string' || !col.enumValues.includes(value))) return false;

	switch (col.storageType) {
		case 'bool': return typeof value === 'boolean';
		case 'int64': return typeof value === 'bigint';
		case 'float64': return typeof value === 'number';
		case 'text':
		case 'timestamp':
		case 'date': return typeof value === 'string';
		case 'bytes': return value instanceof Uint8Array;
		case 'json':
			try {
				JSON.stringify(value);
				return true;
			} catch {
				return false;
			}
		default: return true;
	}
}

function settingsRowNeedsRepair(row: Row<typeof settings>): boolean {
	return settingsDataColumns.some((col) => !isValidSettingsColumnValue(col, row[col.name]));
}

function rebuildSettingsRow(existing: Row<typeof settings>): void {
	const rebuilt: Record<string, unknown> = {};
	for (const col of settingsDataColumns) {
		const current = existing[col.name];
		rebuilt[col.name] = isValidSettingsColumnValue(col, current)
			? current
			: HARDCODED_DEFAULTS[col.name];
	}

	kit
		.updateTable(settings)
		.set(rebuilt as Update<typeof settings>)
		.where(eq(settings.id, existing.id))
		.executeSync();
}

function getSettingsInternal(repaired: boolean): Settings {
	let [row] = kit.selectFrom(settings).executeSync();
	if (!row) {
		if (repaired) throw new Error('Settings row missing after repair');
		row = kit
			.insertInto(settings)
			.values({ ...HARDCODED_DEFAULTS, id: 1n } as Insert<typeof settings>)
			.executeSync();
	}
	if (settingsRowNeedsRepair(row)) {
		if (repaired) throw new Error('Settings row remains invalid after repair');
		rebuildSettingsRow(row);
		return getSettingsInternal(true);
	}
	return toSettingsRow(row);
}

export function getSettings(): Settings {
	return getSettingsInternal(false);
}

export function updateSettings(patch: SettingsPatch): void {
	let [current] = kit.selectFrom(settings).executeSync();
	if (!current) {
		getSettings();
		[current] = kit.selectFrom(settings).executeSync();
		if (!current) throw new Error('Settings row missing after initialization');
	}

	const repairPatch: Record<string, unknown> = {};
	for (const col of settingsDataColumns) {
		if (!isValidSettingsColumnValue(col, current[col.name])) {
			repairPatch[col.name] = HARDCODED_DEFAULTS[col.name];
		}
	}

	const patchCopy = { ...patch } as Record<string, unknown>;
	const emailPatch: Record<string, unknown> = {};
	for (const key of EMAIL_SETTING_KEYS) {
		if (patchCopy[key] !== undefined) emailPatch[key] = patchCopy[key];
		delete patchCopy[key];
	}
	const kitPatch = toKitSettingsPatch(patchCopy as SettingsPatch) as Record<string, unknown>;
	if (Object.keys(emailPatch).length > 0) {
		const storedEmail = Object.hasOwn(repairPatch, 'email_processing_config')
			? repairPatch.email_processing_config
			: current.email_processing_config;
		const email = storedEmail ? JSON.parse(storedEmail as string) : {};
		const currentEmail = { ...EMAIL_DEFAULTS, ...email };
		const nextEmail = { ...currentEmail, ...emailPatch };
		if (emailPatch.globalImapLastUid === undefined && (
			(currentEmail.globalImapHost ?? null) !== (nextEmail.globalImapHost ?? null) ||
			(currentEmail.globalImapUsername ?? null) !== (nextEmail.globalImapUsername ?? null) ||
			(currentEmail.globalImapMailbox || 'INBOX') !== (nextEmail.globalImapMailbox || 'INBOX')
		)) nextEmail.globalImapLastUid = null;
		kitPatch.email_processing_config = JSON.stringify(nextEmail);
	}

	const updatePatch = { ...repairPatch, ...kitPatch };
	if (Object.keys(updatePatch).length === 0) return;
	kit
		.updateTable(settings)
		.set(updatePatch as Update<typeof settings>)
		.where(eq(settings.id, current.id))
		.executeSync();
}

export function ensureDefaultBenefitTemplates(): void {
	const count = kit.selectFrom(benefitTemplates).selectCount().executeSync();
	if (count > 0n) return;
	for (const template of DEFAULT_BENEFIT_TEMPLATES) {
		kit.insertInto(benefitTemplates).values(toKitBenefitTemplateInput(template) as any).executeSync();
	}
}

export function listBenefitTemplates(): BenefitTemplate[] {
	const rows = kit.selectFrom(benefitTemplates).executeSync();
	return rows.map(toBenefitTemplateRow);
}

export function getBenefitTemplateById(id: number): BenefitTemplate | undefined {
	const rows = kit
		.selectFrom(benefitTemplates)
		.where(eq(benefitTemplates.id, BigInt(id)))
		.executeSync();
	return rows[0] ? toBenefitTemplateRow(rows[0]) : undefined;
}

export function createBenefitTemplate(input: BenefitTemplateInput): BenefitTemplate {
	const row = kit
		.insertInto(benefitTemplates)
		.values(toKitBenefitTemplateInput(input) as any)
		.executeSync();
	return toBenefitTemplateRow(row);
}

export function updateBenefitTemplate(id: number, patch: BenefitTemplatePatch): BenefitTemplate | null {
	const rows = kit
		.updateTable(benefitTemplates)
		.set(toKitBenefitTemplatePatch(patch))
		.where(eq(benefitTemplates.id, BigInt(id)))
		.executeSync();
	return rows[0] ? toBenefitTemplateRow(rows[0]) : null;
}

export function deleteBenefitTemplate(id: number): bigint {
	return kit.deleteFrom(benefitTemplates).where(eq(benefitTemplates.id, BigInt(id))).executeSync();
}
