<script lang="ts">
	import { goto } from '$app/navigation';
	import { enhance } from '$app/forms';
	import TextField from '$lib/components/TextField.svelte';
	import TextAreaField from '$lib/components/TextAreaField.svelte';
	import SelectField from '$lib/components/SelectField.svelte';
	import CancelButton from '$lib/components/CancelButton.svelte';
	import ConfirmButton from '$lib/components/ConfirmButton.svelte';
	import { formatCents } from '$lib/money';
	import { m } from '$lib/paraglide/messages';
	import type { PageData } from './$types';

	let { data, form }: { data: PageData; form?: { error?: string; errors?: Record<string, string>; values?: Record<string, unknown> } } = $props();

	let cardSubmitting = $state(false);
	let cardDirty = $state(false);
	let benefitSubmitting = $state(false);
	let benefitDirty = $state(false);
	let editingBenefitId = $state<number | null>(null);
	let selectedTemplateId = $state('');

	const editingBenefitValues = $derived(
		form?.values?.id != null && typeof form.values.id === 'number' && editingBenefitId === form.values.id
			? form.values
			: null
	);
	const addBenefitValues = $derived(
		form?.values?.id == null && (form?.values?.benefitType != null || form?.values?.coverageAmount != null || form?.values?.currency != null)
			? form.values
			: null
	);

	const networks = [
		{ key: 'visa', label: 'Visa' },
		{ key: 'mc', label: 'Mastercard' },
		{ key: 'amex', label: 'Amex' },
		{ key: 'disc', label: 'Discover' },
		{ key: 'other', label: m.common_other() }
	];

	const benefitTypes = [
		{ key: 'trip_delay', label: m.card_benefit_type_trip_delay() },
		{ key: 'baggage_delay', label: m.card_benefit_type_baggage_delay() },
		{ key: 'trip_cancellation', label: m.card_benefit_type_trip_cancellation() },
		{ key: 'other', label: m.common_other() }
	];

	const selectedTemplate = $derived(
		data.templates.find((t) => String(t.id) === selectedTemplateId)
	);
	const prefilledBenefitType = $derived(selectedTemplate?.benefitType ?? '');
	const prefilledCoverageAmount = $derived(
		selectedTemplate
			? selectedTemplate.coverageAmount != null
				? (selectedTemplate.coverageAmount / 100).toFixed(2)
				: ''
			: ''
	);
	const prefilledCurrency = $derived(selectedTemplate?.currency ?? data.user?.defaultCurrency ?? 'USD');
	const prefilledNotes = $derived(selectedTemplate ? (selectedTemplate.description ?? '') : '');

	const centsToMajorInput = (cents: number | null | undefined) => {
		if (cents == null) return '';
		const digits = String(Math.abs(cents)).padStart(3, '0');
		return `${cents < 0 ? '-' : ''}${digits.slice(0, -2)}.${digits.slice(-2)}`;
	};
</script>

<header class="page-header">
	<div>
		<h1 class="page-title">{m.page_title_card_edit()}</h1>
		<p class="page-subtitle">{data.card.nickname}</p>
	</div>
</header>

<section class="card mt-6 p-5 sm:p-6">
	<form
		method="POST"
		action="?/updateCard"
		class="grid gap-4 sm:grid-cols-2"
		use:enhance={() => {
			cardSubmitting = true;
			return async ({ update }) => {
				await update();
				cardSubmitting = false;
			};
		}}
		aria-busy={cardSubmitting}
		oninput={() => (cardDirty = true)}
	>
		{#if form?.error && !form.values?.benefitType && form.values?.id == null}<p class="notice notice-error sm:col-span-2" role="alert">{form.error}</p>{/if}

		<TextField
			name="nickname"
			label={m.card_nickname_label()}
			value={(form?.values?.nickname as string | undefined) ?? data.card.nickname}
			placeholder={m.card_nickname_placeholder()}
			required
			disabled={cardSubmitting}
			errors={form?.errors ?? {}}
		/>
		<SelectField name="network" label={m.card_network_label()} value={(form?.values?.network as string | undefined) ?? data.card.network} required disabled={cardSubmitting} errors={form?.errors ?? {}}>
			{#each networks as n (n.key)}
				<option value={n.key}>{n.label}</option>
			{/each}
		</SelectField>
		<TextField
			name="last4"
			label={m.card_last4_label()}
			value={(form?.values?.last4 as string | undefined) ?? data.card.last4 ?? ''}
			placeholder={m.card_last4_placeholder()}
			maxlength="4"
			inputmode="numeric"
			disabled={cardSubmitting}
			errors={form?.errors ?? {}}
		/>
		<TextAreaField
			name="notes"
			label={m.card_notes_label()}
			value={(form?.values?.notes as string | undefined) ?? data.card.notes ?? ''}
			placeholder={m.card_notes_placeholder()}
			class="sm:col-span-2"
			disabled={cardSubmitting}
			errors={form?.errors ?? {}}
		/>
		<div class="flex flex-wrap justify-end gap-2 sm:col-span-2">
			<CancelButton dirty={cardDirty} onConfirm={() => goto('/cards')}>{m.common_cancel()}</CancelButton>
			<button class="btn btn-primary" disabled={cardSubmitting} class:btn-loading={cardSubmitting}>
				{m.card_action_save()}
			</button>
		</div>
	</form>
</section>

<section class="card mt-6 p-5 sm:p-6">
	<h2 class="section-title mb-4">{m.card_benefits_title()}</h2>

	{#if data.benefits.length}
		<ul class="space-y-3">
			{#each data.benefits as b (b.id)}
				<li class="list-item-compact">
					{#if editingBenefitId === b.id}
						<form
							method="POST"
							action="?/updateBenefit"
							class="flex flex-wrap items-end gap-3"
							use:enhance={() => {
								benefitSubmitting = true;
								return async ({ update, result }) => {
									await update();
									benefitSubmitting = false;
									if (result.type !== 'failure') {
										editingBenefitId = null;
									}
								};
							}}
							aria-busy={benefitSubmitting}
							oninput={() => (benefitDirty = true)}
						>
							<input type="hidden" name="id" value={b.id} />
							{#if editingBenefitValues}<p class="notice notice-error w-full" role="alert">{form?.error}</p>{/if}
								<SelectField name="benefitType" label={m.card_benefit_type_label()} value={(editingBenefitValues?.benefitType as string | undefined) ?? b.benefitType} required disabled={benefitSubmitting} errors={form?.errors ?? {}}>
								{#each benefitTypes as bt (bt.key)}
									<option value={bt.key}>{bt.label}</option>
								{/each}
							</SelectField>
							<TextField
								name="coverageAmount"
								label={m.card_benefit_coverage_label()}
								type="number"
								step="0.01"
								min="0"
								inputmode="decimal"
								value={(editingBenefitValues?.coverageAmount as string | number | undefined) ?? centsToMajorInput(b.coverageAmount)}
								placeholder={m.card_benefit_coverage_placeholder()}
								disabled={benefitSubmitting}
								errors={form?.errors ?? {}}
							/>
							<TextField
								name="currency"
								label={m.card_benefit_currency_label()}
								value={(editingBenefitValues?.currency as string | undefined) ?? b.currency}
								placeholder={m.card_benefit_currency_placeholder()}
								disabled={benefitSubmitting}
								errors={form?.errors ?? {}}
							/>
							<TextField
								name="notes"
								label={m.card_benefit_notes_label()}
								value={(editingBenefitValues?.notes as string | undefined) ?? b.notes ?? ''}
								placeholder={m.card_benefit_notes_placeholder()}
								disabled={benefitSubmitting}
								errors={form?.errors ?? {}}
							/>
							<div class="action-row">
								<CancelButton
									dirty={benefitDirty}
									onConfirm={() => (editingBenefitId = null)}
								>
									{m.common_cancel()}
								</CancelButton>
								<button class="btn btn-primary" disabled={benefitSubmitting} class:btn-loading={benefitSubmitting}>
									{m.card_benefit_action_update()}
								</button>
							</div>
						</form>
					{:else}
						<div class="flex items-center justify-between gap-3">
							<div>
								<span class="font-medium">{benefitTypes.find((bt) => bt.key === b.benefitType)?.label ?? b.benefitType}</span>
								<span class="ml-2 font-mono text-sm text-muted">
									{b.coverageAmount != null ? formatCents(b.coverageAmount, b.currency) : '—'}
								</span>
								{#if b.notes}<p class="mt-1 text-sm text-muted">{b.notes}</p>{/if}
							</div>
							<div class="action-row gap-1">
								<button
									type="button"
									class="btn btn-secondary btn-sm"
									onclick={() => { editingBenefitId = b.id; benefitDirty = false; }}
								>
									{m.card_benefit_action_edit()}
								</button>
								<form method="POST" action="?/deleteBenefit" class="inline">
									<input type="hidden" name="id" value={b.id} />
									<ConfirmButton class="btn btn-danger btn-sm" message={m.card_benefit_delete_confirm()}>{m.card_benefit_action_delete()}</ConfirmButton>
								</form>
							</div>
						</div>
					{/if}
				</li>
			{/each}
		</ul>
	{:else}
		<p class="empty-text">{m.card_benefits_empty()}</p>
	{/if}

	<form
		method="POST"
		action="?/addBenefit"
		class="mt-6 grid gap-3 sm:grid-cols-4 sm:items-end"
		use:enhance={() => {
			benefitSubmitting = true;
			return async ({ update, result }) => {
				await update();
				benefitSubmitting = false;
				if (result.type !== 'failure') {
					selectedTemplateId = '';
				}
			};
		}}
		aria-busy={benefitSubmitting}
	>
		{#if addBenefitValues}<p class="notice notice-error col-span-full" role="alert">{form?.error}</p>{/if}
		<SelectField
			name="templateId"
			label={m.card_benefit_template_label()}
			value={selectedTemplateId}
			disabled={benefitSubmitting}
			errors={form?.errors ?? {}}
			onchange={(event: Event) => (selectedTemplateId = (event.currentTarget as HTMLSelectElement).value)}
		>
			<option value="">{m.card_benefit_template_custom()}</option>
			{#each data.templates as t (t.id)}
				<option value={String(t.id)}>{t.name} ({benefitTypes.find((bt) => bt.key === t.benefitType)?.label ?? t.benefitType})</option>
			{/each}
		</SelectField>
		<SelectField name="benefitType" label={m.card_benefit_type_label()} value={(addBenefitValues?.benefitType as string | undefined) ?? prefilledBenefitType} required disabled={benefitSubmitting} errors={form?.errors ?? {}}>
			{#each benefitTypes as bt (bt.key)}
				<option value={bt.key}>{bt.label}</option>
			{/each}
		</SelectField>
		<TextField
			name="coverageAmount"
			label={m.card_benefit_coverage_label()}
			type="number"
			step="0.01"
			min="0"
			inputmode="decimal"
			value={(addBenefitValues?.coverageAmount as string | number | undefined) ?? prefilledCoverageAmount}
			placeholder={m.card_benefit_coverage_placeholder()}
			disabled={benefitSubmitting}
			errors={form?.errors ?? {}}
		/>
		<TextField
			name="currency"
			label={m.card_benefit_currency_label()}
			value={(addBenefitValues?.currency as string | undefined) ?? prefilledCurrency}
			placeholder={m.card_benefit_currency_placeholder()}
			disabled={benefitSubmitting}
			errors={form?.errors ?? {}}
		/>
		<TextField
			name="notes"
			label={m.card_benefit_notes_label()}
			class="sm:col-span-full"
			value={(addBenefitValues?.notes as string | undefined) ?? prefilledNotes}
			placeholder={m.card_benefit_notes_placeholder()}
			disabled={benefitSubmitting}
			errors={form?.errors ?? {}}
		/>
		<div class="flex justify-end sm:col-span-full">
			<button class="btn btn-primary" disabled={benefitSubmitting} class:btn-loading={benefitSubmitting}>{m.card_benefit_action_add()}</button>
		</div>
	</form>
	{#if selectedTemplate}
		<p class="mt-2 text-xs text-muted">{m.card_benefit_template_using({ name: selectedTemplate.name })}</p>
	{/if}
</section>
