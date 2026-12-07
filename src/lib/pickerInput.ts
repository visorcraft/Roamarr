const PICKER_TYPES = new Set(['date', 'datetime-local', 'time']);
// Firefox opens its own picker from the calendar icon at the right edge of date and date-time
// fields; a showPicker() call on that same click closes it again, so the icon did nothing.
// Icon clicks are left to Firefox; clicks elsewhere in the field still open the picker.
const FIREFOX_ICON_ZONE_PX = 40;
const isFirefox = () => typeof navigator !== 'undefined' && navigator.userAgent.includes('Firefox');

export function installPickerInputs(root: Document | HTMLElement = document) {
	const handler = (event: Event) => {
		const target = event.target;
		if (!(target instanceof HTMLInputElement)) return;
		if (!PICKER_TYPES.has(target.type)) return;
		if (target.disabled || target.readOnly) return;
		if (
			isFirefox() &&
			target.type !== 'time' &&
			event instanceof MouseEvent &&
			event.clientX >= target.getBoundingClientRect().right - FIREFOX_ICON_ZONE_PX
		)
			return;
		if (typeof target.showPicker !== 'function') return;
		try {
			target.showPicker();
		} catch {
			// picker already open or browser rejected the gesture
		}
	};

	root.addEventListener('click', handler);
	return () => root.removeEventListener('click', handler);
}
