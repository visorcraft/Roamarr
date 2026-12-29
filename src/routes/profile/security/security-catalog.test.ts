import { describe, it, expect, vi } from 'vitest';
import { render } from 'svelte/server';
import { m } from '$lib/paraglide/messages';
import Page from './+page.svelte';

const mockPage = vi.hoisted(() => ({ url: new URL('http://localhost/profile/security') }));
vi.mock('$app/state', () => ({ page: mockPage }));
vi.mock('$app/forms', () => ({ enhance: () => {} }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('@simplewebauthn/browser', () => ({ startRegistration: vi.fn() }));

type MarkupPart = { type: string; name?: string; value?: string };
type MarkupMessage = (() => string) & { parts: () => MarkupPart[] };

const withoutComments = (html: string) => html.replace(/<!--[\s\S]*?-->/g, '');
const text = (html: string) => html.replace(/\s+/g, ' ');

function buildData(extra: Record<string, unknown> = {}) {
	return {
		state: { enabled: false, enabledAt: null, backupCodesRemaining: 0 },
		setup: { secret: 'SECRET', otpauthUri: 'otpauth://totp/x', qr: 'data:image/png;base64,x' },
		passkeys: [],
		available: false,
		clients: [],
		tokens: [],
		allScopes: [],
		scopeDescriptions: {},
		mcpUrl: 'http://localhost/mcp',
		...extra
	};
}

function renderAt(path: string, data: Record<string, unknown> = {}, form: unknown = undefined) {
	mockPage.url = new URL(`http://localhost${path}`);
	return withoutComments(render(Page, { props: { data: buildData(data), form } as any }).body);
}

describe('security page catalog', () => {
	const expectedMessages: Record<string, string> = {
		security_subtitle: 'Manage your password, two-factor authentication, and passkeys.',
		security_mcp_subtitle: 'Connect and manage applications that access Roamarr through MCP.',
		security_password_title: 'Change password',
		security_password_current: 'Current password',
		security_password_new: 'New password',
		security_password_confirm: 'Confirm new password',
		security_password_submit: 'Update password',
		security_password_error_current_required: 'Enter your current password.',
		security_password_error_too_short: 'Use at least 8 characters.',
		security_password_error_too_long: 'Password is too long.',
		security_password_error_mismatch: 'Passwords do not match.',
		security_password_error_summary: 'Password not changed. Fix the highlighted fields.',
		security_password_error_failed: 'Password update failed',
		security_password_flash_changed: 'Password changed.',
		security_2fa_title: 'Two-factor authentication',
		security_2fa_enabled: 'Enabled',
		security_2fa_codes_title: 'Save these backup codes',
		security_2fa_codes_help: "Each can be used once if you lose access to your authenticator. They won't be shown again.",
		security_2fa_codes_saved: 'I saved these backup codes',
		security_2fa_codes_done: 'Done',
		security_2fa_regenerate_title: 'Regenerate backup codes',
		security_2fa_regenerate_help: 'Requires your current 6-digit code. Old codes are invalidated.',
		security_2fa_current_code: 'Current code',
		security_2fa_regenerate_confirm: 'Regenerate backup codes? Old codes will stop working.',
		security_2fa_regenerate_button: 'Regenerate',
		security_2fa_disable: 'Disable 2FA',
		security_2fa_disable_help: 'Requires your account password and a valid TOTP code or backup code.',
		security_2fa_disable_password: 'Password',
		security_2fa_disable_code: 'TOTP code or backup code',
		security_2fa_disable_code_placeholder: '123456 or abcd-ef12',
		security_2fa_disable_confirm: 'Disable two-factor authentication?',
		security_2fa_setup_help: 'Scan this QR code with your authenticator app (Google Authenticator, Authy, etc.), or enter the secret manually.',
		security_2fa_qr_alt: 'QR code',
		security_2fa_setup_code: 'Enter the 6-digit code',
		security_2fa_enable: 'Enable 2FA',
		security_2fa_error_enable_code: 'Enter the 6-digit code from your authenticator app.',
		security_2fa_error_incorrect_password: 'Incorrect password.',
		security_2fa_error_invalid_code: 'Invalid TOTP code or backup code.',
		security_2fa_error_regenerate_code: 'Enter your current 6-digit code to regenerate backup codes.',
		security_2fa_flash_enabled: 'Two-factor authentication enabled. Save your backup codes.',
		security_2fa_flash_disabled: 'Two-factor authentication disabled.',
		security_2fa_flash_regenerated: 'Backup codes regenerated. Save the new codes.',
		security_passkey_register_title: 'Register a new passkey',
		security_passkey_origin_required: 'Passkeys require the ORIGIN environment variable to be set.',
		security_passkey_name_label: 'Name (optional)',
		security_passkey_name_placeholder: 'e.g. iPhone, YubiKey',
		security_passkey_waiting: 'Waiting…',
		security_passkey_add: 'Add passkey',
		security_passkey_error_origin: 'ORIGIN must be configured to use passkeys.',
		security_passkey_error_registration: 'Registration failed',
		security_passkey_list_title: 'Your passkeys',
		security_passkey_rename_placeholder: 'Name',
		security_passkey_save: 'Save',
		security_passkey_unnamed: 'Unnamed passkey',
		security_passkey_unknown_device: 'Unknown device',
		security_passkey_rename: 'Rename',
		security_passkey_delete_confirm: 'Delete this passkey?',
		security_delete: 'Delete',
		security_passkey_error_invalid: 'Invalid passkey',
		security_passkey_error_name_required: 'Name is required',
		security_passkey_error_name_too_long: 'Name is too long',
		security_passkey_error_not_found: 'Passkey not found',
		security_passkey_error_last_credential: 'Cannot delete your last credential without a password on the account.',
		security_passkey_flash_renamed: 'Passkey renamed.',
		security_passkey_flash_deleted: 'Passkey deleted.',
		security_mcp_connect_title: 'Connect an MCP client',
		security_mcp_connect_help: 'Connect Claude Desktop, Open WebUI, or another OAuth-capable MCP application to Roamarr.',
		security_mcp_setup: 'Setup MCP Client',
		security_mcp_close_setup: 'Close setup',
		security_mcp_choice_claude_help: 'Automatic OAuth setup using Connectors.',
		security_mcp_choice_openwebui_help: 'Automatic OAuth 2.1 registration.',
		security_mcp_choice_other_help: 'Create credentials for another MCP client.',
		security_mcp_back: 'Back',
		security_mcp_openwebui_step4: 'Register and save the client. Enable it from a chat, then approve access in Roamarr.',
		security_mcp_credentials_title: 'Save your credentials',
		security_mcp_credentials_help: "Copy these now — the client secret won't be shown again.",
		security_mcp_client_id: 'Client ID',
		security_mcp_client_secret: 'Client Secret',
		security_mcp_public_no_secret: 'Public client — authenticates with PKCE, no secret.',
		security_mcp_credentials_saved: 'I saved them',
		security_mcp_create_title: 'Create another MCP client',
		security_mcp_client_name: 'Client name',
		security_mcp_client_name_placeholder: 'e.g. Claude Desktop',
		security_mcp_redirect_label: 'Redirect URIs (one per line)',
		security_mcp_redirect_help: 'Enter the callback URL provided by your MCP client. Roamarr sends your browser there after you approve or deny access. This is NOT the URL to Roamarr.',
		security_mcp_scopes_label: 'Scopes',
		security_mcp_public_label: 'Public client',
		security_mcp_public_help: "uses PKCE only, no secret (for apps that can't store one)",
		security_mcp_create_submit: 'Create client',
		security_mcp_clients_title: 'Connected clients',
		security_mcp_scopes_none: 'none',
		security_mcp_reauth: "Needs re-authorization: Roamarr's OAuth scopes changed. Have the client re-run the consent flow to refresh its granted scopes, then tokens will work again.",
		security_mcp_delete_client_confirm: 'Delete this client and revoke all its tokens?',
		security_mcp_no_clients: 'No MCP clients connected yet.',
		security_mcp_tokens_title: 'Active tokens',
		security_mcp_revoke_confirm: 'Revoke this token?',
		security_mcp_revoke: 'Revoke',
		security_mcp_error_name_required: 'Client name is required',
		security_mcp_error_redirect_required: 'At least one redirect URI is required',
		security_mcp_error_create_failed: 'Failed to create client',
		security_mcp_error_token_id: 'Token ID is required',
		security_mcp_error_token_not_found: 'Token not found or not owned by you',
		security_mcp_flash_created: "Client created. Save the secret — it won't be shown again.",
		security_mcp_flash_deleted: 'Client and all its tokens deleted.',
		security_mcp_flash_token_revoked: 'Token revoked.',
		page_title_security: 'Security',
		page_title_mcp_clients: 'MCP Clients',
		common_other: 'Other',
		common_error_rate_limited: 'Too many attempts. Try again later.'
	};

	it.each(Object.entries(expectedMessages))('catalog message %s matches the English string', (key, expected) => {
		const fn = (m as Record<string, (i?: unknown) => string>)[key];
		expect(typeof fn).toBe('function');
		expect(fn()).toBe(expected);
	});

	it('parameterized messages keep the English wording', () => {
		expect(m.security_2fa_enabled_since({ date: '12/01/2026' })).toBe('Enabled since 12/01/2026');
		expect(m.security_2fa_backup_remaining({ count: 1 })).toBe('1 backup code remaining.');
		expect(m.security_2fa_backup_remaining({ count: 0 })).toBe('0 backup codes remaining.');
		expect(m.security_2fa_backup_remaining({ count: 8 })).toBe('8 backup codes remaining.');
		expect(m.security_last_used({ date: '12/01/2026' })).toBe('Last used 12/01/2026');
		expect(m.security_mcp_connect_client({ client: 'Claude Desktop' })).toBe('Connect Claude Desktop');
		expect(m.security_mcp_connect_client({ client: 'Open WebUI' })).toBe('Connect Open WebUI');
		expect(m.security_mcp_scopes({ scopes: 'trips:read, profile:read' })).toBe('Scopes: trips:read, profile:read');
		expect(m.security_mcp_token_created({ date: '12/01/2026' })).toBe('Created 12/01/2026');
	});

	// Sentences with inline markup stay one message each (tags inside the message), rendered
	// through ParaglideMessage. The MCP setup steps only render after a client-side click, so
	// the plain text and the tag positions are pinned here.
	const markupMessages: Record<string, [string, string[]]> = {
		security_mcp_claude_step1: ['In Claude Desktop, open Settings → Connectors.', ['strong']],
		security_mcp_claude_step2: ['Choose Add custom connector.', ['strong']],
		security_mcp_claude_step3: ['Enter a name such as Roamarr and paste the MCP URL above.', ['strong']],
		security_mcp_claude_step4: ['Add the connector, select Connect, then approve access in Roamarr.', ['strong']],
		security_mcp_claude_note: [
			'Remote connectors require a Claude Pro, Max, Team, or Enterprise plan. Do not add this remote server through claude_desktop_config.json.',
			['code']
		],
		security_mcp_openwebui_step1: ['In Open WebUI, open Admin Settings → External Tools.', ['strong']],
		security_mcp_openwebui_step2: ['Add a server and select MCP (Streamable HTTP).', ['strong']],
		security_mcp_openwebui_step3: ['Paste the MCP URL above and select OAuth 2.1.', ['strong']],
		security_mcp_openwebui_note: [
			"Keep Open WebUI's WEBUI_SECRET_KEY stable so it can decrypt stored OAuth credentials after restarts.",
			['code']
		],
		security_mcp_redirect_match: [
			"The value must match the client's callback exactly, including http or https, hostname, port, path, and trailing slash.",
			['code', 'code']
		],
		security_mcp_redirect_example_local: ['Local application: http://localhost:3000/callback', ['code']],
		security_mcp_redirect_example_hosted: ['Hosted application: https://app.example.com/oauth/callback', ['code']],
		security_mcp_redirect_example_lmstudio: ['LM Studio: http://127.0.0.1:33389/mcp-oauth-callback', ['code']]
	};

	it.each(Object.entries(markupMessages))('markup message %s keeps the English sentence and its tags', (key, [plain, tags]) => {
		const fn = (m as unknown as Record<string, MarkupMessage>)[key];
		expect(fn()).toBe(plain);
		const parts = fn.parts();
		expect(parts.filter((p) => p.type === 'markup-start').map((p) => p.name)).toEqual(tags);
		expect(parts.filter((p) => p.type === 'markup-end').map((p) => p.name)).toEqual(tags);
	});

	it('marks the bold and code spans at the same words as before', () => {
		const tagged = (key: string) => {
			const out: string[] = [];
			let open = false;
			let current = '';
			for (const p of (m as unknown as Record<string, MarkupMessage>)[key].parts()) {
				if (p.type === 'markup-start') {
					open = true;
					current = '';
				} else if (p.type === 'markup-end') {
					open = false;
					out.push(current);
				} else if (open && p.type === 'text') current += p.value;
			}
			return out;
		};
		expect(tagged('security_mcp_claude_step1')).toEqual(['Settings → Connectors']);
		expect(tagged('security_mcp_claude_step2')).toEqual(['Add custom connector']);
		expect(tagged('security_mcp_claude_step3')).toEqual(['Roamarr']);
		expect(tagged('security_mcp_claude_step4')).toEqual(['Connect']);
		expect(tagged('security_mcp_claude_note')).toEqual(['claude_desktop_config.json']);
		expect(tagged('security_mcp_openwebui_step1')).toEqual(['Admin Settings → External Tools']);
		expect(tagged('security_mcp_openwebui_step2')).toEqual(['MCP (Streamable HTTP)']);
		expect(tagged('security_mcp_openwebui_step3')).toEqual(['OAuth 2.1']);
		expect(tagged('security_mcp_openwebui_note')).toEqual(['WEBUI_SECRET_KEY']);
		expect(tagged('security_mcp_redirect_match')).toEqual(['http', 'https']);
		expect(tagged('security_mcp_redirect_example_local')).toEqual(['http://localhost:3000/callback']);
		expect(tagged('security_mcp_redirect_example_hosted')).toEqual(['https://app.example.com/oauth/callback']);
		expect(tagged('security_mcp_redirect_example_lmstudio')).toEqual(['http://127.0.0.1:33389/mcp-oauth-callback']);
	});

	it('passes each markup message the snippets for its tags', async () => {
		const { readFile } = await import('node:fs/promises');
		const source = await readFile(new URL('./+page.svelte', import.meta.url), 'utf-8');
		for (const [key, [, tags]] of Object.entries(markupMessages)) {
			const snippets = [...new Set(tags)].map((t) => `{${t}}`).join(' ');
			expect(source).toContain(`<ParaglideMessage message={m.${key}} ${snippets} />`);
		}
	});

	it('renders the password tab from the catalog', () => {
		const body = renderAt('/profile/security');
		expect(body).toContain('<h1 class="page-title">Security</h1>');
		expect(body).toContain('<p class="page-subtitle">Manage your password, two-factor authentication, and passkeys.</p>');
		expect(body).toContain('<h2 class="section-title mb-4">Change password</h2>');
		for (const label of ['Current password', 'New password', 'Confirm new password']) {
			expect(text(body)).toMatch(new RegExp(`<label[^>]*> ?${label}`));
		}
		expect(text(body)).toMatch(/> ?Update password ?<\/button>/);
	});

	it('renders the 2FA setup from the catalog', () => {
		const body = renderAt('/profile/security?tab=2fa');
		expect(body).toContain('<h2 class="section-title mb-4">Two-factor authentication</h2>');
		expect(text(body)).toContain(
			'Scan this QR code with your authenticator app (Google Authenticator, Authy, etc.), or enter the secret manually.'
		);
		expect(body).toContain('alt="QR code"');
		expect(body).toContain('for="setupToken">Enter the 6-digit code</label>');
		expect(body).toContain('<button class="btn btn-primary">Enable 2FA</button>');
	});

	it('renders new backup codes from the catalog', () => {
		const body = renderAt('/profile/security?tab=2fa', {}, { backupCodes: ['aaaa-bbbb', 'cccc-dddd'] });
		expect(body).toContain('font-medium">Save these backup codes</p>');
		expect(body).toContain("Each can be used once if you lose access to your authenticator. They won't be shown again.</p>");
		expect(text(body)).toContain('I saved these backup codes');
		expect(body).toMatch(/>Done<\/button>/);
	});

	it('renders enabled 2FA, its backup-code count and the manage forms from the catalog', () => {
		const one = text(renderAt('/profile/security?tab=2fa', { state: { enabled: true, enabledAt: null, backupCodesRemaining: 1 } }));
		expect(one).toMatch(/<\/span> Enabled ?<\/div>/);
		expect(one).toContain('1 backup code remaining.');
		const body = text(renderAt('/profile/security?tab=2fa', { state: { enabled: true, enabledAt: null, backupCodesRemaining: 8 } }));
		expect(body).toContain('8 backup codes remaining.');
		expect(body).toContain('Regenerate backup codes</summary>');
		expect(body).toContain('Requires your current 6-digit code. Old codes are invalidated.');
		expect(body).toContain('for="regenToken">Current code</label>');
		expect(body).toContain('Regenerate backup codes? Old codes will stop working.');
		expect(body).toContain('Disable 2FA</summary>');
		expect(body).toContain('Requires your account password and a valid TOTP code or backup code.');
		expect(body).toContain('for="disablePass">Password</label>');
		expect(body).toContain('for="disableTotp">TOTP code or backup code</label>');
		expect(body).toContain('placeholder="123456 or abcd-ef12"');
		expect(body).toContain('Disable two-factor authentication?');
	});

	it('renders the passkey tab from the catalog', () => {
		const unavailable = text(renderAt('/profile/security?tab=passkeys'));
		expect(unavailable).toContain('<h2 class="section-title mb-4">Register a new passkey</h2>');
		expect(unavailable).toContain('Passkeys require the ORIGIN environment variable to be set.');
		const body = text(
			renderAt('/profile/security?tab=passkeys', {
				available: true,
				passkeys: [
					{ id: 1, name: 'YubiKey', deviceType: 'singleDevice', lastUsedAt: '2026-12-01T10:00:00.000Z' },
					{ id: 2, name: null, deviceType: null, lastUsedAt: null }
				]
			})
		);
		expect(body).toContain('for="passkeyName">Name (optional)</label>');
		expect(body).toContain('placeholder="e.g. iPhone, YubiKey"');
		expect(body).toMatch(/>\s?Add passkey\s?<\/button>/);
		expect(body).toContain('<h2 class="section-title mb-4">Your passkeys</h2>');
		expect(body).toContain('<div class="list-title">Unnamed passkey</div>');
		expect(body).toContain('Unknown device');
		expect(body).toMatch(/singleDevice · Last used \S/);
		expect(body).toMatch(/>Rename<\/button>/);
		expect(body).toContain('Delete this passkey?');
	});

	it('renders the MCP clients page, clients and tokens from the catalog', () => {
		const empty = text(renderAt('/profile/mcp-clients'));
		expect(empty).toContain('<h1 class="page-title">MCP Clients</h1>');
		expect(empty).toContain('<p class="page-subtitle">Connect and manage applications that access Roamarr through MCP.</p>');
		expect(empty).toContain('<h2 class="section-title">Connect an MCP client</h2>');
		expect(empty).toContain('Connect Claude Desktop, Open WebUI, or another OAuth-capable MCP application to Roamarr.');
		expect(empty).toContain('>Setup MCP Client</button>');
		expect(empty).toContain('<h2 class="section-title mb-4">Connected clients</h2>');
		expect(empty).toContain('<p class="empty-text">No MCP clients connected yet.</p>');
		expect(empty).not.toContain('Active tokens');

		const body = text(
			renderAt('/profile/mcp-clients', {
				clients: [
					{ clientId: 'c1', clientName: 'Desk', scopes: ['trips:read', 'profile:read'], requiresReauth: true },
					{ clientId: 'c2', clientName: 'Bare', scopes: [], requiresReauth: false }
				],
				tokens: [{ id: 7, clientId: 'c1', scopes: ['trips:read'], createdAt: '2026-12-01T10:00:00.000Z', lastUsedAt: '2026-12-02T10:00:00.000Z', revoked: false }]
			})
		);
		expect(body).toContain('Scopes: trips:read, profile:read');
		expect(body).toContain('Scopes: none');
		expect(body).toContain(
			"Needs re-authorization: Roamarr's OAuth scopes changed. Have the client re-run the consent flow to refresh its granted scopes, then tokens will work again."
		);
		expect(body).toContain('Delete this client and revoke all its tokens?');
		expect(body).toContain('<h2 class="section-title mb-4">Active tokens</h2>');
		expect(body).toContain('Scopes: trips:read</div>');
		expect(body).toMatch(/Created \S+.* · Last used \S/);
		expect(body).toContain('Revoke this token?');
		expect(body).toMatch(/>Revoke<\/button>/);
	});

	it('renders the saved-credentials notice from the catalog', () => {
		const secret = text(renderAt('/profile/mcp-clients', {}, { clientId: 'cid-1', clientSecret: 'sec-1' }));
		expect(secret).toContain('<h2 class="section-title mb-2">Save your credentials</h2>');
		expect(secret).toContain("Copy these now — the client secret won't be shown again.");
		expect(secret).toContain('<dt class="label">Client ID</dt>');
		expect(secret).toContain('<dt class="label">Client Secret</dt>');
		expect(secret).toContain('>I saved them</button>');
		const pub = text(renderAt('/profile/mcp-clients', {}, { clientId: 'cid-2', clientSecret: null }));
		expect(pub).toContain('Public client — authenticates with PKCE, no secret.');
	});
});
