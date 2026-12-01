<script lang="ts">
	import { enhance } from '$app/forms';
	import CancelButton from '$lib/components/CancelButton.svelte';
	import ConfirmButton from '$lib/components/ConfirmButton.svelte';
	import Icon from '$lib/components/Icon.svelte';

	let { data, form } = $props();
	let editingSubmitting = $state(false);
	let addingSubmitting = $state(false);
	let editingContactId = $state<number | null>(null);
	let dirtyContactIds = $state<Record<number, boolean>>({});
</script>

<header class="page-header">
	<div>
		<h1 class="page-title">Emergency contacts</h1>
		<p class="page-subtitle">People to reach in case of an emergency.</p>
	</div>
</header>

{#if form?.error}<p class="notice notice-error mt-6" role="alert">{form.error}</p>{/if}

<section class="card mt-6 p-5 sm:p-6">
	{#if data.emergencyContacts.length}
		<ul class="list-stack">
			{#each data.emergencyContacts as contact (contact.id)}
				<li class="list-item">
					{#if editingContactId === contact.id}
						<form
							method="POST"
							action="?/updateEmergencyContact"
							use:enhance={() => {
								editingSubmitting = true;
								return async ({ update, result }) => {
									try {
										await update();
										if (result.type === 'success' || result.type === 'redirect') editingContactId = null;
									} finally {
										editingSubmitting = false;
									}
								};
							}}
							class="grid gap-3 sm:grid-cols-2"
							oninput={() => (dirtyContactIds[contact.id] = true)}
							aria-busy={editingSubmitting}
						>
							<input type="hidden" name="id" value={contact.id} />
							<div class="field">
								<label class="label" for={`ec-name-${contact.id}`}>Name</label>
								<input id={`ec-name-${contact.id}`} name="name" value={contact.name} class="input" required />
								{#if form?.formAction === 'update' && (form?.contactId == null || form.contactId === contact.id) && form?.errors?.name}
									<p class="field-error">{form.errors.name}</p>
								{/if}
							</div>
							<div class="field">
								<label class="label" for={`ec-rel-${contact.id}`}>Relationship</label>
								<input id={`ec-rel-${contact.id}`} name="relationship" value={contact.relationship ?? ''} class="input" />
								{#if form?.formAction === 'update' && (form?.contactId == null || form.contactId === contact.id) && form?.errors?.relationship}
									<p class="field-error">{form.errors.relationship}</p>
								{/if}
							</div>
							<div class="field">
								<label class="label" for={`ec-phone-${contact.id}`}>Phone</label>
								<input id={`ec-phone-${contact.id}`} name="phone" type="tel" value={contact.phone ?? ''} class="input" />
								{#if form?.formAction === 'update' && (form?.contactId == null || form.contactId === contact.id) && form?.errors?.phone}
									<p class="field-error">{form.errors.phone}</p>
								{/if}
							</div>
							<div class="field">
								<label class="label" for={`ec-email-${contact.id}`}>Email</label>
								<input id={`ec-email-${contact.id}`} name="email" type="email" value={contact.email ?? ''} class="input" />
								{#if form?.formAction === 'update' && (form?.contactId == null || form.contactId === contact.id) && form?.errors?.email}
									<p class="field-error">{form.errors.email}</p>
								{/if}
							</div>
							<div class="field sm:col-span-2">
								<label class="checkbox-label">
									<input type="checkbox" name="isPrimary" checked={contact.isPrimary} class="checkbox" />
									Primary contact
								</label>
							</div>
							<div class="flex flex-wrap justify-end gap-2 sm:col-span-2">
								<CancelButton
									class="btn btn-ghost btn-sm"
									dirty={dirtyContactIds[contact.id] ?? false}
									onConfirm={() => (editingContactId = null)}>Cancel</CancelButton
								>
								<button class="btn btn-primary btn-sm" class:btn-loading={editingSubmitting} disabled={editingSubmitting} aria-busy={editingSubmitting}>
									Save
								</button>
							</div>
						</form>
					{:else}
						<div class="flex flex-wrap items-start justify-between gap-3">
							<div class="min-w-0">
								<p class="list-title flex flex-wrap items-center gap-2">
									{contact.name}
									{#if contact.isPrimary}<span class="badge badge-brand">Primary</span>{/if}
								</p>
								{#if contact.relationship}<p class="text-sm muted">{contact.relationship}</p>{/if}
								{#if contact.phone || contact.email}
									<p class="meta mt-1">
										{#if contact.phone}{contact.phone}{/if}
										{#if contact.phone && contact.email}<span class="mx-1">·</span>{/if}
										{#if contact.email}{contact.email}{/if}
									</p>
								{/if}
							</div>
							<div class="flex items-center gap-2">
								<button
									type="button"
									class="btn btn-secondary btn-sm"
									onclick={() => {
										editingContactId = contact.id;
										dirtyContactIds[contact.id] = false;
									}}
									aria-label={`Edit ${contact.name}`}
								>
									<Icon name="edit" class="h-3.5 w-3.5" />
									Edit
								</button>
								<form method="POST" action="?/deleteEmergencyContact" class="inline">
									<input type="hidden" name="id" value={contact.id} />
									<ConfirmButton
										type="submit"
										class="btn btn-danger btn-sm"
										aria-label={`Delete ${contact.name}`}
										message={`Delete ${contact.name}? This cannot be undone.`}
									>
										Delete
									</ConfirmButton>
								</form>
							</div>
						</div>
					{/if}
				</li>
			{/each}
		</ul>
	{:else}
		<p class="empty-text text-left">No emergency contacts saved yet.</p>
	{/if}

	<form
		method="POST"
		action="?/addEmergencyContact"
		use:enhance={() => {
			addingSubmitting = true;
			return async ({ update }) => {
				try {
					await update();
				} finally {
					addingSubmitting = false;
				}
			};
		}}
		class="mt-6 grid gap-3 border-t border-line pt-5 sm:grid-cols-2"
		aria-busy={addingSubmitting}
	>
		<div class="field sm:col-span-2">
			<h2 class="section-title">Add emergency contact</h2>
		</div>
		<div class="field">
			<label class="label" for="ec-name">Name</label>
			<input id="ec-name" name="name" class="input" required />
			{#if form?.formAction !== 'update' && form?.errors?.name}<p class="field-error">{form.errors.name}</p>{/if}
		</div>
		<div class="field">
			<label class="label" for="ec-relationship">Relationship</label>
			<input id="ec-relationship" name="relationship" class="input" />
			{#if form?.formAction !== 'update' && form?.errors?.relationship}<p class="field-error">{form.errors.relationship}</p>{/if}
		</div>
		<div class="field">
			<label class="label" for="ec-phone">Phone</label>
			<input id="ec-phone" name="phone" type="tel" class="input" />
			{#if form?.formAction !== 'update' && form?.errors?.phone}<p class="field-error">{form.errors.phone}</p>{/if}
		</div>
		<div class="field">
			<label class="label" for="ec-email">Email</label>
			<input id="ec-email" name="email" type="email" class="input" />
			{#if form?.formAction !== 'update' && form?.errors?.email}<p class="field-error">{form.errors.email}</p>{/if}
		</div>
		<div class="field sm:col-span-2">
			<label class="checkbox-label">
				<input type="checkbox" name="isPrimary" class="checkbox" />
				Primary contact
			</label>
		</div>
		<div class="flex justify-end sm:col-span-2">
			<button class="btn btn-primary" class:btn-loading={addingSubmitting} disabled={addingSubmitting} aria-busy={addingSubmitting}>
				Add contact
			</button>
		</div>
	</form>
</section>
