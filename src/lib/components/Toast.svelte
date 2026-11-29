<script lang="ts">
	import { untrack } from 'svelte';
	import type { ToastVariant } from '$lib/toast';
	import { type IconName } from '$lib/icons';
	import { m } from '$lib/paraglide/messages';
	import Icon from './Icon.svelte';

	interface Props {
		message: string;
		flashKey?: number | string;
		duration?: number;
		variant?: ToastVariant;
		dismissible?: boolean;
	}

	let { message, flashKey, duration = 4000, variant = 'success', dismissible = true }: Props = $props();
	let visible = $state(true);
	let toastEl = $state<HTMLDivElement>();
	let hovered = false;
	let focused = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let deadline = 0;
	let remaining = 0;

	function pauseTimer() {
		if (timer === undefined) return;
		clearTimeout(timer);
		timer = undefined;
		remaining = Math.max(0, deadline - performance.now());
	}

	function updateTimer() {
		if (hovered || focused) {
			pauseTimer();
		} else if (visible && timer === undefined) {
			deadline = performance.now() + remaining;
			timer = setTimeout(dismiss, remaining);
		}
	}

	function dismiss() {
		visible = false;
		pauseTimer();
	}

	$effect(() => {
		void flashKey;
		visible = Boolean(message);
		remaining = duration;
		untrack(updateTimer);
		return pauseTimer;
	});

	$effect(() => {
		const current = toastEl;
		if (!current) return;
		const listeners = new AbortController();
		const options = { signal: listeners.signal };
		current.addEventListener('mouseenter', () => {
			hovered = true;
			updateTimer();
		}, options);
		current.addEventListener('mouseleave', () => {
			hovered = false;
			updateTimer();
		}, options);
		current.addEventListener('focusin', () => {
			focused = true;
			updateTimer();
		}, options);
		current.addEventListener('focusout', ({ relatedTarget }) => {
			if (relatedTarget instanceof Node && current.contains(relatedTarget)) return;
			focused = false;
			updateTimer();
		}, options);
		return () => {
			listeners.abort();
			hovered = false;
			focused = false;
		};
	});

	const variantIcon: Record<ToastVariant, IconName> = {
		success: 'check',
		error: 'close',
		info: 'info',
		warning: 'warning'
	};
</script>

<div role={variant === 'error' ? 'alert' : 'status'} aria-live={variant === 'error' ? 'assertive' : 'polite'}>
	{#if visible && message}
		<div bind:this={toastEl} class="toast toast-{variant}">
			<span class="toast-icon toast-icon-{variant}">
				<Icon name={variantIcon[variant]} class="h-3.5 w-3.5" />
			</span>
			<span class="font-medium">{message}</span>
			{#if dismissible}
				<button
					type="button"
					class="icon-button -mr-1 ml-auto h-7 w-7 shrink-0"
					aria-label={m.toast_dismiss()}
					onclick={dismiss}
				>
					<Icon name="close" class="h-4 w-4" />
				</button>
			{/if}
		</div>
	{/if}
</div>
