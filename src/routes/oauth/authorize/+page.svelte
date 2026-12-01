<script lang="ts">
	import { enhance } from '$app/forms';
	import { SCOPE_DESCRIPTIONS } from '$lib/oauthScopes';
	import Icon from '$lib/components/Icon.svelte';
	let { data, form } = $props();
	let denySubmitting = $state(false);
	let approveSubmitting = $state(false);
</script>

<div class="card w-full max-w-md p-7 sm:p-8">
	<h1 class="auth-title">Authorize {data.client.clientName}</h1>
	<p class="page-subtitle mt-1">
		<strong>{data.client.clientName}</strong> is requesting access to your Roamarr account
		(<code class="md-code-inline">{data.userEmail}</code>).
	</p>

	{#if form?.error}<p class="notice notice-error mt-4" role="alert">{form.error}</p>{/if}

	<div class="mt-5 space-y-2">
		<p class="text-sm font-medium text-[var(--theme-ink)]">This will allow the application to:</p>
		<ul class="space-y-1.5">
			{#each data.scopes as scope (scope)}
				<li class="flex items-start gap-2 text-sm text-[var(--theme-readable-muted)]">
					<Icon name="arrow-right" class="mt-0.5 h-4 w-4 shrink-0 text-[var(--theme-readable-muted)]" />
					<span>{SCOPE_DESCRIPTIONS[scope] ?? scope}</span>
				</li>
			{/each}
		</ul>
	</div>

	{#if data.privateDetailsRequested}
		<label class="checkbox-label subpanel mt-5 items-start">
			<input type="checkbox" name="scopes" value="private-details:read" form="approve-connection" class="checkbox mt-0.5" />
			<span>
				<span class="block font-medium">Share private travel details</span>
				<span class="field-help block">This client can view trip notes, confirmation numbers, and itinerary details. Payment card numbers and travel document numbers stay protected.</span>
			</span>
		</label>
	{/if}

	<div class="mt-6 flex gap-3">
		<form method="POST" action="?/deny" class="flex-1" use:enhance={() => { denySubmitting = true; return async ({ update }) => { await update(); denySubmitting = false; }; }} aria-busy={denySubmitting}>
			<input type="hidden" name="client_id" value={data.client.clientId} />
			<input type="hidden" name="redirect_uri" value={data.redirectUri} />
			<input type="hidden" name="state" value={data.state ?? ''} />
			<button class="btn btn-secondary w-full" disabled={denySubmitting} class:btn-loading={denySubmitting}>Deny</button>
		</form>
		<form id="approve-connection" method="POST" action="?/approve" class="flex-1" use:enhance={() => { approveSubmitting = true; return async ({ update }) => { await update(); approveSubmitting = false; }; }} aria-busy={approveSubmitting}>
			<input type="hidden" name="client_id" value={data.client.clientId} />
			<input type="hidden" name="redirect_uri" value={data.redirectUri} />
			<input type="hidden" name="code_challenge" value={data.codeChallenge} />
			<input type="hidden" name="state" value={data.state ?? ''} />
			<input type="hidden" name="scopes" value={data.scopes.join(' ')} />
			<button class="btn btn-primary w-full" disabled={approveSubmitting} class:btn-loading={approveSubmitting}>Authorize</button>
		</form>
	</div>
</div>
