<script lang="ts">
	import { enhance } from '$app/forms';
	import EmptyState from '$lib/components/EmptyState.svelte';
	import Icon from '$lib/components/Icon.svelte';
	import { useDateFormat } from '$lib/dateFormatContext.svelte';

	let { data } = $props();

	const { formatDate, formatDateTime } = useDateFormat();
	const unread = $derived(data.notifications.filter((n) => !n.readAt).length);

	let markAllSubmitting = $state(false);
	let markReadSubmittingId = $state<number | null>(null);
	let markUnreadSubmittingId = $state<number | null>(null);
</script>

<header class="page-header">
	<div>
		<h1 class="page-title">Notifications</h1>
		<p class="page-subtitle">
			{#if unread > 0}
				{unread} unread alert{unread === 1 ? '' : 's'}
			{:else}
				You're all caught up.
			{/if}
		</p>
	</div>
	{#if unread > 0}
		<form method="POST" action="?/markAllRead" use:enhance={() => { markAllSubmitting = true; return async ({ update }) => { await update(); markAllSubmitting = false; }; }} aria-busy={markAllSubmitting}>
			<button class="btn btn-primary" disabled={markAllSubmitting} class:btn-loading={markAllSubmitting}>Mark all read</button>
		</form>
	{/if}
</header>

{#if data.notifications.length}
	<ul class="mt-6 space-y-3">
		{#each data.notifications as n (n.id)}
			<li class="card flex items-start gap-3 p-4">
				<span
					aria-hidden="true"
					class="mt-1.5 h-2 w-2 shrink-0 rounded-full {n.readAt
						? 'bg-[var(--theme-line)]'
						: 'bg-[var(--theme-brand)]'}"
				></span>
				<div class="min-w-0 flex-1">
					<div class="flex flex-wrap items-center gap-2">
						{#if n.link}
							<a href={n.link} class="link font-semibold no-underline hover:underline">{n.title}</a>
						{:else}
							<span class="font-semibold text-[var(--theme-ink)]">{n.title}</span>
						{/if}
						{#if !n.readAt}<span class="badge badge-brand">New</span>{/if}
					</div>
					{#if n.body}<p class="mt-0.5 text-sm text-[var(--theme-muted)]">{n.body}</p>{/if}
					{#if n.createdAt}<p class="mt-1 font-mono text-xs text-[var(--theme-muted)]">{formatDateTime(n.createdAt)}</p>{/if}
				</div>
				{#if n.readAt}
					<form method="POST" action="?/markUnread" class="shrink-0" use:enhance={() => { markUnreadSubmittingId = n.id; return async ({ update }) => { await update(); markUnreadSubmittingId = null; }; }} aria-busy={markUnreadSubmittingId === n.id}>
						<input type="hidden" name="id" value={n.id} />
						<button class="btn btn-ghost btn-sm" disabled={markUnreadSubmittingId === n.id} class:btn-loading={markUnreadSubmittingId === n.id}>Mark unread</button>
					</form>
				{:else}
					<form method="POST" action="?/markRead" class="shrink-0" use:enhance={() => { markReadSubmittingId = n.id; return async ({ update }) => { await update(); markReadSubmittingId = null; }; }} aria-busy={markReadSubmittingId === n.id}>
						<input type="hidden" name="id" value={n.id} />
						<button class="btn btn-secondary btn-sm" disabled={markReadSubmittingId === n.id} class:btn-loading={markReadSubmittingId === n.id}>Mark read</button>
					</form>
				{/if}
			</li>
		{/each}
	</ul>
{:else}
	<EmptyState message="No notifications yet.">
		{#snippet icon()}<Icon name="notification" class="h-6 w-6" />{/snippet}
	</EmptyState>
{/if}
