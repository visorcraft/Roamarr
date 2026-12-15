<script lang="ts">
	import { goto } from '$app/navigation';
	import { enhance } from '$app/forms';
	import TextField from '$lib/components/TextField.svelte';
	import TextAreaField from '$lib/components/TextAreaField.svelte';
	import SelectField from '$lib/components/SelectField.svelte';
	import CancelButton from '$lib/components/CancelButton.svelte';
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
		<h1 class="page-title">Edit policy</h1>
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
			label="Provider"
			value={(form?.values?.provider as string | undefined) ?? policy.provider}
			placeholder="e.g. Allianz"
			required
			disabled={submitting}
			errors={form?.errors ?? {}}
		/>
		<TextField
			name="policyNumber"
			label="Policy number"
			value={(form?.values?.policyNumber as string | undefined) ?? policy.policyNumber ?? ''}
			placeholder="Policy number"
			disabled={submitting}
			errors={form?.errors ?? {}}
		/>
		<TextAreaField
			name="coverageSummary"
			label="Coverage summary"
			value={(form?.values?.coverageSummary as string | undefined) ?? policy.coverageSummary ?? ''}
			placeholder="What's covered"
			disabled={submitting}
			class="sm:col-span-2"
			errors={form?.errors ?? {}}
		/>
		<div class="grid gap-4 sm:grid-cols-2 sm:col-span-2">
			<TextField
				name="coverageAmount"
				label="Coverage amount"
				type="number"
				step="0.01"
				min="0"
				inputmode="decimal"
				value={(form?.values?.coverageAmount as string | number | undefined) ?? centsToMajorInput(policy.coverageAmount)}
				placeholder="0.00"
				disabled={submitting}
				errors={form?.errors ?? {}}
			/>
			<TextField
				name="currency"
				label="Currency"
				value={(form?.values?.currency as string | undefined) ?? policy.currency}
				placeholder="USD"
				disabled={submitting}
				errors={form?.errors ?? {}}
			/>
		</div>
		<SelectField
			name="tripId"
			label="Trip"
			value={(form?.values?.tripId as string | number | undefined) ?? policy.tripId ?? ''}
			disabled={submitting}
			errors={form?.errors ?? {}}
		>
			<option value="">No trip</option>
			{#each data.trips as t (t.id)}
				<option value={t.id} selected={policy.tripId === t.id && form?.values?.tripId == null}>
					{t.name}
				</option>
			{/each}
		</SelectField>
		<div class="grid gap-4 sm:grid-cols-2">
			<TextField
				name="startDate"
				label="Start date"
				type="date"
				value={(form?.values?.startDate as string | undefined) ?? policy.startDate ?? ''}
				disabled={submitting}
				errors={form?.errors ?? {}}
			/>
			<TextField
				name="endDate"
				label="End date"
				type="date"
				value={(form?.values?.endDate as string | undefined) ?? policy.endDate ?? ''}
				disabled={submitting}
				errors={form?.errors ?? {}}
			/>
		</div>
		<TextAreaField
			name="notes"
			label="Notes"
			value={(form?.values?.notes as string | undefined) ?? policy.notes ?? ''}
			placeholder="Optional notes"
			class="sm:col-span-2"
			disabled={submitting}
			errors={form?.errors ?? {}}
		/>
		<div class="flex flex-wrap justify-end gap-2 sm:col-span-2">
			<CancelButton dirty={isDirty} onConfirm={() => goto('/insurance')}>Cancel</CancelButton>
			<button class="btn btn-primary" disabled={submitting} class:btn-loading={submitting}>
				Save policy
			</button>
		</div>
	</form>
</section>
