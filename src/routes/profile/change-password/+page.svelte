<script lang="ts">
	import { enhance } from '$app/forms';
	import PasswordStrength from '$lib/components/PasswordStrength.svelte';
	import TextField from '$lib/components/TextField.svelte';

	let { data, form } = $props();
	let newPassword = $state('');
	let submitting = $state(false);
</script>

<header class="page-header">
	<div>
		<h1 class="page-title">Choose a new password</h1>
		<p class="page-subtitle">
			Your account must set a new password before you can continue. Signed in as {data.email}.
		</p>
	</div>
</header>

{#if form?.error}
	<p class="notice notice-error mt-6" role="alert">{form.error}</p>
{/if}

<section class="card mt-6 p-5 sm:p-6 sm:max-w-lg">
	<form method="POST" class="grid gap-4" use:enhance={() => { submitting = true; return async ({ update }) => { await update(); submitting = false; }; }} aria-busy={submitting}>
		<div class="flex flex-col">
			<TextField
				name="newPassword"
				label="New password"
				type="password"
				autocomplete="new-password"
				required
				value={newPassword}
				oninput={(e: Event) => (newPassword = (e.currentTarget as HTMLInputElement).value)}
				disabled={submitting}
			/>
			<PasswordStrength password={newPassword} />
		</div>
		<TextField
			name="confirmPassword"
			label="Confirm new password"
			type="password"
			autocomplete="new-password"
			required
			disabled={submitting}
		/>
		<button class="btn btn-primary justify-self-end" disabled={submitting} class:btn-loading={submitting}>Save password</button>
	</form>
</section>
