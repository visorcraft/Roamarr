<script lang="ts">
	import { html } from 'gridjs';
	import { goto } from '$app/navigation';
	import GridTable, { type FetchOpts } from '$lib/components/GridTable.svelte';
	import { buildTableQuery } from '$lib/tableParams';
	import { escapeHtml } from '$lib/escapeHtml';
	import { m } from '$lib/paraglide/messages';

	let grid: any = $state();
	let deleteError: string | null = $state(null);

	const networkLabel: Record<string, string> = {
		visa: 'Visa',
		mc: 'Mastercard',
		amex: 'Amex',
		disc: 'Discover',
		other: m.common_other()
	};

	const columns = [
		{
			id: 'nickname',
			name: m.card_nickname_label(),
			sort: true,
			formatter: (_cell: unknown, row: Record<string, unknown>) => String(row.nickname ?? '')
		},
		{
			id: 'network',
			name: m.card_network_label(),
			sort: true,
			formatter: (_cell: unknown, row: Record<string, unknown>) => {
				const label = networkLabel[String(row.network)] ?? String(row.network);
				return html(`<span style="color: var(--theme-ink)">${escapeHtml(label)}</span>`);
			}
		},
		{
			id: 'last4',
			name: m.card_last4_label(),
			sort: true,
			formatter: (_cell: unknown, row: Record<string, unknown>) =>
				row.last4 ? `…${row.last4}` : '—'
		},
		{
			id: 'benefits',
			name: m.card_benefits_title(),
			sort: false,
			formatter: (_cell: unknown, row: Record<string, unknown>) => {
				const count = Number(row.benefitCount ?? 0);
				return count === 0 ? m.card_benefits_none() : m.card_benefit_count({ count });
			}
		}
	];

	const actions = [
		{ id: 'edit', label: m.card_action_edit() },
		{
			id: 'delete',
			label: m.card_action_delete(),
			variant: 'danger' as const,
			confirm: true,
			confirmTitle: m.card_delete_title(),
			confirmMessage: (row: Record<string, unknown>) =>
				m.card_delete_confirm({ nickname: String(row.nickname) }),
			confirmLabel: m.card_action_delete()
		}
	];

	async function fetchData(opts: FetchOpts) {
		const res = await fetch(`/api/cards?${buildTableQuery(opts.url)}`);
		if (!res.ok) throw new Error(`Failed to load cards: ${res.status}`);
		return res.json() as Promise<{ rows: Record<string, unknown>[]; total: number }>;
	}

	async function handleAction(e: Event) {
		deleteError = null;
		const { action, row } = (e as CustomEvent<{ action: string; row: Record<string, unknown> }>).detail;
		if (action === 'edit') {
			goto(`/cards/${row.id}/edit`);
		} else if (action === 'delete') {
			const res = await fetch(`/api/cards/${row.id}`, { method: 'DELETE' });
			if (res.ok) {
				grid?.reload();
			} else {
				const body = await res.json().catch(() => ({ error: m.card_delete_failed() }));
				deleteError = body.error ?? m.card_delete_failed();
			}
		}
	}
</script>

<header class="page-header">
	<div>
		<h1 class="page-title">{m.page_title_cards()}</h1>
		<p class="page-subtitle">{m.cards_list_subtitle()}</p>
	</div>
</header>

<section class="card mt-8 p-5 sm:p-6">
	{#if deleteError}
		<div class="notice notice-error mb-4" role="alert">
			{deleteError}
		</div>
	{/if}
	<GridTable
		bind:this={grid}
		{columns}
		{fetchData}
		{actions}
		addHref="/cards/new"
		addLabel={m.card_action_add()}
		emptyMessage={m.cards_empty()}
		onaction={handleAction}
	/>
</section>
