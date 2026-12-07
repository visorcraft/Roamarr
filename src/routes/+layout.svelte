<script lang="ts">
	import '../app.css';
	import { onMount, onDestroy, untrack } from 'svelte';
	import { browser } from '$app/env';
	import { page } from '$app/state';
	import { goto } from '$app/navigation';
	import Toast from '$lib/components/Toast.svelte';
	import Icon from '$lib/components/Icon.svelte';
	import type { IconName } from '$lib/icons';
	import { installPickerInputs } from '$lib/pickerInput';
	import { installFieldErrorA11y } from '$lib/fieldErrorA11y';
	import { installDisclosureMenus } from '$lib/disclosureMenu';
	import type { ToastVariant } from '$lib/toast';
	import { provideDateFormat } from '$lib/dateFormatContext.svelte';
	import { isActive as routeIsActive, activeChildHref, activeItemHref } from '$lib/navActive';
	import { pageTitle } from '$lib/pageTitles';

	let { data, children } = $props();

	// Provide the instance's chosen date/time formats to all descendants via
	// Svelte context. Use a reactive getter object so updates to layout data
	// (e.g., admin changes the format in /general and routes back) propagate.
	provideDateFormat({
		get dateFormat() {
			return data.dateFormat;
		},
		get datetimeFormat() {
			return data.datetimeFormat;
		},
		get timeFormat() {
			return data.timeFormat;
		},
		get timeZone() {
			return data.timeZone;
		}
	});
	let open = $state(false);
	let userMenuDetails = $state<HTMLDetailsElement | null>(null);
	let hamburgerButton = $state<HTMLButtonElement | null>(null);
	let sidebarEl = $state<HTMLElement | null>(null);
	// Default true so desktop SSR is not marked inert; onMount corrects it in the browser.
	let isDesktop = $state(true);
	let searchInput = $state<HTMLInputElement | null>(null);
	let searchValue = $state('');
	let searchTimer = $state<ReturnType<typeof setTimeout> | null>(null);
	let expanded = $state<Record<string, boolean>>({});
	let expandedItems = $state<Record<string, boolean>>({});

	function readStoredSections(): Record<string, boolean> {
		if (!browser) return {};
		try {
			const raw = localStorage.getItem(STORAGE_KEY);
			return raw ? (JSON.parse(raw) as Record<string, boolean>) : {};
		} catch {
			return {};
		}
	}

	function writeStoredSections(state: Record<string, boolean>) {
		if (!browser) return;
		try {
			localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
		} catch {
			// ignore storage errors
		}
	}

	const ITEMS_STORAGE_KEY = 'roamarr.sidebar.items';

	function readStoredItems(): Record<string, boolean> {
		if (!browser) return {};
		try {
			const raw = localStorage.getItem(ITEMS_STORAGE_KEY);
			return raw ? (JSON.parse(raw) as Record<string, boolean>) : {};
		} catch {
			return {};
		}
	}

	function writeStoredItems(state: Record<string, boolean>) {
		if (!browser) return;
		try {
			localStorage.setItem(ITEMS_STORAGE_KEY, JSON.stringify(state));
		} catch {
			// ignore storage errors
		}
	}

	function isItemExpanded(label: string) {
		return expandedItems[label] ?? false;
	}

	function toggleItem(label: string) {
		expandedItems[label] = !isItemExpanded(label);
		writeStoredItems(expandedItems);
	}

	function isExpanded(label: string) {
		return expanded[label] ?? true;
	}

	function sectionId(label: string) {
		return `nav-section-${label.toLowerCase().replace(/\s+/g, '-')}`;
	}

	function itemChildrenId(label: string) {
		return `nav-item-children-${label.toLowerCase().replace(/\s+/g, '-')}`;
	}

	function toggleSection(label: string) {
		expanded[label] = !isExpanded(label);
		writeStoredSections(expanded);
	}

	function closeUserMenu() {
		if (userMenuDetails) userMenuDetails.open = false;
	}

	const toastMessage = $derived(
		typeof data.flash === 'object' && data.flash !== null ? data.flash.message : (data.flash ?? '')
	);
	const toastVariant = $derived<ToastVariant>(
		typeof data.flash === 'object' && data.flash !== null && data.flash.variant
			? (data.flash.variant as ToastVariant)
			: 'success'
	);
	let toastNonce = $state(0);
	$effect(() => {
		void data;
		if (toastMessage) toastNonce = untrack(() => toastNonce) + 1;
	});

	onMount(() => {
		const disconnectPickerInputs = installPickerInputs();
		const disconnectFieldA11y = installFieldErrorA11y();
		const disconnectDisclosureMenus = installDisclosureMenus();
		if (!browser) return;
		const mq = window.matchMedia('(min-width: 1024px)');
		isDesktop = mq.matches;
		function onDesktopChange(event: MediaQueryListEvent) {
			isDesktop = event.matches;
		}
		mq.addEventListener('change', onDesktopChange);
		function handleDocumentClick(event: MouseEvent) {
			if (!userMenuDetails) return;
			if (userMenuDetails.open && !userMenuDetails.contains(event.target as Node)) {
				userMenuDetails.open = false;
			}
		}
		document.addEventListener('click', handleDocumentClick);
		expanded = readStoredSections();
		expandedItems = readStoredItems();
		return () => {
			mq.removeEventListener('change', onDesktopChange);
			document.removeEventListener('click', handleDocumentClick);
			disconnectFieldA11y();
			disconnectPickerInputs();
			disconnectDisclosureMenus();
		};
	});

	onDestroy(() => {
		if (searchTimer) clearTimeout(searchTimer);
	});

	let wasOpen = false;

	$effect(() => {
		if (!browser) return;
		const isOpen = open;
		if (isOpen && !wasOpen) {
			document.body.classList.add('overflow-hidden');
			queueMicrotask(() => {
				if (!sidebarEl) return;
				const focusable = focusableIn(sidebarEl);
				focusable[0]?.focus();
			});
		} else if (!isOpen && wasOpen) {
			document.body.classList.remove('overflow-hidden');
			queueMicrotask(() => hamburgerButton?.focus());
		}
		wasOpen = isOpen;
		return () => {
			document.body.classList.remove('overflow-hidden');
		};
	});

	$effect(() => {
		if (!browser) return;
		const pathname = page.url.pathname;
		const q = page.url.searchParams.get('q') ?? '';
		if (searchInput === document.activeElement) return;
		if (pathname === '/search') {
			searchValue = q;
		} else if (searchValue) {
			searchValue = '';
		}
	});

	$effect(() => {
		if (!browser) return;
		const path = page.url.pathname;
		for (const section of visibleSections) {
			const activeItem = activeItemHref(path, section.items);
			if (activeItem !== null) {
				// Read expansion state without tracking it; this effect should only
				// react to route changes, not to manual toggles.
				if (!untrack(() => isExpanded(section.label))) {
					expanded[section.label] = true;
					writeStoredSections(expanded);
				}
				const item = section.items.find((i) => i.href === activeItem);
				if (item?.children && !untrack(() => isItemExpanded(item.label))) {
					expandedItems[item.label] = true;
					writeStoredItems(expandedItems);
				}
			}
		}
	});

	function goToSearch() {
		const q = searchValue.trim();
		goto(q ? `/search?q=${encodeURIComponent(q)}` : '/search', {
			replace: page.url.pathname === '/search'
		});
	}

	function handleSearchInput() {
		if (searchTimer) clearTimeout(searchTimer);
		searchTimer = setTimeout(() => {
			goToSearch();
		}, 300);
	}

	function handleSearchKeydown(event: KeyboardEvent) {
		if (event.key === 'Enter') {
			event.preventDefault();
			if (searchTimer) clearTimeout(searchTimer);
			goToSearch();
		}
	}

	function isEditableElement(el: HTMLElement): boolean {
		if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') return true;
		if (el.isContentEditable) return true;
		if (el.getAttribute('role') === 'textbox') return true;
		return false;
	}

	function handleGlobalKeydown(event: KeyboardEvent) {
		if (event.key === 'Escape' && open) {
			event.preventDefault();
			open = false;
			return;
		}
		if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey) return;
		const target = event.target as HTMLElement | null;
		if (!target || !searchInput) return;
		if (isEditableElement(target)) return;
		event.preventDefault();
		searchInput.focus();
	}

	function focusableIn(container: HTMLElement): HTMLElement[] {
		return Array.from(
			container.querySelectorAll<HTMLElement>(
				'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
			)
		).filter((el) => el.getClientRects().length > 0);
	}

	// Focus trap for the mobile navigation drawer: keep Tab cycling inside the dialog.
	function handleSidebarKeydown(event: KeyboardEvent) {
		if (!sidebarEl) return;
		if (event.key === 'Tab' && open) {
			const focusable = focusableIn(sidebarEl);
			if (focusable.length === 0) return;
			const first = focusable[0];
			const last = focusable[focusable.length - 1];
			const active = document.activeElement as HTMLElement | null;
			if (event.shiftKey && active === first) {
				event.preventDefault();
				last.focus();
			} else if (!event.shiftKey && active === last) {
				event.preventDefault();
				first.focus();
			}
		}
		if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
			const headers = Array.from(sidebarEl.querySelectorAll<HTMLElement>('.app-nav-section-header'));
			const active = document.activeElement as HTMLElement | null;
			const idx = headers.findIndex((h) => h === active);
			if (idx !== -1) {
				event.preventDefault();
				const next = event.key === 'ArrowDown' ? headers[(idx + 1) % headers.length] : headers[(idx - 1 + headers.length) % headers.length];
				next?.focus();
			}
		}
	}

	type NavItem = { href: string; label: string; icon: IconName; children?: { href: string; label: string; activePaths?: string[] }[] };

	const SECTIONS: {
		label: string;
		admin?: boolean;
		items: NavItem[];
	}[] = $derived([
		{
			label: 'Plan',
			items: [
				{ href: '/', label: 'Dashboard', icon: 'home' },
				{ href: '/trips', label: 'Trips', icon: 'trips' },
				{ href: '/places', label: 'Places', icon: 'location' },
				{ href: '/notifications', label: 'Notifications', icon: 'notification' }
			]
		},
		{
			label: 'Me',
			items: [
				{
					href: '/profile',
					label: 'Profile',
					icon: 'user',
					children: [
						{ href: '/profile', label: 'Account' },
						{ href: '/profile/contacts', label: 'Emergency Contacts' },
						{ href: '/profile/email_processing', label: 'Email Settings', activePaths: ['/profile/email_parsing', '/profile/email_sender'] },
						...(data.allowUserMcpClients ? [{ href: '/profile/mcp-clients', label: 'MCP Clients' }] : []),
						{ href: '/profile/api-keys', label: 'API Keys' },
						{ href: '/profile/security', label: 'Security', activePaths: ['/profile/change-password'] }
					]
				},
				{ href: '/profile/documents', label: 'Documents', icon: 'document' },
				{ href: '/profile/reminders', label: 'Reminders', icon: 'reminder' },
				{ href: '/profile/loyalty', label: 'Loyalty', icon: 'loyalty' },
				{
					href: '/profile/visited',
					label: 'Visited',
					icon: 'location',
					children: [
						{ href: '/profile/visited/countries', label: 'Countries' },
						{ href: '/profile/visited/states', label: 'U.S. States' }
					]
				}
			]
		},
		{
			label: 'Organizer',
			items: [
				{ href: '/cards', label: 'Cards', icon: 'card' },
				{ href: '/insurance', label: 'Insurance', icon: 'insurance' },
				{ href: '/groups', label: 'Groups', icon: 'group' }
			]
		},
		{
			label: 'Admin',
			admin: true,
			items: [
				{
					href: '/general',
					label: 'Configuration',
					icon: 'settings',
					children: [
						{ href: '/general', label: 'General' },
						{ href: '/general/maps', label: 'Maps' },
						{ href: '/general/email', label: 'Email' },
						{ href: '/general/webhooks', label: 'Webhooks' },
						{ href: '/general/mcp-clients', label: 'MCP Clients' }
					]
				},
				{ href: '/users', label: 'Users', icon: 'users' },
				{ href: '/fare-providers', label: 'Fare Providers', icon: 'card' },
				{
					href: '/database-maintenance',
					label: 'Maintenance',
					icon: 'medical',
					children: [
						{ href: '/database-maintenance', label: 'Database Maintenance' },
						{ href: '/job-history', label: 'Job History' },
						{ href: '/audit-logs', label: 'Audit Logs' },
						{ href: '/backup', label: 'Backup & Restore' },
						{ href: '/seed', label: 'Seed Demo Data' }
					]
				}
			]
		}
	]);

	const STORAGE_KEY = 'roamarr.sidebar.sections';

	const path = $derived(page.url.pathname);
	const standalone = $derived(!data.user || /^\/(login|setup|register|forgot-password|reset-password|invite|oauth\/authorize|boot-error|share)(\/|$)/.test(path));
	const visibleSections = $derived(SECTIONS.filter((s) => !s.admin || data.user?.role === 'admin'));
	const activeItems = $derived(
		Object.fromEntries(visibleSections.map((s) => [s.label, activeItemHref(path, s.items)]))
	);
	const initials = $derived(
		(data.user?.displayName ?? '?')
			.split(/\s+/)
			.map((s) => s[0])
			.slice(0, 2)
			.join('')
			.toUpperCase()
	);
	const isActive = (href: string) => routeIsActive(path, href);
</script>

{#snippet brand(size: 'sm' | 'lg')}
	<a href="/" class="flex items-center gap-2.5">
		<span
			class="brand-mark block shrink-0 overflow-hidden rounded-xl {size ===
			'lg'
				? 'h-9 w-9'
				: 'h-8 w-8'}"
		>
			<img
				src="/logo-transparent.png?v=0.3.3"
				alt=""
				class="brand-logo brand-logo-default h-full w-full object-contain"
				aria-hidden="true"
			/>
			<img
				src="/alt-logo-transparent.png?v=0.3.3"
				alt=""
				class="brand-logo brand-logo-alt h-full w-full object-contain"
				aria-hidden="true"
			/>
		</span>
		<span class="brand-name font-display text-lg font-extrabold">
			{data.instanceName ?? 'Roamarr'}
		</span>
	</a>
{/snippet}

{#snippet userMenu()}
	<details class="app-user-menu relative" bind:this={userMenuDetails}>
		<summary
			class="app-user-summary flex cursor-pointer list-none items-center gap-2 rounded-lg px-2 py-1.5 transition"
			aria-label="User menu"
		>
			<span class="app-avatar grid h-9 w-9 shrink-0 place-items-center rounded-full text-xs font-bold"
				>{initials}</span
			>
			<span class="hidden min-w-0 text-left sm:block">
				<span class="app-user-name block max-w-36 truncate text-sm font-semibold">{data.user?.displayName}</span>
				<span class="app-user-role block max-w-36 truncate text-xs">{data.user?.role}</span>
			</span>
		</summary>
		<div class="app-user-menu-panel absolute right-0 top-[calc(100%+0.5rem)] z-30 w-72 overflow-hidden rounded-lg border shadow-2xl">
			<div class="flex items-center gap-3 border-b p-4">
				<span class="app-avatar grid h-10 w-10 shrink-0 place-items-center rounded-full text-xs font-bold"
					>{initials}</span
				>
				<div class="min-w-0">
					<p class="app-user-name truncate text-sm font-semibold">{data.user?.displayName}</p>
					<p class="app-user-role truncate text-xs">{data.user?.email}</p>
				</div>
			</div>
			<div class="p-2">
				<a href="/profile" class="app-user-menu-item" onclick={closeUserMenu}>
					<Icon name="user" class="h-4.5 w-4.5" />
					<span>Profile</span>
				</a>
				<form method="POST" action="/logout">
					<button class="app-user-menu-item app-user-menu-button w-full" type="submit" onclick={closeUserMenu}>
						<Icon name="logout" class="h-4.5 w-4.5" />
						<span>Sign Out</span>
					</button>
				</form>
			</div>
		</div>
	</details>
{/snippet}

<svelte:head>
	{#if data.themeId === 'system'}
		<meta name="theme-color" media="(prefers-color-scheme: light)" content="#f5f5f5" />
		<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#181818" />
	{:else}
		<meta name="theme-color" content={data.themeColor} />
	{/if}
	<!-- The only <title> in the app: `Page name · instanceName` (see $lib/pageTitles). Pages must
	     not render their own: Svelte sets document.title without restoring it on unmount, and a
	     second, reactive title here would overwrite a page's whenever the instance name changes. -->
	<title>{pageTitle(page.route.id, page.data, data.instanceName, page.error)}</title>
</svelte:head>

<svelte:window onkeydown={handleGlobalKeydown} />

	<div class="theme-root" data-theme={data.themeId}>
	<a href="#main-content" class="skip-link">Skip to content</a>
	<Toast message={toastMessage} variant={toastVariant} flashKey={toastNonce} />

	{#if standalone}
		<div class="flex min-h-screen flex-col">
			<header class="flex items-center px-5 py-4 sm:px-8">
				{@render brand('lg')}
			</header>
			<main id="main-content" tabindex="-1" class="grid flex-1 place-items-center px-4 py-8">
				{@render children()}
			</main>
		</div>
	{:else}
		<div class="min-h-dvh lg:grid lg:grid-cols-[16rem_minmax(0,1fr)]">
		<!-- Backdrop (mobile) -->
		{#if open}
			<button
				class="fixed inset-0 z-30 bg-black/60 backdrop-blur-sm lg:hidden"
				aria-label="Close menu"
				onclick={() => (open = false)}
			></button>
		{/if}

		<!-- Sidebar -->
		<aside
			bind:this={sidebarEl}
			inert={!isDesktop && !open}
			onkeydown={handleSidebarKeydown}
			role={open ? 'dialog' : 'complementary'}
			aria-modal={open ? 'true' : undefined}
			aria-label={open ? 'Navigation' : undefined}
			class="app-sidebar fixed inset-y-0 left-0 z-40 flex h-dvh w-64 flex-col border-r backdrop-blur-xl transition-transform duration-200 lg:sticky lg:top-0 lg:translate-x-0 {open
				? 'translate-x-0'
				: '-translate-x-full'}"
		>
			<div class="flex h-16 items-center px-5">
				{@render brand('lg')}
			</div>

			<nav class="flex-1 space-y-4 overflow-y-auto px-3 py-2">
				{#each visibleSections as section (section.label)}
					{@const sectionExpanded = isExpanded(section.label)}
					{@const sectionItemsId = sectionId(section.label)}
					<section class="app-nav-section" data-section={section.label}>
						<button
							type="button"
							aria-expanded={sectionExpanded}
							aria-controls={sectionItemsId}
							class="app-nav-section-header flex w-full cursor-pointer items-center gap-2 rounded-lg px-3 py-2 text-left text-xs font-semibold uppercase tracking-wide"
							onclick={() => toggleSection(section.label)}
						>
							<span class="flex-1">{section.label}</span>
							{#if section.label === 'Plan' && data.unreadCount > 0 && !sectionExpanded}
								<span class="app-unread-count grid h-5 min-w-[1.25rem] place-items-center rounded-full px-1.5 text-xs font-bold">{data.unreadCount}</span>
							{/if}
							<Icon
								name="chevron-down"
								class="app-nav-chevron h-4 w-4 transition-transform {sectionExpanded ? 'rotate-180' : ''}"
							/>
						</button>
						<div id={sectionItemsId} class="app-nav-section-items space-y-1" class:hidden={!sectionExpanded}>
							{#each section.items as item (item.href)}
								{@const active = activeItems[section.label] === item.href}
								{#if item.children}
									{@const itemExpanded = isItemExpanded(item.label)}
									{@const childrenId = itemChildrenId(item.label)}
									<button
										type="button"
										onclick={() => toggleItem(item.label)}
										aria-expanded={itemExpanded}
										aria-controls={childrenId}
										class="flex w-full cursor-pointer items-center gap-3 rounded-lg px-3 py-2 text-left text-sm font-medium transition {active
											? 'app-nav-item-active'
											: 'app-nav-item'}"
									>
										<Icon
											name={item.icon}
											class="h-5 w-5 {active ? 'app-nav-icon-active' : ''}"
										/>
										<span class="flex-1">{item.label}</span>
										<Icon
											name="chevron-down"
											class="app-nav-chevron h-4 w-4 transition-transform {itemExpanded ? 'rotate-180' : ''}"
										/>
									</button>
									{#if itemExpanded}
										{@const activeChild = active ? activeChildHref(path, item.children) : null}
										<div id={childrenId} class="ml-8 space-y-1">
											{#each item.children as child (child.href)}
												{@const childActive = activeChild === child.href}
												<a
													href={child.href}
													onclick={() => (open = false)}
													aria-current={childActive ? 'page' : undefined}
													class="flex items-center rounded-lg px-3 py-1.5 text-sm font-medium transition {childActive
														? 'app-nav-item-active'
														: 'app-nav-item'}"
													>
														{child.label}
													</a>

											{/each}
										</div>
									{/if}
								{:else}
									<a
										href={item.href}
										onclick={() => (open = false)}
										aria-current={active ? 'page' : undefined}
										class="flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition {active
											? 'app-nav-item-active'
											: 'app-nav-item'}"
									>
										<Icon
											name={item.icon}
											class="h-5 w-5 {active ? 'app-nav-icon-active' : ''}"
										/>
										<span class="flex-1">{item.label}</span>
										{#if item.href === '/notifications' && data.unreadCount > 0}
											<span class="app-unread-count grid h-5 min-w-[1.25rem] place-items-center rounded-full px-1.5 text-xs font-bold">{data.unreadCount}</span>
										{/if}
									</a>
								{/if}
							{/each}
						</div>
					</section>
				{/each}
			</nav>

			<!-- App footer -->
			<div class="app-sidebar-footer border-t p-3">
				<a
					href="/about"
					aria-current={path.startsWith('/about') ? 'page' : undefined}
					class="app-version-link flex items-center gap-3 rounded-lg px-3 py-2 transition {path.startsWith('/about') ? 'app-version-link-active' : ''}"
					title="{data.appName} {data.appVersion}"
				>
					<Icon name="info" class="h-5 w-5" />
					<span class="min-w-0">
						<span class="app-version-name block truncate text-sm font-semibold">{data.appName}</span>
						<span class="app-version-number block font-mono text-xs">{data.appVersion}</span>
					</span>
				</a>
			</div>
		</aside>

		<!-- Main column -->
		<div class="flex min-h-dvh min-w-0 flex-col">
			<!-- App top bar -->
			<header
				class="app-topbar sticky top-0 z-20 flex min-h-16 items-center gap-3 border-b px-4 py-2 backdrop-blur-xl sm:px-6 lg:px-8"
			>
				<button
					bind:this={hamburgerButton}
					class="icon-button lg:hidden"
					aria-label="Open menu"
					onclick={() => (open = true)}
				>
					<Icon name="menu" class="h-5 w-5" />
				</button>
				<div class="hidden min-w-0 sm:block lg:hidden">
					{@render brand('sm')}
				</div>
				<form
					class="app-search flex min-w-0 flex-1 items-center gap-2 rounded-full px-3 py-2"
					role="search"
					onsubmit={(event) => event.preventDefault()}
				>
					<label class="sr-only" for="app-shell-search">Search</label>
					<Icon name="search" class="h-4.5 w-4.5" />
					<input
						bind:this={searchInput}
						bind:value={searchValue}
						oninput={handleSearchInput}
						onkeydown={handleSearchKeydown}
						id="app-shell-search"
						type="search"
						class="app-search-input min-w-0 flex-1 bg-transparent text-sm outline-none"
						placeholder="Search trips, plans, documents"
						autocomplete="off"
					/>
				</form>
				{@render userMenu()}
			</header>

			<main id="main-content" tabindex="-1" class="w-full min-w-0 flex-1 px-4 py-6 sm:px-6 lg:px-10 lg:py-8">
				<div class="mx-auto w-full max-w-[96rem]">
					{@render children()}
				</div>
			</main>
		</div>
		</div>
	{/if}
</div>
