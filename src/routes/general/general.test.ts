import { test, expect, vi, beforeEach } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { render } from 'svelte/server';

const ctx = vi.hoisted(() => ({ kit: null as never }));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});
vi.mock('$lib/server/notify', async (importOriginal) => ({
	...await importOriginal<typeof import('$lib/server/notify')>(),
	sendMail: vi.fn(async () => true),
	deliver: vi.fn(async () => undefined)
}));

import { _saveAdminSettings as saveAdminSettings, actions, load } from './+page.server';
import GeneralPage from './+page.svelte';
import { getMapSettings, updateSettings, getSettings } from '$lib/server/settings';
import { users, auditLogs, settings } from '$lib/server/db/mongrelSchema';
import { decrypt } from '$lib/server/crypto';
import { resolveTileConfig, tileCspOrigins } from '$lib/server/mapTiles';
import { getMapsAssetDir, importMapTexture, MAX_MAP_TEXTURE_BYTES, textureFilePath } from '$lib/server/mapsAssets';
import { eq } from '@visorcraft/mongreldb-kit';
import * as usersRepo from '$lib/server/repositories/usersRepo';
import { checkRateLimit, resetRateLimit, DEFAULT_MAX_ATTEMPTS } from '$lib/server/rateLimit';

function makeUser(email: string, displayName = 'U', role: 'admin' | 'user' = 'user') {
	return usersRepo.createUser({
		email,
		password_hash: 'x',
		display_name: displayName,
		calendar_token: null,
		calendar_token_expires_at: null,
		...(role === 'admin' ? { role: 'admin' } : {})
	} as any);
}

beforeEach(() => {
	resetRateLimit();
	const kit = (ctx as { kit: import('@visorcraft/mongreldb-kit').KitDatabase }).kit;
	kit.deleteFrom(settings).executeSync();
	kit.deleteFrom(auditLogs).executeSync();
	kit.deleteFrom(users).executeSync();
});

test('saves settings, default leads and encrypts smtp pass', () => {
	const kit = (ctx as { kit: import('@visorcraft/mongreldb-kit').KitDatabase }).kit;
	const u = makeUser('u@x.c');
	saveAdminSettings(Number(u.id), {
		instanceName: 'R',
		allowRegistration: true,
		defaultTimezone: 'UTC',
		defaultCurrency: 'USD',
		defaultFlightCheckinLeadHours: 48,
		defaultDocumentExpiryLeadDays: 60,
		smtpHost: 'smtp.x',
		smtpPort: 587,
		smtpUser: 'u',
		smtpPass: 'pw',
		smtpFrom: 'r@x.c',
		allowUserImap: false,
		allowUserSmtp: true,
		allowUserParsingProviders: true,
		globalImapEnabled: true,
		globalImapHost: 'imap.x',
		globalImapPassword: 'imap-pw',
		globalAiEnabled: true,
		globalAiBaseUrl: 'https://ai.example/v1',
		globalAiModel: 'travel',
		globalAiToken: 'ai-token',
		webhookUrl: 'https://hooks.example.com/roamarr'
	});
	const s = getSettings();
	expect(s.allowRegistration).toBe(true);
	expect(s.defaultCurrency).toBe('USD');
	expect(s.defaultFlightCheckinLeadHours).toBe(48);
	expect(s.defaultDocumentExpiryLeadDays).toBe(60);
	expect(decrypt(s.smtpPass!)).toBe('pw');
	expect([s.allowUserImap, s.allowUserSmtp, s.allowUserParsingProviders]).toEqual([false, true, true]);
	expect(decrypt(s.globalImapPassword!)).toBe('imap-pw');
	expect(decrypt(s.globalAiToken!)).toBe('ai-token');
	expect(s.webhookUrl).toBe('https://hooks.example.com/roamarr');

	const logs = kit.selectFrom(auditLogs).where(eq(auditLogs.user_id, BigInt(u.id))).executeSync();
	expect(logs).toHaveLength(1);
	expect(logs[0].action).toBe('settings_update');
	expect(logs[0].entity_type).toBe('settings');
	expect(JSON.parse(logs[0].meta_json as string).smtpPassSet).toBe(true);
});

test('rejects invalid default reminder leads', () => {
	const u = makeUser('leads@x.c');
	expect(() =>
		saveAdminSettings(Number(u.id), {
			instanceName: 'R',
			allowRegistration: true,
			defaultTimezone: 'UTC',
			defaultCurrency: 'USD',
			defaultFlightCheckinLeadHours: -1,
			defaultDocumentExpiryLeadDays: 90
		})
	).toThrow('Default flight check-in lead must be a non-negative integer');
	expect(() =>
		saveAdminSettings(Number(u.id), {
			instanceName: 'R',
			allowRegistration: true,
			defaultTimezone: 'UTC',
			defaultCurrency: 'USD',
			defaultFlightCheckinLeadHours: 24,
			defaultDocumentExpiryLeadDays: 1.5
		})
	).toThrow('Default document expiry lead must be a non-negative integer');
});

test('omitting smtpPass preserves the existing encrypted value', () => {
	const kit = (ctx as { kit: import('@visorcraft/mongreldb-kit').KitDatabase }).kit;
	const u = makeUser('preserve@x.c');
	const before = getSettings().smtpPass;
	saveAdminSettings(Number(u.id), {
		instanceName: 'R2',
		allowRegistration: false,
		defaultTimezone: 'UTC',
		defaultCurrency: 'EUR',
		defaultFlightCheckinLeadHours: 24,
		defaultDocumentExpiryLeadDays: 90
	});
	const after = getSettings().smtpPass;
	expect(after).toBe(before);

	const logs = kit.selectFrom(auditLogs).where(eq(auditLogs.user_id, BigInt(u.id))).executeSync();
	expect(logs).toHaveLength(1);
	expect(JSON.parse(logs[0].meta_json as string).smtpPassSet).toBe(false);
});

test('saves empty webhookUrl as null', () => {
	const u = makeUser('webhook@x.c');
	saveAdminSettings(Number(u.id), {
		instanceName: 'R',
		allowRegistration: false,
		defaultTimezone: 'UTC',
		defaultCurrency: 'GBP',
		defaultFlightCheckinLeadHours: 24,
		defaultDocumentExpiryLeadDays: 90,
		webhookUrl: ''
	});
	const s = getSettings();
	expect(s.webhookUrl).toBeNull();
});

test('save action sets a flash cookie and redirects', async () => {
	const u = makeUser('admin@x.c', 'Admin', 'admin');
	const cookies = { set: vi.fn(), get: vi.fn() };
	const request = new Request('http://x/general', {
		method: 'POST',
		body: new URLSearchParams({
			instanceName: 'R',
			allowRegistration: 'on',
			defaultTimezone: 'UTC',
			defaultCurrency: 'USD',
			defaultFlightCheckinLeadHours: '24',
			defaultDocumentExpiryLeadDays: '90',
			sessionCookieSameSite: 'lax'
		})
	});
	const locals = { user: { id: Number(u.id), role: 'admin' } } as App.Locals;
	await expect(actions.save({ request, locals, cookies, url: new URL('http://x/general') } as any)).rejects.toMatchObject({
		status: 303,
		location: '/general'
	});
	expect(cookies.set).toHaveBeenCalledWith('flash', 'Settings saved.', expect.any(Object));
});

test('email section save preserves other email settings', async () => {
	const u = makeUser('email-sections@x.c', 'Admin', 'admin');
	updateSettings({ smtpHost: 'smtp.example.com', allowUserImap: false });
	const request = new Request('http://x/general/email?section=access', {
		method: 'POST', body: new URLSearchParams({ section: 'access', allowUserImap: 'on' })
	});
	await expect(actions.saveEmail({ request, locals: { user: { id: Number(u.id), role: 'admin' } }, cookies: { set: vi.fn() } } as any))
		.rejects.toMatchObject({ status: 303, location: '/general/email?section=access' });
	expect(getSettings()).toMatchObject({ allowUserImap: true, smtpHost: 'smtp.example.com' });
});

test('getMapSettings reflects imported city count', () => {
	updateSettings({ mapsEnabled: true, mapsTileProvider: 'carto' });
	const m = getMapSettings();
	expect(m.mapsEnabled).toBe(true);
	expect(m.mapsTileProvider).toBe('carto');
	expect(m.cityCount).toBe(0);
});

test('disable maps stays on the Maps tab', async () => {
	const u = makeUser('maps-disable@x.c', 'Admin', 'admin');
	updateSettings({ mapsEnabled: true });
	const cookies = { set: vi.fn() };

	await expect(
		actions.disableMaps({
			locals: { user: { id: Number(u.id), role: 'admin' } } as App.Locals,
			cookies
		} as any)
	).rejects.toMatchObject({ status: 303, location: '/general/maps' });
	expect(getMapSettings().mapsEnabled).toBe(false);
	expect(cookies.set).toHaveBeenCalledWith('flash', expect.stringContaining('Maps disabled'), expect.any(Object));
});

test('map tile API key is encrypted at rest and decrypts for tile config', () => {
	const u = makeUser('tilekey@x.c');
	saveAdminSettings(Number(u.id), {
		instanceName: 'R',
		allowRegistration: false,
		defaultTimezone: 'UTC',
		defaultCurrency: 'USD',
		defaultFlightCheckinLeadHours: 24,
		defaultDocumentExpiryLeadDays: 90,
		mapsTileApiKey: 'secret-tile-key'
	});

	const raw = getSettings().mapsTileApiKey;
	expect(raw).not.toBe('secret-tile-key');
	expect(decrypt(raw!)).toBe('secret-tile-key');

	const config = resolveTileConfig();
	expect(config?.apiKey).toBe('secret-tile-key');
	expect(getMapSettings().mapsTileApiKey).toBe('********');
});

test('place search provider config: encryption round-trip, masking, provider switch', () => {
	// Defaults: Nominatim, no key.
	expect(getSettings().placeSearchProvider).toBe('nominatim');
	expect(getSettings().placeSearchGoogleApiKey).toBeNull();
	expect(getMapSettings().placeSearchGoogleApiKey).toBe('');

	const u = makeUser('placesearch@x.c');
	saveAdminSettings(Number(u.id), {
		placeSearchProvider: 'google',
		placeSearchGoogleApiKey: 'google-secret-key'
	});

	const raw = getSettings().placeSearchGoogleApiKey;
	expect(raw).not.toBe('google-secret-key');
	expect(decrypt(raw!)).toBe('google-secret-key');
	expect(getSettings().placeSearchProvider).toBe('google');
	expect(getMapSettings().placeSearchProvider).toBe('google');
	expect(getMapSettings().placeSearchGoogleApiKey).toBe('********');

	// Switching provider without touching the key keeps the stored secret.
	saveAdminSettings(Number(u.id), { placeSearchProvider: 'nominatim' });
	expect(getSettings().placeSearchProvider).toBe('nominatim');
	expect(decrypt(getSettings().placeSearchGoogleApiKey!)).toBe('google-secret-key');

	// Explicit clear removes the key and unmasks the UI value.
	saveAdminSettings(Number(u.id), { placeSearchGoogleApiKey: null });
	expect(getSettings().placeSearchGoogleApiKey).toBeNull();
	expect(getMapSettings().placeSearchGoogleApiKey).toBe('');

	// Unknown providers are rejected.
	expect(() => saveAdminSettings(Number(u.id), { placeSearchProvider: 'bogus' as never })).toThrow(
		'Invalid place search provider'
	);
});

test('smtpSecurity round-trips', () => {
	const u = makeUser('smtpsec@x.c');
	saveAdminSettings(Number(u.id), {
		instanceName: 'R',
		allowRegistration: false,
		defaultTimezone: 'UTC',
		defaultCurrency: 'USD',
		defaultFlightCheckinLeadHours: 24,
		defaultDocumentExpiryLeadDays: 90,
		smtpSecurity: 'ssl/tls'
	});
	expect(getSettings().smtpSecurity).toBe('ssl/tls');
});

test('sessionCookieSameSite round-trips and defaults to lax', () => {
	const u = makeUser('samesite@x.c');
	saveAdminSettings(Number(u.id), {
		instanceName: 'R',
		allowRegistration: false,
		defaultTimezone: 'UTC',
		defaultCurrency: 'USD',
		defaultFlightCheckinLeadHours: 24,
		defaultDocumentExpiryLeadDays: 90
	});
	expect(getSettings().sessionCookieSameSite).toBe('lax');

	saveAdminSettings(Number(u.id), {
		instanceName: 'R',
		allowRegistration: false,
		defaultTimezone: 'UTC',
		defaultCurrency: 'USD',
		defaultFlightCheckinLeadHours: 24,
		defaultDocumentExpiryLeadDays: 90,
		sessionCookieSameSite: 'strict'
	});
	expect(getSettings().sessionCookieSameSite).toBe('strict');
});

test('save action rejects invalid sessionCookieSameSite', async () => {
	const u = makeUser('samesite-bad@x.c', 'Admin', 'admin');
	const request = new Request('http://x/general', {
		method: 'POST',
		body: new URLSearchParams({
			instanceName: 'R',
			allowRegistration: 'on',
			defaultTimezone: 'UTC',
			defaultCurrency: 'USD',
			defaultFlightCheckinLeadHours: '24',
			defaultDocumentExpiryLeadDays: '90',
			sessionCookieSameSite: 'none'
		})
	});
	const result = (await actions.save({
		request,
		locals: { user: { id: Number(u.id), role: 'admin' } } as App.Locals,
		cookies: { set: vi.fn() }
	} as any)) as { status: number; data: { error: string } };
	expect(result.status).toBe(400);
	expect(result.data.error).toMatch(/invalid SameSite value/i);
});

test('oauthClientAllowList round-trips and clears when empty', () => {
	const u = makeUser('oauth-allow@x.c');
	saveAdminSettings(Number(u.id), {
		instanceName: 'R',
		allowRegistration: false,
		defaultTimezone: 'UTC',
		defaultCurrency: 'USD',
		defaultFlightCheckinLeadHours: 24,
		defaultDocumentExpiryLeadDays: 90,
		allowUserMcpClients: false,
		allowMcpPii: true,
		oauthClientAllowList: ['client-a', 'client-b']
	});
	expect(getSettings().allowUserMcpClients).toBe(false);
	expect(getSettings().allowMcpPii).toBe(true);
	expect(getSettings().oauthClientAllowList).toEqual(['client-a', 'client-b']);

	saveAdminSettings(Number(u.id), {
		instanceName: 'R',
		allowRegistration: false,
		defaultTimezone: 'UTC',
		defaultCurrency: 'USD',
		defaultFlightCheckinLeadHours: 24,
		defaultDocumentExpiryLeadDays: 90,
		oauthClientAllowList: null
	});
	expect(getSettings().oauthClientAllowList).toBeNull();
});

test('private MCP details are disabled by default', () => {
	expect(getSettings().allowMcpPii).toBe(false);
});

test('saveOauth updates the private MCP details gate', async () => {
	const u = makeUser('mcp-admin@x.c', 'Admin', 'admin');
	const save = async (enabled: boolean) => {
		const form = new FormData();
		if (enabled) form.set('allowMcpPii', 'on');
		await expect(actions.saveOauth({
			request: { formData: async () => form },
			locals: { user: { id: Number(u.id), role: 'admin' } } as App.Locals,
			cookies: { set: vi.fn() }
		} as any)).rejects.toMatchObject({
			status: 303,
			location: '/general/mcp-clients'
		});
	};

	await save(true);
	expect(getSettings().allowMcpPii).toBe(true);
	await save(false);
	expect(getSettings().allowMcpPii).toBe(false);
});

test('saveOidc stores provider config and encrypts the client secret', async () => {
	const u = makeUser('oidc-admin@x.c', 'Admin', 'admin');
	const form = new FormData();
	form.set('oidcEnabled', 'on');
	form.set('oidcDiscoveryUrl', 'https://idp.example.com');
	form.set('oidcClientId', 'roamarr');
	form.set('oidcClientSecret', 'shh-secret');
	form.set('oidcDisplayName', 'Authentik');
	await expect(actions.saveOidc({
		request: { formData: async () => form },
		locals: { user: { id: Number(u.id), role: 'admin' } } as App.Locals,
		cookies: { set: vi.fn() }
	} as any)).rejects.toMatchObject({
		status: 303,
		location: '/general/mcp-clients'
	});
	const s = getSettings();
	expect(s.oidcEnabled).toBe(true);
	expect(s.oidcDiscoveryUrl).toBe('https://idp.example.com');
	expect(s.oidcClientId).toBe('roamarr');
	expect(s.oidcClientSecret).not.toBe('shh-secret');
	expect(decrypt(s.oidcClientSecret!)).toBe('shh-secret');
	expect(s.oidcDisplayName).toBe('Authentik');
});

test('saveOidc keeps the stored secret on the masked value and clears on request', async () => {
	const u = makeUser('oidc-admin2@x.c', 'Admin', 'admin');
	const run = (form: FormData) =>
		actions.saveOidc({
			request: { formData: async () => form },
			locals: { user: { id: Number(u.id), role: 'admin' } } as App.Locals,
			cookies: { set: vi.fn() }
		} as any);
	const base = () => {
		const form = new FormData();
		form.set('oidcEnabled', 'on');
		form.set('oidcDiscoveryUrl', 'https://idp.example.com');
		form.set('oidcClientId', 'roamarr');
		return form;
	};
	const withSecret = base();
	withSecret.set('oidcClientSecret', 'shh-secret');
	await expect(run(withSecret)).rejects.toMatchObject({ status: 303 });
	const stored = getSettings().oidcClientSecret;
	expect(stored).toBeTruthy();

	// Masked placeholder: keep the stored secret.
	const masked = base();
	masked.set('oidcClientSecret', '********');
	await expect(run(masked)).rejects.toMatchObject({ status: 303 });
	expect(getSettings().oidcClientSecret).toBe(stored);

	// Explicit clear: drop it.
	const clearing = base();
	clearing.set('clearOidcClientSecret', 'on');
	await expect(run(clearing)).rejects.toMatchObject({ status: 303 });
	expect(getSettings().oidcClientSecret).toBeNull();
});

test('saveOidc requires discovery URL and client ID when enabling', async () => {
	const u = makeUser('oidc-admin3@x.c', 'Admin', 'admin');
	const form = new FormData();
	form.set('oidcEnabled', 'on');
	const result = (await actions.saveOidc({
		request: { formData: async () => form },
		locals: { user: { id: Number(u.id), role: 'admin' } } as App.Locals,
		cookies: { set: vi.fn() }
	} as any)) as { status: number; data: { error: string } };
	expect(result.status).toBe(400);
	expect(result.data.error).toMatch(/discovery url and client id/i);
});

test('testEmail action returns 429 when rate limited', async () => {
	const ip = '9.9.9.9';
	for (let i = 0; i < DEFAULT_MAX_ATTEMPTS; i++) checkRateLimit(ip, 'settings_test_email');
	const u = makeUser('rl@x.c', 'Admin', 'admin');
	const result = (await actions.testEmail({
		locals: { user: { id: Number(u.id), role: 'admin' } } as App.Locals,
		cookies: { set: vi.fn() },
		getClientAddress: () => ip
	} as any)) as { status: number; data: { error: string; retryAfter?: number } };
	expect(result.status).toBe(429);
	expect(result.data.error).toMatch(/too many/i);
	expect(result.data.retryAfter).toBeGreaterThan(0);
});

test('map download actions return 429 when rate limited', async () => {
	const ip = '8.8.4.4';
	for (let i = 0; i < 3; i++) checkRateLimit(ip, 'maps:texture-download', { maxAttempts: 3, windowMs: 60_000 });
	const u = makeUser('maps-rl@x.c', 'Admin', 'admin');
	const result = (await actions.reimportTexture({
		locals: { user: { id: Number(u.id), role: 'admin' } } as App.Locals,
		cookies: { set: vi.fn() },
		getClientAddress: () => ip
	} as any)) as { status: number; data: { error: string; retryAfter?: number } };
	expect(result.status).toBe(429);
	expect(result.data.error).toMatch(/too many/i);
	expect(result.data.retryAfter).toBeGreaterThan(0);
});

function adminSettingsEvent(values: Record<string, string> = {}, route = '/general') {
	const u = makeUser('settings-admin@x.c', 'Admin', 'admin');
	const url = new URL(route, 'http://x');
	return {
		locals: { user: { id: Number(u.id), role: 'admin' } },
		url,
		request: new Request(url, {
			method: 'POST',
			body: new URLSearchParams({ defaultCurrency: 'USD', ...values })
		}),
		cookies: { set: vi.fn() }
	} as const;
}

test('load masks both map API keys and returns empty strings for unset keys', async () => {
	const event = adminSettingsEvent();
	const read = () => load(event as unknown as Parameters<typeof load>[0]);
	expect((await read()).settings).toMatchObject({ mapsTileApiKey: '', placeSearchGoogleApiKey: '' });

	saveAdminSettings(event.locals.user.id, {
		mapsTileApiKey: 'tile-secret',
		placeSearchGoogleApiKey: 'google-secret'
	});

	const stored = getSettings();
	expect(stored.mapsTileApiKey).toMatch(/^v1\./);
	expect(stored.placeSearchGoogleApiKey).toMatch(/^v1\./);
	expect((await read()).settings).toMatchObject({
		mapsTileApiKey: '********',
		placeSearchGoogleApiKey: '********'
	});
});

const currencyError = 'Default currency must be a 3-letter currency code';
const timezoneError = 'Default timezone must be a valid IANA timezone';
const tileUrlError = 'Tile URL must be a valid http(s) URL';
const smtpPortError = 'SMTP port must be an integer between 1 and 65535';
const imapPortError = 'IMAP port must be an integer between 1 and 65535';

test.each([
	['saveGeneral', 'defaultCurrency', 'US', currencyError],
	['saveGeneral', 'defaultTimezone', 'Not/A_Zone', timezoneError],
	['saveGeneral', 'defaultTimezone', 'UTC+5', timezoneError],
	['saveGeneral', 'defaultTimezone', '', timezoneError],
	['saveGeneral', 'emailPollIntervalMinutes', '1441', 'Email poll interval must be between 1 and 1440 minutes'],
	['saveWebhook', 'ntfyServerUrl', 'http://ntfy.example.com', 'ntfy server URL must be a valid https URL without credentials'],
	['saveWebhook', 'ntfyTopic', 'invalid topic', 'ntfy topic may only contain letters, digits, dashes and underscores (max 64)'],
	['saveMaps', 'mapsTileUrl', 'javascript:alert(1)', tileUrlError],
	['saveMaps', 'mapsTileUrl', 'data:text/html,invalid', tileUrlError],
	['saveMaps', 'mapsTileUrl', 'file:///etc/passwd', tileUrlError],
	['saveMaps', 'mapsTileUrl', 'ftp://tiles.example.com', tileUrlError],
	['saveMaps', 'mapsTileUrl', '//tiles.example.com', tileUrlError],
	['saveMaps', 'mapsTileUrl', 'https://[invalid', tileUrlError],
	['save', 'defaultCurrency', 'US', currencyError],
	['save', 'defaultTimezone', 'Not/A_Zone', timezoneError],
	['save', 'smtpPort', 'abc', smtpPortError],
	['save', 'mapsTileUrl', 'javascript:alert(1)', tileUrlError]
])('%s returns a 400 for %s = %j', async (action, field, value, error) => {
	const event = adminSettingsEvent({ [field]: value });
	await expect(actions[action](event as any)).resolves.toMatchObject({ status: 400, data: { error } });
	expect(event.cookies.set).not.toHaveBeenCalled();
});

test.each(['abc', '0', '70000', '1e3', '993.5'])('saveEmail rejects invalid port %j', async (port) => {
	const event = adminSettingsEvent({ section: 'outbound', smtpPort: port });
	await expect(actions.saveEmail(event as any)).resolves.toMatchObject({
		status: 400,
		data: { error: smtpPortError }
	});
	const inbound = {
		...event,
		request: new Request(event.url, {
			method: 'POST',
			body: new URLSearchParams({ section: 'inbound', globalImapEnabled: 'on', globalImapPort: port })
		})
	};
	await expect(actions.saveEmail(inbound as any)).resolves.toMatchObject({
		status: 400,
		data: { error: imapPortError }
	});
	expect(event.cookies.set).not.toHaveBeenCalled();
});

test('saveGeneral trims and stores a valid IANA timezone', async () => {
	const event = adminSettingsEvent({ defaultTimezone: ' America/Chicago ' });
	await expect(actions.saveGeneral(event as any)).rejects.toMatchObject({ status: 303 });
	expect(getSettings().defaultTimezone).toBe('America/Chicago');
});

test('saveMaps accepts and trims an HTTP(S) tile template', async () => {
	const mapsTileUrl = 'https://{s}.tiles.example.com/{z}/{x}/{y}.png';
	const event = adminSettingsEvent({ mapsTileProvider: 'custom', mapsTileUrl: ` ${mapsTileUrl} ` });
	await expect(actions.saveMaps(event as any)).rejects.toMatchObject({ status: 303 });
	expect(getSettings().mapsTileUrl).toBe(mapsTileUrl);
});

test.each(['saveWebhook', 'save'])('%s clears an empty webhook URL', async (action) => {
	updateSettings({ webhookUrl: 'https://hooks.example.com/roamarr' });
	const event = adminSettingsEvent({ webhookUrl: ' ' });
	await expect(actions[action](event as any)).rejects.toMatchObject({ status: 303 });
	expect(getSettings().webhookUrl).toBeNull();
});

test.each(['saveEmail', 'save'])('%s clears empty SMTP fields', async (action) => {
	updateSettings({
		smtpHost: 'smtp.example.com', smtpPort: 587, smtpSecurity: 'starttls', smtpUser: 'test', smtpFrom: 'test@example.com'
	});
	const event = adminSettingsEvent({
		section: 'outbound', smtpHost: '', smtpPort: ' ', smtpSecurity: '', smtpUser: '', smtpFrom: ''
	});
	await expect(actions[action](event as any)).rejects.toMatchObject({ status: 303 });
	expect(getSettings()).toMatchObject({
		smtpHost: null, smtpPort: null, smtpSecurity: null, smtpUser: null, smtpFrom: null
	});
});

test.each(['saveMaps', 'save'])('%s preserves a masked tile key and honors explicit clear', async (action) => {
	const event = adminSettingsEvent({ mapsTileApiKey: '********' });
	saveAdminSettings(event.locals.user.id, { mapsTileApiKey: 'tile-secret' });
	const storedKey = getSettings().mapsTileApiKey;
	await expect(actions[action](event as any)).rejects.toMatchObject({ status: 303 });
	expect(getSettings().mapsTileApiKey).toBe(storedKey);

	const clear = {
		...event,
		request: new Request(event.url, {
			method: 'POST',
			body: new URLSearchParams({
				defaultCurrency: 'USD', mapsTileApiKey: '********', clearMapsTileApiKey: 'on'
			})
		})
	};
	await expect(actions[action](clear as any)).rejects.toMatchObject({ status: 303 });
	expect(getSettings().mapsTileApiKey).toBeNull();
	expect(getMapSettings().mapsTileApiKey).toBe('');

	const kit = (ctx as { kit: import('@visorcraft/mongreldb-kit').KitDatabase }).kit;
	const logs = kit.selectFrom(auditLogs).where(eq(auditLogs.user_id, BigInt(event.locals.user.id))).executeSync();
	const metadata = logs.map((log) => JSON.parse(log.meta_json as string));
	expect(metadata.map((meta) => meta.mapsTileApiKeySet)).toEqual([true, false, true]);
	for (const meta of metadata) expect(meta.changed).not.toContain('mapsTileApiKey');
});

test('saveEmail clears the stored IMAP password and port', async () => {
	const event = adminSettingsEvent({
		section: 'inbound', globalImapEnabled: 'on', globalImapPort: '',
		globalImapPassword: '********', clearGlobalImapPassword: 'on'
	});
	saveAdminSettings(event.locals.user.id, { globalImapPassword: 'imap-secret', globalImapPort: 993 });
	await expect(actions.saveEmail(event as any)).rejects.toMatchObject({ status: 303 });
	expect(getSettings()).toMatchObject({ globalImapPassword: null, globalImapPort: null });
});

test.each([
	{ globalImapHost: 'other.example.com' },
	{ globalImapUsername: 'other@example.com' },
	{ globalImapMailbox: 'Travel' }
])('global IMAP cursor resets when the inbox changes (%j)', (change) => {
	updateSettings({
		globalImapHost: 'imap.example.com', globalImapUsername: 'mail@example.com',
		globalImapMailbox: 'INBOX', globalImapLastUid: 45000
	});
	updateSettings(change);
	expect(getSettings().globalImapLastUid).toBeNull();
});

test('global IMAP saves preserve the cursor for connection and enabled changes', async () => {
	const inbox = {
		globalImapHost: 'imap.example.com', globalImapUsername: 'mail@example.com',
		globalImapMailbox: 'Travel'
	};
	updateSettings({ ...inbox, globalImapEnabled: true, globalImapLastUid: 45000 });
	for (const patch of [{ globalImapPassword: 'new-password' }, { globalImapPort: 1993 },
		{ globalImapSecurity: 'starttls' as const }, { globalImapEnabled: false }]) {
		updateSettings(patch);
		expect(getSettings().globalImapLastUid).toBe(45000);
	}
	const event = adminSettingsEvent({ section: 'inbound', ...inbox, globalImapEnabled: 'on', globalImapPassword: 'replacement' });
	await expect(actions.saveEmail(event as any)).rejects.toMatchObject({ status: 303 });
	expect(getSettings().globalImapLastUid).toBe(45000);

	const changed = {
		...event,
		request: new Request(event.url, {
			method: 'POST',
			body: new URLSearchParams({
				section: 'inbound', ...inbox, globalImapEnabled: 'on', globalImapMailbox: 'INBOX'
			})
		})
	};
	await expect(actions.saveEmail(changed as any)).rejects.toMatchObject({ status: 303 });
	expect(getSettings().globalImapLastUid).toBeNull();
	updateSettings({ globalImapMailbox: 'Travel', globalImapLastUid: 3 });
	expect(getSettings().globalImapLastUid).toBe(3);
});

test('tile config and CSP expand every subdomain placeholder across a–d', () => {
	const u = makeUser('tile-template@x.c');
	saveAdminSettings(Number(u.id), {
		mapsTileProvider: 'custom',
		mapsTileUrl: 'https://{s}.{s}.tiles.example.com/{s}/{z}/{key}?key={key}',
		mapsTileApiKey: 'tile-key'
	});
	const subdomains = ['a', 'b', 'c', 'd'];
	expect(resolveTileConfig()?.tileUrls).toEqual(
		subdomains.map((sub) => `https://${sub}.${sub}.tiles.example.com/${sub}/{z}/tile-key?key=tile-key`)
	);
	expect(tileCspOrigins()).toEqual(subdomains.map((sub) => `https://${sub}.${sub}.tiles.example.com`));
});

test.each(['javascript:alert(1)', 'data:text/html,invalid', 'file:///etc/passwd', 'ftp://tiles.example.com'])(
	'tile config and CSP ignore an existing %s template',
	(mapsTileUrl) => {
		updateSettings({ mapsTileProvider: 'custom', mapsTileUrl });
		expect(resolveTileConfig()).toBeNull();
		expect(tileCspOrigins()).toEqual([]);
	}
);

function textureResponse(chunks: Uint8Array[], headers?: HeadersInit) {
	let index = 0;
	return new Response(new ReadableStream({
		pull(controller) {
			if (index === chunks.length) controller.close();
			else controller.enqueue(chunks[index++]);
		}
	}), { headers });
}

test.each([
	{
		name: 'valid JPEG with a split prefix',
		response: () => textureResponse([Uint8Array.of(0xff), Uint8Array.of(0xd8), Uint8Array.of(0xff, 0xe0)])
	},
	{
		name: 'HTML response',
		response: () => new Response('<html>Unexpected response</html>'),
		error: /not a valid JPEG/
	},
	{
		name: 'truncated prefix',
		response: () => textureResponse([Uint8Array.of(0xff, 0xd8)]),
		error: /not a valid JPEG/
	},
	{
		name: 'empty body',
		response: () => textureResponse([]),
		error: /not a valid JPEG/
	},
	{
		name: 'oversized Content-Length',
		response: () => textureResponse([Uint8Array.of(0xff, 0xd8, 0xff)], {
			'content-length': String(MAX_MAP_TEXTURE_BYTES + 1)
		}),
		error: /exceeds maximum allowed size/
	},
	{
		name: 'oversized stream without Content-Length',
		response: () => textureResponse([Uint8Array.of(0xff, 0xd8, 0xff), new Uint8Array(MAX_MAP_TEXTURE_BYTES)]),
		error: /exceeds maximum allowed size/
	}
])('imports a map texture from a $name', async ({ response, error }) => {
	const dir = mkdtempSync(join(tmpdir(), 'roamarr-map-texture-'));
	const previousPath = process.env.DATABASE_PATH;
	process.env.DATABASE_PATH = join(dir, 'database');
	try {
		const original = Buffer.from([0xff, 0xd8, 0xff, 0xe1]);
		if (error) {
			await mkdir(getMapsAssetDir());
			await writeFile(textureFilePath(), original);
		}
		const download = response();
		const cancel = vi.spyOn(download.body!, 'cancel');
		vi.stubGlobal('fetch', vi.fn().mockResolvedValue(download));

		if (error) {
			await expect(importMapTexture()).rejects.toThrow(error);
			expect(await readFile(textureFilePath())).toEqual(original);
			if (download.headers.has('content-length')) expect(cancel).toHaveBeenCalledOnce();
		} else {
			await importMapTexture();
			expect(await readFile(textureFilePath())).toEqual(Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
		}
		expect(await readdir(getMapsAssetDir())).toEqual(['earth-day.jpg']);
	} finally {
		vi.unstubAllGlobals();
		if (previousPath === undefined) delete process.env.DATABASE_PATH;
		else process.env.DATABASE_PATH = previousPath;
		await rm(dir, { force: true, recursive: true });
	}
});

async function renderGeneral(route: string, input: Parameters<typeof saveAdminSettings>[1] = {}) {
	const event = adminSettingsEvent({}, route);
	saveAdminSettings(event.locals.user.id, input);
	const data = await load(event as unknown as Parameters<typeof load>[0]);
	return render(GeneralPage, { props: { data: data as import('./$types').PageData, form: null } }).body;
}

test('General renders zero reminder lead times', async () => {
	const html = await renderGeneral('/general', {
		defaultFlightCheckinLeadHours: 0,
		defaultDocumentExpiryLeadDays: 0
	});
	expect(html).toMatch(/<input[^>]+id="defaultFlightCheckinLeadHours"[^>]+value="0"/);
	expect(html).toMatch(/<input[^>]+id="defaultDocumentExpiryLeadDays"[^>]+value="0"/);
});

test('Maps renders a clear control even with a provider that needs no key and uses themed styles', async () => {
	updateSettings({ mapsEnabled: true });
	const html = await renderGeneral('/general/maps', { mapsTileProvider: 'carto', mapsTileApiKey: 'tile-secret' });
	expect(html).toContain('name="clearMapsTileApiKey"');
	expect(html).not.toContain('name="mapsTileApiKey"');
	expect(html).toContain('text-[var(--theme-readable-warning)]');
	expect(html.match(/border-\(--theme-line\)/g)).toHaveLength(2);
	expect(html).not.toMatch(/text-amber-400|border-white\/10|style="border-color/);
});

test('Maps keeps the space between a ready texture and its download time', async () => {
	updateSettings({ mapsEnabled: true });
	const file = textureFilePath();
	const existed = await readFile(file).then(() => true, () => false);
	if (!existed) {
		await mkdir(getMapsAssetDir(), { recursive: true });
		await writeFile(file, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
	}
	try {
		// Svelte 5 trims whitespace at the start of an {#if} block, so the space must be explicit.
		const text = (await renderGeneral('/general/maps')).replace(/<!--[^>]*-->/g, '');
		expect(text).toMatch(/ready \(downloaded \S/);
		expect(text).not.toContain('ready(downloaded');
	} finally {
		if (!existed) await rm(file, { force: true });
	}
});

test('Inbound email renders a clear control for the stored IMAP password and bounds the port', async () => {
	const inbound = await renderGeneral('/general/email?section=inbound', {
		globalImapEnabled: true, globalImapPassword: 'imap-secret'
	});
	expect(inbound).toContain('name="clearGlobalImapPassword"');
	expect(inbound).toMatch(/id="globalImapPort"[^>]+min="1" max="65535" step="1"/);
});

test('Outbound email bounds the SMTP port', async () => {
	const html = await renderGeneral('/general/email?section=outbound');
	expect(html).toMatch(/id="smtpPort"[^>]+min="1" max="65535" step="1"/);
});
