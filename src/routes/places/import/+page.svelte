<script lang="ts">
	import { enhance } from '$app/forms';
	import Icon from '$lib/components/Icon.svelte';
	import type { PageData, ActionData } from './$types';
	import { m } from '$lib/paraglide/messages';

	let { data, form }: { data: PageData; form?: ActionData } = $props();
	let previewSubmitting = $state(false);
	let confirmSubmitting = $state(false);

	type PreviewRow = {
		index: number;
		name: string;
		lat: number | null;
		lng: number | null;
		address?: string | null;
		description?: string | null;
		sourceUrl?: string | null;
		categoryGuess?: string | null;
		duplicate: boolean;
		duplicateReason: string | null;
		warnings: string[];
	};

	const preview = $derived((form?.preview ?? null) as PreviewRow[] | null);
	let skipDuplicates = $state(true);
	let included = $state<Set<number>>(new Set());
	const allIncluded = $derived(!!preview?.length && included.size === preview.length);

	$effect(() => {
		if (preview) {
			included = new Set(
				preview.filter((r) => !r.duplicate || !skipDuplicates).map((r) => r.index)
			);
		}
	});

	function toggleRow(index: number) {
		const next = new Set(included);
		if (next.has(index)) next.delete(index);
		else next.add(index);
		included = next;
	}

	function toggleSkipDuplicates() {
		skipDuplicates = !skipDuplicates;
		// The effect above re-derives `included` from the new flag.
	}

	const rowsValue = $derived(
		JSON.stringify(
			(preview ?? []).filter((r) => included.has(r.index)).map((r) => ({
				name: r.name,
				lat: r.lat,
				lng: r.lng,
				address: r.address ?? null,
				description: r.description ?? null,
				sourceUrl: r.sourceUrl ?? null,
				categoryGuess: r.categoryGuess ?? null
			}))
		)
	);

	const duplicateCount = $derived(preview ? preview.filter((r) => r.duplicate).length : 0);
</script>

<header class="page-header">
	<div>
		<a href="/places" class="back-link"><Icon name="back" class="h-4 w-4" />{m.places_import_back()}</a>
		<h1 class="page-title">{m.page_title_places_import()}</h1>
		<p class="page-subtitle">
			{m.places_import_subtitle()}
		</p>
	</div>
</header>

<section class="card mt-6 p-5 sm:p-6">
	<form
		method="POST"
		action="?/preview"
		enctype="multipart/form-data"
		class="grid gap-4"
		aria-busy={previewSubmitting}
		use:enhance={() => {
			previewSubmitting = true;
			return async ({ update }) => {
				await update();
				previewSubmitting = false;
			};
		}}
	>
		<div class="field">
			<label class="label" for="file">{m.places_import_file_label()}</label>
			<input
				id="file"
				name="file"
				type="file"
				accept=".csv,.kml,.kmz,.geojson,.json,.txt"
				class="input"
			/>
			<p class="field-help mt-1">
				{m.places_import_file_help()}
			</p>
		</div>
		<div class="field">
			<label class="label" for="urlList">{m.places_import_urls_label()}</label>
			<textarea
				id="urlList"
				name="urlList"
				class="textarea"
				rows="4"
				placeholder={m.places_import_urls_placeholder()}
			></textarea>
		</div>
		<div class="flex flex-wrap gap-2">
			<button type="submit" class="btn btn-primary" disabled={previewSubmitting} class:btn-loading={previewSubmitting}>
				<Icon name="import" class="h-4 w-4" />{m.places_import_preview_submit()}
			</button>
		</div>
	</form>

	{#if form?.error}
		<div class="notice notice-error mt-4">{form.error}</div>
	{/if}
</section>

{#if preview}
	<section class="card mt-6 p-5 sm:p-6">
		<h2 class="section-title">
			{m.places_import_preview_title({ count: preview.length, source: form?.sourceName ?? '' })}
		</h2>
		<p class="mt-1 muted">
			{m.places_import_duplicates_found({ count: duplicateCount })}
		</p>

		{#if form?.parseWarnings?.length}
			<div class="notice notice-warning mt-3">
				<p class="font-semibold">{m.places_import_parse_warnings({ count: form.parseWarnings.length })}</p>
				<ul class="mt-1 list-inside list-disc text-sm">
					{#each form.parseWarnings.slice(0, 20) as w}
						<li>{w}</li>
					{/each}
					{#if form.parseWarnings.length > 20}
						<li>{m.places_import_parse_warnings_more({ count: form.parseWarnings.length - 20 })}</li>
					{/if}
				</ul>
			</div>
		{/if}

		<div class="mt-4 overflow-x-auto">
			<table class="table">
				<thead>
					<tr>
						<th>
							<input
								type="checkbox"
								class="checkbox"
								aria-label={m.places_import_select_all()}
								checked={allIncluded}
								indeterminate={included.size > 0 && !allIncluded}
								disabled={preview.length === 0}
								onchange={(event) => {
									included = new Set(event.currentTarget.checked ? preview.map((row) => row.index) : []);
								}}
							/>
							{m.places_import_col_include()}
						</th>
						<th>{m.places_import_col_name()}</th>
						<th>{m.places_import_col_coordinates()}</th>
						<th>{m.places_import_col_notes()}</th>
					</tr>
				</thead>
				<tbody>
					{#each preview as row (row.index)}
						<tr>
							<td>
								<input
									type="checkbox"
									class="checkbox"
									checked={included.has(row.index)}
									onchange={() => toggleRow(row.index)}
									aria-label={m.places_import_include_row({ name: row.name })}
								/>
							</td>
							<td>
								<span class="font-medium">{row.name}</span>
								{#if row.address}<span class="block muted">{row.address}</span>{/if}
								{#if row.sourceUrl}
									<a href={row.sourceUrl} target="_blank" rel="noopener noreferrer" class="link text-sm">{m.places_import_source_link()}</a>
								{/if}
							</td>
							<td class="text-sm">
								{#if row.lat != null && row.lng != null}
									{row.lat.toFixed(5)}, {row.lng.toFixed(5)}
								{:else}
									<span class="muted">—</span>
								{/if}
							</td>
							<td class="text-sm">
								{#if row.duplicate}
									<span class="badge badge-compact badge-amber">{m.places_import_duplicate()}</span>
									{#if row.duplicateReason}<span class="block muted">{row.duplicateReason}</span>{/if}
								{/if}
								{#each row.warnings as w}
									<span class="block muted">{w}</span>
								{/each}
							</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</div>

		<form
			method="POST"
			action="?/confirm"
			class="mt-4 flex flex-wrap items-end gap-3"
			aria-busy={confirmSubmitting}
			use:enhance={() => {
				confirmSubmitting = true;
				return async ({ update }) => {
					await update();
					confirmSubmitting = false;
				};
			}}
		>
			<input type="hidden" name="rows" value={rowsValue} />
			<input type="hidden" name="skipDuplicates" value={skipDuplicates ? 'true' : 'false'} />
			<div class="field">
				<label class="label" for="categoryId">{m.places_import_category_label()}</label>
				<select id="categoryId" name="categoryId" class="input">
					<option value="">{m.places_import_category_keep()}</option>
					{#each data.categories as c (c.id)}
						<option value={c.id}>{c.name}</option>
					{/each}
				</select>
			</div>
			<label class="checkbox-label pb-2">
				<input
					type="checkbox"
					class="checkbox"
					checked={skipDuplicates}
					onchange={toggleSkipDuplicates}
				/>
				{m.places_import_skip_duplicates()}
			</label>
			<div class="ml-auto flex flex-wrap items-center gap-2">
				<a href="/places/import" class="btn btn-ghost">{m.places_import_start_over()}</a>
				<button type="submit" class="btn btn-primary" disabled={included.size === 0 || confirmSubmitting} class:btn-loading={confirmSubmitting}>
					{m.places_import_submit({ count: included.size })}
				</button>
			</div>
		</form>
	</section>
{/if}

{#if form?.imported}
	<section class="card mt-6 p-5 sm:p-6">
		<div class="notice {form.imported.errors.length ? 'notice-warning' : 'notice-success'}">
			<p>
				{m.places_import_result_imported({ count: form.imported.created })}
				{#if form.imported.skippedDuplicates > 0}
					{m.places_import_result_skipped({ count: form.imported.skippedDuplicates })}
				{/if}.
			</p>
			{#if form.imported.errors.length}
				<p class="mt-2 font-semibold">{m.places_import_result_failed({ count: form.imported.errors.length })}</p>
				<ul class="mt-1 list-inside list-disc text-sm">
					{#each form.imported.errors as e}
						<li>{m.places_import_result_row_error({ row: e.index + 1, name: e.name, message: e.message })}</li>
					{/each}
				</ul>
			{/if}
		</div>
		<a href="/places" class="btn btn-secondary mt-4">{m.places_import_go_to_places()}</a>
	</section>
{/if}
