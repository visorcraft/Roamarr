<script lang="ts">
	import { DateTime } from 'luxon';
	import { SEG } from '$lib/segmentLabels';
	import Icon from '$lib/components/Icon.svelte';
	import MarkdownText from '$lib/components/MarkdownText.svelte';
	import { formatDestination } from '$lib/tripDestination';
	import { useDateFormat } from '$lib/dateFormatContext.svelte';
	import { segmentLocalDateKey } from '$lib/segmentDay';
	import { parseSegmentDetailsJson, segmentNotesRows } from '$lib/segmentDetailsDisplay';
	import { segmentStatusClass, segmentStatusLabel } from '$lib/segmentStatus';
	import { groupSegmentsByDay } from '../tripDetailHelpers';
	import type { PageData } from './$types';

	const { formatDate, formatTime } = useDateFormat();

	let { data }: { data: PageData } = $props();

	const trip = $derived(data.trip);
	const companions = $derived(data.companions ?? []);
	const dayNotes = $derived(data.dayNotes ?? []);
	const destinationLabel = $derived(formatDestination(trip.destinationCityName, trip.destinationCountryCode));

	type SegmentRow = {
		id?: number;
		type: string;
		title: string;
		startAt: string | null;
		endAt: string | null;
		location: string | null;
		confirmationNumber?: string | null;
		detailsJson?: string | null;
		startTz?: string;
		endTz?: string | null;
		meetingPoint?: string | null;
		meetingAt?: string | null;
		status?: string | null;
		venue?: string | null;
		cityName?: string | null;
		countryCode?: string | null;
		daySortOrder?: number | null;
	};

	const segmentList = $derived(data.segments as SegmentRow[]);

	function fmtTime(iso: string | null | undefined, tz = 'UTC') {
		return formatTime(iso, tz);
	}

	function tripDays(start: string | null | undefined, end: string | null | undefined) {
		if (!start || !end) return null;
		const s = DateTime.fromISO(start);
		const e = DateTime.fromISO(end);
		if (!s.isValid || !e.isValid) return null;
		return Math.max(1, Math.ceil(e.diff(s, 'days').days) + 1);
	}

	function placeLine(s: SegmentRow): string {
		const venue = s.venue?.trim() ?? '';
		const location = s.location?.trim() ?? '';
		const parts: string[] = [];
		if (venue) parts.push(venue);
		if (location && location.toLowerCase() !== venue.toLowerCase()) parts.push(location);
		const city = s.cityName?.trim() ?? '';
		const country = (s.countryCode?.trim() ?? '').toUpperCase();
		const place = [city, country].filter(Boolean).join(', ');
		if (place && !parts.some((p) => p.toLowerCase() === place.toLowerCase())) {
			parts.push(place);
		}
		return parts.join(' · ');
	}

	const dayNotesByDate = $derived(new Map(dayNotes.map((note) => [note.date, note])));

	const dayGroups = $derived.by(() => {
		const groups = groupSegmentsByDay(segmentList, true).map((group) => ({
			key: group.key,
			label: group.key === 'unscheduled' ? 'Unscheduled' : formatDate(group.key),
			segments: group.segments
		}));
		const seen = new Set(groups.map((group) => group.key));
		for (const note of dayNotes) {
			if (seen.has(note.date)) continue;
			seen.add(note.date);
			groups.push({ key: note.date, label: formatDate(note.date), segments: [] });
		}
		const unscheduled = groups.filter((group) => group.key === 'unscheduled');
		const dated = groups.filter((group) => group.key !== 'unscheduled').sort((a, b) => a.key.localeCompare(b.key));
		return [...dated, ...unscheduled];
	});
	const days = $derived(tripDays(trip.startDate, trip.endDate));
</script>

<div class="print-itinerary mx-auto max-w-4xl px-4 py-8 sm:px-6 lg:px-8">
	<header class="print-header border-b border-white/10 pb-6" style="border-color: var(--theme-line)">
		<div class="print-actions print-hidden mb-4 flex flex-wrap items-center justify-between gap-2">
			<a href={`/trips/${trip.id}`} class="btn btn-ghost">
				<Icon name="back" class="h-4 w-4" />
				Back to trip
			</a>
			<button class="btn btn-primary" onclick={() => window.print()}>
				<Icon name="print" class="h-4 w-4" />
				Print
			</button>
		</div>

		<h1 class="print-title font-display text-3xl font-extrabold text-white" style="color: var(--theme-strong)">{trip.name}</h1>

		<div class="print-meta mt-3 flex flex-wrap gap-3 text-sm text-slate-300" style="color: var(--theme-ink)">
			{#if destinationLabel}
				<span class="print-meta-item inline-flex items-center gap-1.5">
					<Icon name="location" class="h-4 w-4" />
					{destinationLabel}
				</span>
			{/if}
			{#if trip.startDate || trip.endDate}
				<span class="print-meta-item inline-flex items-center gap-1.5">
					{formatDate(trip.startDate) || '—'}
					<span>→</span>
					{formatDate(trip.endDate) || '—'}
				</span>
			{/if}
			{#if days}
				<span class="print-meta-item inline-flex items-center gap-1.5">{days} day{days === 1 ? '' : 's'}</span>
			{/if}
			<span class="print-meta-item inline-flex items-center gap-1.5">{segmentList.length} segment{segmentList.length === 1 ? '' : 's'}</span>
		</div>
	</header>

	{#if companions.length}
		<section class="print-section mt-8">
			<h2 class="print-section-title section-title mb-3 text-xl">Travelers</h2>
			<ul class="print-companion-list list-inside list-disc space-y-1 text-sm">
				{#each companions as c (c.id)}
					<li class="print-companion text-slate-300" style="color: var(--theme-ink)">
						<span class="font-medium">{c.name}</span>
						<span class="capitalize">({c.category})</span>
						{#if c.notes}<span>— {c.notes}</span>{/if}
					</li>
				{/each}
			</ul>
		</section>
	{/if}

	<section class="print-section mt-8">
		<h2 class="print-section-title section-title mb-3 text-xl">Itinerary</h2>

		{#if dayGroups.length}
			<div class="print-days space-y-6">
				{#each dayGroups as group (group.key)}
					{@const dayNote = dayNotesByDate.get(group.key)}
					<div class="print-day">
						<h3 class="print-day-title subsection-title mb-2 pb-1 border-b border-white/5" style="border-color: color-mix(in oklab, var(--theme-line) 65%, transparent)">{group.label}</h3>
						{#if dayNote}
							<div class="print-day-note mt-1 mb-3 flex items-start gap-2" style="color: var(--theme-ink)">
								{#if dayNote.icon}<Icon name={dayNote.icon} class="mt-0.5 h-4 w-4 shrink-0" />{/if}
								<MarkdownText text={dayNote.body} class="min-w-0 flex-1 max-w-none text-sm leading-relaxed" />
							</div>
						{/if}
						{#if group.segments.length}
						<ul class="print-segments space-y-3">
							{#each group.segments as s, i (s.id ?? group.key + '-' + s.title + '-' + i)}
								{@const startTz = s.startTz ?? 'UTC'}
								{@const endTz = s.endTz ?? startTz}
								{@const startDay = segmentLocalDateKey(s.startAt, startTz)}
								{@const endDay = s.endAt ? segmentLocalDateKey(s.endAt, endTz) : null}
								{@const place = placeLine(s)}
								{@const detailRows = segmentNotesRows(parseSegmentDetailsJson(s.detailsJson))}
								<li class="print-segment flex gap-4 text-sm">
									<div class="print-segment-time w-16 shrink-0 pt-0.5 text-right font-mono text-xs text-slate-500" style="color: var(--theme-readable-muted)">
										{#if s.startAt}
											{fmtTime(s.startAt, startTz)}
										{:else}
											—
										{/if}
									</div>
									<div class="print-segment-body min-w-0 flex-1">
										<div class="print-segment-header flex flex-wrap items-center gap-2">
											<span class="badge badge-slate badge-compact">{SEG[s.type as keyof typeof SEG]?.label ?? s.type}</span>
											<h4 class="print-segment-title font-semibold text-white" style="color: var(--theme-strong)">{s.title}</h4>
											{#if s.status && s.status !== 'planned'}
												<span class="badge {segmentStatusClass(s.status)} badge-compact">{segmentStatusLabel(s.status)}</span>
											{/if}
										</div>
										{#if s.endAt}
											<p class="print-segment-meta mt-1 text-slate-400" style="color: var(--theme-readable-muted)">Until {endDay && endDay !== startDay ? `${formatDate(endDay)} ` : ''}{fmtTime(s.endAt, endTz)} ({endTz})</p>
										{/if}
										{#if place}
											<p class="print-segment-meta mt-1 text-slate-400" style="color: var(--theme-readable-muted)">{place}</p>
										{/if}
										{#if s.confirmationNumber}
											<p class="print-segment-meta mt-1 text-slate-400" style="color: var(--theme-readable-muted)">Confirmation {s.confirmationNumber}</p>
										{/if}
										{#if s.meetingPoint || s.meetingAt}
											<p class="print-segment-meta mt-1 text-slate-400" style="color: var(--theme-readable-muted)">
												{#if s.meetingPoint}<strong>Rally point:</strong> {s.meetingPoint}{/if}
												{#if s.meetingPoint && s.meetingAt} · {/if}
												{#if s.meetingAt}<strong>Meet at:</strong> {fmtTime(s.meetingAt, startTz)} ({startTz}){/if}
											</p>
										{/if}
										{#if detailRows.length > 0}
											<dl class="print-segment-details mt-2 grid gap-1 rounded p-2 text-xs" style="background: var(--theme-subtle); box-shadow: inset 0 0 0 1px color-mix(in oklab, var(--theme-line) 72%, transparent); color: var(--theme-readable-muted)">
												{#each detailRows as row, rowIndex (row.label + '-' + rowIndex)}
													<div class="flex flex-wrap gap-x-2">
														<dt class="m-0 font-medium">{row.label}</dt>
														<dd class="m-0 min-w-0">{row.value}</dd>
													</div>
												{/each}
											</dl>
										{/if}
									</div>
								</li>
							{/each}
						</ul>
						{/if}
					</div>
				{/each}
			</div>
		{:else}
			<p class="empty-text py-6 text-center text-sm text-slate-500" style="color: var(--theme-readable-muted)">No segments yet.</p>
		{/if}
	</section>
</div>

<style>
	@media print {
		.print-hidden {
			display: none !important;
		}
		.print-itinerary {
			max-width: none;
			padding: 0;
			color: #000 !important;
			background: #fff !important;
		}
		.print-title,
		.print-section-title,
		.print-day-title,
		.print-segment-title {
			color: #000 !important;
		}
		.print-meta,
		.print-companion,
		.print-segment-meta,
		.print-day-note {
			color: #333 !important;
			background: none !important;
			box-shadow: none !important;
		}
		.print-segment-time,
		.empty-text {
			color: #555 !important;
		}
		.badge {
			background: #eee !important;
			color: #333 !important;
		}
		.print-segment-details {
			background: #f5f5f5 !important;
			color: #333 !important;
			box-shadow: none !important;
			border: 1px solid #ddd;
		}
		.print-header,
		.print-day-title {
			border-color: #ccc !important;
		}
	}

</style>
