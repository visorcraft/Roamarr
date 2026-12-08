<script lang="ts">
	import { getContext } from 'svelte';
	import TimezoneSelect from '$lib/components/TimezoneSelect.svelte';
	import { m } from '$lib/paraglide/messages';
	import { SEGMENT_CITY_DEFAULTS_KEY, type SegmentCityDefaults } from './segmentCityDefaults';
	import { endDateFollowsStart } from '$lib/endDateFollowsStart';

	const tripDefaults = getContext<SegmentCityDefaults | undefined>(SEGMENT_CITY_DEFAULTS_KEY);
	const defaultStartDate = $derived(tripDefaults?.startDate || undefined);
	const defaultTimezone = $derived(tripDefaults?.timezone || 'UTC');

	let {
		errors = {},
		idPrefix = 'segment',
		requireEnd = false,
		startDateLabel = m.datetime_start_date_label(),
		startTimeLabel = m.datetime_start_time_label(),
		endDateLabel = m.datetime_end_date_label(),
		endTimeLabel = m.datetime_end_time_label(),
		endTimezoneLabel = m.datetime_end_timezone_label()
	}: {
		errors?: Record<string, string>;
		idPrefix?: string;
		requireEnd?: boolean;
		startDateLabel?: string;
		startTimeLabel?: string;
		endDateLabel?: string;
		endTimeLabel?: string;
		endTimezoneLabel?: string;
	} = $props();
</script>

<div class="grid gap-4 sm:col-span-2 sm:grid-cols-3">
	<div class="field">
		<label class="label" for="{idPrefix}-startDate">{startDateLabel}</label>
		<input
			id="{idPrefix}-startDate"
			name="startDate"
			type="date"
			value={defaultStartDate}
			class="input {errors.startDate || errors.localStart ? 'input-error' : ''}"
			required
		/>
		{#if errors.startDate}<p class="field-error">{errors.startDate}</p>{/if}
	</div>
	<div class="field">
		<label class="label" for="{idPrefix}-startTime">{startTimeLabel}</label>
		<input id="{idPrefix}-startTime" name="startTime" type="time" class="input {errors.localStart ? 'input-error' : ''}" />
		{#if errors.localStart}<p class="field-error">{errors.localStart}</p>{/if}
	</div>
	<div class="field">
		<label class="label" for="{idPrefix}-startTz">{m.datetime_timezone_label()}</label>
		<TimezoneSelect
			id="{idPrefix}-startTz"
			name="startTz"
			value={defaultTimezone}
			class="input {errors.startTz ? 'input-error' : ''}"
		/>
		{#if errors.startTz}<p class="field-error">{errors.startTz}</p>{/if}
	</div>
</div>
<div class="grid gap-4 sm:col-span-2 sm:grid-cols-3">
	<div class="field">
		<label class="label" for="{idPrefix}-endDate">{endDateLabel}</label>
		<input
			id="{idPrefix}-endDate"
			name="endDate"
			type="date"
			min={defaultStartDate}
			use:endDateFollowsStart={'startDate'}
			class="input {errors.endDate || errors.endAt ? 'input-error' : ''}"
			required={requireEnd}
		/>
		{#if errors.endDate}<p class="field-error">{errors.endDate}</p>{/if}
	</div>
	<div class="field">
		<label class="label" for="{idPrefix}-endTime">{endTimeLabel}</label>
		<input id="{idPrefix}-endTime" name="endTime" type="time" class="input {errors.endAt ? 'input-error' : ''}" />
		{#if errors.endAt}<p class="field-error">{errors.endAt}</p>{/if}
	</div>
	<div class="field">
		<label class="label" for="{idPrefix}-endTz">{endTimezoneLabel}</label>
		<TimezoneSelect
			id="{idPrefix}-endTz"
			name="endTz"
			value={defaultTimezone}
			class="input {errors.endTz ? 'input-error' : ''}"
		/>
		{#if errors.endTz}<p class="field-error">{errors.endTz}</p>{/if}
	</div>
</div>
