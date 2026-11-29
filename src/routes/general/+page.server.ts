import { fail, isHttpError, isRedirect, redirect, type Actions } from '@sveltejs/kit';
import { Readable } from 'node:stream';
import { Info } from 'luxon';
import { requireAdmin } from '$lib/server/auth';
import { getMapSettings, getSettings, updateSettings } from '$lib/server/settings';
import { importMapTexture, hasMapTexture } from '$lib/server/mapsAssets';
import { encrypt } from '$lib/server/crypto';
import { logAudit, getAdminStats } from '$lib/server/audit';
import { setFlash } from '$lib/server/flash';
import { deliver } from '$lib/server/notify';
import { checkRateLimit } from '$lib/server/rateLimit';
import { isValidNtfyServerUrl, isValidNtfyTopic } from '$lib/server/notify';
import { currency as parseCurrency, nonNegativeInteger } from '$lib/server/validation';
import { importCitiesFromReadable, importCitiesFromUrl } from '$lib/server/geonames';
import { isValidMapTileUrl, MAP_TILE_PROVIDERS, type MapTileProvider } from '$lib/server/mapTiles';
import { PLACE_SEARCH_PROVIDERS, type PlaceSearchProvider } from '$lib/server/placeSearch';
import { oidcRedirectUri, resolveOrigin } from '$lib/server/oidc';
import { SESSION_COOKIE_SAME_SITE_VALUES } from '$lib/server/db/mongrelSchema';
import type { SessionCookieSameSite } from '$lib/server/db/mongrelSchema';
import {
	DATE_FORMAT_OPTIONS,
	DATETIME_FORMAT_OPTIONS
} from '$lib/dateFormat';
import type { PageServerLoad } from './$types';

function userFacingError(e: unknown, fallback: string): string {
	console.error(fallback, e);
	return fallback;
}

const MAP_RATE_LIMITS = {
	enable: { maxAttempts: 3, windowMs: 60_000 },
	cities: { maxAttempts: 3, windowMs: 60_000 },
	texture: { maxAttempts: 3, windowMs: 60_000 },
	upload: { maxAttempts: 3, windowMs: 60_000 }
} as const;

function rateLimitFailure(ip: string, route: string, opts: { maxAttempts: number; windowMs: number }) {
	const limit = checkRateLimit(ip, route, opts);
	if (limit.allowed) return null;
	return fail(429, { error: 'Too many attempts. Try again later.', retryAfter: limit.retryAfter });
}

class SettingsValidationError extends Error {}

export function _saveAdminSettings(
	userId: number,
	i: {
		instanceName?: string;
		allowRegistration?: boolean;
		defaultTimezone?: string;
		defaultCurrency?: string;
		defaultDateFormat?: string;
		defaultDatetimeFormat?: string;
		defaultFlightCheckinLeadHours?: number;
		defaultDocumentExpiryLeadDays?: number;
		defaultMailHoldLeadDays?: number;
		emailPollIntervalMinutes?: number;
		smtpHost?: string;
		smtpPort?: number | null;
		smtpSecurity?: string;
		smtpUser?: string;
		smtpPass?: string | null;
		smtpFrom?: string;
		allowUserImap?: boolean;
		allowUserSmtp?: boolean;
		allowUserParsingProviders?: boolean;
		globalImapEnabled?: boolean;
		globalImapHost?: string | null;
		globalImapPort?: number | null;
		globalImapSecurity?: string;
		globalImapUsername?: string | null;
		globalImapPassword?: string | null;
		globalImapMailbox?: string;
		globalAiEnabled?: boolean;
		globalAiAuthMode?: 'token' | 'oauth';
		globalAiBaseUrl?: string | null;
		globalAiModel?: string | null;
		globalAiToken?: string | null;
		globalAiTokenUrl?: string | null;
		globalAiClientId?: string | null;
		globalAiClientSecret?: string | null;
		globalAiScope?: string | null;
		webhookUrl?: string;
		ntfyServerUrl?: string;
		ntfyTopic?: string;
		ntfyToken?: string | null;
		backupAutoEnabled?: boolean;
		backupIntervalHours?: number;
		backupRetentionCount?: number;
		mapsTileProvider?: MapTileProvider;
		mapsTileUrl?: string | null;
		mapsTileAttribution?: string | null;
		mapsTileApiKey?: string | null;
		placeSearchProvider?: PlaceSearchProvider;
		placeSearchGoogleApiKey?: string | null;
		sessionCookieSameSite?: SessionCookieSameSite;
		oauthClientAllowList?: string[] | null;
		allowUserMcpClients?: boolean;
		allowMcpPii?: boolean;
		oidcEnabled?: boolean;
		oidcDiscoveryUrl?: string | null;
		oidcClientId?: string | null;
		oidcClientSecret?: string | null;
		oidcDisplayName?: string;
	}
) {
	if (
		i.defaultFlightCheckinLeadHours !== undefined &&
		!nonNegativeInteger(i.defaultFlightCheckinLeadHours)
	)
		throw new SettingsValidationError('Default flight check-in lead must be a non-negative integer');
	if (
		i.defaultDocumentExpiryLeadDays !== undefined &&
		!nonNegativeInteger(i.defaultDocumentExpiryLeadDays)
	)
		throw new SettingsValidationError('Default document expiry lead must be a non-negative integer');
	if (i.defaultMailHoldLeadDays !== undefined && !nonNegativeInteger(i.defaultMailHoldLeadDays))
		throw new SettingsValidationError('Default mail hold lead must be a non-negative integer');
	if (i.emailPollIntervalMinutes !== undefined && (!Number.isInteger(i.emailPollIntervalMinutes) || i.emailPollIntervalMinutes < 1 || i.emailPollIntervalMinutes > 1440))
		throw new SettingsValidationError('Email poll interval must be between 1 and 1440 minutes');
	if (i.defaultCurrency !== undefined) {
		const defaultCurrency = parseCurrency(i.defaultCurrency, 'Default currency');
		if (!defaultCurrency.ok) throw new SettingsValidationError(defaultCurrency.error);
		i = { ...i, defaultCurrency: defaultCurrency.value };
	}
	if (i.defaultDateFormat !== undefined && !DATE_FORMAT_OPTIONS.some((o) => o.value === i.defaultDateFormat)) {
		throw new SettingsValidationError('Invalid default date format');
	}
	if (
		i.defaultDatetimeFormat !== undefined &&
		!DATETIME_FORMAT_OPTIONS.some((o) => o.value === i.defaultDatetimeFormat)
	) {
		throw new SettingsValidationError('Invalid default date/time format');
	}
	if (
		i.sessionCookieSameSite !== undefined &&
		!SESSION_COOKIE_SAME_SITE_VALUES.includes(i.sessionCookieSameSite)
	) {
		throw new SettingsValidationError('Session cookie SameSite must be lax or strict');
	}
	if (i.ntfyServerUrl && !isValidNtfyServerUrl(i.ntfyServerUrl)) {
		throw new SettingsValidationError('ntfy server URL must be a valid https URL without credentials');
	}
	if (i.ntfyTopic && !isValidNtfyTopic(i.ntfyTopic)) {
		throw new SettingsValidationError('ntfy topic may only contain letters, digits, dashes and underscores (max 64)');
	}
	if (
		i.backupIntervalHours !== undefined &&
		(!Number.isInteger(i.backupIntervalHours) || i.backupIntervalHours < 1 || i.backupIntervalHours > 720)
	)
		throw new SettingsValidationError('Backup interval must be an integer between 1 and 720 hours');
	if (
		i.backupRetentionCount !== undefined &&
		(!Number.isInteger(i.backupRetentionCount) || i.backupRetentionCount < 1 || i.backupRetentionCount > 100)
	)
		throw new SettingsValidationError('Retention must be an integer between 1 and 100 backups');
	const patch: Record<string, unknown> = {};
	if (i.instanceName !== undefined) patch.instanceName = i.instanceName;
	if (i.allowRegistration !== undefined) patch.allowRegistration = i.allowRegistration;
	if (i.defaultTimezone !== undefined) {
		const tz = i.defaultTimezone.trim();
		if (!tz.length || !Info.isValidIANAZone(tz)) {
			throw new SettingsValidationError('Default timezone must be a valid IANA timezone');
		}
		patch.defaultTimezone = tz;
	}
	if (i.defaultCurrency !== undefined) patch.defaultCurrency = i.defaultCurrency;
	if (i.defaultDateFormat !== undefined) patch.defaultDateFormat = i.defaultDateFormat;
	if (i.defaultDatetimeFormat !== undefined) patch.defaultDatetimeFormat = i.defaultDatetimeFormat;
	if (i.defaultFlightCheckinLeadHours !== undefined)
		patch.defaultFlightCheckinLeadHours = i.defaultFlightCheckinLeadHours;
	if (i.defaultDocumentExpiryLeadDays !== undefined)
		patch.defaultDocumentExpiryLeadDays = i.defaultDocumentExpiryLeadDays;
	if (i.defaultMailHoldLeadDays !== undefined) patch.defaultMailHoldLeadDays = i.defaultMailHoldLeadDays;
	if (i.emailPollIntervalMinutes !== undefined) patch.emailPollIntervalMinutes = i.emailPollIntervalMinutes;
	if (i.smtpHost !== undefined) patch.smtpHost = i.smtpHost || null;
	if (i.smtpPort !== undefined) {
		const port = i.smtpPort;
		if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) {
			throw new SettingsValidationError('SMTP port must be an integer between 1 and 65535');
		}
		patch.smtpPort = port;
	}
	if (i.smtpSecurity !== undefined) patch.smtpSecurity = i.smtpSecurity || null;
	if (i.smtpUser !== undefined) patch.smtpUser = i.smtpUser || null;
	if (i.smtpFrom !== undefined) patch.smtpFrom = i.smtpFrom || null;
	if (i.allowUserImap !== undefined) patch.allowUserImap = i.allowUserImap;
	if (i.allowUserSmtp !== undefined) patch.allowUserSmtp = i.allowUserSmtp;
	if (i.allowUserParsingProviders !== undefined) patch.allowUserParsingProviders = i.allowUserParsingProviders;
	if (i.globalImapEnabled !== undefined) patch.globalImapEnabled = i.globalImapEnabled;
	if (i.globalImapHost !== undefined) patch.globalImapHost = i.globalImapHost;
	if (i.globalImapPort !== undefined) {
		const port = i.globalImapPort;
		if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) {
			throw new SettingsValidationError('IMAP port must be an integer between 1 and 65535');
		}
		patch.globalImapPort = port;
	}
	if (i.globalImapSecurity !== undefined) patch.globalImapSecurity = i.globalImapSecurity;
	if (i.globalImapUsername !== undefined) patch.globalImapUsername = i.globalImapUsername;
	if (i.globalImapMailbox !== undefined) patch.globalImapMailbox = i.globalImapMailbox;
	if (i.globalAiEnabled !== undefined) patch.globalAiEnabled = i.globalAiEnabled;
	if (i.globalAiAuthMode !== undefined) patch.globalAiAuthMode = i.globalAiAuthMode;
	if (i.globalAiBaseUrl !== undefined) patch.globalAiBaseUrl = i.globalAiBaseUrl;
	if (i.globalAiModel !== undefined) patch.globalAiModel = i.globalAiModel;
	if (i.globalAiTokenUrl !== undefined) patch.globalAiTokenUrl = i.globalAiTokenUrl;
	if (i.globalAiClientId !== undefined) patch.globalAiClientId = i.globalAiClientId;
	if (i.globalAiScope !== undefined) patch.globalAiScope = i.globalAiScope;
	if (i.webhookUrl !== undefined) patch.webhookUrl = i.webhookUrl || null;
	if (i.ntfyServerUrl !== undefined) patch.ntfyServerUrl = i.ntfyServerUrl || null;
	if (i.ntfyTopic !== undefined) patch.ntfyTopic = i.ntfyTopic || null;
	if (i.ntfyToken !== undefined) patch.ntfyToken = i.ntfyToken ? encrypt(i.ntfyToken) : null;
	if (i.backupAutoEnabled !== undefined) patch.backupAutoEnabled = i.backupAutoEnabled;
	if (i.backupIntervalHours !== undefined) patch.backupIntervalHours = i.backupIntervalHours;
	if (i.backupRetentionCount !== undefined) patch.backupRetentionCount = i.backupRetentionCount;
	if (i.mapsTileProvider !== undefined) patch.mapsTileProvider = i.mapsTileProvider ?? 'openstreetmap';
	if (i.mapsTileUrl !== undefined) {
		const tileUrl = i.mapsTileUrl?.trim() || null;
		if (tileUrl !== null && !isValidMapTileUrl(tileUrl)) {
			throw new SettingsValidationError('Tile URL must be a valid http(s) URL');
		}
		patch.mapsTileUrl = tileUrl;
	}
	if (i.mapsTileAttribution !== undefined) patch.mapsTileAttribution = i.mapsTileAttribution ?? null;
	if (i.sessionCookieSameSite !== undefined) patch.sessionCookieSameSite = i.sessionCookieSameSite ?? 'lax';
	if (i.oauthClientAllowList !== undefined) patch.oauthClientAllowList = i.oauthClientAllowList ?? null;
	if (i.allowUserMcpClients !== undefined) patch.allowUserMcpClients = i.allowUserMcpClients;
	if (i.allowMcpPii !== undefined) patch.allowMcpPii = i.allowMcpPii;
	if (i.smtpPass !== undefined) patch.smtpPass = i.smtpPass ? encrypt(i.smtpPass) : null;
	if (i.globalImapPassword !== undefined) patch.globalImapPassword = i.globalImapPassword ? encrypt(i.globalImapPassword) : null;
	if (i.globalAiToken !== undefined) patch.globalAiToken = i.globalAiToken ? encrypt(i.globalAiToken) : null;
	if (i.globalAiClientSecret !== undefined) patch.globalAiClientSecret = i.globalAiClientSecret ? encrypt(i.globalAiClientSecret) : null;
	if (i.mapsTileApiKey !== undefined)
		patch.mapsTileApiKey = i.mapsTileApiKey ? encrypt(i.mapsTileApiKey) : null;
	if (i.placeSearchProvider !== undefined) {
		if (!PLACE_SEARCH_PROVIDERS.includes(i.placeSearchProvider)) throw new SettingsValidationError('Invalid place search provider');
		patch.placeSearchProvider = i.placeSearchProvider;
	}
	if (i.placeSearchGoogleApiKey !== undefined)
		patch.placeSearchGoogleApiKey = i.placeSearchGoogleApiKey ? encrypt(i.placeSearchGoogleApiKey) : null;
	if (i.oidcEnabled !== undefined) patch.oidcEnabled = i.oidcEnabled;
	if (i.oidcDiscoveryUrl !== undefined) patch.oidcDiscoveryUrl = i.oidcDiscoveryUrl || null;
	if (i.oidcClientId !== undefined) patch.oidcClientId = i.oidcClientId || null;
	if (i.oidcClientSecret !== undefined)
		patch.oidcClientSecret = i.oidcClientSecret ? encrypt(i.oidcClientSecret) : null;
	if (i.oidcDisplayName !== undefined) patch.oidcDisplayName = i.oidcDisplayName.trim() || 'SSO';
	updateSettings(patch);
	logAudit(userId, 'settings_update', 'settings', 1, {
		changed: Object.keys(patch).filter(
			(key) => ![
				'smtpPass', 'globalImapPassword', 'globalAiToken', 'globalAiClientSecret',
				'oidcClientSecret', 'ntfyToken', 'mapsTileApiKey', 'placeSearchGoogleApiKey'
			].includes(key)
		),
		smtpPassSet: patch.smtpPass !== undefined,
		oidcClientSecretSet: patch.oidcClientSecret !== undefined,
		ntfyTokenSet: patch.ntfyToken !== undefined,
		mapsTileApiKeySet: patch.mapsTileApiKey !== undefined,
		placeSearchGoogleApiKeySet: patch.placeSearchGoogleApiKey !== undefined
	});
}

function saveSettingsOrFail(
	userId: number,
	input: Parameters<typeof _saveAdminSettings>[1],
	fallback: string
) {
	try {
		_saveAdminSettings(userId, input);
	} catch (e) {
		if (isRedirect(e) || isHttpError(e)) throw e;
		if (e instanceof SettingsValidationError) return fail(400, { error: e.message });
		return fail(400, { error: userFacingError(e, fallback) });
	}
}

export const load = (({ locals, url }) => {
	requireAdmin(locals);
	const s = getSettings();
	const stats = getAdminStats();
	const mapSettings = getMapSettings();
	const allowedTabs = ['general', 'maps', 'email', 'webhook', 'oauth'] as const;
	const routeTabs: Record<string, string> = {
		'/general/maps': 'maps', '/general/email': 'email', '/general/webhooks': 'webhook', '/general/mcp-clients': 'oauth'
	};
	const tabParam = routeTabs[url.pathname] ?? url.searchParams.get('tab') ?? 'general';
	const tab: (typeof allowedTabs)[number] = (allowedTabs as readonly string[]).includes(tabParam)
		? (tabParam as (typeof allowedTabs)[number])
		: 'general';
	return {
		settings: {
			...s,
			smtpPass: s.smtpPass ? '********' : '',
			globalImapPassword: s.globalImapPassword ? '********' : '',
			globalAiToken: s.globalAiToken ? '********' : '',
			globalAiClientSecret: s.globalAiClientSecret ? '********' : '',
			oidcClientSecret: s.oidcClientSecret ? '********' : '',
			ntfyToken: s.ntfyToken ? '********' : '',
			mapsTileApiKey: s.mapsTileApiKey ? '********' : '',
			placeSearchGoogleApiKey: s.placeSearchGoogleApiKey ? '********' : ''
		},
		stats,
		mapSettings,
		tab,
		oidcRedirectUri: oidcRedirectUri(resolveOrigin(url.origin)),
		emailTab: ['access', 'inbound', 'parsing', 'outbound'].includes(url.searchParams.get('section') ?? '')
			? url.searchParams.get('section')!
			: 'access'
	};
}) satisfies PageServerLoad;

function parseLead(value: FormDataEntryValue | null, fallback: number): number {
	const s = String(value ?? '').trim();
	if (s === '') return fallback;
	const n = Number(s);
	return Number.isNaN(n) ? fallback : n;
}

function parseOptionalPort(raw: FormDataEntryValue | null): number | null {
	const trimmed = String(raw ?? '').trim();
	if (trimmed === '') return null;
	if (!/^\d+$/.test(trimmed)) return Number.NaN;
	return Number(trimmed);
}

const TAB_REDIRECTS = {
	general: '/general',
	maps: '/general/maps',
	email: '/general/email',
	webhook: '/general/webhooks',
	oauth: '/general/mcp-clients'
} as const;

export const actions: Actions = {
	saveGeneral: async ({ request, locals, cookies }) => {
		const u = requireAdmin(locals);
		const f = await request.formData();
		const sessionCookieSameSite = String(f.get('sessionCookieSameSite') || 'lax');
		if (!SESSION_COOKIE_SAME_SITE_VALUES.includes(sessionCookieSameSite as SessionCookieSameSite)) {
			return fail(400, { error: 'Invalid SameSite value' });
		}
		const failure = saveSettingsOrFail(u.id, {
			instanceName: String(f.get('instanceName') || 'Roamarr'),
			allowRegistration: f.get('allowRegistration') === 'on',
			defaultTimezone: String(f.get('defaultTimezone') ?? 'UTC'),
			defaultCurrency: String(f.get('defaultCurrency') || ''),
			defaultDateFormat: String(f.get('defaultDateFormat') || 'yyyy-MM-dd'),
			defaultDatetimeFormat: String(f.get('defaultDatetimeFormat') || 'yyyy-MM-dd h:mm a'),
			defaultFlightCheckinLeadHours: parseLead(f.get('defaultFlightCheckinLeadHours'), 24),
			defaultDocumentExpiryLeadDays: parseLead(f.get('defaultDocumentExpiryLeadDays'), 90),
			defaultMailHoldLeadDays: parseLead(f.get('defaultMailHoldLeadDays'), 3),
			emailPollIntervalMinutes: parseLead(f.get('emailPollIntervalMinutes'), 5),
			sessionCookieSameSite: sessionCookieSameSite as SessionCookieSameSite
		}, 'Failed to save general settings.');
		if (failure) return failure;
		setFlash(cookies, 'General settings saved.');
		throw redirect(303, TAB_REDIRECTS.general);
	},

	saveEmbeddings: async ({ request, locals, cookies }) => {
		const u = requireAdmin(locals);
		const f = await request.formData();
		const enabled = f.get('embeddingsEnabled') === 'on';
		const model = String(f.get('embeddingsModel') || 'sentence-transformers/all-MiniLM-L6-v2').trim();
		const { enableEmbeddings, disableEmbeddings, getEmbeddingsConfig } = await import(
			'$lib/server/embeddings/index'
		);
		try {
			if (enabled) {
				const cfg = await enableEmbeddings(model || undefined);
				if (cfg.status === 'error') {
					return fail(400, { error: cfg.error ?? 'Failed to load embedding model.' });
				}
				logAudit(u.id, 'embeddings_enable', 'settings', 1, {
					model: cfg.model,
					status: cfg.status
				});
				setFlash(cookies, 'Semantic search enabled. Model ready and index rebuilt.');
			} else {
				await disableEmbeddings();
				logAudit(u.id, 'embeddings_disable', 'settings', 1, {
					model: getEmbeddingsConfig().model
				});
				setFlash(cookies, 'Semantic search disabled.');
			}
		} catch (e) {
			return fail(400, { error: userFacingError(e, 'Failed to update semantic search settings.') });
		}
		throw redirect(303, TAB_REDIRECTS.general);
	},

	reindexEmbeddings: async ({ locals, cookies }) => {
		const u = requireAdmin(locals);
		const { embeddingsReady, reindexAll, enableEmbeddings, getEmbeddingsConfig } = await import(
			'$lib/server/embeddings/index'
		);
		try {
			if (!embeddingsReady()) {
				const cfg = await enableEmbeddings(getEmbeddingsConfig().model);
				if (cfg.status === 'error') {
					return fail(400, { error: cfg.error ?? 'Embeddings are not ready.' });
				}
			} else {
				const counts = await reindexAll();
				logAudit(u.id, 'embeddings_reindex', 'settings', 1, counts);
			}
			setFlash(cookies, 'Search index rebuilt.');
		} catch (e) {
			return fail(400, { error: userFacingError(e, 'Failed to reindex embeddings.') });
		}
		throw redirect(303, TAB_REDIRECTS.general);
	},

	saveMaps: async ({ request, locals, cookies }) => {
		const u = requireAdmin(locals);
		const f = await request.formData();
		const mapsTileProvider = String(f.get('mapsTileProvider') || 'openstreetmap');
		if (!(MAP_TILE_PROVIDERS as readonly string[]).includes(mapsTileProvider)) {
			return fail(400, { error: 'Invalid tile provider' });
		}
		const placeSearchProvider = String(f.get('placeSearchProvider') || 'nominatim');
		if (!(PLACE_SEARCH_PROVIDERS as readonly string[]).includes(placeSearchProvider)) {
			return fail(400, { error: 'Invalid place search provider' });
		}
		const tileApiKey = String(f.get('mapsTileApiKey') || '');
		// Masked key field: keep the stored secret unless a new value or an
		// explicit clear is submitted (same pattern as smtpPass).
		const googleApiKey = String(f.get('placeSearchGoogleApiKey') || '');
		const failure = saveSettingsOrFail(u.id, {
			mapsTileProvider: mapsTileProvider as MapTileProvider,
			mapsTileUrl: String(f.get('mapsTileUrl') || '').trim() || null,
			mapsTileAttribution: String(f.get('mapsTileAttribution') || '') || null,
			mapsTileApiKey:
				f.get('clearMapsTileApiKey') === 'on'
					? null
					: tileApiKey && tileApiKey !== '********'
						? tileApiKey
						: undefined,
			placeSearchProvider: placeSearchProvider as PlaceSearchProvider,
			placeSearchGoogleApiKey:
				f.get('clearPlaceSearchGoogleApiKey') === 'on'
					? null
					: googleApiKey && googleApiKey !== '********'
						? googleApiKey
						: undefined
		}, 'Failed to save map settings.');
		if (failure) return failure;
		setFlash(cookies, 'Map settings saved.');
		throw redirect(303, TAB_REDIRECTS.maps);
	},

	saveEmail: async ({ request, locals, cookies }) => {
		const u = requireAdmin(locals);
		const f = await request.formData();
		const pass = String(f.get('smtpPass') || '');
		const clearSmtpPass = f.get('clearSmtpPass') === 'on';
		const changedSecret = (name: string) => {
			const value = String(f.get(name) || '');
			return f.get(`clear${name[0]!.toUpperCase()}${name.slice(1)}`) === 'on' ? null : value && value !== '********' ? value : undefined;
		};
		const section = String(f.get('section') || '');
		if (!['access', 'inbound', 'parsing', 'outbound'].includes(section)) return fail(400, { error: 'Invalid email settings section.' });
		const current = getSettings();
		const globalAiEnabled = f.get('globalAiEnabled') === 'on';
		const globalAiAuthMode = String(f.get('globalAiAuthMode') || 'token');
		if (globalAiAuthMode !== 'token' && globalAiAuthMode !== 'oauth') return fail(400, { error: 'Invalid global parsing authentication method.' });
		const globalAiBaseUrl = String(f.get('globalAiBaseUrl') || '') || null;
		const globalAiModel = String(f.get('globalAiModel') || '') || null;
		const globalAiToken = changedSecret('globalAiToken');
		const globalAiTokenUrl = String(f.get('globalAiTokenUrl') || '') || null;
		const globalAiClientId = String(f.get('globalAiClientId') || '') || null;
		const globalAiClientSecret = changedSecret('globalAiClientSecret');
		const bearerPresent = globalAiToken === undefined ? !!current.globalAiToken : !!globalAiToken;
		const oauthSecretPresent = globalAiClientSecret === undefined ? !!current.globalAiClientSecret : !!globalAiClientSecret;
		const oauthComplete = !!globalAiTokenUrl && !!globalAiClientId && oauthSecretPresent;
		if (section === 'parsing' && globalAiEnabled && (!globalAiBaseUrl || !globalAiModel)) return fail(400, { error: 'Global parsing requires API base URL and model.' });
		if (section === 'parsing' && globalAiEnabled && globalAiAuthMode === 'token' && !bearerPresent) return fail(400, { error: 'API/subscription key is required.' });
		if (section === 'parsing' && globalAiEnabled && globalAiAuthMode === 'oauth' && !oauthComplete) return fail(400, { error: 'OAuth requires token URL, client ID, and client secret.' });
		let input: Parameters<typeof _saveAdminSettings>[1] = {};
		if (section === 'outbound') input = {
			smtpHost: String(f.get('smtpHost') ?? '').trim(),
			smtpPort: parseOptionalPort(f.get('smtpPort')),
			smtpSecurity: String(f.get('smtpSecurity') ?? '').trim(),
			smtpUser: String(f.get('smtpUser') ?? '').trim(),
			smtpPass: clearSmtpPass ? null : pass && pass !== '********' ? pass : undefined,
			smtpFrom: String(f.get('smtpFrom') ?? '').trim()
		};
		if (section === 'access') input = {
			allowUserImap: f.get('allowUserImap') === 'on',
			allowUserSmtp: f.get('allowUserSmtp') === 'on',
			allowUserParsingProviders: f.get('allowUserParsingProviders') === 'on'
		};
		if (section === 'inbound') input = {
			globalImapEnabled: f.get('globalImapEnabled') === 'on',
			...(f.get('globalImapEnabled') === 'on' ? {
				globalImapHost: String(f.get('globalImapHost') || '') || null,
				globalImapPort: parseOptionalPort(f.get('globalImapPort')),
				globalImapSecurity: String(f.get('globalImapSecurity') || 'ssl/tls'),
				globalImapUsername: String(f.get('globalImapUsername') || '') || null,
				globalImapPassword: changedSecret('globalImapPassword'),
				globalImapMailbox: String(f.get('globalImapMailbox') || 'INBOX')
			} : {})
		};
		if (section === 'parsing') input = {
			globalAiEnabled,
			globalAiAuthMode,
			globalAiBaseUrl,
			globalAiModel,
			globalAiToken: globalAiAuthMode === 'token' ? globalAiToken : null,
			globalAiTokenUrl: globalAiAuthMode === 'oauth' ? globalAiTokenUrl : null,
			globalAiClientId: globalAiAuthMode === 'oauth' ? globalAiClientId : null,
			globalAiClientSecret: globalAiAuthMode === 'oauth' ? globalAiClientSecret : null,
			globalAiScope: globalAiAuthMode === 'oauth' ? String(f.get('globalAiScope') || '') || null : null
		};
		const failure = saveSettingsOrFail(u.id, input, 'Failed to save email settings.');
		if (failure) return failure;
		setFlash(cookies, 'Email settings saved.');
		throw redirect(303, `${TAB_REDIRECTS.email}?section=${section}`);
	},

	saveWebhook: async ({ request, locals, cookies }) => {
		const u = requireAdmin(locals);
		const f = await request.formData();
		// Masked token field: keep the stored secret unless a new value or an
		// explicit clear is submitted (same pattern as smtpPass).
		const ntfyToken = String(f.get('ntfyToken') || '');
		const failure = saveSettingsOrFail(u.id, {
			webhookUrl: String(f.get('webhookUrl') ?? '').trim(),
			ntfyServerUrl: String(f.get('ntfyServerUrl') || '').trim(),
			ntfyTopic: String(f.get('ntfyTopic') || '').trim(),
			ntfyToken:
				f.get('clearNtfyToken') === 'on' ? null : ntfyToken && ntfyToken !== '********' ? ntfyToken : undefined
		}, 'Failed to save webhook settings.');
		if (failure) return failure;
		setFlash(cookies, 'Webhook settings saved.');
		throw redirect(303, TAB_REDIRECTS.webhook);
	},

	saveOauth: async ({ request, locals, cookies }) => {
		const u = requireAdmin(locals);
		const f = await request.formData();
		const allowListRaw = String(f.get('oauthClientAllowList') || '')
			.split('\n')
			.map((s) => s.trim())
			.filter(Boolean);
		const allowUserMcpClients = f.get('allowUserMcpClients') === 'on';
		const failure = saveSettingsOrFail(u.id, {
			allowUserMcpClients,
			allowMcpPii: f.get('allowMcpPii') === 'on',
			...(allowUserMcpClients ? { oauthClientAllowList: allowListRaw.length > 0 ? allowListRaw : null } : {})
		}, 'Failed to save MCP client settings.');
		if (failure) return failure;
		setFlash(cookies, 'MCP client settings saved.');
		throw redirect(303, TAB_REDIRECTS.oauth);
	},

	saveOidc: async ({ request, locals, cookies }) => {
		const u = requireAdmin(locals);
		const f = await request.formData();
		const oidcEnabled = f.get('oidcEnabled') === 'on';
		const discoveryUrl = String(f.get('oidcDiscoveryUrl') || '').trim();
		const clientId = String(f.get('oidcClientId') || '').trim();
		if (discoveryUrl && !/^https?:\/\//.test(discoveryUrl)) {
			return fail(400, { error: 'Discovery URL must be an http(s) URL.' });
		}
		if (oidcEnabled && (!discoveryUrl || !clientId)) {
			return fail(400, { error: 'Discovery URL and client ID are required to enable SSO.' });
		}
		const secret = String(f.get('oidcClientSecret') || '');
		const clearSecret = f.get('clearOidcClientSecret') === 'on';
		const failure = saveSettingsOrFail(u.id, {
			oidcEnabled,
			oidcDiscoveryUrl: discoveryUrl || null,
			oidcClientId: clientId || null,
			// Empty field or the masked placeholder keeps the stored secret.
			oidcClientSecret: clearSecret ? null : secret && secret !== '********' ? secret : undefined,
			oidcDisplayName: String(f.get('oidcDisplayName') || '')
		}, 'Failed to save SSO settings.');
		if (failure) return failure;
		setFlash(cookies, 'SSO settings saved.');
		throw redirect(303, TAB_REDIRECTS.oauth);
	},

	testNotification: async ({ locals, cookies, getClientAddress }) => {
		const u = requireAdmin(locals);
		const limit = checkRateLimit(getClientAddress(), 'settings_test_notification');
		if (!limit.allowed) {
			return fail(429, { error: 'Too many attempts. Try again later.', retryAfter: limit.retryAfter });
		}
		try {
			await deliver(u.id, { title: 'Test notification', body: 'This is a test notification from Roamarr.', link: '/' });
			setFlash(cookies, 'Test notification sent.');
		} catch (e) {
			return fail(400, { error: userFacingError(e, 'Failed to send test notification') });
		}
		throw redirect(303, TAB_REDIRECTS.general);
	},

	testEmail: async ({ locals, cookies, getClientAddress }) => {
		const u = requireAdmin(locals);
		const limit = checkRateLimit(getClientAddress(), 'settings_test_email');
		if (!limit.allowed) {
			return fail(429, { error: 'Too many attempts. Try again later.', retryAfter: limit.retryAfter });
		}
		try {
			const { sendMail } = await import('$lib/server/notify');
			const ok = await sendMail(
				u.email,
				{ title: 'Roamarr SMTP test', body: 'This is a test email from Roamarr to verify SMTP delivery.' }
			);
			logAudit(u.id, 'smtp_test', 'settings', 1, { delivered: ok });
			setFlash(cookies, ok ? 'Test email sent.' : 'SMTP is not configured.');
		} catch (e) {
			return fail(400, { error: userFacingError(e, 'Failed to send test email') });
		}
		throw redirect(303, TAB_REDIRECTS.email);
	},

	// Legacy alias kept so any external caller still posting to ?/save keeps
	// working. New forms should target the per-tab action.
	save: async ({ request, locals, cookies, url }) => {
		const u = requireAdmin(locals);
		const f = await request.formData();
		const mapsTileProvider = String(f.get('mapsTileProvider') || 'openstreetmap');
		if (!(MAP_TILE_PROVIDERS as readonly string[]).includes(mapsTileProvider)) {
			return fail(400, { error: 'Invalid tile provider' });
		}
		const sessionCookieSameSite = String(f.get('sessionCookieSameSite') || 'lax');
		if (!SESSION_COOKIE_SAME_SITE_VALUES.includes(sessionCookieSameSite as SessionCookieSameSite)) {
			return fail(400, { error: 'Invalid SameSite value' });
		}
		const pass = String(f.get('smtpPass') || '');
		const clearSmtpPass = f.get('clearSmtpPass') === 'on';
		const tileApiKey = String(f.get('mapsTileApiKey') || '');
		const allowListRaw = String(f.get('oauthClientAllowList') || '')
			.split('\n')
			.map((s) => s.trim())
			.filter(Boolean);
		const failure = saveSettingsOrFail(u.id, {
			instanceName: String(f.get('instanceName') || 'Roamarr'),
			allowRegistration: f.get('allowRegistration') === 'on',
			defaultTimezone: String(f.get('defaultTimezone') ?? 'UTC'),
			defaultCurrency: String(f.get('defaultCurrency') || ''),
			defaultDateFormat: String(f.get('defaultDateFormat') || 'yyyy-MM-dd'),
			defaultDatetimeFormat: String(f.get('defaultDatetimeFormat') || 'yyyy-MM-dd h:mm a'),
			defaultFlightCheckinLeadHours: parseLead(f.get('defaultFlightCheckinLeadHours'), 24),
			defaultDocumentExpiryLeadDays: parseLead(f.get('defaultDocumentExpiryLeadDays'), 90),
			defaultMailHoldLeadDays: parseLead(f.get('defaultMailHoldLeadDays'), 3),
			smtpHost: String(f.get('smtpHost') ?? '').trim(),
			smtpPort: parseOptionalPort(f.get('smtpPort')),
			smtpSecurity: String(f.get('smtpSecurity') ?? '').trim(),
			smtpUser: String(f.get('smtpUser') ?? '').trim(),
			smtpPass: clearSmtpPass ? null : pass && pass !== '********' ? pass : undefined,
			smtpFrom: String(f.get('smtpFrom') ?? '').trim(),
			webhookUrl: String(f.get('webhookUrl') ?? '').trim(),
			mapsTileProvider: mapsTileProvider as MapTileProvider,
			mapsTileUrl: String(f.get('mapsTileUrl') || '').trim() || null,
			mapsTileAttribution: String(f.get('mapsTileAttribution') || '') || null,
			mapsTileApiKey:
				f.get('clearMapsTileApiKey') === 'on'
					? null
					: tileApiKey && tileApiKey !== '********'
						? tileApiKey
						: undefined,
			sessionCookieSameSite: sessionCookieSameSite as SessionCookieSameSite,
			oauthClientAllowList: allowListRaw.length > 0 ? allowListRaw : null
		}, 'Failed to save settings.');
		if (failure) return failure;
		setFlash(cookies, 'Settings saved.');
		const tab = url.searchParams.get('tab') as keyof typeof TAB_REDIRECTS | null;
		throw redirect(303, tab && TAB_REDIRECTS[tab] ? TAB_REDIRECTS[tab] : url.pathname);
		},
		// Idempotent: re-checks what's already downloaded and only fetches the missing
		// pieces, so re-enabling after a disable (or a failed asset) resumes cleanly.
		enableMaps: async ({ locals, cookies, getClientAddress }) => {
			const u = requireAdmin(locals);
			const limited = rateLimitFailure(getClientAddress(), 'maps:enable', MAP_RATE_LIMITS.enable);
			if (limited) return limited;
			try {
				const before = getMapSettings();
				let imported = 0;
				if (before.cityCount === 0) {
					({ imported } = await importCitiesFromUrl());
				}
				if (!hasMapTexture()) {
					await importMapTexture();
				}
				updateSettings({ mapsEnabled: true });
				logAudit(u.id, 'maps_enable', 'settings', 1, {
					citiesImported: imported,
					textureReady: hasMapTexture()
				});
				const parts = [
					imported
						? `${imported.toLocaleString()} cities imported`
						: `${before.cityCount.toLocaleString()} cities already present`,
					hasMapTexture() ? 'Earth texture ready' : 'texture missing'
				];
				setFlash(cookies, `Maps enabled (${parts.join(', ')}).`);
			} catch (e) {
				return fail(400, { error: userFacingError(e, 'Failed to enable maps') });
			}
			throw redirect(303, TAB_REDIRECTS.maps);
		},
		disableMaps: async ({ locals, cookies }) => {
			const u = requireAdmin(locals);
			updateSettings({ mapsEnabled: false });
			logAudit(u.id, 'maps_disable', 'settings', 1, {});
			setFlash(cookies, 'Maps disabled. Downloaded data was kept; re-enable to re-check and resume.');
			throw redirect(303, TAB_REDIRECTS.maps);
		},
		reimportCities: async ({ locals, cookies, getClientAddress }) => {
			const u = requireAdmin(locals);
			const limited = rateLimitFailure(getClientAddress(), 'maps:cities-download', MAP_RATE_LIMITS.cities);
			if (limited) return limited;
			try {
				const { imported } = await importCitiesFromUrl();
				logAudit(u.id, 'geonames_import', 'settings', 1, { source: 'download', imported });
				setFlash(cookies, `GeoNames cities re-imported (${imported.toLocaleString()} cities).`);
			} catch (e) {
				return fail(400, { error: userFacingError(e, 'Failed to import GeoNames data') });
			}
			throw redirect(303, TAB_REDIRECTS.maps);
		},
		reimportTexture: async ({ locals, cookies, getClientAddress }) => {
			const u = requireAdmin(locals);
			const limited = rateLimitFailure(getClientAddress(), 'maps:texture-download', MAP_RATE_LIMITS.texture);
			if (limited) return limited;
			try {
				await importMapTexture();
				logAudit(u.id, 'maps_texture_import', 'settings', 1, {});
				setFlash(cookies, 'Earth texture re-imported.');
			} catch (e) {
				return fail(400, { error: userFacingError(e, 'Failed to import Earth texture') });
			}
			throw redirect(303, TAB_REDIRECTS.maps);
		},
		importGeonames: async ({ request, locals, cookies, getClientAddress }) => {
			const u = requireAdmin(locals);
			const limited = rateLimitFailure(getClientAddress(), 'maps:cities-upload', MAP_RATE_LIMITS.upload);
			if (limited) return limited;
			const f = await request.formData();
			const file = f.get('cities1000');
			if (!(file instanceof File) || file.size === 0) {
				return fail(400, { error: 'cities1000.zip is required' });
			}
			try {
				const { imported } = await importCitiesFromReadable(Readable.fromWeb(file.stream() as any));
				logAudit(u.id, 'geonames_import', 'settings', 1, { source: 'upload', imported });
				setFlash(cookies, `GeoNames cities imported (${imported.toLocaleString()} cities).`);
			} catch (e) {
				return fail(400, { error: userFacingError(e, 'Failed to import GeoNames data') });
			}
			throw redirect(303, TAB_REDIRECTS.maps);
		}
};
