<script lang="ts">
	import { enhance } from '$app/forms';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import ConfirmButton from '$lib/components/ConfirmButton.svelte';
	import CopyButton from '$lib/components/CopyButton.svelte';
	import Icon from '$lib/components/Icon.svelte';
	import PasswordStrength from '$lib/components/PasswordStrength.svelte';
	import SecurityTabs from '$lib/components/SecurityTabs.svelte';
	import TextField from '$lib/components/TextField.svelte';
	import { startRegistration as webauthnRegister } from '@simplewebauthn/browser';
	import { useDateFormat } from '$lib/dateFormatContext.svelte';

	const { formatDate } = useDateFormat();

	let { data, form } = $props();

	const mcpPage = $derived(page.url.pathname === '/profile/mcp-clients');
	const activeTab = $derived.by(() => {
		if (mcpPage) return 'api-clients';
		const tab = page.url.searchParams.get('tab');
		return tab === 'password' || tab === '2fa' || tab === 'passkeys' ? tab : 'password';
	});
	const tfa = $derived(data.state);
	const backupCodes = $derived(form?.backupCodes as string[] | undefined);
	const passwordError = $derived(form?.errors ? form.error : undefined);
	const passwordErrors = $derived(form?.errors ?? {});

	let submittingProfile = $state(false);
	let newPassword = $state('');
	let disablePassword = $state('');
	let regenToken = $state('');
	let savedAck = $state(false);
	let submitting2fa = $state(false);
	let submittingPasskey = $state(false);
	let submittingClient = $state(false);

	$effect(() => {
		if (backupCodes) {
			savedAck = false;
		}
	});

	let registering = $state(false);
	let newName = $state('');
	let regError = $state('');

	async function startRegistration() {
		regError = '';
		if (!data.available) {
			regError = 'ORIGIN must be configured to use passkeys.';
			return;
		}
		try {
			registering = true;
			const opts = await fetch('/api/webauthn/register/options', { method: 'POST' }).then((r) => r.json());
			const credential = await webauthnRegister({ optionsJSON: opts });
			const name = newName.trim() || 'Passkey';
			const res = await fetch('/api/webauthn/register/verify', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ response: credential, name })
			});
			if (!res.ok) {
				const body = await res.json().catch(() => ({}));
				regError = body.message || 'Registration failed';
			} else {
				registering = false;
				newName = '';
				window.location.reload();
			}
		} catch (e) {
			regError = e instanceof Error ? e.message : 'Registration failed';
		} finally {
			registering = false;
		}
	}

	let editingId = $state<number | null>(null);

	let clientName = $state('');
	let redirectUris = $state('');
	let isPublic = $state(false);
	let selectedScopes = $state<string[]>(['trips:read', 'profile:read']);
	let dismissed = $state(false);
	let mcpSetup = $state<null | 'choose' | 'claude' | 'open-webui' | 'other'>(null);
	const created = $derived(
		form && 'clientId' in form && !dismissed
			? { clientId: form.clientId as string, clientSecret: (form.clientSecret as string | null) ?? null }
			: null
	);
	const activeTokens = $derived(data.tokens.filter((t) => !t.revoked));
</script>

<header class="page-header">
	<div>
		<h1 class="page-title">{mcpPage ? 'MCP Clients' : 'Security'}</h1>
		<p class="page-subtitle">{mcpPage ? 'Connect and manage applications that access Roamarr through MCP.' : 'Manage your password, two-factor authentication, and passkeys.'}</p>
	</div>
</header>

{#if !mcpPage}<SecurityTabs />{/if}

{#if form?.error && !form.errors}<p class="notice notice-error mt-6">{form.error}</p>{/if}

{#if activeTab === 'password'}
	<section class="card mt-6 p-5 sm:p-6">
		<h2 class="section-title mb-4">Change password</h2>
		<form
			method="POST"
			action="?/updatePassword"
			use:enhance={() => {
				submittingProfile = true;
				return async ({ update }) => {
					await update();
					submittingProfile = false;
				};
			}}
			class="grid gap-4 sm:grid-cols-2"
			aria-busy={submittingProfile}
		>
			{#if passwordError}<p class="notice notice-error sm:col-span-2" role="alert">{passwordError}</p>{/if}
			<TextField
				name="oldPassword"
				label="Current password"
				type="password"
				required
				disabled={submittingProfile}
				autocomplete="current-password"
				class="sm:col-span-2 sm:max-w-[calc(50%-0.5rem)]"
				errors={passwordErrors}
			/>
			<div class="flex flex-col">
				<TextField
					name="newPassword"
					label="New password"
					type="password"
					required
					disabled={submittingProfile}
					autocomplete="new-password"
					value={newPassword}
					oninput={(e: Event) => (newPassword = (e.currentTarget as HTMLInputElement).value)}
					errors={passwordErrors}
				/>
				<PasswordStrength password={newPassword} />
			</div>
			<TextField
				name="confirmPassword"
				label="Confirm new password"
				type="password"
				required
				disabled={submittingProfile}
				autocomplete="new-password"
				errors={passwordErrors}
			/>
			<div class="flex justify-end sm:col-span-2">
				<button class="btn btn-primary" class:btn-loading={submittingProfile} disabled={submittingProfile}>
					Update password
				</button>
			</div>
		</form>
	</section>
{:else if activeTab === '2fa'}
	<section class="card mt-6 p-5 sm:p-6">
		<h2 class="section-title mb-4">Two-factor authentication</h2>

		{#if tfa.enabled}
			<div class="flex items-center gap-2 text-sm text-brand">
				<span class="inline-block h-2 w-2 rounded-full bg-brand"></span>
				Enabled{#if tfa.enabledAt}{' '}since {formatDate(tfa.enabledAt)}{/if}
			</div>
			<p class="meta mt-1">{tfa.backupCodesRemaining} backup code{tfa.backupCodesRemaining === 1 ? '' : 's'} remaining.</p>

			{#if backupCodes}
				<div class="notice notice-warning mt-4 p-4">
					<p class="text-sm font-medium">Save these backup codes</p>
					<p class="field-help mt-1">Each can be used once if you lose access to your authenticator. They won't be shown again.</p>
					<div class="mt-3 grid grid-cols-2 gap-2 font-mono text-sm">
						{#each backupCodes as code (code)}<span class="rounded bg-surface2 px-2 py-1 text-center text-ink">{code}</span>{/each}
					</div>
					<label class="mt-4 flex items-center gap-2 text-sm">
						<input type="checkbox" bind:checked={savedAck} class="checkbox" />
						I saved these backup codes
					</label>
					<button type="button" class="btn btn-primary mt-3" disabled={!savedAck} aria-disabled={!savedAck} onclick={() => goto('/profile/security?tab=2fa')}>Done</button>
				</div>
			{/if}

			<div class="mt-6 space-y-4">
				<details class="rounded-md border border-line">
					<summary class="cursor-pointer px-4 py-2 text-sm font-medium">Regenerate backup codes</summary>
					<form method="POST" action="?/regenerate" class="space-y-3 p-4">
						<p class="field-help">Requires your current 6-digit code. Old codes are invalidated.</p>
						<div class="field">
							<label class="label" for="regenToken">Current code</label>
							<input id="regenToken" name="token" bind:value={regenToken} class="input" inputmode="numeric" placeholder="123456" />
						</div>
						<ConfirmButton class="btn btn-secondary" message="Regenerate backup codes? Old codes will stop working.">Regenerate</ConfirmButton>
					</form>
				</details>

				<details class="rounded-md border border-line">
					<summary class="cursor-pointer px-4 py-2 text-sm font-medium text-ink">Disable 2FA</summary>
					<form method="POST" action="?/disable" class="space-y-3 p-4">
						<p class="field-help">Requires your account password and a valid TOTP code or backup code.</p>
						<div class="field">
							<label class="label" for="disablePass">Password</label>
							<input id="disablePass" name="password" type="password" bind:value={disablePassword} class="input" required />
						</div>
						<div class="field">
							<label class="label" for="disableTotp">TOTP code or backup code</label>
							<input id="disableTotp" name="totpCode" type="text" class="input" placeholder="123456 or abcd-ef12" autocomplete="one-time-code" required />
						</div>
						<ConfirmButton class="btn btn-danger" message="Disable two-factor authentication?">Disable 2FA</ConfirmButton>
					</form>
				</details>
			</div>
		{:else}
			{#if backupCodes}
				<div class="notice notice-warning p-4">
					<p class="text-sm font-medium">Save these backup codes</p>
					<p class="field-help mt-1">Each can be used once if you lose access to your authenticator. They won't be shown again.</p>
					<div class="mt-3 grid grid-cols-2 gap-2 font-mono text-sm">
						{#each backupCodes as code (code)}<span class="rounded bg-surface2 px-2 py-1 text-center text-ink">{code}</span>{/each}
					</div>
					<label class="mt-4 flex items-center gap-2 text-sm">
						<input type="checkbox" bind:checked={savedAck} class="checkbox" />
						I saved these backup codes
					</label>
					<button type="button" class="btn btn-primary mt-3" disabled={!savedAck} aria-disabled={!savedAck} onclick={() => goto('/profile/security?tab=2fa')}>Done</button>
				</div>
			{:else}
				<form
				method="POST"
				action="?/enable"
				class="space-y-4"
				use:enhance={() => {
					submitting2fa = true;
					return async ({ update }) => {
						await update();
						submitting2fa = false;
					};
				}}
				aria-busy={submitting2fa}
			>
					<p class="text-sm">
						Scan this QR code with your authenticator app (Google Authenticator, Authy, etc.), or enter the secret manually.
					</p>
					<img src={data.setup.qr} alt="QR code" class="mx-auto rounded-lg border border-line" />
					<div class="rounded-md bg-surface2 px-3 py-2 text-center font-mono text-sm text-ink">
						{data.setup.secret}
					</div>
					<input type="hidden" name="secret" value={data.setup.secret} />
					<div class="field">
						<label class="label" for="setupToken">Enter the 6-digit code</label>
						<input
							id="setupToken"
							name="token"
							class="input text-center text-lg tracking-widest"
							inputmode="numeric"
							placeholder="123456"
							autocomplete="one-time-code"
							required
						/>
					</div>
					<div class="flex justify-end">
						<button class="btn btn-primary">Enable 2FA</button>
					</div>
				</form>
			{/if}
		{/if}
	</section>
{:else if activeTab === 'passkeys'}
	<section class="card mt-6 p-5 sm:p-6">
		<h2 class="section-title mb-4">Register a new passkey</h2>
		{#if !data.available}
			<p class="notice notice-warning text-sm">Passkeys require the ORIGIN environment variable to be set.</p>
		{:else}
			<div class="space-y-4">
				<div class="field">
					<label class="label" for="passkeyName">Name (optional)</label>
					<input id="passkeyName" bind:value={newName} placeholder="e.g. iPhone, YubiKey" class="input" />
				</div>
				<div class="flex justify-end">
					<button class="btn btn-primary" onclick={startRegistration} disabled={registering}>
						{registering ? 'Waiting…' : 'Add passkey'}
					</button>
				</div>
			</div>
			{#if regError}
				<p class="notice notice-error mt-2 text-sm">{regError}</p>
			{/if}
		{/if}
	</section>

	{#if data.passkeys.length}
		<section class="card mt-6 p-5 sm:p-6">
			<h2 class="section-title mb-4">Your passkeys</h2>
			<ul class="list-stack">
				{#each data.passkeys as pk (pk.id)}
					<li class="list-item flex items-center gap-3">
						<div class="min-w-0 flex-1">
							{#if editingId === pk.id}
								<form method="POST" action="?/renamePasskey" class="flex items-center justify-end gap-2">
									<input type="hidden" name="id" value={pk.id} />
									<input name="name" value={pk.name ?? ''} class="input min-w-0 flex-1" placeholder="Name" />
									<button class="btn btn-primary btn-sm">Save</button>
								</form>
							{:else}
								<div class="list-title">{pk.name ?? 'Unnamed passkey'}</div>
								<div class="meta mt-0.5">
									{pk.deviceType ?? 'Unknown device'}
									{#if pk.lastUsedAt}· Last used {formatDate(pk.lastUsedAt)}{/if}
								</div>
							{/if}
						</div>
						{#if editingId !== pk.id}
							<div class="flex gap-1">
								<button type="button" class="btn btn-secondary btn-sm" onclick={() => { editingId = pk.id; }}>Rename</button>
								<form method="POST" action="?/deletePasskey">
									<input type="hidden" name="id" value={pk.id} />
									<ConfirmButton class="btn btn-danger btn-sm" message="Delete this passkey?">Delete</ConfirmButton>
								</form>
							</div>
						{/if}
					</li>
				{/each}
			</ul>
		</section>
	{/if}
{:else if activeTab === 'api-clients'}
	<section class="card mt-6 p-5 sm:p-6">
		<div class="flex flex-wrap items-start justify-between gap-4">
			<div>
				<h2 class="section-title">Connect an MCP client</h2>
				<p class="field-help mt-1">Connect Claude Desktop, Open WebUI, or another OAuth-capable MCP application to Roamarr.</p>
			</div>
			{#if mcpSetup === null}<button type="button" class="btn btn-primary" onclick={() => (mcpSetup = 'choose')}>Setup MCP Client</button>{:else}<button type="button" class="btn btn-ghost" onclick={() => (mcpSetup = null)}>Close setup</button>{/if}
		</div>

		{#if mcpSetup === 'choose'}
			<div class="mt-5 grid gap-3 sm:grid-cols-3">
				<button type="button" class="choice-card text-left" onclick={() => (mcpSetup = 'claude')}>
					<span class="section-title block">Claude Desktop</span>
					<span class="field-help mt-1 block">Automatic OAuth setup using Connectors.</span>
				</button>
				<button type="button" class="choice-card text-left" onclick={() => (mcpSetup = 'open-webui')}>
					<span class="section-title block">Open WebUI</span>
					<span class="field-help mt-1 block">Automatic OAuth 2.1 registration.</span>
				</button>
				<button type="button" class="choice-card text-left" onclick={() => (mcpSetup = 'other')}>
					<span class="section-title block">Other</span>
					<span class="field-help mt-1 block">Create credentials for another MCP client.</span>
				</button>
			</div>
		{/if}

		{#if mcpSetup === 'claude' || mcpSetup === 'open-webui'}
			<div class="mt-5 border-t pt-5" style="border-color: var(--theme-line)">
				<div class="flex items-center justify-between gap-3">
					<h3 class="subsection-title">{mcpSetup === 'claude' ? 'Connect Claude Desktop' : 'Connect Open WebUI'}</h3>
					<button type="button" class="btn btn-ghost btn-sm" onclick={() => (mcpSetup = 'choose')}>Back</button>
				</div>
				<div class="mt-4 flex items-center gap-2 rounded-lg border border-line bg-surface2 p-3">
					<code class="min-w-0 flex-1 break-all text-sm">{data.mcpUrl}</code>
					<CopyButton text={data.mcpUrl} class="btn btn-ghost btn-sm shrink-0" />
				</div>
				{#if mcpSetup === 'claude'}
					<ol class="mt-4 list-decimal space-y-2 pl-5 text-sm text-muted">
						<li>In Claude Desktop, open <strong>Settings → Connectors</strong>.</li>
						<li>Choose <strong>Add custom connector</strong>.</li>
						<li>Enter a name such as <strong>Roamarr</strong> and paste the MCP URL above.</li>
						<li>Add the connector, select <strong>Connect</strong>, then approve access in Roamarr.</li>
					</ol>
					<p class="notice notice-info mt-4">Remote connectors require a Claude Pro, Max, Team, or Enterprise plan. Do not add this remote server through <code>claude_desktop_config.json</code>.</p>
				{:else}
					<ol class="mt-4 list-decimal space-y-2 pl-5 text-sm text-muted">
						<li>In Open WebUI, open <strong>Admin Settings → External Tools</strong>.</li>
						<li>Add a server and select <strong>MCP (Streamable HTTP)</strong>.</li>
						<li>Paste the MCP URL above and select <strong>OAuth 2.1</strong>.</li>
						<li>Register and save the client. Enable it from a chat, then approve access in Roamarr.</li>
					</ol>
					<p class="notice notice-info mt-4">Keep Open WebUI's <code>WEBUI_SECRET_KEY</code> stable so it can decrypt stored OAuth credentials after restarts.</p>
				{/if}
			</div>
		{/if}
	</section>

	{#if created}
		<section class="notice notice-warning mt-6 p-5">
			<h2 class="section-title mb-2">Save your credentials</h2>
			<p class="field-help">Copy these now — the client secret won't be shown again.</p>
			<dl class="mt-3 space-y-2">
				<div>
					<dt class="label">Client ID</dt>
					<dd class="mt-0.5 flex items-center gap-2 rounded-md border border-line bg-surface2 px-3 py-1.5">
					<code class="min-w-0 flex-1 break-all font-mono text-sm text-ink">{created.clientId}</code>
					<CopyButton text={created.clientId} class="btn btn-ghost btn-sm shrink-0" />
				</dd>
				</div>
				<div>
					<dt class="label">Client Secret</dt>
					{#if created.clientSecret}
						<dd class="mt-0.5 flex items-center gap-2 rounded-md border border-line bg-surface2 px-3 py-1.5">
						<code class="min-w-0 flex-1 break-all font-mono text-sm text-ink">{created.clientSecret}</code>
						<CopyButton text={created.clientSecret} class="btn btn-ghost btn-sm shrink-0" />
					</dd>
					{:else}
						<dd class="mt-0.5 text-sm text-muted">Public client — authenticates with PKCE, no secret.</dd>
					{/if}
				</div>
			</dl>
			<button type="button" class="btn btn-primary mt-3" onclick={() => (dismissed = true)}>I saved them</button>
		</section>
	{:else if mcpSetup === 'other'}
		<section class="card mt-6 p-5 sm:p-6">
			<div class="mb-4 flex items-center justify-between gap-3"><h2 class="section-title">Create another MCP client</h2><button type="button" class="btn btn-ghost btn-sm" onclick={() => (mcpSetup = 'choose')}>Back</button></div>
			<form
			method="POST"
			action="?/createClient"
			class="space-y-4"
			use:enhance={() => {
				submittingClient = true;
				return async ({ update }) => {
					await update();
					submittingClient = false;
				};
			}}
			aria-busy={submittingClient}
		>
				<div class="field">
					<label class="label" for="clientName">Client name</label>
					<input id="clientName" name="clientName" bind:value={clientName} placeholder="e.g. Claude Desktop" class="input" />
				</div>
				<div class="field">
					<label class="label" for="redirectUris">Redirect URIs (one per line)</label>
					<p class="field-help mt-1">
						Enter the callback URL provided by your MCP client. Roamarr sends your browser there after you approve or deny access. This is NOT the URL to Roamarr.
					</p>
					<p class="field-help mt-1">
						The value must match the client's callback exactly, including <code>http</code> or <code>https</code>, hostname, port, path, and trailing slash.
					</p>
					<ul class="mt-1 list-disc space-y-1 pl-5 text-sm text-muted">
						<li>Local application: <code>http://localhost:3000/callback</code></li>
						<li>Hosted application: <code>https://app.example.com/oauth/callback</code></li>
						<li>LM Studio: <code>http://127.0.0.1:33389/mcp-oauth-callback</code></li>
					</ul>
					<textarea id="redirectUris" name="redirectUris" bind:value={redirectUris} rows="3" placeholder="http://localhost:3000/callback" class="textarea"></textarea>
				</div>
				<div class="field">
					<span class="label">Scopes</span>
					<div class="mt-2 grid gap-2 sm:grid-cols-2">
						{#each data.allScopes as scope (scope)}
							<label class="checkbox-label text-sm">
								<input
									type="checkbox"
									name="scopes"
									value={scope}
									class="checkbox"
									checked={selectedScopes.includes(scope)}
									onchange={(e) => {
										if (e.currentTarget.checked) selectedScopes = [...selectedScopes, scope];
										else selectedScopes = selectedScopes.filter((s) => s !== scope);
									}}
								/>
								<span class="font-medium">{scope}</span>
								<span class="text-muted"> — {data.scopeDescriptions[scope]}</span>
							</label>
						{/each}
					</div>
				</div>
				<label class="checkbox-label text-sm">
					<input type="checkbox" name="isPublic" class="checkbox" bind:checked={isPublic} />
					<span class="font-medium">Public client</span>
					<span class="text-muted"> — uses PKCE only, no secret (for apps that can't store one)</span>
				</label>
				<div class="flex justify-end">
					<button class="btn btn-primary" class:btn-loading={submittingClient} disabled={submittingClient}>Create client</button>
				</div>
			</form>
		</section>
	{/if}

	<section class="card mt-6 p-5 sm:p-6">
		<h2 class="section-title mb-4">Connected clients</h2>
		{#if data.clients.length}
			<ul class="list-stack">
				{#each data.clients as c (c.clientId)}
					<li class="list-item flex items-start gap-3">
						<div class="min-w-0 flex-1">
							<div class="list-title">{c.clientName}</div>
							<div class="meta mt-0.5 font-mono text-xs">{c.clientId}</div>
							<div class="meta mt-0.5">
								Scopes: {c.scopes.join(', ') || 'none'}
							</div>
							{#if c.requiresReauth}
								<p class="notice notice-warning mt-2 flex items-start gap-2 text-sm">
									<Icon name="warning" class="mt-0.5 h-4 w-4 shrink-0" />
									<span>Needs re-authorization: Roamarr's OAuth scopes changed. Have the client re-run the consent flow to refresh its granted scopes, then tokens will work again.</span>
								</p>
							{/if}
						</div>
						<form method="POST" action="?/deleteClient">
							<input type="hidden" name="clientId" value={c.clientId} />
							<ConfirmButton class="btn btn-danger btn-sm" message="Delete this client and revoke all its tokens?">Delete</ConfirmButton>
						</form>
					</li>
				{/each}
			</ul>
		{:else}<p class="empty-text">No MCP clients connected yet.</p>{/if}
	</section>

	{#if activeTokens.length}
		<section class="card mt-6 p-5 sm:p-6">
			<h2 class="section-title mb-4">Active tokens</h2>
			<ul class="list-stack">
				{#each activeTokens as t (t.id)}
					<li class="list-item flex items-start gap-3">
						<div class="min-w-0 flex-1">
							<div class="list-title font-mono text-sm">{t.clientId}</div>
							<div class="meta mt-0.5">Scopes: {t.scopes.join(', ')}</div>
							<div class="meta mt-0.5">
								Created {formatDate(t.createdAt)}
								{#if t.lastUsedAt}· Last used {formatDate(t.lastUsedAt)}{/if}
							</div>
						</div>
						<form method="POST" action="?/revokeToken">
							<input type="hidden" name="tokenId" value={t.id} />
							<ConfirmButton class="btn btn-danger btn-sm" message="Revoke this token?">Revoke</ConfirmButton>
						</form>
					</li>
				{/each}
			</ul>
		</section>
	{/if}

{/if}
