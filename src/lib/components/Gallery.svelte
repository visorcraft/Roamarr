<script lang="ts">
	import { applyAction, enhance, type SubmitFunction } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import { m } from '$lib/paraglide/messages';
	import Icon from '$lib/components/Icon.svelte';
	import ConfirmButton from '$lib/components/ConfirmButton.svelte';
	import { lightboxReturnTarget, wrappedTabTarget } from './galleryLightboxA11y';

	export interface GalleryImageItem {
		id: number;
		url: string;
		caption: string | null;
		filename: string;
	}

	let {
		images,
		canEdit = false,
		uploadAction,
		removeAction,
		moveAction,
		captionAction,
		hiddenFields = {},
		emptyMessage = m.gallery_empty()
	}: {
		images: GalleryImageItem[];
		canEdit?: boolean;
		uploadAction?: string;
		removeAction?: string;
		moveAction?: string;
		captionAction?: string;
		/** Extra hidden inputs submitted with every mutation form (e.g. { id: placeId }). */
		hiddenFields?: Record<string, string | number>;
		emptyMessage?: string;
	} = $props();

	let lightboxIndex = $state<number | null>(null);
	let uploading = $state(false);
	let swipeStart: { x: number; y: number } | null = null;
	const lightboxImage = $derived(lightboxIndex != null ? images[lightboxIndex] : null);
	let rootEl = $state<HTMLElement | null>(null);
	let lightboxEl = $state<HTMLElement | null>(null);
	/** Element focused before the viewer opened; not reactive. */
	let returnFocusTo: HTMLElement | null = null;

	function openLightbox(index: number) {
		const active = typeof document === 'undefined' ? null : document.activeElement;
		returnFocusTo = active instanceof HTMLElement && active !== document.body ? active : null;
		lightboxIndex = index;
	}

	function closeLightbox() {
		const index = lightboxIndex;
		lightboxIndex = null;
		if (typeof document === 'undefined') return;
		lightboxReturnTarget(rootEl, index, returnFocusTo)?.focus();
	}

	function stepLightbox(delta: number) {
		if (lightboxIndex == null || images.length === 0) return;
		lightboxIndex = (lightboxIndex + delta + images.length) % images.length;
	}

	function onLightboxTouchStart(event: TouchEvent) {
		const touch = event.touches.length === 1 ? event.touches[0] : null;
		swipeStart = touch ? { x: touch.clientX, y: touch.clientY } : null;
	}

	function onLightboxTouchEnd(event: TouchEvent) {
		const start = swipeStart;
		swipeStart = null;
		if (!start || images.length <= 1) return;
		const touch = event.changedTouches[0];
		if (!touch) return;
		const dx = touch.clientX - start.x;
		const dy = touch.clientY - start.y;
		if (Math.abs(dx) >= 40 && Math.abs(dx) > Math.abs(dy)) stepLightbox(dx < 0 ? 1 : -1);
	}

	const galleryMutation: SubmitFunction = () => {
		return async ({ result }) => {
			if (result.type === 'redirect' || result.type === 'success') {
				await applyAction({ type: 'success', status: 200, location: '' });
				await invalidateAll();
				return;
			}
			await applyAction(result);
		};
	};

	const galleryUpload: SubmitFunction = () => {
		uploading = true;
		return async ({ result, formElement }) => {
			try {
				if (result.type === 'redirect' || result.type === 'success') {
					formElement.reset();
					await applyAction({ type: 'success', status: 200, location: '' });
					await invalidateAll();
				} else {
					await applyAction(result);
				}
			} finally {
				uploading = false;
			}
		};
	};

	function onLightboxKeydown(event: KeyboardEvent) {
		if (lightboxIndex == null) return;
		if (event.key === 'Escape') {
			event.preventDefault();
			closeLightbox();
		} else if (event.key === 'ArrowLeft') {
			event.preventDefault();
			stepLightbox(-1);
		} else if (event.key === 'ArrowRight') {
			event.preventDefault();
			stepLightbox(1);
		} else if (event.key === 'Tab') {
			const target = wrappedTabTarget(lightboxEl, document.activeElement, event.shiftKey);
			if (target) {
				event.preventDefault();
				target.focus();
			}
		}
	}

	// Move focus into the viewer so keyboard and screen-reader users start inside the modal.
	$effect(() => {
		lightboxEl?.focus();
	});

	$effect(() => {
		if (typeof document === 'undefined' || lightboxImage == null) return;
		const prevOverflow = document.body.style.overflow;
		document.body.style.overflow = 'hidden';
		return () => {
			document.body.style.overflow = prevOverflow;
		};
	});
</script>

<svelte:window onkeydown={onLightboxKeydown} />

<div class="gallery" bind:this={rootEl}>
	{#if images.length === 0}
		<p class="text-sm opacity-75">{emptyMessage}</p>
	{:else}
		<ul class="gallery-grid" role="list">
			{#each images as image, index (image.id)}
				<li class="gallery-item">
					<button
						type="button"
						class="gallery-thumb"
						data-gallery-index={index}
						onclick={() => openLightbox(index)}
						aria-label={m.gallery_view_photo({ name: image.caption || image.filename })}
					>
						<img src={image.url} alt={image.caption || image.filename} loading="lazy" />
					</button>
					{#if image.caption}<p class="gallery-caption" title={image.caption}>{image.caption}</p>{/if}
					{#if canEdit}
						<div class="gallery-controls">
							{#if moveAction}
								<form method="POST" action={moveAction} use:enhance={galleryMutation}>
									{#each Object.entries(hiddenFields) as [name, value] (name)}
										<input type="hidden" {name} {value} />
									{/each}
									<input type="hidden" name="imageId" value={image.id} />
									<input type="hidden" name="direction" value="earlier" />
									<button
										type="submit"
										class="btn btn-ghost btn-sm"
										title={m.gallery_move_earlier()}
										aria-label={m.gallery_move_earlier_named({ filename: image.filename })}
										disabled={index === 0}
									>
										<Icon name="back" class="h-3.5 w-3.5" />
									</button>
								</form>
								<form method="POST" action={moveAction} use:enhance={galleryMutation}>
									{#each Object.entries(hiddenFields) as [name, value] (name)}
										<input type="hidden" {name} {value} />
									{/each}
									<input type="hidden" name="imageId" value={image.id} />
									<input type="hidden" name="direction" value="later" />
									<button
										type="submit"
										class="btn btn-ghost btn-sm"
										title={m.gallery_move_later()}
										aria-label={m.gallery_move_later_named({ filename: image.filename })}
										disabled={index === images.length - 1}
									>
										<Icon name="arrow-right" class="h-3.5 w-3.5" />
									</button>
								</form>
							{/if}
							{#if removeAction}
								<form method="POST" action={removeAction} use:enhance={galleryMutation}>
									{#each Object.entries(hiddenFields) as [name, value] (name)}
										<input type="hidden" {name} {value} />
									{/each}
									<input type="hidden" name="imageId" value={image.id} />
									<ConfirmButton
										class="btn btn-ghost btn-sm"
										title={m.gallery_delete_photo()}
										message={m.gallery_delete_photo_confirm({ name: image.caption || image.filename })}
										confirmLabel={m.gallery_delete_photo()}
									>
										<Icon name="close" class="h-3.5 w-3.5" />
									</ConfirmButton>
								</form>
							{/if}
						</div>
						{#if captionAction}
							<form method="POST" action={captionAction} class="gallery-caption-form" use:enhance={galleryMutation}>
								{#each Object.entries(hiddenFields) as [name, value] (name)}
									<input type="hidden" {name} {value} />
								{/each}
								<input type="hidden" name="imageId" value={image.id} />
								<input
									type="text"
									name="caption"
									class="input text-xs"
									value={image.caption ?? ''}
									placeholder={m.gallery_caption_placeholder()}
									maxlength="200"
									aria-label={m.gallery_caption_for({ filename: image.filename })}
								/>
								<button type="submit" class="btn btn-ghost btn-sm" title={m.gallery_save_caption()} aria-label={m.gallery_save_caption_for({ filename: image.filename })}>
									<Icon name="check" class="h-3.5 w-3.5" />
								</button>
							</form>
						{/if}
					{/if}
				</li>
			{/each}
		</ul>
	{/if}

	{#if canEdit && uploadAction}
		<form method="POST" action={uploadAction} enctype="multipart/form-data" class="mt-3" use:enhance={galleryUpload}>
			{#each Object.entries(hiddenFields) as [name, value] (name)}
				<input type="hidden" {name} {value} />
			{/each}
			<label class="btn btn-secondary btn-sm {uploading ? 'cursor-wait opacity-60 pointer-events-none' : 'cursor-pointer'}" aria-busy={uploading}>
				<Icon name="upload" class="h-4 w-4" />{m.gallery_add_photos()}
				<input
					type="file"
					name="images"
					accept="image/jpeg,image/png,image/webp"
					multiple
					class="sr-only"
					disabled={uploading}
					onchange={(e) => {
						const input = e.currentTarget;
						if (input.files?.length && !uploading) input.form?.requestSubmit();
					}}
				/>
			</label>
			<p class="field-help mt-1">{m.gallery_upload_help()}</p>
		</form>
	{/if}
</div>

{#if lightboxImage}
	<div
		class="gallery-lightbox"
		role="dialog"
		aria-modal="true"
		tabindex="-1"
		bind:this={lightboxEl}
		aria-label={lightboxImage.caption || lightboxImage.filename}
		ontouchstart={onLightboxTouchStart}
		ontouchend={onLightboxTouchEnd}
	>
		<button type="button" class="gallery-lightbox-backdrop" tabindex="-1" onclick={closeLightbox} aria-label={m.gallery_close_viewer()}></button>
		<figure class="gallery-lightbox-figure">
			<img src={lightboxImage.url} alt={lightboxImage.caption || lightboxImage.filename} />
			{#if lightboxImage.caption}
				<figcaption class="gallery-lightbox-caption">{lightboxImage.caption}</figcaption>
			{/if}
		</figure>
		<button
			type="button"
			class="gallery-lightbox-nav gallery-lightbox-prev"
			onclick={() => stepLightbox(-1)}
			aria-label={m.gallery_previous_photo()}
			disabled={images.length < 2}
		>
			<Icon name="back" class="h-6 w-6" />
		</button>
		<button
			type="button"
			class="gallery-lightbox-nav gallery-lightbox-next"
			onclick={() => stepLightbox(1)}
			aria-label={m.gallery_next_photo()}
			disabled={images.length < 2}
		>
			<Icon name="arrow-right" class="h-6 w-6" />
		</button>
		<button type="button" class="gallery-lightbox-close" onclick={closeLightbox} aria-label={m.gallery_close_viewer()}>
			<Icon name="close" class="h-6 w-6" />
		</button>
		<p class="gallery-lightbox-counter" aria-hidden="true">{(lightboxIndex ?? 0) + 1} / {images.length}</p>
		<p class="sr-only" role="status" aria-live="polite">{lightboxImage.caption || lightboxImage.filename}</p>
	</div>
{/if}

<style>
	.gallery-grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(7rem, 1fr));
		gap: 0.75rem;
	}

	.gallery-item {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
		min-width: 0;
	}

	.gallery-thumb {
		display: block;
		width: 100%;
		aspect-ratio: 1;
		overflow: hidden;
		border-radius: var(--radius-md, 0.5rem);
		border: 1px solid var(--theme-line);
		background: var(--theme-surface-muted, transparent);
		cursor: zoom-in;
		padding: 0;
	}

	.gallery-thumb img {
		width: 100%;
		height: 100%;
		object-fit: cover;
	}

	.gallery-caption {
		font-size: 0.75rem;
		opacity: 0.75;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.gallery-controls {
		display: flex;
		align-items: center;
		gap: 0.125rem;
	}

	.gallery-caption-form {
		display: flex;
		align-items: center;
		gap: 0.25rem;
	}

	.gallery-lightbox {
		position: fixed;
		inset: 0;
		z-index: 60;
		display: flex;
		align-items: center;
		justify-content: center;
	}

	.gallery-lightbox:focus-visible {
		outline: none;
	}

	.gallery-lightbox-backdrop {
		position: absolute;
		inset: 0;
		background: rgb(0 0 0 / 0.8);
		border: none;
		cursor: zoom-out;
	}

	.gallery-lightbox-figure {
		position: relative;
		z-index: 1;
		max-width: min(90vw, 72rem);
		max-height: 85vh;
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 0.5rem;
		pointer-events: none;
	}

	.gallery-lightbox-figure img {
		max-width: 100%;
		max-height: 78vh;
		object-fit: contain;
		border-radius: var(--radius-md, 0.5rem);
	}

	.gallery-lightbox-caption {
		color: #fff;
		font-size: 0.875rem;
		text-align: center;
	}

	.gallery-lightbox-nav,
	.gallery-lightbox-close {
		position: absolute;
		z-index: 2;
		display: flex;
		align-items: center;
		justify-content: center;
		width: 2.5rem;
		height: 2.5rem;
		border-radius: 9999px;
		border: 1px solid rgb(255 255 255 / 0.35);
		background: rgb(0 0 0 / 0.55);
		color: #fff;
		cursor: pointer;
	}

	.gallery-lightbox-nav:disabled {
		opacity: 0.35;
		cursor: default;
		pointer-events: none;
	}

	.gallery-lightbox-nav:not(:disabled):hover,
	.gallery-lightbox-close:hover {
		background: rgb(0 0 0 / 0.8);
	}

	.gallery-lightbox-counter {
		position: absolute;
		z-index: 2;
		top: 1rem;
		left: 1rem;
		margin: 0;
		padding: 0.25rem 0.65rem;
		border-radius: 9999px;
		border: 1px solid rgb(255 255 255 / 0.35);
		background: rgb(0 0 0 / 0.55);
		color: #fff;
		font-size: 0.875rem;
	}

	@media (forced-colors: active) {
		.gallery-lightbox-nav,
		.gallery-lightbox-close,
		.gallery-lightbox-counter {
			border: 1px solid ButtonText;
		}
	}

	.gallery-lightbox-prev {
		left: 1rem;
		top: 50%;
		transform: translateY(-50%);
	}

	.gallery-lightbox-next {
		right: 1rem;
		top: 50%;
		transform: translateY(-50%);
	}

	.gallery-lightbox-close {
		top: 1rem;
		right: 1rem;
	}
</style>
