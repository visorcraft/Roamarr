<script lang="ts">
	import { goto } from '$app/navigation';
	import { enhance, type SubmitFunction } from '$app/forms';
	import Icon from '$lib/components/Icon.svelte';
	import TextField from '$lib/components/TextField.svelte';
	import SelectField from '$lib/components/SelectField.svelte';
	import CancelButton from '$lib/components/CancelButton.svelte';
	import { m } from '$lib/paraglide/messages';
	import ConfirmButton from '$lib/components/ConfirmButton.svelte';
	import type { PageData } from './$types';

	let { data, form }: { data: PageData; form: Record<string, unknown> | null } = $props();
	type ActiveAction = 'update' | 'sendReset' | 'disableTwoFactor';
	let activeAction = $state<ActiveAction | null>(null);
	let isDirty = $state(false);

	let user = $derived(data.user);

	function enhanceAction(action: ActiveAction): SubmitFunction {
		return () => {
			activeAction = action;
			return async ({ update }) => {
				try {
					await update();
				} finally {
					activeAction = null;
				}
			};
		};
	}
</script>

<header class="page-header">
	<div>
		<a href="/users" class="back-link"><Icon name="back" class="h-4 w-4" />Back to users</a>
		<h1 class="page-title">Edit user</h1>
		<p class="page-subtitle">{user.displayName} ({user.email})</p>
	</div>
</header>

<section class="card mt-6 p-5 sm:p-6">
	{#if form?.error}
		<div class="notice notice-error mb-4" role="alert">
			{form.error}
		</div>
	{/if}

	<form
		method="POST"
		action="?/update"
		class="grid gap-6"
		use:enhance={enhanceAction('update')}
		aria-busy={activeAction === 'update'}
		oninput={() => (isDirty = true)}
	>
		<div>
			<h2 class="subsection-title">Account</h2>
			<div class="mt-3 grid gap-4 sm:grid-cols-2">
				<TextField
					name="displayName"
					label="Display name"
					value={user.displayName}
					required
					disabled={activeAction !== null}
				/>
				<TextField
					name="email"
					label="Email"
					type="email"
					value={user.email}
					required
					disabled={activeAction !== null}
				/>
			</div>
		</div>

		<div>
			<h2 class="subsection-title">Access</h2>
			<div class="mt-3 grid gap-4 sm:grid-cols-2">
				<SelectField name="role" label="Role" required disabled={activeAction !== null}>
					<option value="user" selected={user.role === 'user'}>User</option>
					<option value="admin" selected={user.role === 'admin'}>Admin</option>
				</SelectField>
				<div class="field flex items-end">
					<label class="checkbox-label">
						<input
							type="checkbox"
							name="enabled"
							checked={!user.disabled}
							class="checkbox"
							disabled={activeAction !== null}
						/>
						Account enabled
					</label>
				</div>
				<div class="field sm:col-span-2">
					<label class="checkbox-label">
						<input
							type="checkbox"
							name="mustResetPassword"
							checked={user.mustResetPassword}
							class="checkbox"
							disabled={activeAction !== null}
						/>
						Require password change on next login
					</label>
					<p class="mt-1 field-help">
						The user will be prompted to choose a new password after signing in.
					</p>
				</div>
			</div>
		</div>

		<div>
			<h2 class="subsection-title">Password</h2>
			<p class="mt-1 field-help" id="edit-user-password-hint">
				Set a new password directly, or send a reset link instead. Leave the fields blank to keep
				the current password.
			</p>
			<div class="mt-3 grid gap-4 sm:grid-cols-2">
				<TextField
					name="newPassword"
					label="New password"
					type="password"
					autocomplete="new-password"
					disabled={activeAction !== null}
					aria-describedby="edit-user-password-hint"
				/>
				<TextField
					name="confirmPassword"
					label="Confirm new password"
					type="password"
					autocomplete="new-password"
					disabled={activeAction !== null}
					aria-describedby="edit-user-password-hint"
				/>
			</div>
		</div>

		<div class="flex flex-wrap justify-end gap-2 border-t border-line pt-4">
			<CancelButton dirty={isDirty} onConfirm={() => goto('/users')}>Cancel</CancelButton>
			<button class="btn btn-primary" disabled={activeAction !== null} class:btn-loading={activeAction === 'update'}>
				Save changes
			</button>
		</div>
	</form>

	<form
		method="POST"
		action="?/sendReset"
		class="mt-4 flex flex-col items-end justify-end gap-2 border-t border-line pt-4"
		use:enhance={enhanceAction('sendReset')}
	>
		<p class="field-help text-right">
			Send a one-hour password reset link to {user.email}.
		</p>
		<button class="btn btn-secondary" disabled={activeAction !== null} class:btn-loading={activeAction === 'sendReset'}>
			Send password reset email
		</button>
	</form>

	{#if data.twoFactorEnabled}
		<form
			method="POST"
			action="?/disableTwoFactor"
			class="mt-3 flex flex-col items-end justify-end gap-2 border-t border-line pt-4"
			use:enhance={enhanceAction('disableTwoFactor')}
		>
			<p class="field-help text-right">Two-factor authentication is enabled for this user.</p>
			<ConfirmButton
				type="submit"
				class="btn btn-danger {activeAction === 'disableTwoFactor' ? 'btn-loading' : ''}"
				disabled={activeAction !== null}
				message={m.users_disable_two_factor_confirm()}
			>
				Disable user 2FA (admin reset)
			</ConfirmButton>
		</form>
	{/if}
</section>
