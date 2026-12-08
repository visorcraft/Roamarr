<script lang="ts">
	let { checked = false, markPresence = false }: { errors?: Record<string, string>; checked?: boolean; markPresence?: boolean } = $props();
</script>

<label class="checkbox-label sm:col-span-2">
	{#if markPresence}<input type="hidden" name="detail_booked_present" value="1" />{/if}
	<input id="detail_booked" name="detail_booked" type="checkbox" class="checkbox" checked={checked || undefined} />
	Has this plan been booked?
</label>
