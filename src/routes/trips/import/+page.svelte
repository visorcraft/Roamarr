<script lang="ts">
	import { enhance, type SubmitFunction } from '$app/forms';
	import Icon from '$lib/components/Icon.svelte';
	import { useDateFormat } from '$lib/dateFormatContext.svelte';

	let { form } = $props();

	const { formatDate } = useDateFormat();
	let submitting = $state(false);
	let previewing = $state(false);

	function submitImport({ formData }: Parameters<SubmitFunction>[0]) {
		previewing = formData.get('dryRun') === 'true';
		submitting = true;
		return async ({ update }: { update: () => Promise<void> }) => {
			try {
				await update();
			} finally {
				submitting = false;
			}
		};
	}
</script>

<header class="page-header">
	<div>
		<a href="/trips" class="back-link"><Icon name="back" class="h-4 w-4" />Back to trips</a>
		<h1 class="page-title">Import trips</h1>
		<p class="page-subtitle">Upload a JSON or CSV file to create trips in bulk.</p>
	</div>
</header>

<section class="card mt-6 p-5 sm:p-6">
	<form method="POST" enctype="multipart/form-data" use:enhance={submitImport} aria-busy={submitting} class="grid gap-4">
		<div class="field">
			<label class="label" for="format">Format</label>
			<select id="format" name="format" class="select" disabled={submitting}>
				<option value="json">JSON</option>
				<option value="csv">CSV</option>
			</select>
		</div>
		<div class="field">
			<label class="label" for="file">File</label>
			<input id="file" name="file" type="file" accept=".json,.csv" class="input" required disabled={submitting} aria-describedby="file-hint" />
			<p id="file-hint" class="field-help">A .json or .csv export. Preview checks the file without saving; Import creates the trips.</p>
		</div>
		<div class="flex flex-wrap gap-2">
			<button type="submit" name="dryRun" value="true" class="btn btn-secondary" disabled={submitting} class:btn-loading={submitting && previewing}>{submitting && previewing ? 'Previewing…' : 'Preview'}</button>
			<button type="submit" name="dryRun" value="false" class="btn btn-primary" disabled={submitting} class:btn-loading={submitting && !previewing}>{submitting && !previewing ? 'Importing…' : 'Import'}</button>
		</div>
	</form>

	{#if form?.error}
		<div class="notice notice-error mt-4" role="alert">{form.error}</div>
	{/if}

	{#if form?.result}
		<div class="notice mt-4 {form.error ? 'notice-error' : form.dryRun ? 'notice-info' : 'notice-success'}">
			<p role="status">
				{form.dryRun ? 'Would import' : 'Imported'} {form.result.imported} trip{form.result.imported === 1 ? '' : 's'} with
				{form.result.segmentCount} segment{form.result.segmentCount === 1 ? '' : 's'}.
			</p>
			{#if form.result.preview?.length}
				<ul class="mt-3 list-inside list-disc text-sm">
					{#each form.result.preview as p}
						<li>
							<strong>{p.name}</strong>{#if p.startDate}{' '}({formatDate(p.startDate)}){/if}
							{#if p.segments.length} — {p.segments.length} segment{p.segments.length === 1 ? '' : 's'}{/if}
						</li>
					{/each}
				</ul>
			{/if}
			{#if form.result.errors.length}
				<p class="mt-2 font-semibold" role="status">{form.result.errors.length} row(s) had errors:</p>
				<ul class="mt-1 list-inside list-disc text-sm">
					{#each form.result.errors as e}
						<li>Row {e.row}, field {e.field}: {e.message}</li>
					{/each}
				</ul>
			{/if}
		</div>
	{/if}
</section>
