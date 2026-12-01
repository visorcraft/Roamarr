<script lang="ts">
	import { enhance } from '$app/forms';

	let { form }: { form?: { error?: string } } = $props();
	let confirmed = $state(false);
	let busy = $state(false);

	const enhanceSeed: NonNullable<Parameters<typeof enhance>[1]> = () => {
		busy = true;
		return async ({ update }) => {
			await update();
			busy = false;
		};
	};
</script>

<header class="page-header">
	<div>
		<h1 class="page-title">Seed Demo Data</h1>
		<p class="page-subtitle max-w-3xl">
			Replaces prior demo records and the demo.traveler@example.com sample account with a small dataset: a tagged demo trip, a shared sample trip, a demo card, an insurance policy, and a loyalty program. Real trips on this account and other real user accounts stay intact.
		</p>
	</div>
</header>

{#if form?.error}<p class="notice notice-error mt-4" role="alert">{form.error}</p>{/if}

<section class="card mt-6 p-5 sm:p-6">
	<form method="POST" use:enhance={enhanceSeed} aria-busy={busy}>
		<label class="checkbox-label items-start gap-3">
			<input type="checkbox" name="confirmSeed" value="seed" bind:checked={confirmed} class="checkbox mt-0.5" />
			<span>I understand this replaces prior demo records and the demo.traveler@example.com sample account, and leaves my real trips and other real user accounts intact.</span>
		</label>
		<div class="mt-4">
			<button type="submit" class="btn btn-danger" class:btn-loading={busy} disabled={!confirmed || busy}>Seed Demo Data</button>
		</div>
	</form>
</section>
