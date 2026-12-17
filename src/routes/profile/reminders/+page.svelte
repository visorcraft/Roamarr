<script lang="ts">
	import { html } from 'gridjs';
	import { goto } from '$app/navigation';
	import GridTable, { type FetchOpts, type GridFilter } from '$lib/components/GridTable.svelte';
	import { buildTableQuery } from '$lib/tableParams';
	import { escapeHtml } from '$lib/escapeHtml';
	import { useDateFormat } from '$lib/dateFormatContext.svelte';
	import { m } from '$lib/paraglide/messages';

	let grid: any = $state();
	let deleteError: string | null = $state(null);
	const dateFilters: GridFilter[] = [
		{ id: 'from', label: m.reminders_filter_from(), type: 'date' },
		{ id: 'to', label: m.reminders_filter_to(), type: 'date' }
	];

	const { formatDateTime } = useDateFormat();

	const kindMessages: Record<string, () => string> = {
		flight_checkin: m.reminders_kind_flight_checkin,
		document_expiry: m.reminders_kind_document_expiry,
		custom: m.reminders_kind_custom,
		mail_hold: m.reminders_kind_mail_hold
	};

	const refTypeMessages: Record<string, () => string> = {
		trip: m.reminders_ref_trip,
		segment: m.reminders_ref_segment,
		document: m.reminders_ref_document,
		mail_hold: m.reminders_ref_mail_hold
	};

	function statusText(status: string): string {
		if (status === 'sent')
			return `<span class="badge badge-green badge-compact">${escapeHtml(m.reminders_status_sent())}</span>`;
		if (status === 'sending')
			return `<span class="badge badge-amber badge-compact">${escapeHtml(m.reminders_status_sending())}</span>`;
		return `<span class="badge badge-slate badge-compact">${escapeHtml(m.reminders_status_pending())}</span>`;
	}

	const columns = [
		{
			id: 'name',
			name: m.reminders_col_name(),
			sort: true,
			formatter: (_cell: unknown, row: Record<string, unknown>) => {
				const raw = row.name ? String(row.name) : '';
				const isDate = raw && Number.isFinite(Date.parse(raw));
				const primary = raw
					? (isDate
							? `<span class="font-mono text-sm" style="color: var(--theme-ink)">${escapeHtml(formatDateTime(raw))}</span>`
							: escapeHtml(raw))
					: `<span style="color: var(--theme-readable-faint)">${escapeHtml(m.reminders_unnamed())}</span>`;
				const sub = row.description ? escapeHtml(String(row.description)) : '';
				return html(
					`<div class="font-medium" style="color: var(--theme-strong)">${primary}</div>` +
						(sub
							? `<div class="text-xs" style="color: var(--theme-readable-faint)">${sub}</div>`
							: '')
				);
			}
		},
		{
			id: 'refType',
			name: m.reminders_col_for(),
			sort: true,
			formatter: (_cell: unknown, row: Record<string, unknown>) => {
				const refLabel = refTypeMessages[String(row.refType ?? '')]?.() ?? String(row.refType ?? '');
				return html(`<span style="color: var(--theme-ink)">${escapeHtml(refLabel)}</span>`);
			}
		},
		{
			id: 'kind',
			name: m.reminders_col_type(),
			sort: true,
			formatter: (_cell: unknown, row: Record<string, unknown>) => {
				const kind = String(row.kind ?? '');
				return html(
					`<div style="color: var(--theme-ink)">${escapeHtml((kindMessages[kind] ?? m.reminders_kind_custom)())}</div>`
				);
			}
		},
		{
			id: 'status',
			name: m.reminders_col_status(),
			sort: true,
			formatter: (_cell: unknown, row: Record<string, unknown>) =>
				html(statusText(String(row.status)))
		},
		{
			id: 'fireAt',
			name: m.reminders_col_when(),
			sort: true,
			formatter: (_cell: unknown, row: Record<string, unknown>) =>
				html(
					`<span class="font-mono text-sm" style="color: var(--theme-readable-muted)">${escapeHtml(formatDateTime(String(row.fireAt)))}</span>`
				)
		}
	];

	const actions = [
		{ id: 'edit', label: m.reminders_action_edit() },
		{
			id: 'delete',
			label: m.reminders_action_delete(),
			variant: 'danger' as const,
			confirm: true,
			confirmTitle: m.reminders_delete_title(),
			confirmMessage: (row: Record<string, unknown>) =>
				row.name
					? m.reminders_delete_confirm_named({ name: String(row.name) })
					: m.reminders_delete_confirm_unnamed(),
			confirmLabel: m.reminders_action_delete()
		}
	];

	async function fetchData(opts: FetchOpts) {
		const res = await fetch(`/api/reminders?${buildTableQuery(opts.url)}`);
		if (!res.ok) throw new Error(`Failed to load reminders: ${res.status}`);
		return res.json() as Promise<{ rows: Record<string, unknown>[]; total: number }>;
	}

	async function handleAction(e: Event) {
		deleteError = null;
		const { action, row } = (e as CustomEvent<{ action: string; row: Record<string, unknown> }>).detail;
		if (action === 'edit') {
			goto(`/profile/reminders/${row.id}/edit`);
		} else if (action === 'delete') {
			const res = await fetch(`/api/reminders/${row.id}`, { method: 'DELETE' });
			if (res.ok) {
				grid?.reload();
			} else {
				const body = await res.json().catch(() => ({ error: m.reminders_delete_failed() }));
				deleteError = body.error ?? m.reminders_delete_failed();
			}
		}
	}
</script>

<header class="page-header">
	<div>
		<h1 class="page-title">{m.reminders_title()}</h1>
		<p class="page-subtitle">{m.reminders_subtitle()}</p>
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
		filters={dateFilters}
		addHref="/profile/reminders/new"
		addLabel={m.reminders_add()}
		emptyMessage={m.reminders_empty()}
		onaction={handleAction}
	/>
</section>
