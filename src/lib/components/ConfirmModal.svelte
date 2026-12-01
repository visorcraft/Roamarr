<script lang="ts">
	import { m } from '$lib/paraglide/messages';
	import Modal from './Modal.svelte';

	interface Props {
		open: boolean;
		title: string;
		message: string;
		confirmLabel?: string;
		cancelLabel?: string;
		variant?: 'danger' | 'primary';
		onconfirm: () => void;
		oncancel: () => void;
	}

	let {
		open = $bindable(false),
		title,
		message,
		confirmLabel = m.common_confirm(),
		cancelLabel = m.common_cancel(),
		variant = 'danger',
		onconfirm,
		oncancel
	}: Props = $props();

	function handleClose() {
		oncancel();
	}
</script>

<Modal bind:open {title} onclose={handleClose}>
	{#snippet children()}
		<p class="text-sm text-readable">{message}</p>
	{/snippet}
	{#snippet actions()}
		<button type="button" class="btn btn-ghost" onclick={oncancel}>{cancelLabel}</button>
		<button type="button" class="btn {variant === 'primary' ? 'btn-primary' : 'btn-danger'}" onclick={onconfirm}>{confirmLabel}</button>
	{/snippet}
</Modal>
