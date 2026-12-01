<script lang="ts">
	import { enhance } from '$app/forms';
	import PasswordStrength from '$lib/components/PasswordStrength.svelte';

	let { form, data } = $props();
	let submitting = $state(false);
	let password = $state('');
</script>

<div class="card w-full max-w-md p-7 sm:p-8">
	<h1 class="auth-title">Set new password</h1>
	<p class="page-subtitle">Choose a new password for your account.</p>

	{#if form?.error}<p class="notice notice-error mt-4" role="alert">{form.error}</p>{/if}

	<form method="POST" class="mt-6 grid gap-4" use:enhance={() => { submitting = true; return async ({ update }) => { await update(); submitting = false; }; }} aria-busy={submitting}>
		<input type="hidden" name="token" value={data.token} />
		<div class="field">
			<label class="label" for="password">New password</label>
			<input id="password" name="password" type="password" autocomplete="new-password" placeholder="At least 8 characters" class="input" required bind:value={password} disabled={submitting} />
			<PasswordStrength {password} />
		</div>
		<div class="field">
			<label class="label" for="confirmPassword">Confirm password</label>
			<input id="confirmPassword" name="confirmPassword" type="password" autocomplete="new-password" placeholder="Repeat password" class="input" required disabled={submitting} />
		</div>
		<button class="btn btn-primary mt-1 w-full" disabled={submitting} class:btn-loading={submitting}>Update password</button>
	</form>

	<p class="mt-5 text-center text-sm text-muted"><a href="/login" class="link">Back to sign in</a></p>
</div>
