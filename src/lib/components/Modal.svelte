<script lang="ts">
	import type { Snippet } from 'svelte';
	import { browser } from '$app/env';
	import { m } from '$lib/paraglide/messages';
	import Icon from './Icon.svelte';

	interface Props {
		open: boolean;
		title?: string;
		children: Snippet;
		actions?: Snippet;
		onclose?: () => void;
	}

	let { open = $bindable(false), title, children, actions, onclose }: Props = $props();
	// Unique per instance: several modals can be mounted on one page.
	const titleId = $props.id();
	let dialogEl = $state<HTMLDialogElement | null>(null);

	$effect(() => {
		if (!browser) return;
		const d = dialogEl;
		if (!d) return;
		if (open && !d.open) {
			d.showModal();
		} else if (!open && d.open) {
			d.close();
		}
	});

	function handleClose() {
		open = false;
		onclose?.();
	}

	function requestClose() {
		if (dialogEl?.open) dialogEl.close();
		else handleClose();
	}

	function handleBackdropClick(event: MouseEvent) {
		if (event.target === dialogEl) {
			requestClose();
		}
	}
</script>

<dialog
	bind:this={dialogEl}
	class="modal-dialog"
	aria-labelledby={title ? titleId : undefined}
	onclose={handleClose}
	onclick={handleBackdropClick}
>
	<div class="modal-panel">
		{#if title}
			<div class="modal-head">
				<h2 class="modal-title" id={titleId}>{title}</h2>
				<button
					type="button"
					class="icon-button -mr-1 h-8 w-8 shrink-0"
					aria-label={m.common_close()}
					onclick={requestClose}
				>
					<Icon name="close" class="h-4 w-4" />
				</button>
			</div>
		{/if}
		<div class="modal-body">
			{@render children()}
		</div>
		{#if actions}
			<div class="modal-foot">
				{@render actions()}
			</div>
		{/if}
	</div>
</dialog>

<style>
	.modal-dialog {
		position: fixed;
		inset: 0;
		margin: auto;
		width: min(calc(100vw - 2rem), 28rem);
		max-width: calc(100vw - 2rem);
		max-height: calc(100dvh - 2rem);
		padding: 0;
		border: none;
		background: transparent;
		overflow: visible;
	}
	.modal-dialog::backdrop {
		background: rgba(0, 0, 0, 0.6);
		backdrop-filter: blur(2px);
	}
	.modal-panel {
		position: relative;
		display: flex;
		flex-direction: column;
		max-height: calc(100dvh - 2rem);
		overflow: hidden;
		border-radius: 0.75rem;
		box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.35);
		background: var(--theme-surface, #fff);
		color: var(--theme-ink, inherit);
	}
	.modal-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.75rem;
		flex-shrink: 0;
		padding: 1rem 1.25rem;
		border-bottom: 1px solid var(--theme-line);
	}
	.modal-title {
		font-size: 1.125rem;
		font-weight: 600;
		color: var(--theme-strong);
	}
	.modal-body {
		flex: 1 1 auto;
		overflow-y: auto;
		min-height: 0;
		padding: 1rem 1.25rem;
		color: var(--theme-ink);
	}
	.modal-foot {
		flex-shrink: 0;
		display: flex;
		flex-wrap: wrap;
		justify-content: flex-end;
		gap: 0.5rem;
		padding: 1rem 1.25rem;
		border-top: 1px solid var(--theme-line);
	}
</style>
