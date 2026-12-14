<script lang="ts">
	import { enhance } from '$app/forms';
	import { onMount } from 'svelte';
	import TimezoneSelect from '$lib/components/TimezoneSelect.svelte';
	import AdminEmailTabs from '$lib/components/AdminEmailTabs.svelte';
	import ConfirmButton from '$lib/components/ConfirmButton.svelte';
	import CopyButton from '$lib/components/CopyButton.svelte';
	import {
		DATE_FORMAT_OPTIONS,
		DATETIME_FORMAT_OPTIONS,
		DEFAULT_DATE_FORMAT,
		DEFAULT_DATETIME_FORMAT
	} from '$lib/dateFormat';
	import { useDateFormat } from '$lib/dateFormatContext.svelte';

	const { formatDate, formatDateTime } = useDateFormat();
	let { data, form } = $props();
	const s = $derived(data.settings);
	const m = $derived(data.mapSettings);
	const tab = $derived(data.tab);
	const emailTab = $derived(data.emailTab);
	const pageTitle = $derived({ general: 'Configuration', maps: 'Maps', email: 'Email', webhook: 'Webhooks', oauth: 'MCP Clients' }[tab]);
	const pageSubtitle = $derived({
		general: 'Configure instance-wide defaults and access policies.',
		maps: 'Choose map tiles, location data, and display settings.',
		email: 'Configure outgoing email, inbox processing, and AI parsing.',
		webhook: 'Send signed notifications to an external webhook.',
		oauth: 'Manage MCP client access, OAuth registration, and SSO sign-in (OIDC).'
	}[tab]);
	let globalAiAuthMode = $state<'token' | 'oauth'>('token');
	let globalImapEnabled = $state(true);
	let allowUserMcpClients = $state(false);
	onMount(() => {
		globalAiAuthMode = s.globalAiAuthMode ?? 'token';
		globalImapEnabled = s.globalImapEnabled;
		allowUserMcpClients = s.allowUserMcpClients;
	});

	const currencyOptions = ['USD', 'EUR', 'GBP', 'CAD', 'AUD', 'JPY', 'CHF', 'NZD', 'MXN'];

	const tileProviders = [
		{ value: 'openstreetmap', label: 'OpenStreetMap' },
		{ value: 'carto', label: 'CARTO Voyager' },
		{ value: 'maptiler', label: 'MapTiler' },
		{ value: 'stadia', label: 'Stadia Maps' },
		{ value: 'thunderforest', label: 'Thunderforest' },
		{ value: 'jawg', label: 'Jawg Maps' },
		{ value: 'protomaps', label: 'Protomaps' },
		{ value: 'custom', label: 'Custom' }
	];

	const placeSearchProviders = [
		{ value: 'nominatim', label: 'OpenStreetMap Nominatim' },
		{ value: 'google', label: 'Google Places' }
	];

	function getInitialTiles() {
		const ms = data.mapSettings;
		return {
			provider: ms.mapsTileProvider,
			url: ms.mapsTileUrl ?? '',
			attribution: ms.mapsTileAttribution ?? '',
			apiKey: ms.mapsTileApiKey ?? '',
			placeSearchProvider: ms.placeSearchProvider,
			placeSearchGoogleApiKey: ms.placeSearchGoogleApiKey ?? ''
		};
	}
	const initialTiles = getInitialTiles();
	let selectedProvider = $state(initialTiles.provider);
	let tileUrl = $state(initialTiles.url);
	let tileAttribution = $state(initialTiles.attribution);
	let tileApiKey = $state(initialTiles.apiKey);
	let selectedPlaceSearchProvider = $state(initialTiles.placeSearchProvider);
	let placeSearchGoogleApiKey = $state(initialTiles.placeSearchGoogleApiKey);
	let busyAction = $state('');

	const actionOf = (submitter: Element | null): string =>
		submitter?.getAttribute('formaction') ?? submitter?.closest('form')?.getAttribute('action') ?? '';

	const enhanceForm: NonNullable<Parameters<typeof enhance>[1]> = ({ submitter }) => {
		busyAction = actionOf(submitter);
		return async ({ update }) => {
			await update();
			busyAction = '';
		};
	};

	const enhanceMaps: NonNullable<Parameters<typeof enhance>[1]> = ({ submitter }) => {
		busyAction = actionOf(submitter);
		return async ({ update }) => {
			await update();
			tileApiKey = data.mapSettings.mapsTileApiKey ?? '';
			placeSearchGoogleApiKey = data.mapSettings.placeSearchGoogleApiKey ?? '';
			busyAction = '';
		};
	};

	const apiKeyVisible = $derived(
		['maptiler', 'stadia', 'thunderforest', 'jawg', 'protomaps'].includes(selectedProvider)
	);
	const customVisible = $derived(selectedProvider === 'custom');
	const googleKeyVisible = $derived(selectedPlaceSearchProvider === 'google');

</script>

<header class="page-header">
	<div>
		<h1 class="page-title">{pageTitle}</h1>
		<p class="page-subtitle">{pageSubtitle}</p>
	</div>
</header>

{#if form?.error}<p class="notice notice-error mt-4" role="alert">{form.error}</p>{/if}

{#if tab === 'general'}
<section class="mt-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
	<div class="metric-card">
		<p class="metric-label">Users</p>
		<p class="metric-value">{data.stats.users}</p>
	</div>
	<div class="metric-card">
		<p class="metric-label">Trips</p>
		<p class="metric-value">{data.stats.trips}</p>
	</div>
	<div class="metric-card">
		<p class="metric-label">Segments</p>
		<p class="metric-value">{data.stats.segments}</p>
	</div>
	<div class="metric-card">
		<p class="metric-label">Groups</p>
		<p class="metric-value">{data.stats.groups}</p>
	</div>
	<div class="metric-card">
		<p class="metric-label">Notifications</p>
		<p class="metric-value">{data.stats.notifications}</p>
	</div>
</section>
{/if}

<div class="mt-6">
	<div class="space-y-6">

		{#if tab === 'general'}
			<form method="POST" action="?/saveGeneral" class="space-y-6" use:enhance={enhanceForm} aria-busy={busyAction === '?/saveGeneral'}>
				<section class="card p-5 sm:p-6">
					<h2 class="section-title">General</h2>
					<div class="settings-rows">
						<div class="settings-row">
							<div>
								<label class="label" for="instanceName">Instance name</label>
								<p class="field-help">The display name for this Roamarr instance.</p>
							</div>
							<input id="instanceName" name="instanceName" value={s.instanceName} class="input" />
						</div>

						<div class="settings-row">
							<div>
								<label class="label" for="defaultCurrency">Default currency</label>
								<p class="field-help">Default currency for expenses and budgets.</p>
							</div>
							<select id="defaultCurrency" name="defaultCurrency" value={s.defaultCurrency} class="input" required>
								{#each currencyOptions as currency}
									<option value={currency}>{currency}</option>
								{/each}
							</select>
						</div>

						<div class="settings-row">
							<div>
								<label class="label" for="defaultTimezone">Default timezone</label>
								<p class="field-help">Used when a trip or segment has no timezone set.</p>
							</div>
							<TimezoneSelect id="defaultTimezone" name="defaultTimezone" value={s.defaultTimezone} class="input" />
						</div>

				<div class="settings-row">
					<div>
						<label class="label" for="defaultDateFormat">Default date format</label>
						<p class="field-help">How short dates (no time) appear across Roamarr.</p>
					</div>
					<select id="defaultDateFormat" name="defaultDateFormat" class="input" required>
						{#each DATE_FORMAT_OPTIONS as opt}
							<option value={opt.value} selected={(s.defaultDateFormat || 'yyyy-MM-dd') === opt.value}>
								{opt.label}
							</option>
						{/each}
					</select>
				</div>

				<div class="settings-row">
					<div>
						<label class="label" for="defaultDatetimeFormat">Default date/time format</label>
						<p class="field-help">How timestamps appear across Roamarr. Includes 24-hour options.</p>
					</div>
					<select id="defaultDatetimeFormat" name="defaultDatetimeFormat" class="input" required>
						{#each DATETIME_FORMAT_OPTIONS as opt}
							<option value={opt.value} selected={(s.defaultDatetimeFormat || 'yyyy-MM-dd h:mm a') === opt.value}>
								{opt.label}
							</option>
						{/each}
					</select>
				</div>

						<div class="settings-row">
							<div>
								<label class="label" for="allowRegistration">Allow self-registration</label>
								<p class="field-help">Let new users create their own accounts.</p>
							</div>
							<label class="checkbox-label">
								<input
									id="allowRegistration"
									type="checkbox"
									name="allowRegistration"
									checked={s.allowRegistration}
									class="checkbox"
								/>
								Enabled
							</label>
						</div>

						<div class="settings-row">
							<div>
								<label class="label" for="sessionCookieSameSite">Session cookie SameSite</label>
								<p class="field-help">
									Standard protection allows the session cookie on top-level cross-site navigation
									(e.g., OAuth redirects, email links). Strict forces re-login when arriving from
									external links, including OAuth authorization prompts and email links. The change
									only applies to sessions created after saving; existing sessions keep their previous
									attribute until the user signs in again.
								</p>
							</div>
							<select id="sessionCookieSameSite" name="sessionCookieSameSite" value={s.sessionCookieSameSite} class="input">
								<option value="lax">Lax</option>
								<option value="strict">Strict</option>
							</select>
						</div>

						<div class="settings-row">
							<div>
								<label class="label" for="defaultFlightCheckinLeadHours">Default flight check-in lead (hours)</label>
								<p class="field-help">Default notice period for flight check-in reminders.</p>
							</div>
						<input
							id="defaultFlightCheckinLeadHours"
							name="defaultFlightCheckinLeadHours"
							type="number"
							min="0"
							step="1"
							value={s.defaultFlightCheckinLeadHours ?? 24}
							required
							class="input"
						/>
						</div>

						<div class="settings-row">
							<div>
								<label class="label" for="defaultDocumentExpiryLeadDays">Default document expiry lead (days)</label>
								<p class="field-help">Default notice period for travel-document expiry reminders.</p>
							</div>
						<input
							id="defaultDocumentExpiryLeadDays"
							name="defaultDocumentExpiryLeadDays"
							type="number"
							min="0"
							step="1"
							value={s.defaultDocumentExpiryLeadDays ?? 90}
							required
							class="input"
						/>
						</div>
						<div class="settings-row">
							<div>
								<label class="label" for="defaultMailHoldLeadDays">Default mail hold lead (days)</label>
								<p class="field-help">Default notice before a mail hold ends. New users start with this value.</p>
							</div>
						<input
							id="defaultMailHoldLeadDays"
							name="defaultMailHoldLeadDays"
							type="number"
							min="0"
							step="1"
							value={s.defaultMailHoldLeadDays ?? 3}
							required
							class="input"
						/>
						</div>
						<div class="settings-row">
							<div><label class="label" for="emailPollIntervalMinutes">Email polling interval (minutes)</label><p class="field-help">How often enabled user inboxes are checked.</p></div>
							<input id="emailPollIntervalMinutes" name="emailPollIntervalMinutes" type="number" min="1" max="1440" value={s.emailPollIntervalMinutes} class="input" />
						</div>
					</div>

					<div class="mt-6 flex justify-end">
						<button class="btn btn-primary" class:btn-loading={busyAction === '?/saveGeneral'} disabled={!!busyAction}>Save general settings</button>
					</div>
				</section>
			</form>

			<form method="POST" action="?/saveEmbeddings" class="space-y-6" use:enhance={enhanceForm} aria-busy={busyAction === '?/saveEmbeddings' || busyAction === '?/reindexEmbeddings'}>
				<section class="card p-5 sm:p-6">
					<h2 class="section-title">Semantic search (ANN)</h2>
					<p class="mt-1 text-sm muted">
						Optional local MiniLM embeddings via ONNX Runtime. When enabled, Roamarr downloads
						<code class="md-code-inline">sentence-transformers/all-MiniLM-L6-v2</code> (ONNX) from Hugging Face Hub and
						indexes trips and segments for contextual search with MongrelDB ANN. Disabled by default.
					</p>
					<div class="settings-rows mt-4">
						<div class="settings-row">
							<div>
								<label class="label" for="embeddingsEnabled">Enable semantic search</label>
								<p class="field-help">
									First enable downloads the model (~90&nbsp;MB) and reindexes existing data. Status:
									<strong>{s.embeddings?.status ?? 'disabled'}</strong>
									{#if s.embeddings?.error}
										— {s.embeddings.error}
									{/if}
								</p>
							</div>
							<label class="checkbox-label">
								<input
									id="embeddingsEnabled"
									type="checkbox"
									name="embeddingsEnabled"
									checked={s.embeddings?.enabled}
									class="checkbox"
								/>
								Enabled
							</label>
						</div>
						<div class="settings-row">
							<div>
								<label class="label" for="embeddingsModel">Embedding model</label>
								<p class="field-help">
									Default is MiniLM-L6-v2. Runtime uses the ONNX/ORT conversion from Hugging Face Hub.
								</p>
							</div>
							<input
								id="embeddingsModel"
								name="embeddingsModel"
								class="input"
								value={s.embeddings?.model ?? 'sentence-transformers/all-MiniLM-L6-v2'}
							/>
						</div>
						{#if s.embeddings?.readyAt}
							<div class="settings-row">
								<div>
									<p class="label">Model ready</p>
									<p class="field-help">Last successful load / reindex time.</p>
								</div>
								<span class="code-chip">{formatDateTime(s.embeddings.readyAt)}</span>
							</div>
						{/if}
					</div>
					<div class="mt-6 flex justify-end gap-2">
						{#if s.embeddings?.enabled}
							<button class="btn btn-secondary" name="intent" value="reindex" formaction="?/reindexEmbeddings" class:btn-loading={busyAction === '?/reindexEmbeddings'} disabled={!!busyAction}>
								Reindex now
							</button>
						{/if}
						<button class="btn btn-primary" name="intent" value="save" class:btn-loading={busyAction === '?/saveEmbeddings'} disabled={!!busyAction}>Save semantic search</button>
					</div>
				</section>
			</form>
		{/if}

		{#if tab === 'maps'}
			<section class="card p-5 sm:p-6">
				<h2 class="section-title">Maps</h2>
				<p class="mt-1 text-sm muted">
					Show a 2D map of the next upcoming city on each trip page, plus a 3D globe you can open
					from it. City data comes from GeoNames; the Earth texture from NASA; borders from Natural Earth.
				</p>

				{#if m.mapsEnabled}
					<p class="notice notice-success mt-4">Maps are enabled.</p>
					<ul class="mt-3 space-y-1 text-sm muted">
						<li>
							City database: {m.cityCount.toLocaleString()} cities
							{#if m.mapsGeonamesImportedAt}(imported {formatDateTime(m.mapsGeonamesImportedAt)}){/if}
						</li>
						<li>
							Earth texture:
							{#if m.textureReady}
								ready{#if m.textureImportedAt}{' '}(downloaded {formatDateTime(m.textureImportedAt)}){/if}
							{:else}
								<span class="text-[var(--theme-readable-warning)]">Not downloaded. Use “Re-import textures”.</span>
							{/if}
						</li>
						<li>Country borders: bundled (Natural Earth, public domain)</li>
					</ul>
					<div class="mt-4 flex flex-wrap gap-3">
						<form method="POST" action="?/reimportCities" use:enhance={enhanceMaps} aria-busy={busyAction === '?/reimportCities'}>
							<button class="btn btn-secondary" type="submit" class:btn-loading={busyAction === '?/reimportCities'} disabled={!!busyAction}>Re-import city database</button>
						</form>
						<form method="POST" action="?/reimportTexture" use:enhance={enhanceMaps} aria-busy={busyAction === '?/reimportTexture'}>
							<button class="btn btn-secondary" type="submit" class:btn-loading={busyAction === '?/reimportTexture'} disabled={!!busyAction}>Re-import textures</button>
						</form>
						<form method="POST" action="?/disableMaps" use:enhance={enhanceMaps} aria-busy={busyAction === '?/disableMaps'}>
							<ConfirmButton type="submit" class="btn btn-secondary" message="Disable maps? The city database and Earth texture are kept." confirmLabel="Disable Maps">Disable Maps</ConfirmButton>
						</form>
					</div>
				{:else}
					<p class="notice notice-info mt-4">
						{#if m.cityCount > 0 || m.textureReady}
							Maps are disabled. Some data is already downloaded ({m.cityCount.toLocaleString()} cities{#if m.textureReady}, texture ready{/if}).
							Re-enabling re-checks and fetches anything missing.
						{:else}
							Maps are not set up yet. Enabling downloads the city database and Earth texture.
						{/if}
					</p>
					<form method="POST" action="?/enableMaps" use:enhance={enhanceMaps} aria-busy={busyAction === '?/enableMaps'}>
						<button class="btn btn-primary mt-4" type="submit" class:btn-loading={busyAction === '?/enableMaps'} disabled={!!busyAction}>Enable Maps</button>
					</form>
					<p class="mt-4 text-sm muted">
						Automatic download not working? Download
						<a
							class="link"
							href="https://download.geonames.org/export/dump/cities1000.zip"
							target="_blank"
							rel="noopener">cities1000.zip</a>
						and upload it below.
					</p>
					<form method="POST" action="?/importGeonames" enctype="multipart/form-data" use:enhance={enhanceMaps} aria-busy={busyAction === '?/importGeonames'} class="mt-3 flex flex-wrap items-end gap-3">
						<div class="field">
							<label class="label" for="cities1000">cities1000.zip</label>
							<input id="cities1000" name="cities1000" type="file" accept=".zip" class="input" />
						</div>
						<button class="btn btn-secondary" type="submit" class:btn-loading={busyAction === '?/importGeonames'} disabled={!!busyAction}>Import from file</button>
					</form>
				{/if}
				<p class="mt-4 text-xs text-readable-faint">
					Map data © <a class="link" href="https://www.geonames.org/" target="_blank" rel="noopener">GeoNames.org</a>, CC-BY 4.0.
					Tile provider attribution is shown on each map.
				</p>

				<form method="POST" action="?/saveMaps" class="space-y-6" use:enhance={enhanceMaps} aria-busy={busyAction === '?/saveMaps'}>
					<div class="mt-6 border-t border-(--theme-line) pt-6">
						<h3 class="subsection-title mb-4">Map tiles</h3>
						<div class="settings-rows">
							<div class="settings-row">
								<div>
									<label class="label" for="mapsTileProvider">Provider</label>
									<p class="field-help">Tile provider used for maps on trip pages.</p>
								</div>
								<div>
									<select id="mapsTileProvider" name="mapsTileProvider" bind:value={selectedProvider} class="input" required>
										{#each tileProviders as provider}
											<option value={provider.value}>{provider.label}</option>
										{/each}
									</select>
									{#if !apiKeyVisible && m.mapsTileApiKey}
										<label class="checkbox-label mt-2 text-xs">
											<input type="checkbox" name="clearMapsTileApiKey" class="checkbox" />
											Clear the stored key
										</label>
									{/if}
								</div>
							</div>

							{#if apiKeyVisible}
								<div class="settings-row">
									<div>
										<label class="label" for="mapsTileApiKey">API key</label>
										<p class="field-help">Required by this provider for map tiles.</p>
									</div>
									<div>
										<input
											id="mapsTileApiKey"
											name="mapsTileApiKey"
											type="password"
											bind:value={tileApiKey}
											placeholder="API key"
											class="input"
										/>
										{#if m.mapsTileApiKey}
											<label class="checkbox-label mt-2 text-xs">
												<input type="checkbox" name="clearMapsTileApiKey" class="checkbox" />
												Clear the stored key
											</label>
										{/if}
									</div>
								</div>
							{/if}

							{#if customVisible}
								<div class="settings-row">
									<div>
										<label class="label" for="mapsTileUrl">Tile URL template</label>
										<p class="field-help">Tile URL template with {'{z}'}, {'{x}'}, and {'{y}'} placeholders.</p>
									</div>
									<input
										id="mapsTileUrl"
										name="mapsTileUrl"
										type="url"
										bind:value={tileUrl}
										placeholder={'https://example.com/tiles/{z}/{x}/{y}.png'}
										class="input"
									/>
								</div>

								<div class="settings-row">
									<div>
										<label class="label" for="mapsTileAttribution">Attribution</label>
										<p class="field-help">Attribution HTML shown on the map.</p>
									</div>
									<input
										id="mapsTileAttribution"
										name="mapsTileAttribution"
										bind:value={tileAttribution}
										placeholder="&copy; Map data contributors"
										class="input"
									/>
								</div>
							{/if}
						</div>
					</div>

					<div class="mt-6 border-t border-(--theme-line) pt-6">
						<h3 class="subsection-title mb-4">Place search</h3>
						<div class="settings-rows">
							<div class="settings-row">
								<div>
									<label class="label" for="placeSearchProvider">Provider</label>
									<p class="field-help">Search backend used to prefill the saved-place form.</p>
								</div>
								<select id="placeSearchProvider" name="placeSearchProvider" bind:value={selectedPlaceSearchProvider} class="input" required>
									{#each placeSearchProviders as provider}
										<option value={provider.value}>{provider.label}</option>
									{/each}
								</select>
							</div>

							{#if googleKeyVisible}
								<div class="settings-row">
									<div>
										<label class="label" for="placeSearchGoogleApiKey">Google Places API key</label>
										<p class="field-help">Required for Google Places. Stored encrypted; leave the masked value unchanged to keep the saved key.</p>
									</div>
									<div>
										<input
											id="placeSearchGoogleApiKey"
											name="placeSearchGoogleApiKey"
											type="password"
											bind:value={placeSearchGoogleApiKey}
											placeholder="API key"
											class="input"
											autocomplete="off"
										/>
										{#if data.mapSettings.placeSearchGoogleApiKey}
											<label class="checkbox-label mt-2 text-xs">
												<input type="checkbox" name="clearPlaceSearchGoogleApiKey" class="checkbox" />
												Clear the stored key
											</label>
										{/if}
									</div>
								</div>
							{/if}
						</div>
					</div>

					<div class="mt-6 flex justify-end">
						<button class="btn btn-primary" class:btn-loading={busyAction === '?/saveMaps'} disabled={!!busyAction}>Save map settings</button>
					</div>
				</form>
			</section>
		{/if}

		{#if tab === 'email'}
			<AdminEmailTabs active={emailTab} />
			<form method="POST" action="?/saveEmail" class="space-y-6" use:enhance={enhanceForm} aria-busy={busyAction === '?/saveEmail' || busyAction === '?/testEmail'}>
				<input type="hidden" name="section" value={emailTab} />
				{#if emailTab === 'access'}
				<section class="card p-5 sm:p-6">
					<h2 class="section-title">Per-user email settings</h2>
					<div class="settings-rows mt-4">
						<div class="settings-row"><div class="sm:col-span-2"><label class="checkbox-label" for="allowUserImap"><input id="allowUserImap" name="allowUserImap" type="checkbox" class="checkbox" checked={s.allowUserImap} />Allow Per-User IMAP</label><p class="field-help mt-1">Users may configure their own inbox monitoring connection.</p></div></div>
						<div class="settings-row"><div class="sm:col-span-2"><label class="checkbox-label" for="allowUserSmtp"><input id="allowUserSmtp" name="allowUserSmtp" type="checkbox" class="checkbox" checked={s.allowUserSmtp} />Allow Per-User SMTP</label><p class="field-help mt-1">Users may configure their own server for notifications sent to themselves.</p></div></div>
						<div class="settings-row"><div class="sm:col-span-2"><label class="checkbox-label" for="allowUserParsingProviders"><input id="allowUserParsingProviders" name="allowUserParsingProviders" type="checkbox" class="checkbox" checked={s.allowUserParsingProviders} />Allow Per-User Parsing Providers</label><p class="field-help mt-1">Users may override the global parsing provider.</p></div></div>
					</div>
					<div class="mt-6 flex justify-end"><button class="btn btn-primary" class:btn-loading={busyAction === '?/saveEmail'} disabled={!!busyAction}>Save email settings</button></div>
				</section>
				{/if}

				{#if emailTab === 'outbound'}
				<section class="card p-5 sm:p-6">
					<h2 class="section-title">Global Outbound Emails (SMTP)</h2>
					<p class="field-help mt-1">Sends system notifications. This connection is not used for inbound trip processing.</p>
					<div class="settings-rows">
						<div class="settings-row">
							<div>
								<label class="label" for="smtpHost">Host</label>
								<p class="field-help">SMTP server hostname.</p>
							</div>
							<input id="smtpHost" name="smtpHost" value={s.smtpHost ?? ''} placeholder="smtp.example.com" class="input" />
						</div>

						<div class="settings-row">
							<div>
								<label class="label" for="smtpPort">Port</label>
								<p class="field-help">Typically 587 (STARTTLS) or 465 (TLS).</p>
							</div>
							<input id="smtpPort" name="smtpPort" type="number" min="1" max="65535" step="1" value={s.smtpPort ?? ''} placeholder="587" class="input" />
						</div>

						<div class="settings-row">
							<div>
								<label class="label" for="smtpSecurity">Transport security</label>
								<p class="field-help">Explicitly select STARTTLS (587) or implicit TLS (465) to match your server.</p>
							</div>
							<select id="smtpSecurity" name="smtpSecurity" class="input">
								<option value="" selected={!s.smtpSecurity}>Default (STARTTLS)</option>
								<option value="starttls" selected={s.smtpSecurity === 'starttls'}>STARTTLS (recommended)</option>
								<option value="ssl/tls" selected={s.smtpSecurity === 'ssl/tls'}>SSL/TLS (implicit, port 465)</option>
								<option value="none" selected={s.smtpSecurity === 'none'}>None (plaintext)</option>
							</select>
						</div>

						<div class="settings-row">
							<div>
								<label class="label" for="smtpUser">Username</label>
								<p class="field-help">SMTP authentication username.</p>
							</div>
							<input id="smtpUser" name="smtpUser" value={s.smtpUser ?? ''} placeholder="apikey" class="input" />
						</div>

						<div class="settings-row">
							<div>
								<label class="label" for="smtpPass">Password</label>
								<p class="field-help">Leave the masked value to keep the stored secret.</p>
							</div>
							<div>
								<input id="smtpPass" name="smtpPass" type="password" value={s.smtpPass} placeholder="Password" class="input" />
								{#if s.smtpPass}
									<label class="checkbox-label mt-2 text-xs">
										<input type="checkbox" name="clearSmtpPass" class="checkbox" />
										Clear the stored password
									</label>
								{/if}
							</div>
						</div>

						<div class="settings-row">
							<div>
								<label class="label" for="smtpFrom">From address</label>
								<p class="field-help">The sender address used for outgoing email.</p>
							</div>
							<input id="smtpFrom" name="smtpFrom" value={s.smtpFrom ?? ''} placeholder="roamarr@example.com" class="input" />
						</div>
					</div>

					<div class="mt-6 flex flex-wrap justify-end gap-2">
						<button class="btn btn-ghost" type="submit" formaction="?/testEmail" class:btn-loading={busyAction === '?/testEmail'} disabled={!!busyAction}>Send test email</button>
						<button class="btn btn-primary" class:btn-loading={busyAction === '?/saveEmail'} disabled={!!busyAction}>Save email settings</button>
					</div>
				</section>
				{/if}

				{#if emailTab === 'inbound'}
				<section class="card p-5 sm:p-6">
					<h2 class="section-title">Global Email Inbox (IMAP)</h2>
					<p class="field-help mt-1">Monitors one shared inbox. Mail is assigned only when its sender exactly matches an enabled Roamarr user.</p>
					<div class="settings-rows mt-4">
						<div class="settings-row"><div class="sm:col-span-2"><label class="checkbox-label" for="globalImapEnabled"><input id="globalImapEnabled" name="globalImapEnabled" type="checkbox" class="checkbox" bind:checked={globalImapEnabled} />Enable global inbox processing</label></div></div>
						{#if globalImapEnabled}
						<div class="settings-row"><label class="label" for="globalImapHost">IMAP host</label><input id="globalImapHost" name="globalImapHost" class="input" value={s.globalImapHost ?? ''} /></div>
						<div class="settings-row"><label class="label" for="globalImapPort">IMAP port</label><input id="globalImapPort" name="globalImapPort" type="number" min="1" max="65535" step="1" class="input" value={s.globalImapPort ?? ''} placeholder="993" /></div>
						<div class="settings-row"><label class="label" for="globalImapSecurity">Security</label><select id="globalImapSecurity" name="globalImapSecurity" class="input"><option value="ssl/tls" selected={s.globalImapSecurity === 'ssl/tls'}>SSL/TLS</option><option value="starttls" selected={s.globalImapSecurity === 'starttls'}>STARTTLS</option><option value="none" selected={s.globalImapSecurity === 'none'}>None</option></select></div>
						<div class="settings-row"><label class="label" for="globalImapUsername">Username</label><input id="globalImapUsername" name="globalImapUsername" class="input" value={s.globalImapUsername ?? ''} /></div>
						<div class="settings-row">
							<label class="label" for="globalImapPassword">Password</label>
							<div>
								<input id="globalImapPassword" name="globalImapPassword" type="password" class="input" value={s.globalImapPassword} />
								{#if s.globalImapPassword}
									<label class="checkbox-label mt-2 text-xs">
										<input type="checkbox" name="clearGlobalImapPassword" class="checkbox" />
										Clear the stored password
									</label>
								{/if}
							</div>
						</div>
						<div class="settings-row"><label class="label" for="globalImapMailbox">Mailbox</label><input id="globalImapMailbox" name="globalImapMailbox" class="input" value={s.globalImapMailbox} /></div>
						{/if}
					</div>
					{#if globalImapEnabled && s.globalImapLastPolledAt}<p class="field-help mt-3">Last checked: {formatDateTime(s.globalImapLastPolledAt)}. {s.globalImapLastError ? `Error: ${s.globalImapLastError}` : 'No error.'}</p>{/if}
					<div class="mt-6 flex justify-end"><button class="btn btn-primary" class:btn-loading={busyAction === '?/saveEmail'} disabled={!!busyAction}>Save email settings</button></div>
				</section>
				{/if}

				{#if emailTab === 'parsing'}
				<section class="card p-5 sm:p-6">
					<h2 class="section-title">Global Email Parsing</h2>
					<p class="field-help mt-1">Optional AI parsing for all inboxes. API base URL, model, and one authentication method are required when enabled.</p>
					<label class="checkbox-label mt-4" for="globalAiEnabled"><input id="globalAiEnabled" name="globalAiEnabled" type="checkbox" class="checkbox" checked={s.globalAiEnabled} />Use an OpenAI-compatible API</label>
					<div class="settings-rows mt-4">
						<div class="settings-row"><div><label class="label" for="globalAiBaseUrl">API base URL <span aria-hidden="true">*</span></label><p class="field-help">Provider root ending before <code class="md-code-inline">/chat/completions</code>. Example: <code class="md-code-inline">https://api.minimax.io/v1</code>.</p></div><input id="globalAiBaseUrl" name="globalAiBaseUrl" type="url" class="input" value={s.globalAiBaseUrl ?? ''} /></div>
						<div class="settings-row"><div><label class="label" for="globalAiModel">Model <span aria-hidden="true">*</span></label><p class="field-help">Exact provider model ID, such as <code class="md-code-inline">MiniMax-M2.7</code>.</p></div><input id="globalAiModel" name="globalAiModel" class="input" value={s.globalAiModel ?? ''} /></div>
						<div class="settings-row items-start"><div><span class="label">Authentication <span aria-hidden="true">*</span></span><p class="field-help">Choose the credential type issued by your provider.</p></div><div class="space-y-2"><label class="checkbox-label"><input bind:group={globalAiAuthMode} name="globalAiAuthMode" type="radio" value="token" />API/Subscription Key</label><label class="checkbox-label"><input bind:group={globalAiAuthMode} name="globalAiAuthMode" type="radio" value="oauth" />OAuth Credentials</label></div></div>
						{#if globalAiAuthMode === 'token'}
						<div class="settings-row"><div><label class="label" for="globalAiToken">API/Subscription Key</label><p class="field-help">API key or subscription key issued by the provider.</p></div><div><input id="globalAiToken" name="globalAiToken" type="password" class="input" value={s.globalAiToken} />{#if s.globalAiToken}<label class="checkbox-label mt-2 text-xs"><input type="checkbox" name="clearGlobalAiToken" class="checkbox" />Clear stored key</label>{/if}</div></div>
						{:else}
						<div class="settings-row"><div><label class="label" for="globalAiTokenUrl">OAuth token URL</label><p class="field-help">OAuth alternative to a bearer token. Required with client ID and client secret.</p></div><input id="globalAiTokenUrl" name="globalAiTokenUrl" type="url" class="input" value={s.globalAiTokenUrl ?? ''} /></div>
						<div class="settings-row"><div><label class="label" for="globalAiClientId">OAuth client ID</label><p class="field-help">Issued by the provider. Required only for OAuth authentication.</p></div><input id="globalAiClientId" name="globalAiClientId" class="input" value={s.globalAiClientId ?? ''} /></div>
						<div class="settings-row"><div><label class="label" for="globalAiClientSecret">OAuth client secret</label><p class="field-help">Issued with the client ID. Required only for OAuth authentication.</p></div><div><input id="globalAiClientSecret" name="globalAiClientSecret" type="password" class="input" value={s.globalAiClientSecret} />{#if s.globalAiClientSecret}<label class="checkbox-label mt-2 text-xs"><input type="checkbox" name="clearGlobalAiClientSecret" class="checkbox" />Clear stored client secret</label>{/if}</div></div>
						<div class="settings-row"><div><label class="label" for="globalAiScope">OAuth scope</label><p class="field-help">Optional. Leave blank unless the provider documents a required scope.</p></div><input id="globalAiScope" name="globalAiScope" class="input" value={s.globalAiScope ?? ''} /></div>
						{/if}
					</div>
					<div class="mt-6 flex justify-end"><button class="btn btn-primary" class:btn-loading={busyAction === '?/saveEmail'} disabled={!!busyAction}>Save email settings</button></div>
				</section>
				{/if}
			</form>
		{/if}

		{#if tab === 'webhook'}
			<form method="POST" action="?/saveWebhook" class="space-y-6" use:enhance={enhanceForm} aria-busy={busyAction === '?/saveWebhook' || busyAction === '?/testNotification'}>
				<section class="card p-5 sm:p-6">
					<h2 class="section-title">Webhook</h2>
					<div class="settings-rows">
						<div class="settings-row">
							<div>
								<label class="label" for="webhookUrl">Webhook URL</label>
								<p class="field-help">POSTs JSON {`{title, body, link}`} with X-Roamarr-Signature (HMAC-SHA256) and X-Roamarr-Timestamp headers.</p>
							</div>
							<input
								id="webhookUrl"
								name="webhookUrl"
								type="url"
								value={s.webhookUrl ?? ''}
								placeholder="https://example.com/webhook"
								class="input"
							/>
						</div>
					</div>
				</section>

				<section class="card p-5 sm:p-6">
					<h2 class="section-title">ntfy</h2>
					<p class="mt-1 text-sm muted">Publish notifications to an <a class="link" href="https://ntfy.sh" target="_blank" rel="noopener noreferrer">ntfy</a> topic. Leave the topic empty to disable this channel.</p>
					<div class="settings-rows">
						<div class="settings-row">
							<div>
								<label class="label" for="ntfyServerUrl">Server URL</label>
								<p class="field-help">Defaults to https://ntfy.sh. Self-hosted servers must use https.</p>
							</div>
							<input
								id="ntfyServerUrl"
								name="ntfyServerUrl"
								type="url"
								value={s.ntfyServerUrl ?? ''}
								placeholder="https://ntfy.sh"
								class="input"
							/>
						</div>
						<div class="settings-row">
							<div>
								<label class="label" for="ntfyTopic">Topic</label>
								<p class="field-help">Letters, digits, dashes and underscores, up to 64 characters. Treat the topic as a secret — anyone who knows it can subscribe.</p>
							</div>
							<input
								id="ntfyTopic"
								name="ntfyTopic"
								value={s.ntfyTopic ?? ''}
								placeholder="roamarr-alerts"
								class="input"
							/>
						</div>
						<div class="settings-row">
							<div>
								<label class="label" for="ntfyToken">Access token</label>
								<p class="field-help">Optional Bearer token for protected topics. Stored encrypted.</p>
							</div>
							<div>
								<input
									id="ntfyToken"
									name="ntfyToken"
									type="password"
									value={s.ntfyToken ?? ''}
									autocomplete="off"
									class="input"
								/>
								{#if s.ntfyToken}
									<label class="checkbox-label mt-2 text-xs">
										<input id="clearNtfyToken" type="checkbox" name="clearNtfyToken" class="checkbox" />
										Clear the stored token
									</label>
								{/if}
							</div>
						</div>
					</div>

					<div class="mt-6 flex flex-wrap justify-end gap-2">
						<button class="btn btn-ghost" type="submit" formaction="?/testNotification" class:btn-loading={busyAction === '?/testNotification'} disabled={!!busyAction}>Send test notification</button>
						<button class="btn btn-primary" class:btn-loading={busyAction === '?/saveWebhook'} disabled={!!busyAction}>Save webhook settings</button>
					</div>
				</section>
			</form>
		{/if}

		{#if tab === 'oauth'}
			<form method="POST" action="?/saveOauth" class="space-y-6" use:enhance={enhanceForm} aria-busy={busyAction === '?/saveOauth'}>
				<section class="card p-5 sm:p-6">
					<h2 class="section-title">MCP Clients</h2>
					<p class="mt-1 text-sm muted">
						Controls which OAuth clients may connect to Roamarr's MCP server. When the allow-list is empty, users can register and authorize any OAuth client. When it
						contains one or more client IDs, only those clients may be authorized. SSO sign-in (OIDC) is configured in the card below.
					</p>
					<label class="checkbox-label mt-4" for="allowUserMcpClients"><input id="allowUserMcpClients" name="allowUserMcpClients" type="checkbox" class="checkbox" bind:checked={allowUserMcpClients} />Allow users to set up MCP Clients</label>
					<label class="checkbox-label mt-3 items-start" for="allowMcpPii">
						<input id="allowMcpPii" name="allowMcpPii" type="checkbox" class="checkbox mt-0.5" checked={s.allowMcpPii} />
						<span>
							<span class="block">Allow private travel details through MCP</span>
							<span class="field-help block">Users must also approve this access for each MCP client. This includes trip notes, confirmation numbers, and itinerary details. Payment card numbers and travel document numbers stay protected.</span>
						</span>
					</label>
					{#if allowUserMcpClients}
					<div class="settings-rows mt-4">
						<div class="settings-row items-start">
							<div class="self-start">
								<label class="label" for="oauthClientAllowList">Allowed client IDs</label>
								<p class="field-help">One client ID per line. Leave empty to allow all clients.</p>
							</div>
							<textarea
								id="oauthClientAllowList"
								name="oauthClientAllowList"
								rows="4"
								class="textarea font-mono"
								value={(s.oauthClientAllowList ?? []).join('\n')}
							></textarea>
						</div>
					</div>
					{/if}

					<div class="mt-6 flex justify-end">
						<button class="btn btn-primary" class:btn-loading={busyAction === '?/saveOauth'} disabled={!!busyAction}>Save settings</button>
					</div>
				</section>
			</form>

			<form method="POST" action="?/saveOidc" class="space-y-6" use:enhance={enhanceForm} aria-busy={busyAction === '?/saveOidc'}>
				<section class="card p-5 sm:p-6">
					<h2 class="section-title">Single Sign-On (OIDC)</h2>
					<p class="mt-1 text-sm muted">
						Let users sign in with an external OpenID Connect provider (Authentik, Keycloak, Google, …).
						Register this redirect URI with the provider:
					</p>
					<div class="mt-3 flex items-center gap-2">
						<code class="md-code-inline min-w-0 flex-1 break-all">{data.oidcRedirectUri}</code>
						<CopyButton text={data.oidcRedirectUri} class="btn btn-ghost btn-sm shrink-0" />
					</div>
					<label class="checkbox-label mt-4" for="oidcEnabled">
						<input id="oidcEnabled" name="oidcEnabled" type="checkbox" class="checkbox" checked={s.oidcEnabled} />
						Enable SSO sign-in
					</label>
					<div class="settings-rows mt-4">
						<div class="settings-row">
							<div>
								<label class="label" for="oidcDisplayName">Button label</label>
								<p class="field-help">Shown on the login page as "Sign in with …". Defaults to SSO.</p>
							</div>
							<input id="oidcDisplayName" name="oidcDisplayName" value={s.oidcDisplayName} placeholder="SSO" class="input" />
						</div>
						<div class="settings-row">
							<div>
								<label class="label" for="oidcDiscoveryUrl">Discovery URL</label>
								<p class="field-help">Issuer base URL or full .well-known/openid-configuration URL.</p>
							</div>
							<input
								id="oidcDiscoveryUrl"
								name="oidcDiscoveryUrl"
								type="url"
								value={s.oidcDiscoveryUrl ?? ''}
								placeholder="https://auth.example.com/application/o/roamarr"
								class="input"
							/>
						</div>
						<div class="settings-row">
							<div>
								<label class="label" for="oidcClientId">Client ID</label>
								<p class="field-help">Client ID issued by the provider.</p>
							</div>
							<input id="oidcClientId" name="oidcClientId" value={s.oidcClientId ?? ''} class="input" />
						</div>
						<div class="settings-row">
							<div>
								<label class="label" for="oidcClientSecret">Client secret</label>
								<p class="field-help">Leave the masked value to keep the stored secret. Encrypted at rest.</p>
							</div>
							<div>
								<input id="oidcClientSecret" name="oidcClientSecret" type="password" value={s.oidcClientSecret} placeholder="Client secret" class="input" />
								{#if s.oidcClientSecret}
									<label class="checkbox-label mt-2 text-xs">
										<input type="checkbox" name="clearOidcClientSecret" class="checkbox" />
										Clear the stored secret
									</label>
								{/if}
							</div>
						</div>
					</div>
					<p class="mt-3 text-sm muted">
						New accounts are created via SSO only while self-registration is allowed. Users with two-factor
						authentication still complete their 2FA challenge after SSO.
					</p>

					<div class="mt-6 flex justify-end">
						<button class="btn btn-primary" class:btn-loading={busyAction === '?/saveOidc'} disabled={!!busyAction}>Save SSO settings</button>
					</div>
				</section>
			</form>
		{/if}

	</div>

</div>
