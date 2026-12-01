<script lang="ts">
	import { DateTime } from 'luxon';
	import { SEG } from '$lib/segmentLabels';
	import { useDateFormat } from '$lib/dateFormatContext.svelte';
	import { formatZoneLabel } from '$lib/dateFormat';
	import { formatDestination } from '$lib/tripDestination';
	import { segmentStatusClass, segmentStatusLabel } from '$lib/segmentStatus';
	import Icon from '$lib/components/Icon.svelte';
	import SegmentIcon from '$lib/components/SegmentIcon.svelte';
	import { groupSegmentsByDay } from '../../trips/[id]/tripDetailHelpers';

	let { data } = $props();
	const { formatDate, formatDateTime, formatTime } = useDateFormat();
	const destinationLabel = $derived(
		formatDestination(data.trip.destinationCityName, data.trip.destinationCountryCode)
	);
	const dayGroups = $derived(groupSegmentsByDay(data.trip.segments));

	function zoneLabel(iso: string, timeZone: string): string {
		return formatZoneLabel(iso, timeZone) || timeZone;
	}

	function localDate(iso: string, timeZone: string): string | null {
		const dt = DateTime.fromISO(iso, { zone: 'utc' }).setZone(timeZone);
		return dt.isValid ? dt.toISODate() : null;
	}

	function whenLine(s: {
		startAt: string;
		endAt?: string | null;
		startTz?: string | null;
		endTz?: string | null;
	}): string {
		const startTz = s.startTz ?? 'UTC';
		const endTz = s.endTz ?? startTz;
		let line = `${formatTime(s.startAt, startTz)} ${zoneLabel(s.startAt, startTz)}`;
		if (!s.endAt) return line;
		const sameDay = localDate(s.endAt, endTz) != null && localDate(s.endAt, endTz) === localDate(s.startAt, startTz);
		const endZone = zoneLabel(s.endAt, endTz);
		line += sameDay
			? ` → ${formatTime(s.endAt, endTz)} ${endZone}`
			: ` → ${formatDateTime(s.endAt, { timeZone: endTz })} ${endZone}`;
		return line;
	}

	function placeLines(s: {
		venue?: string | null;
		cityName?: string | null;
		countryCode?: string | null;
		location?: string | null;
	}): string[] {
		const city = formatDestination(s.cityName, s.countryCode);
		const lines: string[] = [];
		if (s.venue) lines.push(s.venue);
		if (city && city !== s.venue) lines.push(city);
		if (s.location && s.location !== s.venue && s.location !== city) lines.push(s.location);
		return lines;
	}

	function meetingLine(s: {
		meetingPoint?: string | null;
		meetingAt?: string | null;
		startTz?: string | null;
	}): string {
		const tz = s.startTz ?? 'UTC';
		const parts: string[] = [];
		if (s.meetingPoint) parts.push(s.meetingPoint);
		if (s.meetingAt) parts.push(`${formatTime(s.meetingAt, tz)} ${zoneLabel(s.meetingAt, tz)}`);
		return parts.join(' · ');
	}
</script>

<div class="card w-full max-w-3xl p-5 sm:p-6">
	<p class="text-xs font-medium tracking-wide text-[var(--theme-brand-readable)] uppercase">Shared via {data.instanceName}</p>
	<h1 class="page-title mt-2">{data.trip.name}</h1>
	<p class="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted">
		{#if destinationLabel}
			<span class="flex items-center gap-1.5">
				<Icon name="location" class="h-4 w-4 shrink-0 text-muted" />
				{destinationLabel}
			</span>
		{/if}
		{#if data.trip.startDate || data.trip.endDate}
			<span class="font-mono text-xs text-muted">{formatDate(data.trip.startDate) || '—'} → {formatDate(data.trip.endDate) || '—'}</span>
		{/if}
	</p>

	<h2 class="section-title mt-7 mb-3">Itinerary</h2>
	{#if dayGroups.length}
		<div class="space-y-6">
			{#each dayGroups as group (group.key)}
				<section>
					<h3 class="subsection-title mb-2">{group.label}</h3>
					<ul class="list-stack">
						{#each group.segments as s (s.id)}
							<li class="list-item flex items-start gap-3">
								<span class="list-icon">
									<SegmentIcon type={s.type} class="h-4.5 w-4.5" />
								</span>
								<div class="min-w-0 flex-1">
									<div class="flex flex-wrap items-center gap-2">
										<span class="badge badge-slate">{SEG[s.type as keyof typeof SEG]?.label ?? s.type}</span>
										{#if s.status && s.status !== 'planned'}
											<span class="badge {segmentStatusClass(s.status)}">{segmentStatusLabel(s.status)}</span>
										{/if}
										<span class="list-title">{s.title}</span>
									</div>
									{#if s.startAt}
										<div class="meta-strong mt-1 text-xs">{whenLine(s)}</div>
									{/if}
									{#each placeLines(s) as line (line)}
										<div class="meta mt-0.5">{line}</div>
									{/each}
									{#if s.meetingPoint || s.meetingAt}
										<div class="meta mt-0.5">{meetingLine(s)}</div>
									{/if}
								</div>
							</li>
						{/each}
					</ul>
				</section>
			{/each}
		</div>
	{:else}
		<p class="empty-text">No itinerary shared.</p>
	{/if}
</div>
