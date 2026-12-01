<script lang="ts">
	import { Grid, html } from 'gridjs';
	import { m } from '$lib/paraglide/messages';
	import ConfirmModal from './ConfirmModal.svelte';

	export interface GridColumn {
		id: string;
		name: string;
		width?: string;
		formatter?: (cell: unknown, row: Record<string, unknown>) => string | ReturnType<typeof html>;
		sort?: boolean;
	}

	export interface GridAction {
		id: string;
		label: string;
		confirmLabel?: string;
		variant?: 'primary' | 'danger' | 'ghost';
		confirm?: boolean;
		confirmTitle?: string;
		confirmMessage?: (row: Record<string, unknown>) => string;
	}

	export interface GridFilter {
		id: string;
		label: string;
		type?: 'text' | 'date';
		placeholder?: string;
		value?: string;
	}

	function escapeHtml(value: unknown): string {
		return String(value)
			.replace(/&/g, '&amp;')
			.replace(/</g, '&lt;')
			.replace(/>/g, '&gt;')
			.replace(/"/g, '&quot;')
			.replace(/'/g, '&#39;');
	}

	export interface FetchOpts {
		url: {
			page?: number;
			limit?: number;
			search?: string;
			sort?: string;
			dir?: 'asc' | 'desc';
			from?: string;
			to?: string;
			[key: string]: string | number | undefined;
		};
	}

	interface Props {
		columns: GridColumn[];
		fetchData: (opts: FetchOpts) => Promise<{ rows: Record<string, unknown>[]; total: number }>;
		actions?: GridAction[];
		pageSize?: number;
		filters?: GridFilter[];
		addHref?: string;
		addLabel?: string;
		emptyMessage?: string;
		getRowId?: (row: Record<string, unknown>) => unknown;
		onadd?: () => void;
		onaction?: (e: CustomEvent<{ action: string; row: Record<string, unknown> }>) => void;
		onquerychange?: (e: CustomEvent<Record<string, string>>) => void;
	}

	let {
		columns,
		fetchData,
		actions = [],
		pageSize = 10,
		filters = [],
		addHref,
		addLabel = m.grid_table_add(),
		emptyMessage = m.grid_table_empty(),
		getRowId = (row: Record<string, unknown>) => row.id,
		onadd,
		onaction,
		onquerychange
	}: Props = $props();

	let wrapper: HTMLDivElement | undefined = $state();
	let pendingAction: { action: string; row: Record<string, unknown> } | null = $state(null);
	// Restore each page/table preference before Grid.js mounts.
	let selectedPageSize = $state(10);
	let pageSizeStorageKey = '';
	let searchInput = $state('');
	let searchTerm = '';
	let filterValues = $state<Record<string, string>>({});
	let searchTimer: ReturnType<typeof setTimeout> | undefined;
	const rowById = new Map<string, Record<string, unknown>>();
	const pageSizeOptions = $derived([...new Set([5, 10, 25, 50, 100, pageSize])].sort((a, b) => a - b));

	const actionColumn = $derived(
		actions.length
			? {
					id: '__actions',
					name: m.grid_table_actions(),
					width: '136px',
					sort: false,
					data: (row: Record<string, unknown>) => row,
					formatter: (_cell: unknown, row: Record<string, unknown>) => {
						const rowId = rowKey(row);
						const options = actions
							.map(
								(a) =>
									`<option value="${escapeHtml(a.id)}">${escapeHtml(a.label)}</option>`
							)
							.join('');
						return html(
							`<select class="select select-compact grid-table-action-select" aria-label="${escapeHtml(m.grid_table_actions())}" data-grid-action-select="true" data-row-id="${escapeHtml(rowId)}"><option value="" selected>${escapeHtml(m.grid_table_actions())}</option>${options}</select>`
						);
					}
				}
			: null
	);

	function rowKey(row: Record<string, unknown>) {
		const id = getRowId(row);
		return id == null ? '' : String(id);
	}

	function wrapFormatter<T extends GridColumn>(col: T): T {
		if (!col.formatter) return col;
		const original = col.formatter;
		return {
			...col,
			data: (row: Record<string, unknown>) => row,
			formatter: (cell: unknown, _row: unknown) => {
				const row = (cell ?? _row) as Record<string, unknown>;
				return original(row, row);
			}
		} as T;
	}

	const gridColumns = $derived(
		(actionColumn ? [...columns, actionColumn] : columns).map((col) => {
			const next: any = { ...col, sort: col.sort === true ? {} : false };
			return wrapFormatter(next);
		})
	);

	let grid: any;
	let paginationObserver: MutationObserver | undefined;

	export function reload() {
		grid?.updateConfig({ server: serverConfig() }).forceRender();
		schedulePageSizeControlInstall();
	}

	async function loadData(opts: FetchOpts) {
		const res = await fetchData(opts);
		rowById.clear();
		for (const r of res.rows) {
			const id = rowKey(r);
			if (id) rowById.set(id, r);
		}
		schedulePageSizeControlInstall();
		return { data: res.rows, total: res.total };
	}

	function serverConfig() {
		return {
			url: queryParams(),
			data: loadData
		};
	}

	function queryParams() {
		const params: Record<string, string> = {};
		if (searchTerm) params.search = searchTerm;
		for (const filter of filters) {
			const value = filterValues[filter.id]?.trim();
			if (value) params[filter.id] = value;
		}
		return params;
	}

	function notifyQueryChange() {
		const detail = queryParams();
		const event = new CustomEvent('querychange', { detail, bubbles: true });
		wrapper?.dispatchEvent(event);
		onquerychange?.(event);
	}

	function paginationConfig() {
		return {
			limit: selectedPageSize,
			server: {
				url: (prev: Record<string, unknown>, page: number, limit: number) => {
					prev.page = page;
					prev.limit = limit;
					return prev;
				}
			}
		};
	}

	function setPageSize(value: number) {
		selectedPageSize = value;
		try {
			localStorage.setItem(pageSizeStorageKey, String(value));
		} catch {
			// Table controls still work when browser storage is unavailable.
		}
		grid?.updateConfig({ pagination: paginationConfig() }).forceRender();
		schedulePageSizeControlInstall();
	}

	function applyTableQuery() {
		searchTerm = searchInput.trim();
		grid?.updateConfig({ server: serverConfig(), pagination: paginationConfig() }).forceRender();
		notifyQueryChange();
		schedulePageSizeControlInstall();
	}

	function handleSearchInput(e: Event) {
		searchInput = (e.currentTarget as HTMLInputElement).value;
		if (searchTimer) clearTimeout(searchTimer);
		if (!searchInput.trim()) {
			applyTableQuery();
			return;
		}
		searchTimer = setTimeout(applyTableQuery, 250);
	}

	function handleFilterInput(e: Event, filter: GridFilter) {
		filterValues = { ...filterValues, [filter.id]: (e.currentTarget as HTMLInputElement).value };
		if (searchTimer) clearTimeout(searchTimer);
		searchTimer = setTimeout(applyTableQuery, filter.type === 'date' ? 0 : 250);
	}

	function schedulePageSizeControlInstall() {
		queueMicrotask(installPageSizeControl);
	}

	function installPageSizeControl() {
		const container = wrapper;
		const observer = paginationObserver;
		const pagination = container?.querySelector('.gridjs-pagination');
		if (!container || !observer || !pagination) return;
		observer.disconnect();
		try {
			updatePaginationControls(pagination);
		} finally {
			observer.observe(container, { childList: true, characterData: true, subtree: true });
		}
	}

	function updatePaginationControls(pagination: Element) {
		formatPaginationSummary(pagination);
		let control = pagination.querySelector('.grid-table-page-size');
		if (!control) {
			control = document.createElement('label');
			control.className = 'grid-table-page-size';
			const label = document.createElement('span');
			label.textContent = m.grid_table_rows();
			const select = document.createElement('select');
			select.className = 'select select-compact grid-table-page-size-select';
			select.dataset.gridPageSize = 'true';
			control.append(label, select);
		}
		const select = control.querySelector('select') as HTMLSelectElement;
		if (Array.from(select.options, (option) => option.value).join() !== pageSizeOptions.join()) {
			select.replaceChildren(...pageSizeOptions.map((option) => new Option(String(option))));
		}
		select.value = String(selectedPageSize);
		const summary = pagination.querySelector('.gridjs-summary');
		const pages = pagination.querySelector('.gridjs-pages');
		const before = summary?.nextSibling ?? pages;
		if (before !== control && (control.parentNode !== pagination || control.nextSibling !== before)) {
			pagination.insertBefore(control, before);
		}

		const prev = pagination.querySelector('.gridjs-pages-button-prev');
		const next = pagination.querySelector('.gridjs-pages-button-next');
		const previousLabel = m.grid_table_previous_page();
		const nextLabel = m.grid_table_next_page();
		prev?.setAttribute('aria-label', previousLabel);
		prev?.setAttribute('title', previousLabel);
		next?.setAttribute('aria-label', nextLabel);
		next?.setAttribute('title', nextLabel);
	}

	function formatPaginationSummary(pagination: Element) {
		const summary = pagination.querySelector('.gridjs-summary');
		if (!summary) return;
		const showing = `${m.grid_table_showing()} `;
		const of = m.grid_table_of();
		const text = summary.textContent.replace(/\s+/g, ' ').trim();
		if (!text.startsWith(showing)) return;
		const match = text.slice(showing.length).match(/^(\d+)(?: to | *- *)(\d+) (.+?) (\d+)/i);
		if (!match) return;
		const [, from, to, separator, total] = match;
		if (separator !== of || summary.textContent === `${showing}${from}-${to} ${of} ${total}`) return;
		if (summary.children.length === 3 && Array.from(summary.children).every((el) => el.tagName === 'B')) {
			// Keep Grid.js's nodes in place so it can update the counts on page changes.
			const labels = [showing, '-', ` ${of} `, ''];
			let part = 0;
			for (const node of summary.childNodes) {
				if (node.nodeType === Node.ELEMENT_NODE) part++;
				else if (node.nodeType === Node.TEXT_NODE) {
					node.textContent = labels[part];
					labels[part] = '';
				}
			}
			return;
		}
		summary.replaceChildren(
			document.createTextNode(showing),
			Object.assign(document.createElement('b'), { textContent: `${from}-${to}` }),
			document.createTextNode(` ${of} `),
			Object.assign(document.createElement('b'), { textContent: total })
		);
	}

	$effect(() => {
		selectedPageSize = pageSize;
		pageSizeStorageKey = `roamarr:table-rows:${window.location.pathname}:${columns.map((column) => column.id).join(',')}`;
		try {
			const saved = Number(localStorage.getItem(pageSizeStorageKey));
			if (pageSizeOptions.includes(saved)) selectedPageSize = saved;
		} catch {
			// Use the prop default when browser storage is unavailable.
		}
	});

	$effect(() => {
		filterValues = Object.fromEntries(filters.map((filter) => [filter.id, filter.value ?? '']));
	});

	$effect(() => {
		const container = wrapper;
		if (!container) return;
		let cancelled = false;
		let gridInstance: any;
		const observer = new MutationObserver(installPageSizeControl);
		observer.observe(container, { childList: true, characterData: true, subtree: true });
		paginationObserver = observer;
		container.addEventListener('click', handleClick);
		container.addEventListener('change', handleChange);

		queueMicrotask(() => {
			if (cancelled) return;

			gridInstance = new Grid({
				columns: gridColumns,
				className: {
					container: 'gridjs-container grid-host',
					thead: 'gridjs-thead',
					th: 'gridjs-th',
					tr: 'gridjs-tr',
					td: 'gridjs-td',
					tbody: 'gridjs-tbody',
					table: 'gridjs-table',
					header: 'gridjs-header',
					footer: 'gridjs-footer',
					search: 'gridjs-search',
					sort: 'gridjs-sort',
					pagination: 'gridjs-pagination',
					paginationSummary: 'gridjs-summary',
					paginationButton: 'gridjs-pages-button',
					paginationButtonCurrent: 'gridjs-currentPage',
					paginationButtonNext: 'gridjs-pages-button-next',
					paginationButtonPrev: 'gridjs-pages-button-prev',
					loading: 'gridjs-loading',
					notfound: 'gridjs-notfound',
					error: 'gridjs-error'
				},
				language: {
					noRecordsFound: emptyMessage,
					pagination: {
						previous: '‹',
						next: '›',
						showing: m.grid_table_showing(),
						to: '-',
						of: m.grid_table_of(),
						results: '\u00a0'
					}
				},
				server: serverConfig(),
				sort: {
					multiColumn: false,
					server: {
						url: (
							prev: Record<string, unknown>,
							cols: { index: number; direction: 1 | -1 }[]
						) => {
							const c = cols[0];
							const col = c ? gridColumns[c.index] : undefined;
							if (c && col?.sort && col.id !== '__actions') {
								prev.sort = col.id;
								prev.dir = c.direction === 1 ? 'asc' : 'desc';
							} else {
								delete prev.sort;
								delete prev.dir;
							}
							return prev;
						}
					}
				},
				pagination: paginationConfig()
			} as any).render(container);
			grid = gridInstance;
			schedulePageSizeControlInstall();
		});

		return () => {
			cancelled = true;
			observer.disconnect();
			paginationObserver = undefined;
			gridInstance?.destroy();
			grid = undefined;
			if (searchTimer) clearTimeout(searchTimer);
			container.removeEventListener('click', handleClick);
			container.removeEventListener('change', handleChange);
		};
	});

	function dispatchAction(detail: { action: string; row: Record<string, unknown> }) {
		const event = new CustomEvent('action', { detail, bubbles: true });
		wrapper?.dispatchEvent(event);
		onaction?.(event);
	}

	function handleClick(e: MouseEvent) {
		const target = e.target as HTMLElement;
		const button = target.closest('[data-action]') as HTMLElement | null;
		if (button) triggerAction(button.dataset.action, button.dataset.rowId);
	}

	function triggerAction(actionId: string | undefined, rowIdRaw: string | undefined) {
		if (!actionId || !rowIdRaw) return;
		const row = rowById.get(String(rowIdRaw));
		if (!row) return;
		const action = actions.find((a) => a.id === actionId);
		if (!action) return;

		if (action.confirm) {
			pendingAction = { action: actionId, row };
		} else {
			dispatchAction({ action: actionId, row });
		}
	}

	function handleChange(e: Event) {
		const target = e.target as HTMLElement;
		const actionSelect = target.closest('[data-grid-action-select]') as HTMLSelectElement | null;
		if (actionSelect) {
			triggerAction(actionSelect.value, actionSelect.dataset.rowId);
			actionSelect.value = '';
			return;
		}
		const select = target.closest('[data-grid-page-size]') as HTMLSelectElement | null;
		if (select) setPageSize(Number(select.value));
	}

	function confirmAction() {
		if (pendingAction) {
			dispatchAction(pendingAction);
			pendingAction = null;
		}
	}

	function getPendingAction() {
		return pendingAction as { action: string; row: Record<string, unknown> } | null;
	}

	const pendingConfirmTitle = $derived(
		(() => {
			const pa = getPendingAction();
			if (!pa) return '';
			const action = actions.find((a) => a.id === pa.action);
			return action?.confirmTitle ?? m.common_confirm();
		})()
	);

	const pendingConfirmMessage = $derived(
		(() => {
			const pa = getPendingAction();
			if (!pa) return '';
			const action = actions.find((a) => a.id === pa.action);
			return action?.confirmMessage?.(pa.row) ?? m.common_confirm_title();
		})()
	);

	const pendingConfirmLabel = $derived(
		(() => {
			const pa = getPendingAction();
			if (!pa) return m.common_confirm();
			const action = actions.find((a) => a.id === pa.action);
			return action?.confirmLabel ?? action?.label ?? m.common_confirm();
		})()
	);

	const pendingConfirmVariant = $derived(
		(() => {
			const pa = getPendingAction();
			if (!pa) return 'danger' as const;
			const action = actions.find((a) => a.id === pa.action);
			return action?.variant === 'primary' ? ('primary' as const) : ('danger' as const);
		})()
	);
</script>

<div class="space-y-4">
	<div class="grid-table-toolbar flex flex-wrap items-end justify-start gap-3">
		<label class="gridjs-search grid-table-search">
			<span class="label">{m.grid_table_search()}</span>
			<input
				type="search"
				value={searchInput}
				placeholder={m.grid_table_search()}
				aria-label={m.grid_table_search_label()}
				class="input gridjs-search-input"
				oninput={handleSearchInput}
			/>
		</label>
		{#each filters as filter (filter.id)}
			<label class="grid-table-filter">
				<span class="label">{filter.label}</span>
				<input
					type={filter.type ?? 'text'}
					value={filterValues[filter.id] ?? ''}
					placeholder={filter.placeholder ?? ''}
					aria-label={filter.label}
					class="gridjs-search-input grid-table-filter-input{filter.type === 'date' ? ' input' : ''}"
					oninput={(e) => handleFilterInput(e, filter)}
					onchange={(e) => handleFilterInput(e, filter)}
				/>
			</label>
		{/each}
		{#if addHref}
			<a href={addHref} class="btn btn-primary">{addLabel}</a>
		{:else if onadd}
			<button type="button" class="btn btn-primary" onclick={onadd}>{addLabel}</button>
		{/if}
	</div>
	<div bind:this={wrapper} class="grid-table-wrapper"></div>
</div>

<ConfirmModal
	open={pendingAction !== null}
	title={pendingConfirmTitle}
	message={pendingConfirmMessage}
	confirmLabel={pendingConfirmLabel}
	variant={pendingConfirmVariant}
	onconfirm={confirmAction}
	oncancel={() => (pendingAction = null)}
/>
