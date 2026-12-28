<script lang="ts">
	import { onDestroy } from 'svelte';
	import { html } from 'gridjs';
	import { goto } from '$app/navigation';
	import GridTable, { type FetchOpts } from '$lib/components/GridTable.svelte';
	import Modal from '$lib/components/Modal.svelte';
	import TextField from '$lib/components/TextField.svelte';
	import { buildTableQuery } from '$lib/tableParams';
	import { escapeHtml } from '$lib/escapeHtml';
	import { useDateFormat } from '$lib/dateFormatContext.svelte';
	import { m } from '$lib/paraglide/messages';

	let grid: any = $state();
	let deleteError: string | null = $state(null);
	let statusNotice: string | null = $state(null);
	let noticeTimer: ReturnType<typeof setTimeout> | undefined;
	let balanceOpen = $state(false);
	let editingRow = $state<Record<string, unknown> | null>(null);
	let balanceInput = $state('');
	let balanceError = $state('');
	let balanceSaving = $state(false);

	function clearNoticeTimer() {
		if (noticeTimer !== undefined) {
			clearTimeout(noticeTimer);
			noticeTimer = undefined;
		}
	}

	function showStatusNotice(message: string) {
		clearNoticeTimer();
		statusNotice = message;
		noticeTimer = setTimeout(() => {
			noticeTimer = undefined;
			statusNotice = null;
		}, 4000);
	}

	onDestroy(clearNoticeTimer);

	const { formatDateTime } = useDateFormat();

	function formatBalance(value: unknown): string {
		if (value == null) return '—';
		const n = Number(value);
		if (!Number.isFinite(n)) return '—';
		return n.toLocaleString();
	}

	const columns = [
		{
			id: 'programName',
			name: m.loyalty_col_program(),
			sort: true,
			formatter: (_cell: unknown, row: Record<string, unknown>) =>
				html(
					`<div class="font-medium" style="color: var(--theme-strong)">${escapeHtml(row.programName)}</div>` +
						(row.membershipNumber
							? `<div class="text-xs font-mono" style="color: var(--theme-readable-faint)">${escapeHtml(row.membershipNumber)}</div>`
							: '')
				)
		},
		{
			id: 'balance',
			name: m.loyalty_balance_label(),
			sort: true,
			formatter: (_cell: unknown, row: Record<string, unknown>) =>
				row.balance == null
					? html('<span style="color: var(--theme-readable-faint)">—</span>')
					: html(`<span class="font-mono text-sm" style="color: var(--theme-readable-muted)">${escapeHtml(formatBalance(row.balance))}</span>`)
		},
		{
			id: 'balanceUpdatedAt',
			name: m.loyalty_col_last_updated(),
			sort: true,
			formatter: (_cell: unknown, row: Record<string, unknown>) =>
				row.balanceUpdatedAt
					? html(
							`<div style="color: var(--theme-readable-muted)">${escapeHtml(formatDateTime(String(row.balanceUpdatedAt)))}</div>` +
								`<div class="text-xs" style="color: var(--theme-readable-faint)">${escapeHtml(timeAgo(String(row.balanceUpdatedAt)))}</div>`
						)
					: html(`<span style="color: var(--theme-readable-faint)">${escapeHtml(m.loyalty_never())}</span>`)
		},
		{
			id: 'notes',
			name: m.loyalty_notes_label(),
			sort: false,
			formatter: (_cell: unknown, row: Record<string, unknown>) =>
				row.notes
					? html(`<span class="text-sm" style="color: var(--theme-readable-muted)">${escapeHtml(row.notes)}</span>`)
					: html('<span style="color: var(--theme-readable-faint)">—</span>')
		}
	];

	function timeAgo(iso: string): string {
		const then = Date.parse(iso);
		if (!Number.isFinite(then)) return '';
		const seconds = Math.max(0, Math.floor((Date.now() - then) / 1000));
		if (seconds < 60) return m.loyalty_time_just_now();
		const minutes = Math.floor(seconds / 60);
		if (minutes < 60) return m.loyalty_time_minutes_ago({ count: minutes });
		const hours = Math.floor(minutes / 60);
		if (hours < 48) return m.loyalty_time_hours_ago({ count: hours });
		const days = Math.floor(hours / 24);
		if (days < 30) return m.loyalty_time_days_ago({ count: days });
		const months = Math.floor(days / 30);
		if (months < 12) return m.loyalty_time_months_ago({ count: months });
		return m.loyalty_time_years_ago({ count: Math.floor(months / 12) });
	}

	const actions = [
		{ id: 'copyMembershipNumber', label: m.loyalty_action_copy_membership_number() },
		{ id: 'updateBalance', label: m.loyalty_action_update_balance() },
		{ id: 'edit', label: m.loyalty_action_edit() },
		{
			id: 'delete',
			label: m.loyalty_action_delete(),
			variant: 'danger' as const,
			confirm: true,
			confirmTitle: m.loyalty_delete_title(),
			confirmMessage: (row: Record<string, unknown>) =>
				m.loyalty_delete_confirm({ name: String(row.programName) }),
			confirmLabel: m.loyalty_action_delete()
		}
	];

	async function fetchData(opts: FetchOpts) {
		const res = await fetch(`/api/loyalty?${buildTableQuery(opts.url)}`);
		if (!res.ok) throw new Error(`Failed to load programs: ${res.status}`);
		return res.json() as Promise<{ rows: Record<string, unknown>[]; total: number }>;
	}

	async function handleAction(e: Event) {
		deleteError = null;
		statusNotice = null;
		clearNoticeTimer();
		const { action, row } = (e as CustomEvent<{ action: string; row: Record<string, unknown> }>).detail;
		if (action === 'copyMembershipNumber') {
			const membershipNumber = typeof row.membershipNumber === 'string' ? row.membershipNumber.trim() : '';
			if (!membershipNumber) {
				deleteError = m.loyalty_copy_missing();
				return;
			}
			try {
				if (!navigator.clipboard?.writeText) {
					deleteError = m.loyalty_copy_failed();
					return;
				}
				await navigator.clipboard.writeText(membershipNumber);
				showStatusNotice(m.loyalty_copy_done());
			} catch {
				deleteError = m.loyalty_copy_failed();
			}
		} else if (action === 'updateBalance') {
			editingRow = row;
			balanceInput = row.balance == null ? '' : String(row.balance);
			balanceError = '';
			balanceSaving = false;
			balanceOpen = true;
		} else if (action === 'edit') {
			goto(`/profile/loyalty/${row.id}/edit`);
		} else if (action === 'delete') {
			const res = await fetch(`/api/loyalty/${row.id}`, { method: 'DELETE' });
			if (res.ok) {
				grid?.reload();
			} else {
				const body = await res.json().catch(() => ({ error: m.loyalty_delete_failed() }));
				deleteError = body.error ?? m.loyalty_delete_failed();
			}
		}
	}

	async function saveBalance(event: SubmitEvent) {
		event.preventDefault();
		if (!editingRow || balanceSaving) return;
		const trimmed = balanceInput.trim();
		const parsed = Number(trimmed);
		if (!trimmed || !Number.isInteger(parsed) || parsed < 0) {
			balanceError = m.loyalty_balance_invalid();
			return;
		}
		balanceSaving = true;
		balanceError = '';
		try {
			const res = await fetch(`/api/loyalty/${editingRow.id}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ balance: parsed })
			});
			if (res.ok) {
				balanceOpen = false;
				grid?.reload();
				showStatusNotice(m.loyalty_balance_updated());
				return;
			}
			const body = (await res.json().catch(() => ({}))) as {
				error?: string;
				errors?: { balance?: string };
			};
			balanceError = body.errors?.balance ?? body.error ?? m.loyalty_balance_update_failed();
		} catch {
			balanceError = m.loyalty_balance_update_failed();
		} finally {
			balanceSaving = false;
		}
	}
</script>

<header class="page-header">
	<div>
		<h1 class="page-title">{m.page_title_loyalty()}</h1>
		<p class="page-subtitle">{m.loyalty_subtitle()}</p>
	</div>
</header>

<section class="card mt-8 p-5 sm:p-6">
	{#if statusNotice}<div class="notice notice-success mb-4" role="status">{statusNotice}</div>{/if}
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
		addHref="/profile/loyalty/new"
		addLabel={m.loyalty_add()}
		emptyMessage={m.loyalty_empty()}
		onaction={handleAction}
	/>
</section>

<Modal
	bind:open={balanceOpen}
	title={m.loyalty_balance_dialog_title({ name: String(editingRow?.programName ?? '') })}
	onclose={() => {
		balanceError = '';
	}}
>
	<form id="loyalty-balance-form" onsubmit={saveBalance}>
		<TextField
			name="balance"
			label={m.loyalty_balance_label()}
			type="number"
			min="0"
			step="1"
			inputmode="numeric"
			required
			value={balanceInput}
			oninput={(event: Event) => {
				balanceInput = (event.currentTarget as HTMLInputElement).value;
			}}
			errors={balanceError ? { balance: balanceError } : {}}
			disabled={balanceSaving}
		/>
	</form>
	{#snippet actions()}
		<button type="button" class="btn btn-ghost" onclick={() => (balanceOpen = false)}>{m.common_cancel()}</button>
		<button
			type="submit"
			class="btn btn-primary"
			form="loyalty-balance-form"
			disabled={balanceSaving}
			class:btn-loading={balanceSaving}
		>
			{m.loyalty_balance_save()}
		</button>
	{/snippet}
</Modal>
