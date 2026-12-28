<script lang="ts">
	import { goto } from '$app/navigation';
	import { enhance } from '$app/forms';
	import TextField from '$lib/components/TextField.svelte';
	import TextAreaField from '$lib/components/TextAreaField.svelte';
	import CancelButton from '$lib/components/CancelButton.svelte';
	import { m } from '$lib/paraglide/messages';
	import { useDateFormat } from '$lib/dateFormatContext.svelte';
	import type { PageData } from './$types';

	const { formatDateTime } = useDateFormat();

	let { data, form }: {
		data: PageData;
		form?: { error?: string; errors?: Record<string, string>; values?: Record<string, unknown> };
	} = $props();

	let submitting = $state(false);
	let isDirty = $state(false);

	let program = $derived(data.program);
</script>

<header class="page-header">
	<div>
		<h1 class="page-title">{m.page_title_loyalty_edit()}</h1>
		<p class="page-subtitle">{program.programName}</p>
	</div>
</header>

<section class="card mt-6 p-5 sm:p-6">
	<form
		method="POST"
		action="?/update"
		class="grid gap-4 sm:grid-cols-2"
		use:enhance={() => {
			submitting = true;
			return async ({ update }) => {
				await update();
				submitting = false;
			};
		}}
		aria-busy={submitting}
		oninput={() => (isDirty = true)}
	>
		{#if form?.error}<p class="notice notice-error sm:col-span-2" role="alert">{form.error}</p>{/if}

		<TextField
			name="programName"
			label={m.loyalty_program_name_label()}
			value={(form?.values?.programName as string | undefined) ?? program.programName}
			placeholder={m.loyalty_program_name_placeholder()}
			required
			disabled={submitting}
			errors={form?.errors ?? {}}
		/>
		<TextField
			name="membershipNumber"
			label={m.loyalty_membership_number_label()}
			value={(form?.values?.membershipNumber as string | undefined) ?? program.membershipNumber ?? ''}
			placeholder={m.loyalty_membership_number_placeholder()}
			disabled={submitting}
			errors={form?.errors ?? {}}
		/>
		<TextField
			name="balance"
			label={m.loyalty_balance_label()}
			type="number"
			min="0"
			step="1"
			inputmode="numeric"
			value={(form?.values?.balance as string | number | undefined) ?? program.balance ?? ''}
			placeholder={m.loyalty_balance_placeholder()}
			disabled={submitting}
			errors={form?.errors ?? {}}
		/>
		<div class="field">
			<label class="label" for="balanceUpdatedAt">{m.loyalty_balance_updated_at_label()}</label>
			<input
				id="balanceUpdatedAt"
				class="input"
				value={program.balanceUpdatedAt ? formatDateTime(program.balanceUpdatedAt) : m.loyalty_never()}
				disabled
			/>
			<p class="mt-1 field-help">
				{m.loyalty_balance_updated_at_help()}
			</p>
		</div>
		<TextAreaField
			name="notes"
			label={m.loyalty_notes_label()}
			value={(form?.values?.notes as string | undefined) ?? program.notes ?? ''}
			placeholder={m.loyalty_notes_placeholder()}
			class="sm:col-span-2"
			disabled={submitting}
			errors={form?.errors ?? {}}
		/>
		<div class="flex flex-wrap justify-end gap-2 sm:col-span-2">
			<CancelButton dirty={isDirty} onConfirm={() => goto('/profile/loyalty')}>{m.common_cancel()}</CancelButton>
			<button class="btn btn-primary" disabled={submitting} class:btn-loading={submitting}>
				{m.loyalty_edit_submit()}
			</button>
		</div>
	</form>
</section>
