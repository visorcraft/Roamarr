<script lang="ts">
	let { form }: { form?: { error?: string } } = $props();
	let confirmed = $state(false);
</script>

<h1 class="page-title">Seed Demo Data</h1>
<p class="page-subtitle max-w-3xl">
	Replaces prior demo records and the demo.traveler@example.com sample account with a small dataset: a tagged demo trip, a shared sample trip, a demo card, an insurance policy, and a loyalty program. Real trips on this account and other real user accounts stay intact.
</p>

{#if form?.error}<p class="notice notice-error mt-4">{form.error}</p>{/if}

<form method="POST" class="mt-6">
	<label class="checkbox-label items-start gap-3">
		<input type="checkbox" name="confirmSeed" value="seed" bind:checked={confirmed} class="checkbox mt-0.5" />
		<span>I understand this replaces prior demo records and the demo.traveler@example.com sample account, and leaves my real trips and other real user accounts intact.</span>
	</label>
	<div class="mt-4">
		<button type="submit" class="btn btn-danger" disabled={!confirmed}>Seed Demo Data</button>
	</div>
</form>
