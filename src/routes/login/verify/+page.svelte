<script lang="ts">
	import { enhance } from '$app/forms';
	import { page } from '$app/state';

	let code = $state('');
	let submitting = $state(false);
	const showError = $derived(page.status === 400 || page.status === 401 || page.status === 429);
</script>

<div class="card w-full max-w-md p-7 sm:p-8">
	<h1 class="auth-title">Verification required</h1>
	<p class="page-subtitle">
		Enter the 6-digit code from your authenticator app, or a backup code.
	</p>

	{#if showError}
		<p id="verify-error" class="notice notice-error mt-4" role="alert">{page.form?.error ?? 'Invalid code.'}</p>
	{/if}

	<form method="POST" class="mt-6 grid gap-4" use:enhance={() => { submitting = true; return async ({ update }) => { await update(); submitting = false; }; }} aria-busy={submitting}>
		<div class="field">
			<label class="label" for="code">Authentication code</label>
			<input
				id="code"
				name="code"
				bind:value={code}
				placeholder="123456"
				class="input text-center text-lg tracking-widest {showError ? 'input-error' : ''}"
				autocomplete="one-time-code"
				required
				disabled={submitting}
				aria-invalid={showError ? 'true' : undefined}
				aria-describedby={showError ? 'verify-error' : undefined}
			/>
		</div>
		<button class="btn btn-primary w-full" disabled={submitting} class:btn-loading={submitting}>Verify</button>
	</form>

	<p class="mt-5 text-center text-sm text-muted">
		<a href="/login" class="link">Back to login</a>
	</p>
</div>
