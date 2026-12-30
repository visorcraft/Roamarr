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
	import { ParaglideMessage } from '@inlang/paraglide-js-svelte';
	import type { Snippet } from 'svelte';
	import { m } from '$lib/paraglide/messages';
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
			regError = m.security_passkey_error_origin();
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
				regError = body.message || m.security_passkey_error_registration();
			} else {
				registering = false;
				newName = '';
				window.location.reload();
			}
		} catch (e) {
			regError = e instanceof Error ? e.message : m.security_passkey_error_registration();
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

{#snippet code({ children }: { children?: Snippet })}<code>{@render children?.()}</code>{/snippet}
{#snippet strong({ children }: { children?: Snippet })}<strong>{@render children?.()}</strong>{/snippet}

<header class="page-header">
	<div>
		<h1 class="page-title">{mcpPage ? m.page_title_mcp_clients() : m.page_title_security()}</h1>
		<p class="page-subtitle">{mcpPage ? m.security_mcp_subtitle() : m.security_subtitle()}</p>
	</div>
</header>

{#if !mcpPage}<SecurityTabs />{/if}

{#if form?.error && !form.errors}<p class="notice notice-error mt-6">{form.error}</p>{/if}

{#if activeTab === 'password'}
	<section class="card mt-6 p-5 sm:p-6">
		<h2 class="section-title mb-4">{m.security_password_title()}</h2>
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
				label={m.security_password_current()}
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
					label={m.security_password_new()}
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
				label={m.security_password_confirm()}
				type="password"
				required
				disabled={submittingProfile}
				autocomplete="new-password"
				errors={passwordErrors}
			/>
			<div class="flex justify-end sm:col-span-2">
				<button class="btn btn-primary" class:btn-loading={submittingProfile} disabled={submittingProfile}>
					{m.security_password_submit()}
				</button>
			</div>
		</form>
	</section>
{:else if activeTab === '2fa'}
	<section class="card mt-6 p-5 sm:p-6">
		<h2 class="section-title mb-4">{m.security_2fa_title()}</h2>

		{#if tfa.enabled}
			<div class="flex items-center gap-2 text-sm text-brand">
				<span class="inline-block h-2 w-2 rounded-full bg-brand"></span>
				{tfa.enabledAt ? m.security_2fa_enabled_since({ date: formatDate(tfa.enabledAt) }) : m.security_2fa_enabled()}
			</div>
			<p class="meta mt-1">{m.security_2fa_backup_remaining({ count: tfa.backupCodesRemaining })}</p>

			{#if backupCodes}
				<div class="notice notice-warning mt-4 p-4">
					<p class="text-sm font-medium">{m.security_2fa_codes_title()}</p>
					<p class="field-help mt-1">{m.security_2fa_codes_help()}</p>
					<div class="mt-3 grid grid-cols-2 gap-2 font-mono text-sm">
						{#each backupCodes as code (code)}<span class="rounded bg-surface2 px-2 py-1 text-center text-ink">{code}</span>{/each}
					</div>
					<label class="mt-4 flex items-center gap-2 text-sm">
						<input type="checkbox" bind:checked={savedAck} class="checkbox" />
						{m.security_2fa_codes_saved()}
					</label>
					<button type="button" class="btn btn-primary mt-3" disabled={!savedAck} aria-disabled={!savedAck} onclick={() => goto('/profile/security?tab=2fa')}>{m.security_2fa_codes_done()}</button>
				</div>
			{/if}

			<div class="mt-6 space-y-4">
				<details class="rounded-md border border-line">
					<summary class="cursor-pointer px-4 py-2 text-sm font-medium">{m.security_2fa_regenerate_title()}</summary>
					<form method="POST" action="?/regenerate" class="space-y-3 p-4">
						<p class="field-help">{m.security_2fa_regenerate_help()}</p>
						<div class="field">
							<label class="label" for="regenToken">{m.security_2fa_current_code()}</label>
							<input id="regenToken" name="token" bind:value={regenToken} class="input" inputmode="numeric" placeholder="123456" />
						</div>
						<ConfirmButton class="btn btn-secondary" message={m.security_2fa_regenerate_confirm()}>{m.security_2fa_regenerate_button()}</ConfirmButton>
					</form>
				</details>

				<details class="rounded-md border border-line">
					<summary class="cursor-pointer px-4 py-2 text-sm font-medium text-ink">{m.security_2fa_disable()}</summary>
					<form method="POST" action="?/disable" class="space-y-3 p-4">
						<p class="field-help">{m.security_2fa_disable_help()}</p>
						<div class="field">
							<label class="label" for="disablePass">{m.security_2fa_disable_password()}</label>
							<input id="disablePass" name="password" type="password" bind:value={disablePassword} class="input" required />
						</div>
						<div class="field">
							<label class="label" for="disableTotp">{m.security_2fa_disable_code()}</label>
							<input id="disableTotp" name="totpCode" type="text" class="input" placeholder={m.security_2fa_disable_code_placeholder()} autocomplete="one-time-code" required />
						</div>
						<ConfirmButton class="btn btn-danger" message={m.security_2fa_disable_confirm()}>{m.security_2fa_disable()}</ConfirmButton>
					</form>
				</details>
			</div>
		{:else}
			{#if backupCodes}
				<div class="notice notice-warning p-4">
					<p class="text-sm font-medium">{m.security_2fa_codes_title()}</p>
					<p class="field-help mt-1">{m.security_2fa_codes_help()}</p>
					<div class="mt-3 grid grid-cols-2 gap-2 font-mono text-sm">
						{#each backupCodes as code (code)}<span class="rounded bg-surface2 px-2 py-1 text-center text-ink">{code}</span>{/each}
					</div>
					<label class="mt-4 flex items-center gap-2 text-sm">
						<input type="checkbox" bind:checked={savedAck} class="checkbox" />
						{m.security_2fa_codes_saved()}
					</label>
					<button type="button" class="btn btn-primary mt-3" disabled={!savedAck} aria-disabled={!savedAck} onclick={() => goto('/profile/security?tab=2fa')}>{m.security_2fa_codes_done()}</button>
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
						{m.security_2fa_setup_help()}
					</p>
					<img src={data.setup.qr} alt={m.security_2fa_qr_alt()} class="mx-auto rounded-lg border border-line" />
					<div class="rounded-md bg-surface2 px-3 py-2 text-center font-mono text-sm text-ink">
						{data.setup.secret}
					</div>
					<input type="hidden" name="secret" value={data.setup.secret} />
					<div class="field">
						<label class="label" for="setupToken">{m.security_2fa_setup_code()}</label>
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
						<button class="btn btn-primary">{m.security_2fa_enable()}</button>
					</div>
				</form>
			{/if}
		{/if}
	</section>
{:else if activeTab === 'passkeys'}
	<section class="card mt-6 p-5 sm:p-6">
		<h2 class="section-title mb-4">{m.security_passkey_register_title()}</h2>
		{#if !data.available}
			<p class="notice notice-warning text-sm">{m.security_passkey_origin_required()}</p>
		{:else}
			<div class="space-y-4">
				<div class="field">
					<label class="label" for="passkeyName">{m.security_passkey_name_label()}</label>
					<input id="passkeyName" bind:value={newName} placeholder={m.security_passkey_name_placeholder()} class="input" />
				</div>
				<div class="flex justify-end">
					<button class="btn btn-primary" onclick={startRegistration} disabled={registering}>
						{registering ? m.security_passkey_waiting() : m.security_passkey_add()}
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
			<h2 class="section-title mb-4">{m.security_passkey_list_title()}</h2>
			<ul class="list-stack">
				{#each data.passkeys as pk (pk.id)}
					<li class="list-item flex items-center gap-3">
						<div class="min-w-0 flex-1">
							{#if editingId === pk.id}
								<form method="POST" action="?/renamePasskey" class="flex items-center justify-end gap-2">
									<input type="hidden" name="id" value={pk.id} />
									<input name="name" value={pk.name ?? ''} class="input min-w-0 flex-1" placeholder={m.security_passkey_rename_placeholder()} />
									<button class="btn btn-primary btn-sm">{m.security_passkey_save()}</button>
								</form>
							{:else}
								<div class="list-title">{pk.name ?? m.security_passkey_unnamed()}</div>
								<div class="meta mt-0.5">
									{pk.deviceType ?? m.security_passkey_unknown_device()}
									{#if pk.lastUsedAt}· {m.security_last_used({ date: formatDate(pk.lastUsedAt) })}{/if}
								</div>
							{/if}
						</div>
						{#if editingId !== pk.id}
							<div class="flex gap-1">
								<button type="button" class="btn btn-secondary btn-sm" onclick={() => { editingId = pk.id; }}>{m.security_passkey_rename()}</button>
								<form method="POST" action="?/deletePasskey">
									<input type="hidden" name="id" value={pk.id} />
									<ConfirmButton class="btn btn-danger btn-sm" message={m.security_passkey_delete_confirm()}>{m.security_delete()}</ConfirmButton>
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
				<h2 class="section-title">{m.security_mcp_connect_title()}</h2>
				<p class="field-help mt-1">{m.security_mcp_connect_help()}</p>
			</div>
			{#if mcpSetup === null}<button type="button" class="btn btn-primary" onclick={() => (mcpSetup = 'choose')}>{m.security_mcp_setup()}</button>{:else}<button type="button" class="btn btn-ghost" onclick={() => (mcpSetup = null)}>{m.security_mcp_close_setup()}</button>{/if}
		</div>

		{#if mcpSetup === 'choose'}
			<div class="mt-5 grid gap-3 sm:grid-cols-3">
				<button type="button" class="choice-card text-left" onclick={() => (mcpSetup = 'claude')}>
					<span class="section-title block">Claude Desktop</span>
					<span class="field-help mt-1 block">{m.security_mcp_choice_claude_help()}</span>
				</button>
				<button type="button" class="choice-card text-left" onclick={() => (mcpSetup = 'open-webui')}>
					<span class="section-title block">Open WebUI</span>
					<span class="field-help mt-1 block">{m.security_mcp_choice_openwebui_help()}</span>
				</button>
				<button type="button" class="choice-card text-left" onclick={() => (mcpSetup = 'other')}>
					<span class="section-title block">{m.common_other()}</span>
					<span class="field-help mt-1 block">{m.security_mcp_choice_other_help()}</span>
				</button>
			</div>
		{/if}

		{#if mcpSetup === 'claude' || mcpSetup === 'open-webui'}
			<div class="mt-5 border-t pt-5" style="border-color: var(--theme-line)">
				<div class="flex items-center justify-between gap-3">
					<h3 class="subsection-title">{m.security_mcp_connect_client({ client: mcpSetup === 'claude' ? 'Claude Desktop' : 'Open WebUI' })}</h3>
					<button type="button" class="btn btn-ghost btn-sm" onclick={() => (mcpSetup = 'choose')}>{m.security_mcp_back()}</button>
				</div>
				<div class="mt-4 flex items-center gap-2 rounded-lg border border-line bg-surface2 p-3">
					<code class="min-w-0 flex-1 break-all text-sm">{data.mcpUrl}</code>
					<CopyButton text={data.mcpUrl} class="btn btn-ghost btn-sm shrink-0" />
				</div>
				{#if mcpSetup === 'claude'}
					<ol class="mt-4 list-decimal space-y-2 pl-5 text-sm text-muted">
						<li><ParaglideMessage message={m.security_mcp_claude_step1} {strong} /></li>
						<li><ParaglideMessage message={m.security_mcp_claude_step2} {strong} /></li>
						<li><ParaglideMessage message={m.security_mcp_claude_step3} {strong} /></li>
						<li><ParaglideMessage message={m.security_mcp_claude_step4} {strong} /></li>
					</ol>
					<p class="notice notice-info mt-4"><ParaglideMessage message={m.security_mcp_claude_note} {code} /></p>
				{:else}
					<ol class="mt-4 list-decimal space-y-2 pl-5 text-sm text-muted">
						<li><ParaglideMessage message={m.security_mcp_openwebui_step1} {strong} /></li>
						<li><ParaglideMessage message={m.security_mcp_openwebui_step2} {strong} /></li>
						<li><ParaglideMessage message={m.security_mcp_openwebui_step3} {strong} /></li>
						<li>{m.security_mcp_openwebui_step4()}</li>
					</ol>
					<p class="notice notice-info mt-4"><ParaglideMessage message={m.security_mcp_openwebui_note} {code} /></p>
				{/if}
			</div>
		{/if}
	</section>

	{#if created}
		<section class="notice notice-warning mt-6 p-5">
			<h2 class="section-title mb-2">{m.security_mcp_credentials_title()}</h2>
			<p class="field-help">{m.security_mcp_credentials_help()}</p>
			<dl class="mt-3 space-y-2">
				<div>
					<dt class="label">{m.security_mcp_client_id()}</dt>
					<dd class="mt-0.5 flex items-center gap-2 rounded-md border border-line bg-surface2 px-3 py-1.5">
					<code class="min-w-0 flex-1 break-all font-mono text-sm text-ink">{created.clientId}</code>
					<CopyButton text={created.clientId} class="btn btn-ghost btn-sm shrink-0" />
				</dd>
				</div>
				<div>
					<dt class="label">{m.security_mcp_client_secret()}</dt>
					{#if created.clientSecret}
						<dd class="mt-0.5 flex items-center gap-2 rounded-md border border-line bg-surface2 px-3 py-1.5">
						<code class="min-w-0 flex-1 break-all font-mono text-sm text-ink">{created.clientSecret}</code>
						<CopyButton text={created.clientSecret} class="btn btn-ghost btn-sm shrink-0" />
					</dd>
					{:else}
						<dd class="mt-0.5 text-sm text-muted">{m.security_mcp_public_no_secret()}</dd>
					{/if}
				</div>
			</dl>
			<button type="button" class="btn btn-primary mt-3" onclick={() => (dismissed = true)}>{m.security_mcp_credentials_saved()}</button>
		</section>
	{:else if mcpSetup === 'other'}
		<section class="card mt-6 p-5 sm:p-6">
			<div class="mb-4 flex items-center justify-between gap-3"><h2 class="section-title">{m.security_mcp_create_title()}</h2><button type="button" class="btn btn-ghost btn-sm" onclick={() => (mcpSetup = 'choose')}>{m.security_mcp_back()}</button></div>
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
					<label class="label" for="clientName">{m.security_mcp_client_name()}</label>
					<input id="clientName" name="clientName" bind:value={clientName} placeholder={m.security_mcp_client_name_placeholder()} class="input" />
				</div>
				<div class="field">
					<label class="label" for="redirectUris">{m.security_mcp_redirect_label()}</label>
					<p class="field-help mt-1">
						{m.security_mcp_redirect_help()}
					</p>
					<p class="field-help mt-1">
						<ParaglideMessage message={m.security_mcp_redirect_match} {code} />
					</p>
					<ul class="mt-1 list-disc space-y-1 pl-5 text-sm text-muted">
						<li><ParaglideMessage message={m.security_mcp_redirect_example_local} {code} /></li>
						<li><ParaglideMessage message={m.security_mcp_redirect_example_hosted} {code} /></li>
						<li><ParaglideMessage message={m.security_mcp_redirect_example_lmstudio} {code} /></li>
					</ul>
					<textarea id="redirectUris" name="redirectUris" bind:value={redirectUris} rows="3" placeholder="http://localhost:3000/callback" class="textarea"></textarea>
				</div>
				<div class="field">
					<span class="label">{m.security_mcp_scopes_label()}</span>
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
					<span class="font-medium">{m.security_mcp_public_label()}</span>
					<span class="text-muted"> — {m.security_mcp_public_help()}</span>
				</label>
				<div class="flex justify-end">
					<button class="btn btn-primary" class:btn-loading={submittingClient} disabled={submittingClient}>{m.security_mcp_create_submit()}</button>
				</div>
			</form>
		</section>
	{/if}

	<section class="card mt-6 p-5 sm:p-6">
		<h2 class="section-title mb-4">{m.security_mcp_clients_title()}</h2>
		{#if data.clients.length}
			<ul class="list-stack">
				{#each data.clients as c (c.clientId)}
					<li class="list-item flex items-start gap-3">
						<div class="min-w-0 flex-1">
							<div class="list-title">{c.clientName}</div>
							<div class="meta mt-0.5 font-mono text-xs">{c.clientId}</div>
							<div class="meta mt-0.5">
								{m.security_mcp_scopes({ scopes: c.scopes.join(', ') || m.security_mcp_scopes_none() })}
							</div>
							{#if c.requiresReauth}
								<p class="notice notice-warning mt-2 flex items-start gap-2 text-sm">
									<Icon name="warning" class="mt-0.5 h-4 w-4 shrink-0" />
									<span>{m.security_mcp_reauth()}</span>
								</p>
							{/if}
						</div>
						<form method="POST" action="?/deleteClient">
							<input type="hidden" name="clientId" value={c.clientId} />
							<ConfirmButton class="btn btn-danger btn-sm" message={m.security_mcp_delete_client_confirm()}>{m.security_delete()}</ConfirmButton>
						</form>
					</li>
				{/each}
			</ul>
		{:else}<p class="empty-text">{m.security_mcp_no_clients()}</p>{/if}
	</section>

	{#if activeTokens.length}
		<section class="card mt-6 p-5 sm:p-6">
			<h2 class="section-title mb-4">{m.security_mcp_tokens_title()}</h2>
			<ul class="list-stack">
				{#each activeTokens as t (t.id)}
					<li class="list-item flex items-start gap-3">
						<div class="min-w-0 flex-1">
							<div class="list-title font-mono text-sm">{t.clientId}</div>
							<div class="meta mt-0.5">{m.security_mcp_scopes({ scopes: t.scopes.join(', ') })}</div>
							<div class="meta mt-0.5">
								{m.security_mcp_token_created({ date: formatDate(t.createdAt) })}
								{#if t.lastUsedAt}· {m.security_last_used({ date: formatDate(t.lastUsedAt) })}{/if}
							</div>
						</div>
						<form method="POST" action="?/revokeToken">
							<input type="hidden" name="tokenId" value={t.id} />
							<ConfirmButton class="btn btn-danger btn-sm" message={m.security_mcp_revoke_confirm()}>{m.security_mcp_revoke()}</ConfirmButton>
						</form>
					</li>
				{/each}
			</ul>
		</section>
	{/if}

{/if}
