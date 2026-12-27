<script lang="ts">
	import { onDestroy } from 'svelte';
	import { formatCents } from '$lib/money';
	import { html } from 'gridjs';
	import { goto } from '$app/navigation';
	import GridTable, { type FetchOpts, type GridFilter } from '$lib/components/GridTable.svelte';
	import { buildTableQuery } from '$lib/tableParams';
	import { escapeHtml } from '$lib/escapeHtml';
	import { useDateFormat } from '$lib/dateFormatContext.svelte';
	import { m } from '$lib/paraglide/messages';

	let grid: any = $state();
	let deleteError: string | null = $state(null);
	let statusNotice: string | null = $state(null);
	let noticeTimer: ReturnType<typeof setTimeout> | undefined;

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
	const dateFilters: GridFilter[] = [
		{ id: 'from', label: m.insurance_filter_from(), type: 'date' },
		{ id: 'to', label: m.insurance_filter_to(), type: 'date' }
	];

	const { formatDate } = useDateFormat();

	function localIsoDate(date: Date) {
		const month = String(date.getMonth() + 1).padStart(2, '0');
		const day = String(date.getDate()).padStart(2, '0');
		return `${date.getFullYear()}-${month}-${day}`;
	}

	function formatEndDateCell(endDate: unknown) {
		if (typeof endDate !== 'string' || !endDate) {
			return html('<span style="color: var(--theme-readable-faint)">—</span>');
		}
		const end = endDate.slice(0, 10);
		const today = new Date();
		const todayIso = localIsoDate(today);
		const soonIso = localIsoDate(new Date(today.getFullYear(), today.getMonth(), today.getDate() + 30));
		const dateHtml = `<span style="color: var(--theme-readable-muted)">${escapeHtml(formatDate(endDate))}</span>`;
		if (end < todayIso) {
			return html(`${dateHtml}<span class="badge badge-red badge-compact ml-1.5">${escapeHtml(m.insurance_badge_expired())}</span>`);
		}
		if (end <= soonIso) {
			return html(`${dateHtml}<span class="badge badge-amber badge-compact ml-1.5">${escapeHtml(m.insurance_badge_expiring_soon())}</span>`);
		}
		return html(dateHtml);
	}

	const columns = [
		{
			id: 'provider',
			name: m.insurance_col_provider(),
			width: '112px',
			sort: true,
			formatter: (_cell: unknown, row: Record<string, unknown>) =>
				html(
					`<div class="font-medium" style="color: var(--theme-strong)">${escapeHtml(row.provider)}</div>` +
						(row.policyNumber
							? `<div class="text-xs" style="color: var(--theme-readable-faint)">${escapeHtml(row.policyNumber)}</div>`
							: '')
				)
		},
		{
			id: 'coverage',
			name: m.insurance_col_coverage(),
			width: '288px',
			sort: false,
			formatter: (_cell: unknown, row: Record<string, unknown>) => {
				const parts: string[] = [];
				if (row.coverageAmount != null) {
					parts.push(
						`<span class="font-mono text-sm">${escapeHtml(formatCents(Number(row.coverageAmount), String(row.currency ?? 'USD')))}</span>`
					);
				}
				if (row.coverageSummary) {
					parts.push(
						`<div class="text-xs" style="color: var(--theme-readable-muted)">${escapeHtml(row.coverageSummary)}</div>`
					);
				}
				return html(parts.length ? parts.join('') : '<span style="color: var(--theme-readable-faint)">—</span>');
			}
		},
		{
			id: 'tripName',
			name: m.insurance_col_trip(),
			width: '208px',
			sort: false,
			formatter: (_cell: unknown, row: Record<string, unknown>) =>
				row.tripName
					? html(`<span style="color: var(--theme-ink)">${escapeHtml(String(row.tripName))}</span>`)
					: html('<span style="color: var(--theme-readable-faint)">—</span>')
		},
		{
			id: 'startDate',
			name: m.insurance_col_start(),
			width: '112px',
			sort: true,
			formatter: (_cell: unknown, row: Record<string, unknown>) =>
				row.startDate
					? html(`<span style="color: var(--theme-readable-muted)">${escapeHtml(formatDate(String(row.startDate)))}</span>`)
					: html('<span style="color: var(--theme-readable-faint)">—</span>')
		},
		{
			id: 'endDate',
			name: m.insurance_col_end(),
			width: '220px',
			sort: true,
			formatter: (_cell: unknown, row: Record<string, unknown>) => formatEndDateCell(row.endDate)
		}
	];

	const actions = [
		{ id: 'copyPolicyNumber', label: m.insurance_action_copy_policy_number() },
		{ id: 'edit', label: m.insurance_action_edit() },
		{
			id: 'delete',
			label: m.insurance_action_delete(),
			variant: 'danger' as const,
			confirm: true,
			confirmTitle: m.insurance_delete_title(),
			confirmMessage: (row: Record<string, unknown>) =>
				m.insurance_delete_confirm({ provider: String(row.provider) }),
			confirmLabel: m.insurance_action_delete()
		}
	];

	async function fetchData(opts: FetchOpts) {
		const res = await fetch(`/api/insurance?${buildTableQuery(opts.url)}`);
		if (!res.ok) throw new Error(`Failed to load policies: ${res.status}`);
		return res.json() as Promise<{ rows: Record<string, unknown>[]; total: number }>;
	}

	async function handleAction(e: Event) {
		deleteError = null;
		statusNotice = null;
		clearNoticeTimer();
		const { action, row } = (e as CustomEvent<{ action: string; row: Record<string, unknown> }>).detail;
		if (action === 'copyPolicyNumber') {
			const policyNumber = typeof row.policyNumber === 'string' ? row.policyNumber.trim() : '';
			if (!policyNumber) {
				deleteError = m.insurance_copy_missing();
				return;
			}
			try {
				if (!navigator.clipboard?.writeText) {
					deleteError = m.insurance_copy_failed();
					return;
				}
				await navigator.clipboard.writeText(policyNumber);
				showStatusNotice(m.insurance_copy_done());
			} catch {
				deleteError = m.insurance_copy_failed();
			}
		} else if (action === 'edit') {
			goto(`/insurance/${row.id}/edit`);
		} else if (action === 'delete') {
			const res = await fetch(`/api/insurance/${row.id}`, { method: 'DELETE' });
			if (res.ok) {
				grid?.reload();
			} else {
				const body = await res.json().catch(() => ({ error: m.insurance_delete_failed() }));
				deleteError = body.error ?? m.insurance_delete_failed();
			}
		}
	}
</script>

<header class="page-header">
	<div>
		<h1 class="page-title">{m.insurance_title()}</h1>
		<p class="page-subtitle">{m.insurance_subtitle()}</p>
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
		filters={dateFilters}
		addHref="/insurance/new"
		addLabel={m.insurance_add()}
		emptyMessage={m.insurance_empty()}
		onaction={handleAction}
	/>
</section>
