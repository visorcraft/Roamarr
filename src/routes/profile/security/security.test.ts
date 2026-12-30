import { test, expect, vi, beforeEach } from 'vitest';
import * as OTPAuth from 'otpauth';
import type { KitDatabase } from '@visorcraft/mongreldb-kit';

const ctx = vi.hoisted(() => ({ kit: null as never }));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

import { load, actions } from './+page.server';
import { load as mcpClientsLoad } from '../mcp-clients/+page.server';
import { hashPassword } from '$lib/server/auth';
import { generateSecret, enableTwoFactor, getTwoFactorState } from '$lib/server/twoFactor';
import {
	users,
	userTwoFactor,
	twoFactorBackupCodes,
	passkeys,
	oauthClients,
	oauthTokens
} from '$lib/server/db/mongrelSchema';
import { makeUser } from '../../../../tests/helpers';
import { getSettings, updateSettings } from '$lib/server/settings';
import { resetRateLimit } from '$lib/server/rateLimit';

function kitDb(): KitDatabase {
	return (ctx as { kit: KitDatabase }).kit;
}

function cookiesMock() {
	return { get: () => undefined, set: vi.fn(), delete: vi.fn(), getAll: () => [], serialize: () => '' };
}

function validToken(secret: string): string {
	return new OTPAuth.TOTP({
		issuer: 'Roamarr',
		algorithm: 'SHA1',
		digits: 6,
		period: 30,
		secret: OTPAuth.Secret.fromBase32(secret)
	}).generate();
}

beforeEach(() => {
	resetRateLimit();
	const kit = kitDb();
	kit.deleteFrom(oauthTokens).executeSync();
	kit.deleteFrom(oauthClients).executeSync();
	kit.deleteFrom(passkeys).executeSync();
	kit.deleteFrom(twoFactorBackupCodes).executeSync();
	kit.deleteFrom(userTwoFactor).executeSync();
	kit.deleteFrom(users).executeSync();
	updateSettings({ allowUserMcpClients: true });
});

test('MCP clients policy blocks the dedicated page when disabled', async () => {
	const u = makeUser(kitDb(), { email: 'mcp@x.c' });
	expect(getSettings().allowUserMcpClients).toBe(true);
	updateSettings({ allowUserMcpClients: false });
	await expect(mcpClientsLoad({ locals: { user: u }, url: new URL('http://localhost/profile/mcp-clients') } as any))
		.rejects.toMatchObject({ status: 404 });
});

test('old MCP clients security tab redirects to the dedicated page', async () => {
	const u = makeUser(kitDb(), { email: 'old-mcp@x.c' });
	await expect(load({ locals: { user: u }, url: new URL('http://localhost/profile/security?tab=api-clients') } as any))
		.rejects.toMatchObject({ status: 303, location: '/profile/mcp-clients' });
});

test('load returns security data', async () => {
	const kit = kitDb();
	const u = makeUser(kit, { email: 'u@x.c' });
	const result = (await load({
		locals: { user: u },
		url: new URL('http://localhost/profile/security')
	} as any)) as {
		state: { enabled: boolean };
		setup: { secret: string; qr: string };
		passkeys: unknown[];
		clients: unknown[];
		tokens: unknown[];
		allScopes: string[];
	};
	expect(result.state.enabled).toBe(false);
	expect(result.setup.secret).toMatch(/^[A-Z2-7]+$/);
	expect(result.setup.qr).toMatch(/^data:image\/png;base64,/);
	expect(result.passkeys).toEqual([]);
	expect(result.clients).toEqual([]);
	expect(result.tokens).toEqual([]);
	expect(result.allScopes.length).toBeGreaterThan(0);
});

test('updatePassword action changes password and redirects', async () => {
	const kit = kitDb();
	const initialHash = await hashPassword('oldsecret');
	const u = makeUser(kit, { email: 'pw@x.c', passwordHash: initialHash });
	const cookies = { set: vi.fn(), get: () => 'current-token' };
	const form = new FormData();
	form.set('oldPassword', 'oldsecret');
	form.set('newPassword', 'newsecret1');
	form.set('confirmPassword', 'newsecret1');

	await expect(
		actions.updatePassword({ request: { formData: async () => form }, locals: { user: u }, cookies } as any)
	).rejects.toMatchObject({
		status: 303,
		location: '/profile/security?tab=password'
	});
	expect(cookies.set).toHaveBeenCalledWith('flash', 'Password changed.', expect.any(Object));
});

test('enable action confirms TOTP and returns backup codes', async () => {
	const kit = kitDb();
	const u = makeUser(kit, { email: 'u@x.c' });
	const setup = generateSecret(u.email);

	const form = new FormData();
	form.set('secret', setup.secret);
	form.set('token', validToken(setup.secret));

	const result = (await actions.enable({
		request: { formData: async () => form },
		locals: { user: u },
		cookies: cookiesMock()
	} as any)) as { backupCodes: string[] };

	expect(result.backupCodes).toHaveLength(10);
	expect(result.backupCodes.every((c) => /^[0-9a-f]{4}-[0-9a-f]{4}$/.test(c))).toBe(true);
	expect(getTwoFactorState(u.id).enabled).toBe(true);
});

test('enable action rejects an invalid TOTP', async () => {
	const kit = kitDb();
	const u = makeUser(kit, { email: 'u2@x.c' });
	const setup = generateSecret(u.email);

	const form = new FormData();
	form.set('secret', setup.secret);
	form.set('token', '000000');

	const result = (await actions.enable({
		request: { formData: async () => form },
		locals: { user: u },
		cookies: cookiesMock()
	} as any)) as { status: number; data: { error: string } };

	expect(result.status).toBe(400);
	expect(result.data.error).toMatch(/invalid/i);
});

test('disable action requires password and a valid second factor', async () => {
	const kit = kitDb();
	const password = 'correcthorse';
	const u = makeUser(kit, { email: 'u3@x.c', passwordHash: await hashPassword(password) });
	const setup = generateSecret(u.email);
	enableTwoFactor(u.id, setup.secret, validToken(setup.secret));

	const wrongPassword = new FormData();
	wrongPassword.set('password', 'wrong');
	wrongPassword.set('totpCode', validToken(setup.secret));
	const r1 = (await actions.disable({
		request: { formData: async () => wrongPassword },
		locals: { user: u },
		cookies: cookiesMock()
	} as any)) as { status: number; data: { error: string } };
	expect(r1.status).toBe(401);
	expect(getTwoFactorState(u.id).enabled).toBe(true);

	const wrongCode = new FormData();
	wrongCode.set('password', password);
	wrongCode.set('totpCode', '000000');
	const r2 = (await actions.disable({
		request: { formData: async () => wrongCode },
		locals: { user: u },
		cookies: cookiesMock()
	} as any)) as { status: number; data: { error: string } };
	expect(r2.status).toBe(401);
	expect(getTwoFactorState(u.id).enabled).toBe(true);

	const good = new FormData();
	good.set('password', password);
	good.set('totpCode', validToken(setup.secret));
	try {
		await actions.disable({
			request: { formData: async () => good },
			locals: { user: u },
			cookies: cookiesMock()
		} as any);
		expect.fail('should have redirected');
	} catch (e: any) {
		expect(e.status).toBe(303);
		expect(e.location).toBe('/profile/security?tab=2fa');
	}
	expect(getTwoFactorState(u.id).enabled).toBe(false);
});

test('regenerate action requires a valid TOTP and replaces backup codes', async () => {
	const kit = kitDb();
	const u = makeUser(kit, { email: 'u5@x.c' });
	const setup = generateSecret(u.email);
	const enabled = enableTwoFactor(u.id, setup.secret, validToken(setup.secret));
	expect(enabled.ok).toBe(true);
	const oldCodes = (enabled as any).backupCodes;

	const bad = new FormData();
	bad.set('token', '000000');
	const r1 = (await actions.regenerate({
		request: { formData: async () => bad },
		locals: { user: u },
		cookies: cookiesMock()
	} as any)) as { status: number; data: { error: string } };
	expect(r1.status).toBe(400);

	const good = new FormData();
	good.set('token', validToken(setup.secret));
	const result = (await actions.regenerate({
		request: { formData: async () => good },
		locals: { user: u },
		cookies: cookiesMock()
	} as any)) as { backupCodes: string[] };

	expect(result.backupCodes).toHaveLength(10);
	expect(result.backupCodes.every((c) => /^[0-9a-f]{4}-[0-9a-f]{4}$/.test(c))).toBe(true);
	expect(result.backupCodes).not.toEqual(oldCodes);
});

test('renamePasskey and deletePasskey actions manage passkeys', async () => {
	const kit = kitDb();
	const u = makeUser(kit, { email: 'pk@x.c', passwordHash: await hashPassword('longsecret') });
	const inserted = kit
		.insertInto(passkeys)
		.values({
			user_id: BigInt(u.id),
			credential_id: 'cred1',
			public_key: 'pk1',
			name: 'Old name'
		} as any)
		.executeSync();

	const renameForm = new FormData();
	renameForm.set('id', String(inserted.id));
	renameForm.set('name', 'New name');
	await expect(
		actions.renamePasskey({
			request: { formData: async () => renameForm },
			locals: { user: u },
			cookies: cookiesMock()
		} as any)
	).rejects.toMatchObject({
		status: 303,
		location: '/profile/security?tab=passkeys'
	});

	const deleteForm = new FormData();
	deleteForm.set('id', String(inserted.id));
	await expect(
		actions.deletePasskey({
			request: { formData: async () => deleteForm },
			locals: { user: u },
			cookies: cookiesMock()
		} as any)
	).rejects.toMatchObject({
		status: 303,
		location: '/profile/security?tab=passkeys'
	});
});

test('createClient, deleteClient and revokeToken actions manage OAuth clients and tokens', async () => {
	const kit = kitDb();
	const u = makeUser(kit, { email: 'oauth@x.c' });

	const createForm = new FormData();
	createForm.set('clientName', 'Test client');
	createForm.set('redirectUris', 'http://localhost/callback');
	createForm.append('scopes', 'trips:read');
	const created = (await actions.createClient({
		request: { formData: async () => createForm },
		locals: { user: u },
		cookies: cookiesMock()
	} as any)) as { clientId: string; clientSecret: string };
	expect(created.clientId).toBeDefined();
	expect(created.clientSecret).toBeDefined();

	const token = kit
		.insertInto(oauthTokens)
		.values({
			access_token_hash: 'hash',
			client_id: created.clientId,
			user_id: BigInt(u.id),
			scopes: 'trips:read',
			expires_at: new Date(Date.now() + 3600000).toISOString()
		} as any)
		.executeSync();

	const revokeForm = new FormData();
	revokeForm.set('tokenId', String(token.id));
	await expect(
		actions.revokeToken({
			request: { formData: async () => revokeForm },
			locals: { user: u },
			cookies: cookiesMock()
		} as any)
	).rejects.toMatchObject({
		status: 303,
		location: '/profile/mcp-clients'
	});

	const deleteForm = new FormData();
	deleteForm.set('clientId', created.clientId);
	await expect(
		actions.deleteClient({
			request: { formData: async () => deleteForm },
			locals: { user: u },
			cookies: cookiesMock()
		} as any)
	).rejects.toMatchObject({
		status: 303,
		location: '/profile/mcp-clients'
	});
});

test('2FA UI uses theme tokens instead of hard-coded palette colors', async () => {
	const { readFile } = await import('node:fs/promises');
	const source = await readFile(new URL('./+page.svelte', import.meta.url), 'utf-8');
	const hardCodedPalette = [
		'text-green-400',
		'bg-green-400',
		'text-red-400',
		'border-red-500/30',
		'border-slate-200',
		'border-slate-700',
		'bg-slate-100',
		'bg-slate-800'
	];
	for (const cls of hardCodedPalette) {
		expect(source).not.toContain(cls);
	}
	expect(source).toContain('text-brand');
	expect(source).toContain('bg-brand');
	expect(source).toContain('border-line');
	expect(source).toContain('bg-surface2');
});

test('backup-code UI requires an explicit saved acknowledgment', async () => {
	const { readFile } = await import('node:fs/promises');
	const source = await readFile(new URL('./+page.svelte', import.meta.url), 'utf-8');
	expect(source).toContain('{m.security_2fa_codes_saved()}');
	expect(source).toContain('bind:checked={savedAck}');
	expect(source).toContain('aria-disabled={!savedAck}');
});

test('updatePassword returns a field error when confirmation does not match', async () => {
	const kit = kitDb();
	const u = makeUser(kit, { email: 'pw-mismatch@x.c', passwordHash: await hashPassword('oldsecret') });
	const cookies = { set: vi.fn(), get: () => 'current-token' };
	const form = new FormData();
	form.set('oldPassword', 'oldsecret');
	form.set('newPassword', 'newsecret1');
	form.set('confirmPassword', 'different');

	const result = (await actions.updatePassword({
		request: { formData: async () => form },
		locals: { user: u },
		cookies
	} as any)) as { status: number; data: { error: string; errors: Record<string, string> } };

	expect(result.status).toBe(400);
	expect(result.data.errors).toEqual({ confirmPassword: 'Passwords do not match.' });
	expect(result.data.error).toBe('Password not changed. Fix the highlighted fields.');
	expect(JSON.stringify(result.data)).not.toContain('newsecret1');
	expect(JSON.stringify(result.data)).not.toContain('different');
});

test('updatePassword flags a short new password', async () => {
	const kit = kitDb();
	const u = makeUser(kit, { email: 'pw-short@x.c', passwordHash: await hashPassword('oldsecret') });
	const cookies = { set: vi.fn(), get: () => 'current-token' };
	const form = new FormData();
	form.set('oldPassword', 'oldsecret');
	form.set('newPassword', 'short');
	form.set('confirmPassword', 'short');

	const result = (await actions.updatePassword({
		request: { formData: async () => form },
		locals: { user: u },
		cookies
	} as any)) as { status: number; data: { error: string; errors: Record<string, string> } };

	expect(result.status).toBe(400);
	expect(result.data.errors).toEqual({ newPassword: 'Use at least 8 characters.' });
});

test('updatePassword flags a missing current password', async () => {
	const kit = kitDb();
	const u = makeUser(kit, { email: 'pw-missing@x.c', passwordHash: await hashPassword('oldsecret') });
	const cookies = { set: vi.fn(), get: () => 'current-token' };
	const form = new FormData();
	form.set('oldPassword', '');
	form.set('newPassword', 'newsecret1');
	form.set('confirmPassword', 'newsecret1');

	const result = (await actions.updatePassword({
		request: { formData: async () => form },
		locals: { user: u },
		cookies
	} as any)) as { status: number; data: { error: string; errors: Record<string, string> } };

	expect(result.status).toBe(400);
	expect(result.data.errors).toEqual({ oldPassword: 'Enter your current password.' });
});

test('updatePassword keeps thrown messages as a form-level failure', async () => {
	const kit = kitDb();
	const u = makeUser(kit, { email: 'pw-thrown@x.c', passwordHash: await hashPassword('oldsecret') });
	const cookies = { set: vi.fn(), get: () => 'current-token' };
	const form = new FormData();
	form.set('oldPassword', 'wrong');
	form.set('newPassword', 'newsecret1');
	form.set('confirmPassword', 'newsecret1');

	const result = (await actions.updatePassword({
		request: { formData: async () => form },
		locals: { user: u },
		cookies
	} as any)) as { status: number; data: { error: string; errors: Record<string, string> } };

	expect(result.status).toBe(400);
	expect(typeof result.data.error).toBe('string');
	expect(result.data.error.length).toBeGreaterThan(0);
	expect(result.data.errors).toEqual({});
});

test('MCP client actions on the security page are hidden when disabled', async () => {
	updateSettings({ allowUserMcpClients: false });
	const u = makeUser(kitDb(), { email: 'mcp-off@x.c' });
	const form = new FormData();
	const event = { request: { formData: async () => form }, locals: { user: u }, cookies: cookiesMock() };
	await expect(actions.createClient(event as any)).rejects.toMatchObject({ status: 404, body: { message: 'MCP Clients are disabled by the administrator.' } });
	await expect(actions.deleteClient(event as any)).rejects.toMatchObject({ status: 404 });
	await expect(actions.revokeToken(event as any)).rejects.toMatchObject({ status: 404 });
	expect(kitDb().selectFrom(oauthClients).executeSync()).toHaveLength(0);
});

test('createClient rejects unsafe redirect URIs and strips admin scopes', async () => {
	const kit = kitDb();
	const u = makeUser(kit, { email: 'oauth-validate@x.c' });
	const run = async (fill: (form: FormData) => void) => {
		const form = new FormData();
		form.set('clientName', 'Checked');
		fill(form);
		return (await actions.createClient({
			request: { formData: async () => form },
			locals: { user: u },
			cookies: cookiesMock()
		} as any)) as { status?: number; data?: { error: string }; clientId?: string };
	};

	for (const uri of ['javascript:alert(1)', 'http://evil.example/cb', 'com.example.app:/oauth']) {
		const result = await run((form) => {
			form.set('redirectUris', uri);
			form.append('scopes', 'trips:read');
		});
		expect(result.status, uri).toBe(400);
		expect(result.data?.error).toMatch(/redirect/i);
	}
	const tooMany = await run((form) => {
		form.set('redirectUris', Array.from({ length: 11 }, (_, i) => `https://app.example/cb/${i}`).join('\n'));
		form.append('scopes', 'trips:read');
	});
	expect(tooMany.status).toBe(400);

	const adminOnly = await run((form) => {
		form.set('redirectUris', 'https://app.example/cb');
		form.append('scopes', 'admin:read');
		form.append('scopes', 'admin:write');
	});
	expect(adminOnly.status).toBe(400);
	expect(adminOnly.data?.error).toBe('At least one scope is required');

	const mixed = await run((form) => {
		form.set('redirectUris', 'https://app.example/cb');
		form.append('scopes', 'trips:read');
		form.append('scopes', 'admin:write');
	});
	expect(mixed.clientId).toBeTruthy();
	const row = kit.selectFrom(oauthClients).executeSync()[0];
	expect(JSON.parse(row.scopes as string)).toEqual(['trips:read']);
	expect(kit.selectFrom(oauthClients).executeSync()).toHaveLength(1);
});

test('password and 2FA actions are rate limited per IP', async () => {
	const u = makeUser(kitDb(), { email: 'limited@x.c', passwordHash: 'x' });
	const cookies = { set: vi.fn(), get: () => 'current-token' };

	const passwordForm = new FormData();
	passwordForm.set('oldPassword', 'oldsecret');
	passwordForm.set('newPassword', 'short');
	passwordForm.set('confirmPassword', 'short');
	for (let i = 0; i < 10; i++) {
		const result = (await actions.updatePassword({
			request: { formData: async () => passwordForm },
			locals: { user: u },
			cookies,
			getClientAddress: () => '198.51.100.1'
		} as any)) as { status: number };
		expect(result.status).toBe(400);
	}
	const passwordBlocked = (await actions.updatePassword({
		request: { formData: async () => passwordForm },
		locals: { user: u },
		cookies,
		getClientAddress: () => '198.51.100.1'
	} as any)) as { status: number; data: { error: string; retryAfter: number; errors: Record<string, string> } };
	expect(passwordBlocked.status).toBe(429);
	expect(passwordBlocked.data.error).toBe('Too many attempts. Try again later.');
	expect(passwordBlocked.data.retryAfter).toBeGreaterThan(0);
	expect(passwordBlocked.data.errors).toEqual({});

	const enableForm = new FormData();
	enableForm.set('secret', 'ABC');
	enableForm.set('token', 'nope');
	for (let i = 0; i < 10; i++) {
		const result = (await actions.enable({
			request: { formData: async () => enableForm },
			locals: { user: u },
			cookies,
			getClientAddress: () => '198.51.100.2'
		} as any)) as { status: number };
		expect(result.status).toBe(400);
	}
	const enableBlocked = (await actions.enable({
		request: { formData: async () => enableForm },
		locals: { user: u },
		cookies,
		getClientAddress: () => '198.51.100.2'
	} as any)) as { status: number; data: { error: string; retryAfter: number } };
	expect(enableBlocked.status).toBe(429);
	expect(enableBlocked.data.error).toBe('Too many attempts. Try again later.');

	const disableForm = new FormData();
	disableForm.set('password', 'nope');
	disableForm.set('totpCode', '000000');
	for (let i = 0; i < 10; i++) {
		const result = (await actions.disable({
			request: { formData: async () => disableForm },
			locals: { user: u },
			cookies,
			getClientAddress: () => '198.51.100.3'
		} as any)) as { status: number };
		expect(result.status).toBe(401);
	}
	const disableBlocked = (await actions.disable({
		request: { formData: async () => disableForm },
		locals: { user: u },
		cookies,
		getClientAddress: () => '198.51.100.3'
	} as any)) as { status: number; data: { error: string } };
	expect(disableBlocked.status).toBe(429);
	expect(disableBlocked.data.error).toBe('Too many attempts. Try again later.');

	const regenerateForm = new FormData();
	regenerateForm.set('token', 'nope');
	for (let i = 0; i < 10; i++) {
		const result = (await actions.regenerate({
			request: { formData: async () => regenerateForm },
			locals: { user: u },
			cookies,
			getClientAddress: () => '198.51.100.4'
		} as any)) as { status: number };
		expect(result.status).toBe(400);
	}
	const regenerateBlocked = (await actions.regenerate({
		request: { formData: async () => regenerateForm },
		locals: { user: u },
		cookies,
		getClientAddress: () => '198.51.100.4'
	} as any)) as { status: number; data: { error: string; retryAfter: number } };
	expect(regenerateBlocked.status).toBe(429);
	expect(regenerateBlocked.data.error).toBe('Too many attempts. Try again later.');
	expect(regenerateBlocked.data.retryAfter).toBeGreaterThan(0);
});
