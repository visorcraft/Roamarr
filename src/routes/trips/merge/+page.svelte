<script lang="ts">
	import { goto } from '$app/navigation';
	import ConfirmButton from '$lib/components/ConfirmButton.svelte';
	import CancelButton from '$lib/components/CancelButton.svelte';
	import Icon from '$lib/components/Icon.svelte';
	let { data, form } = $props();
	let isDirty = $state(false);
</script>

<header class="page-header">
	<div>
		<a href="/trips" class="back-link"><Icon name="back" class="h-4 w-4" />Back to trips</a>
		<h1 class="page-title">Merge trips</h1>
		<p class="page-subtitle">Move everything from one trip into another, then delete the donor.</p>
	</div>
</header>
{#if form?.error}<p class="notice notice-error mt-4" role="alert">{form.error}</p>{/if}

<form method="POST" class="card mt-6 space-y-5 p-5 sm:p-6" oninput={() => (isDirty = true)}>
	<div class="field">
		<label class="label" for="donorId">Donor trip</label>
		<select id="donorId" name="donorId" class="input" required><option value="">Choose donor</option>{#each data.trips as trip}<option value={trip.id}>{trip.name}</option>{/each}</select>
		<p class="field-help">This trip is deleted after its contents move.</p>
	</div>
	<div class="field">
		<label class="label" for="recipientId">Recipient trip</label>
		<select id="recipientId" name="recipientId" class="input" required><option value="">Choose recipient</option>{#each data.trips as trip}<option value={trip.id}>{trip.name}</option>{/each}</select>
		<p class="field-help">This trip remains.</p>
	</div>
	<div class="flex justify-end gap-2">
		<CancelButton dirty={isDirty} onConfirm={() => goto('/trips')}>Cancel</CancelButton>
		<ConfirmButton class="btn btn-danger" message="Merge these trips? The donor trip will be deleted.">Merge trips</ConfirmButton>
	</div>
</form>
