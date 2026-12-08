const DATE_PREFIX = /^\d{4}-\d{2}-\d{2}/;

/** Keep an end that is already on or after the start. Otherwise move it to the start. */
export function endFollowsStartValue(start: string, end: string): string {
	const startKey = start.trim();
	const endKey = end.trim();
	if (!DATE_PREFIX.test(startKey)) return endKey;
	if (!endKey || endKey < startKey) return startKey;
	return endKey;
}

function startInput(form: HTMLFormElement | null, startName: string): HTMLInputElement | null {
	if (!form) return null;
	const el = form.elements.namedItem(startName);
	return el instanceof HTMLInputElement ? el : null;
}

/**
 * Tie an end date (or datetime-local) input to the start field in the same form.
 * `min` blocks earlier values, and the picker opens on the start when the end is empty.
 * Changing the start pulls an empty or earlier end forward.
 */
export function endDateFollowsStart(node: HTMLInputElement, startName: string | undefined) {
	let name = startName ?? '';
	const cleanups: Array<() => void> = [];

	function startEl() {
		return name ? startInput(node.form, name) : null;
	}

	function applyMin() {
		const start = startEl()?.value.trim() ?? '';
		if (DATE_PREFIX.test(start)) node.min = start;
		else node.removeAttribute('min');
	}

	function onStartChanged() {
		applyMin();
		const start = startEl()?.value.trim() ?? '';
		if (!DATE_PREFIX.test(start)) return;
		const next = endFollowsStartValue(start, node.value);
		if (next !== node.value) node.value = next;
	}

	function onEndFocus() {
		applyMin();
		const start = startEl()?.value.trim() ?? '';
		if (!node.value.trim() && DATE_PREFIX.test(start)) node.value = start;
	}

	function bind() {
		for (const fn of cleanups) fn();
		cleanups.length = 0;
		applyMin();
		const start = startEl();
		if (start) {
			start.addEventListener('input', onStartChanged);
			start.addEventListener('change', onStartChanged);
			cleanups.push(() => {
				start.removeEventListener('input', onStartChanged);
				start.removeEventListener('change', onStartChanged);
			});
		}
		node.addEventListener('focus', onEndFocus);
		cleanups.push(() => node.removeEventListener('focus', onEndFocus));
	}

	bind();
	return {
		update(next: string | undefined) {
			name = next ?? '';
			bind();
		},
		destroy() {
			for (const fn of cleanups) fn();
			cleanups.length = 0;
		}
	};
}
