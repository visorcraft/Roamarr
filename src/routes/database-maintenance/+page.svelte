<script lang="ts">
	import { enhance, type SubmitFunction } from '$app/forms';

	type MaintenanceAction = 'check' | 'gc' | 'flush' | 'doctor';
	type Operation = {
		action: MaintenanceAction;
		title: string;
		description: string;
		badge: string;
		badgeClass: string;
		buttonClass: string;
		runLabel: string;
		confirmLabel?: string;
	};

	let { form }: {
		form?: {
			action?: MaintenanceAction;
			success?: boolean;
			result?: unknown;
			error?: string;
		};
	} = $props();

	let busyAction = $state<MaintenanceAction | null>(null);
	let confirmChecked = $state<Record<string, boolean>>({});

	function enhanceAction(action: MaintenanceAction): SubmitFunction {
		return () => {
			busyAction = action;
			return async ({ update }) => {
				await update();
				busyAction = null;
			};
		};
	}

	const operations: Operation[] = [
		{
			action: 'check',
			title: 'Check integrity',
			description:
				'Read-only scan of run footer checksums. Result includes total table count plus any tables with integrity issues (healthy DBs report zero issue tables).',
			badge: 'Safe',
			badgeClass: 'badge-green',
			buttonClass: 'btn btn-primary',
			runLabel: 'Run check'
		},
		{
			action: 'gc',
			title: 'Garbage collect',
			description:
				'Checkpoint the live database: flush memtables, compact sorted runs, and drop rotated WAL segments so crash recovery stays small and backups shrink.',
			badge: 'Operational',
			badgeClass: 'badge-amber',
			buttonClass: 'btn btn-primary',
			runLabel: 'Run garbage collection',
			confirmLabel: 'Yes, run garbage collection on the live database'
		},
		{
			action: 'flush',
			title: 'Flush memtables',
			description:
				'Force in-memory writes toward durable storage. Run this before garbage collection if you want old WAL segments to become reclaimable.',
			badge: 'Operational',
			badgeClass: 'badge-amber',
			buttonClass: 'btn btn-primary',
			runLabel: 'Flush memtables',
			confirmLabel: 'Yes, flush memtables now'
		},
		{
			action: 'doctor',
			title: 'Doctor',
			description: 'Drop or quarantine corrupt runs. Only run this after confirming a recent backup.',
			badge: 'Destructive',
			badgeClass: 'badge-red',
			buttonClass: 'btn btn-danger',
			runLabel: 'Run doctor',
			confirmLabel: 'Yes, doctor may drop or quarantine corrupt runs'
		}
	];

	const resultOp = $derived(operations.find((o) => o.action === form?.action) ?? null);
</script>

<header class="page-header">
	<div>
		<h1 class="page-title">Database Maintenance</h1>
		<p class="page-subtitle">Run integrity checks and operational tasks on the database.</p>
	</div>
</header>

<section class="mt-6 grid gap-4 sm:grid-cols-2">
	{#each operations as op (op.action)}
		<form method="POST" action="?/{op.action}" class="card flex flex-col p-5 sm:p-6" use:enhance={enhanceAction(op.action)} aria-busy={busyAction === op.action}>
			<div class="flex items-start justify-between gap-3">
				<h2 class="section-title">{op.title}</h2>
				<span class="badge {op.badgeClass}">{op.badge}</span>
			</div>
			<p class="field-help mt-2">{op.description}</p>
			{#if op.confirmLabel}
				<label class="checkbox-label mt-4 items-start gap-3">
					<input type="checkbox" name="confirmMaintenance" value={op.action} class="checkbox mt-0.5" bind:checked={confirmChecked[op.action]} />
					<span>{op.confirmLabel}</span>
				</label>
			{/if}
			<div class="mt-auto pt-4">
				<button
					type="submit"
					class="{op.buttonClass} w-full sm:w-auto"
					class:btn-loading={busyAction === op.action}
					disabled={busyAction === op.action || Boolean(op.confirmLabel && !confirmChecked[op.action])}
				>
					{op.runLabel}
				</button>
			</div>
		</form>
	{/each}
</section>

{#if form?.action}
	<section class="card mt-6 p-5 sm:p-6" aria-live="polite">
		<h2 class="section-title">Result</h2>
		{#if form.success}
			{@const reportedFailure =
				(form.action === 'check' || form.action === 'doctor') &&
				(form.result as { ok?: unknown } | null)?.ok === false}
			{#if reportedFailure}
				<p class="notice notice-error mt-2" role="alert">
					{resultOp?.title ?? form.action} reported {form.action === 'check' ? 'integrity issues' : 'unresolved issues'}.
				</p>
			{:else}
				<p class="notice notice-success mt-2">{resultOp?.title ?? form.action} completed successfully.</p>
			{/if}
			{#if form.action === 'check' && form.result && typeof form.result === 'object'}
				{@const r = form.result as { ok?: boolean; tableCount?: number; issueTableCount?: number }}
				<p class="field-help mt-2">
					{#if r.ok && (r.issueTableCount ?? 0) === 0}
						Integrity OK — scanned database has {r.tableCount ?? '?'} tables and no integrity issues.
					{:else if r.ok}
						Integrity reported OK with {r.issueTableCount} table(s) listed under issues (of {r.tableCount ?? '?'} total).
					{:else}
						Integrity check failed — {r.issueTableCount ?? 0} table(s) with issues of {r.tableCount ?? '?'} total.
					{/if}
				</p>
			{/if}
			{#if form.action === 'doctor' && form.result && typeof form.result === 'object'}
				{@const d = form.result as { ok?: boolean; quarantinedCount?: number }}
				<p class="field-help mt-2">
					Doctor {d.ok ? 'OK' : 'reported unresolved issues'} — ok {d.ok === true ? 'true' : 'false'}, quarantined {d.quarantinedCount ?? 0}.
				</p>
			{/if}
			<pre class="md-code-block mt-2">{JSON.stringify(form.result, null, 2)}</pre>
		{:else}
			<p class="notice notice-error mt-2" role="alert">{form.error}</p>
		{/if}
	</section>
{/if}
