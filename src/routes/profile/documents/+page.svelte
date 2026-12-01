<script module lang="ts">
	import { escapeHtml } from '$lib/escapeHtml';

	const typeLabel: Record<string, string> = {
		passport: 'Passport',
		national_id: 'National ID card',
		drivers_license: 'Driver\u2019s license',
		global_entry: 'Global Entry',
		visa: 'Visa'
	};

	export function documentTypeLabel(type: unknown): string {
		const key = String(type);
		return Object.hasOwn(typeLabel, key) ? typeLabel[key] : key;
	}

	export function maskDocumentNumber(raw: string): string {
		const trimmed = raw.trim();
		return trimmed.length > 4 ? '••••' + trimmed.slice(-4) : '••••';
	}

	export function expiryText(
		docType: unknown,
		expiresOn: string | null,
		expiryWarnDays: number,
		formatDate: (date: string) => string
	): string {
		if (!expiresOn) return '<span style="color: var(--theme-readable-faint)">—</span>';
		const days = Date.parse(expiresOn) / 86_400_000 - Math.floor(Date.now() / 86_400_000);
		const dateHtml = `<span style="color: var(--theme-readable-muted)">${escapeHtml(formatDate(expiresOn))}</span>`;
		const advisory = docType === 'passport' && days >= 0 && days <= 180
			? '<span style="color: var(--theme-readable-faint)"> · &lt; 6 mo</span>'
			: '';
		if (days < 0) {
			return `${dateHtml}<span class="badge badge-red badge-compact ml-1.5">Expired</span>`;
		}
		if (days <= expiryWarnDays) {
			return `${dateHtml}<span class="badge badge-amber badge-compact ml-1.5">Expiring soon</span>${advisory}`;
		}
		return `${dateHtml}${advisory}`;
	}
</script>

<script lang="ts">
	import { onDestroy } from 'svelte';
	import { html } from 'gridjs';
	import { goto } from '$app/navigation';
	import GridTable, { type FetchOpts, type GridFilter } from '$lib/components/GridTable.svelte';
	import { buildTableQuery } from '$lib/tableParams';
	import { useDateFormat } from '$lib/dateFormatContext.svelte';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
	const expiryWarnDays = $derived(data.documentExpiryLeadDays ?? 90);
	let grid: GridTable | undefined = $state();
	let tableHost: HTMLDivElement | undefined = $state();
	let deleteError: string | null = $state(null);
	let statusNotice: string | null = $state(null);
	let noticeTimer: ReturnType<typeof setTimeout> | undefined;
	const documentNumbers = new Map<string, string>();
	const revealedIds = new Set<string>();
	let loadVersion = 0;
	let destroyed = false;
	const dateFilters: GridFilter[] = [
		{ id: 'from', label: 'From', type: 'date' },
		{ id: 'to', label: 'To', type: 'date' }
	];

	const { formatDate } = useDateFormat();

	function updateNumberVisibility(button: HTMLButtonElement, number: string, revealed: boolean) {
		const numberText = button.parentElement?.querySelector('[data-doc-number-text]');
		if (numberText) numberText.textContent = revealed ? number : maskDocumentNumber(number);
		button.textContent = revealed ? 'Hide' : 'Reveal';
		button.setAttribute('aria-pressed', String(revealed));
		button.setAttribute('aria-label', revealed ? 'Hide document number' : 'Reveal document number');
	}

	function clearDocumentNumbers() {
		for (const button of tableHost?.querySelectorAll<HTMLButtonElement>('[data-doc-toggle][aria-pressed="true"]') ?? []) {
			const number = documentNumbers.get(button.dataset.rowId ?? '');
			if (number) updateNumberVisibility(button, number, false);
		}
		documentNumbers.clear();
		revealedIds.clear();
	}

	async function handleNumberClick(event: MouseEvent) {
		if (!(event.target instanceof Element)) return;
		const button = event.target.closest<HTMLButtonElement>('button[data-doc-toggle], button[data-doc-copy]');
		const rowId = button?.dataset.rowId;
		if (!button || !rowId) return;
		const number = documentNumbers.get(rowId);
		if (!number) return;
		if (button.hasAttribute('data-doc-toggle')) {
			const revealed = !revealedIds.delete(rowId);
			if (revealed) revealedIds.add(rowId);
			updateNumberVisibility(button, number, revealed);
			return;
		}
		clearTimeout(noticeTimer);
		statusNotice = null;
		deleteError = null;
		try {
			if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
			await navigator.clipboard.writeText(number);
			if (destroyed) return;
			clearTimeout(noticeTimer);
			statusNotice = 'Document number copied.';
			noticeTimer = setTimeout(() => (statusNotice = null), 4000);
		} catch {
			if (!destroyed) deleteError = 'Could not copy document number to clipboard.';
		}
	}

	$effect(() => {
		const host = tableHost;
		host?.addEventListener('click', handleNumberClick);
		return () => host?.removeEventListener('click', handleNumberClick);
	});

	onDestroy(() => {
		destroyed = true;
		clearDocumentNumbers();
		clearTimeout(noticeTimer);
	});

	const columns = [
		{
			id: 'type',
			name: 'Type',
			sort: true,
			formatter: (_cell: unknown, row: Record<string, unknown>) =>
				html(
					`<span style="color: var(--theme-ink)">${escapeHtml(documentTypeLabel(row.type))}</span>`
				)
		},
		{
			id: 'number',
			name: 'Number',
			sort: false,
			formatter: (_cell: unknown, row: Record<string, unknown>) => {
				if (!row.number) return html('<span style="color: var(--theme-readable-faint)">—</span>');
				const rowId = String(row.id);
				const number = revealedIds.has(rowId) ? documentNumbers.get(rowId) : undefined;
				const id = escapeHtml(rowId);
				return html(
					`<span class="inline-flex flex-wrap items-center gap-1">
						<span data-doc-number-text="true" data-row-id="${id}" class="font-mono text-sm" style="color: var(--theme-readable-muted)">${escapeHtml(number ?? row.number)}</span>
						<button type="button" class="btn btn-ghost btn-xs" data-doc-toggle="true" data-row-id="${id}" aria-pressed="${Boolean(number)}" aria-label="${number ? 'Hide' : 'Reveal'} document number">${number ? 'Hide' : 'Reveal'}</button>
						<button type="button" class="btn btn-ghost btn-xs" data-doc-copy="true" data-row-id="${id}" aria-label="Copy document number">Copy</button>
					</span>`
				);
			}
		},
		{
			id: 'issuingAuthority',
			name: 'Issuing authority',
			sort: true,
			formatter: (_cell: unknown, row: Record<string, unknown>) =>
				row.issuingAuthority
					? html(`<span style="color: var(--theme-readable-muted)">${escapeHtml(row.issuingAuthority)}</span>`)
					: html('<span style="color: var(--theme-readable-faint)">—</span>')
		},
		{
			id: 'companionName',
			name: 'Owner',
			sort: false,
			formatter: (_cell: unknown, row: Record<string, unknown>) =>
				row.companionName
					? html(`<span style="color: var(--theme-readable-muted)">${escapeHtml(row.companionName)}</span>`)
					: html('<span style="color: var(--theme-readable-faint)">Me</span>')
		},
		{
			id: 'expiresOn',
			name: 'Expires',
			sort: true,
			formatter: (_cell: unknown, row: Record<string, unknown>) =>
				html(expiryText(row.type, (row.expiresOn as string | null) ?? null, expiryWarnDays, formatDate))
		}
	];

	const actions = [
		{ id: 'edit', label: 'Edit' },
		{
			id: 'delete',
			label: 'Delete',
			variant: 'danger' as const,
			confirm: true,
			confirmTitle: 'Delete document',
			confirmMessage: (row: Record<string, unknown>) =>
				`Delete this ${documentTypeLabel(row.type)}? This cannot be undone.`,
			confirmLabel: 'Delete'
		}
	];

	async function fetchData(opts: FetchOpts) {
		const version = ++loadVersion;
		clearDocumentNumbers();
		const res = await fetch(`/api/travel-documents?${buildTableQuery(opts.url)}`, { cache: 'no-store' });
		if (!res.ok) throw new Error(`Failed to load documents: ${res.status}`);
		const { rows, total }: { rows: Record<string, unknown>[]; total: number } = await res.json().catch(() => {
			throw new Error('Could not read the document list.');
		});
		return {
			rows: rows.map(({ number, ...row }) => {
				if (typeof number !== 'string' || !number.trim()) return row;
				if (!destroyed && version === loadVersion) documentNumbers.set(String(row.id), number);
				return { ...row, number: maskDocumentNumber(number) };
			}),
			total
		};
	}

	async function handleAction(e: Event) {
		deleteError = null;
		const { action, row } = (e as CustomEvent<{ action: string; row: Record<string, unknown> }>).detail;
		if (action === 'edit') {
			goto(`/profile/documents/${row.id}/edit`);
		} else if (action === 'delete') {
			const res = await fetch(`/api/travel-documents/${row.id}`, { method: 'DELETE' });
			if (res.ok) {
				grid?.reload();
			} else {
				const body = await res.json().catch(() => ({ error: 'Delete failed.' }));
				deleteError = body.error ?? 'Delete failed.';
			}
		}
	}
</script>

<header class="page-header">
	<div>
		<h1 class="page-title">Travel documents</h1>
		<p class="page-subtitle">Passports, licenses, visas, and trusted-traveler cards. Expiry highlighted {expiryWarnDays === 0 ? 'when expired' : `when within ${expiryWarnDays} ${expiryWarnDays === 1 ? 'day' : 'days'}`}.</p>
	</div>
</header>

<section class="card mt-8 p-5 sm:p-6">
	{#if statusNotice}<div class="notice notice-success mb-4" role="status">{statusNotice}</div>{/if}
	{#if deleteError}
		<div class="notice notice-error mb-4" role="alert">
			{deleteError}
		</div>
	{/if}
	<div bind:this={tableHost}>
		<GridTable
			bind:this={grid}
			{columns}
			{fetchData}
			{actions}
			filters={dateFilters}
			addHref="/profile/documents/new"
			addLabel="Add document"
			emptyMessage="No travel documents saved yet."
			onaction={handleAction}
		/>
	</div>
</section>
