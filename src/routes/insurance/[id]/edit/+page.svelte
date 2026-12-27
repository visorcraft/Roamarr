<script lang="ts">
	import { goto } from '$app/navigation';
	import { enhance } from '$app/forms';
	import TextField from '$lib/components/TextField.svelte';
	import TextAreaField from '$lib/components/TextAreaField.svelte';
	import SelectField from '$lib/components/SelectField.svelte';
	import CancelButton from '$lib/components/CancelButton.svelte';
	import { m } from '$lib/paraglide/messages';
	import type { PageData } from './$types';

	let { data, form }: {
		data: PageData;
		form?: { error?: string; errors?: Record<string, string>; values?: Record<string, unknown> };
	} = $props();

	let submitting = $state(false);
	let isDirty = $state(false);

	let policy = $derived(data.policy);

	const centsToMajorInput = (cents: number | null | undefined) => {
		if (cents == null) return '';
		const digits = String(Math.abs(cents)).padStart(3, '0');
		return `${cents < 0 ? '-' : ''}${digits.slice(0, -2)}.${digits.slice(-2)}`;
	};
</script>

<header class="page-header">
	<div>
		<h1 class="page-title">{m.insurance_edit_title()}</h1>
		<p class="page-subtitle">{policy.provider}{#if policy.policyNumber}{' '}· {policy.policyNumber}{/if}</p>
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
			name="provider"
			label={m.insurance_provider_label()}
			value={(form?.values?.provider as string | undefined) ?? policy.provider}
			placeholder={m.insurance_provider_placeholder()}
			required
			disabled={submitting}
			errors={form?.errors ?? {}}
		/>
		<TextField
			name="policyNumber"
			label={m.insurance_policy_number_label()}
			value={(form?.values?.policyNumber as string | undefined) ?? policy.policyNumber ?? ''}
			placeholder={m.insurance_policy_number_placeholder()}
			disabled={submitting}
			errors={form?.errors ?? {}}
		/>
		<TextAreaField
			name="coverageSummary"
			label={m.insurance_coverage_summary_label()}
			value={(form?.values?.coverageSummary as string | undefined) ?? policy.coverageSummary ?? ''}
			placeholder={m.insurance_coverage_summary_placeholder()}
			disabled={submitting}
			class="sm:col-span-2"
			errors={form?.errors ?? {}}
		/>
		<div class="grid gap-4 sm:grid-cols-2 sm:col-span-2">
			<TextField
				name="coverageAmount"
				label={m.insurance_coverage_amount_label()}
				type="number"
				step="0.01"
				min="0"
				inputmode="decimal"
				value={(form?.values?.coverageAmount as string | number | undefined) ?? centsToMajorInput(policy.coverageAmount)}
				placeholder={m.insurance_coverage_amount_placeholder()}
				disabled={submitting}
				errors={form?.errors ?? {}}
			/>
			<TextField
				name="currency"
				label={m.insurance_currency_label()}
				value={(form?.values?.currency as string | undefined) ?? policy.currency}
				placeholder={m.insurance_currency_placeholder()}
				disabled={submitting}
				errors={form?.errors ?? {}}
			/>
		</div>
		<SelectField
			name="tripId"
			label={m.insurance_trip_label()}
			value={(form?.values?.tripId as string | number | undefined) ?? policy.tripId ?? ''}
			disabled={submitting}
			errors={form?.errors ?? {}}
		>
			<option value="">{m.insurance_no_trip()}</option>
			{#each data.trips as t (t.id)}
				<option value={t.id} selected={policy.tripId === t.id && form?.values?.tripId == null}>
					{t.name}
				</option>
			{/each}
		</SelectField>
		<div class="grid gap-4 sm:grid-cols-2">
			<TextField
				name="startDate"
				label={m.insurance_start_date_label()}
				type="date"
				value={(form?.values?.startDate as string | undefined) ?? policy.startDate ?? ''}
				disabled={submitting}
				errors={form?.errors ?? {}}
			/>
			<TextField
				name="endDate"
				label={m.insurance_end_date_label()}
				type="date"
				value={(form?.values?.endDate as string | undefined) ?? policy.endDate ?? ''}
				disabled={submitting}
				errors={form?.errors ?? {}}
			/>
		</div>
		<TextAreaField
			name="notes"
			label={m.insurance_notes_label()}
			value={(form?.values?.notes as string | undefined) ?? policy.notes ?? ''}
			placeholder={m.insurance_notes_placeholder()}
			class="sm:col-span-2"
			disabled={submitting}
			errors={form?.errors ?? {}}
		/>
		<div class="flex flex-wrap justify-end gap-2 sm:col-span-2">
			<CancelButton dirty={isDirty} onConfirm={() => goto('/insurance')}>{m.common_cancel()}</CancelButton>
			<button class="btn btn-primary" disabled={submitting} class:btn-loading={submitting}>
				{m.insurance_edit_submit()}
			</button>
		</div>
	</form>
</section>
