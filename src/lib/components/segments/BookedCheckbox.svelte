<script lang="ts">
	let { errors = {} }: { errors?: Record<string, string> } = $props();
</script>

<label class="checkbox-label sm:col-span-2">
	<input id="detail_booked" name="detail_booked" type="checkbox" class="checkbox" />
	Has this plan been booked?
</label>
