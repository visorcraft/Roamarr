<script lang="ts">
	import { html } from 'gridjs';
	import { invalidateAll } from '$app/navigation';
	import { applyAction, deserialize } from '$app/forms';
	import GridTable, { type FetchOpts } from '$lib/components/GridTable.svelte';
	import { formatFileSize } from '$lib/fileSize';
	import { escapeHtml } from '$lib/escapeHtml';
	import { m } from '$lib/paraglide/messages';

	export interface TripDocumentRow {
		id: number;
		label?: string | null;
		filename: string;
		contentType?: string | null;
		sizeBytes: number;
		segmentId?: number | null;
		notes?: string | null;
		createdAt?: string | Date | null;
	}

	let {
		tripId,
		documents = [],
		canEdit = false,
		pageSize = 5,
		showScope = true,
		/** Name + Size only (e.g. selected-segment sidebar). */
		compact = false,
		segmentTitles = {},
		emptyMessage = m.trip_documents_empty()
	}: {
		tripId: number;
		documents?: TripDocumentRow[];
		canEdit?: boolean;
		pageSize?: number;
		/** Show Whole trip / segment title column. */
		showScope?: boolean;
		compact?: boolean;
		segmentTitles?: Record<number, string>;
		emptyMessage?: string;
	} = $props();

	let grid: { reload: () => void } | undefined = $state();
	let editingId = $state<number | null>(null);
	let editLabel = $state('');
	let editNotes = $state('');
	let editSegmentId = $state('');

	function scopeLabel(segmentId: number | null | undefined): string {
		if (segmentId == null) return m.trip_documents_whole_trip();
		return segmentTitles[segmentId] ?? m.trip_documents_segment_fallback({ id: segmentId });
	}

	function compareValue(row: Record<string, unknown>, key: string): string {
		if (key === 'sizeBytes') return String(Number(row.sizeBytes ?? 0)).padStart(12, '0');
		if (key === 'scope') return scopeLabel(row.segmentId as number | null).toLowerCase();
		if (key === 'name') return String(row.label || row.filename || '').toLowerCase();
		return String(row[key] ?? '').toLowerCase();
	}

	const columns = $derived([
		{
			id: 'name',
			name: m.trip_documents_col_name(),
			sort: true,
			formatter: (_cell: unknown, row: Record<string, unknown>) => {
				const id = Number(row.id);
				const label = escapeHtml(String(row.label || row.filename || m.trip_documents_file_fallback()));
				const notes =
					!compact && typeof row.notes === 'string' && row.notes.length > 0
						? `<span class="block text-xs" style="color: var(--theme-readable-muted)">${escapeHtml(String(row.notes))}</span>`
						: '';
				return html(
					`<a href="/trips/${tripId}/documents/${id}" target="_blank" rel="noopener noreferrer" class="link">${label}</a>${notes}`
				);
			}
		},
		...(!compact && showScope
			? [
					{
						id: 'scope',
						name: m.trip_documents_col_scope(),
						sort: true,
						formatter: (_cell: unknown, row: Record<string, unknown>) =>
							html(
								`<span style="color: var(--theme-readable-muted)">${escapeHtml(scopeLabel(row.segmentId as number | null))}</span>`
							)
					}
				]
			: []),
		...(!compact
			? [
					{
						id: 'contentType',
						name: m.trip_documents_col_type(),
						sort: true,
						formatter: (_cell: unknown, row: Record<string, unknown>) =>
							html(
								`<span style="color: var(--theme-readable-muted)">${escapeHtml(String(row.contentType ?? '—'))}</span>`
							)
					}
				]
			: []),
		{
			id: 'sizeBytes',
			name: m.trip_documents_col_size(),
			sort: true,
			formatter: (_cell: unknown, row: Record<string, unknown>) =>
				html(
					`<span class="font-mono text-sm" style="color: var(--theme-readable-muted)">${escapeHtml(formatFileSize(Number(row.sizeBytes ?? 0)))}</span>`
				)
		}
	]);

	// Compact sidebar: open via the name link; manage/delete on Documents tab or Edit.
	const actions = $derived(
		compact
			? []
			: canEdit
				? [
						{
							id: 'open',
							label: m.trip_documents_action_open()
						},
						{
							id: 'edit',
							label: m.trip_documents_action_edit()
						},
						{
							id: 'delete',
							label: m.trip_documents_action_delete(),
							variant: 'danger' as const,
							confirm: true,
							confirmTitle: m.trip_documents_delete_title(),
							confirmMessage: (row: Record<string, unknown>) =>
								m.trip_documents_delete_confirm({ name: String(row.label || row.filename || m.trip_documents_unnamed_file()) }),
							confirmLabel: m.trip_documents_action_delete()
						}
					]
				: [
						{
							id: 'open',
							label: m.trip_documents_action_open()
						}
					]
	);

	async function fetchData(opts: FetchOpts) {
		const search = String(opts.url.search ?? '')
			.trim()
			.toLowerCase();
		const sort = opts.url.sort ? String(opts.url.sort) : null;
		const dir = opts.url.dir === 'desc' ? -1 : 1;
		// Grid.js server pagination is 0-based (see VisitedPlacePage / GridTable).
		const page = Number(opts.url.page ?? 0) || 0;
		const limit = Number(opts.url.limit ?? pageSize) || pageSize;

		let rows: Record<string, unknown>[] = documents.map((d) => ({
			id: d.id,
			label: d.label,
			filename: d.filename,
			contentType: d.contentType,
			sizeBytes: d.sizeBytes,
			segmentId: d.segmentId ?? null,
			notes: d.notes,
			createdAt: d.createdAt
		}));

		if (search) {
			rows = rows.filter((row) =>
				['name', 'filename', 'label', 'contentType', 'scope', 'notes'].some((key) => {
					if (key === 'name') return compareValue(row, 'name').includes(search);
					if (key === 'scope') return compareValue(row, 'scope').includes(search);
					return compareValue(row, key).includes(search);
				})
			);
		}

		if (sort) {
			rows = [...rows].sort((a, b) => {
				if (sort === 'sizeBytes') {
					return (Number(a.sizeBytes) - Number(b.sizeBytes)) * dir;
				}
				return compareValue(a, sort).localeCompare(compareValue(b, sort)) * dir;
			});
		}

		const total = rows.length;
		const start = Math.max(0, page) * Math.max(1, limit);
		return { rows: rows.slice(start, start + limit), total };
	}

	async function handleAction(e: Event) {
		const { action, row } = (e as CustomEvent<{ action: string; row: Record<string, unknown> }>)
			.detail;
		const id = Number(row.id);
		if (!Number.isFinite(id)) return;
		if (action === 'open') {
			window.open(`/trips/${tripId}/documents/${id}`, '_blank', 'noopener,noreferrer');
			return;
		}
		if (action === 'edit' && canEdit && !compact) {
			editingId = id;
			editLabel = String(row.label ?? '');
			editNotes = typeof row.notes === 'string' ? row.notes : '';
			editSegmentId = row.segmentId == null ? '' : String(row.segmentId);
			return;
		}
		if (action === 'delete' && canEdit) {
			// Fetch POST (no nested <form>) so this table works inside SegmentEditForm.
			const body = new FormData();
			body.set('documentId', String(id));
			const res = await fetch(`/trips/${tripId}?/deleteTripDocument`, {
				method: 'POST',
				body,
				headers: { accept: 'application/json', 'x-sveltekit-action': 'true' }
			});
			const result = deserialize(await res.text());
			if (result.type === 'success' || result.type === 'redirect') {
				await invalidateAll();
				if (result.type === 'redirect') {
					// Stay on the trip page; invalidateAll refreshes the document list.
				} else {
					await applyAction(result);
				}
				queueMicrotask(() => grid?.reload());
			} else if (result.type === 'failure' || result.type === 'error') {
				await applyAction(result);
			}
		}
	}

	function cancelDocumentEdit() {
		editingId = null;
	}

	async function saveDocumentEdit() {
		if (editingId == null) return;
		const body = new FormData();
		body.set('documentId', String(editingId));
		body.set('label', editLabel);
		body.set('notes', editNotes);
		body.set('segmentId', editSegmentId);
		body.set('redirectTo', `/trips/${tripId}?tab=documents#documents`);
		const res = await fetch(`/trips/${tripId}?/updateTripDocument`, {
			method: 'POST',
			body,
			headers: { accept: 'application/json', 'x-sveltekit-action': 'true' }
		});
		const result = deserialize(await res.text());
		if (result.type === 'success' || result.type === 'redirect') {
			editingId = null;
			await invalidateAll();
			queueMicrotask(() => grid?.reload());
		} else if (result.type === 'failure' || result.type === 'error') {
			await applyAction(result);
		}
	}

	// Reload when the document list changes (after upload/delete invalidate).
	$effect(() => {
		void documents;
		void documents.length;
		queueMicrotask(() => grid?.reload());
	});
</script>

<div class="trip-documents-table">
	{#if !compact && canEdit && editingId != null}
		<div class="subpanel mb-3 space-y-2" role="dialog" aria-label={m.trip_documents_edit_title()}>
			<p class="text-sm font-medium">{m.trip_documents_edit_title()}</p>
			<label class="field">
				<span class="label">{m.trip_documents_field_label()}</span>
				<input class="input text-sm" bind:value={editLabel} aria-label={m.trip_documents_field_label()} />
			</label>
			<label class="field">
				<span class="label">{m.trip_documents_field_scope()}</span>
				<select class="input text-sm" bind:value={editSegmentId} aria-label={m.trip_documents_field_scope()}>
					<option value="">{m.trip_documents_whole_trip()}</option>
					{#each Object.entries(segmentTitles) as [id, title] (id)}
						<option value={id}>{title}</option>
					{/each}
					{#if editSegmentId && segmentTitles[Number(editSegmentId)] == null}
						<option value={editSegmentId}>{m.trip_documents_segment_fallback({ id: Number(editSegmentId) })}</option>
					{/if}
				</select>
			</label>
			<label class="field">
				<span class="label">{m.trip_documents_field_notes()}</span>
				<textarea class="textarea text-sm" rows="3" bind:value={editNotes} aria-label={m.trip_documents_field_notes()}></textarea>
			</label>
			<div class="flex justify-end gap-2">
				<button type="button" class="btn btn-ghost btn-sm" onclick={cancelDocumentEdit}>{m.trip_documents_action_cancel()}</button>
				<button type="button" class="btn btn-primary btn-sm" onclick={saveDocumentEdit}>{m.trip_documents_action_save()}</button>
			</div>
		</div>
	{/if}
	<GridTable
		bind:this={grid}
		{columns}
		{fetchData}
		{actions}
		{pageSize}
		{emptyMessage}
		onaction={handleAction}
	/>
</div>
