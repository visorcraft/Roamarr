// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { installPickerInputs } from './pickerInput';

function dateInput() {
	const input = document.createElement('input');
	input.type = 'date';
	document.body.appendChild(input);
	return input;
}

describe('installPickerInputs', () => {
	it('adds a document click listener and removes the same handler via the disposer', () => {
		const add = vi.spyOn(document, 'addEventListener');
		const remove = vi.spyOn(document, 'removeEventListener');

		const dispose = installPickerInputs();
		expect(add).toHaveBeenCalledWith('click', expect.any(Function));

		dispose();
		expect(remove).toHaveBeenCalledWith('click', expect.any(Function));
		expect(remove.mock.calls[0][1]).toBe(add.mock.calls[0][1]);

		add.mockRestore();
		remove.mockRestore();
	});

	it('opens the picker for an enabled date input, and stops after dispose', () => {
		const dispose = installPickerInputs();
		const input = dateInput();
		const showPicker = vi.fn();
		(input as unknown as { showPicker: () => void }).showPicker = showPicker;

		input.click();
		expect(showPicker).toHaveBeenCalledOnce();

		dispose();
		showPicker.mockClear();
		input.click();
		expect(showPicker).not.toHaveBeenCalled();

		input.remove();
	});

	it('ignores non-date and disabled inputs', () => {
		const dispose = installPickerInputs();
		const text = document.createElement('input');
		text.type = 'text';
		const textPicker = vi.fn();
		(text as unknown as { showPicker: () => void }).showPicker = textPicker;
		document.body.appendChild(text);

		const disabled = dateInput();
		disabled.disabled = true;
		const disabledPicker = vi.fn();
		(disabled as unknown as { showPicker: () => void }).showPicker = disabledPicker;

		text.click();
		disabled.click();
		expect(textPicker).not.toHaveBeenCalled();
		expect(disabledPicker).not.toHaveBeenCalled();

		dispose();
		text.remove();
		disabled.remove();
	});
});

describe('installPickerInputs in Firefox', () => {
	const FIREFOX_UA = 'Mozilla/5.0 (X11; Linux x86_64; rv:150.0) Gecko/20100101 Firefox/150.0';

	function field(type: string) {
		const input = document.createElement('input');
		input.type = type;
		document.body.appendChild(input);
		// 200px wide field at x 100..300; the calendar icon sits in the right-most 40px
		input.getBoundingClientRect = () => ({ left: 100, right: 300, top: 0, bottom: 30, width: 200, height: 30, x: 100, y: 0, toJSON: () => ({}) });
		const showPicker = vi.fn();
		(input as unknown as { showPicker: () => void }).showPicker = showPicker;
		return { input, showPicker };
	}
	const clickAt = (input: HTMLInputElement, clientX: number) =>
		input.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX }));

	it('leaves a click on the calendar icon to Firefox, and opens the picker elsewhere', () => {
		const ua = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(FIREFOX_UA);
		const dispose = installPickerInputs();
		for (const type of ['date', 'datetime-local']) {
			const { input, showPicker } = field(type);
			clickAt(input, 290);
			expect(showPicker).not.toHaveBeenCalled();
			clickAt(input, 150);
			expect(showPicker).toHaveBeenCalledOnce();
			input.remove();
		}
		dispose();
		ua.mockRestore();
	});

	it('still opens time fields from the right edge (no calendar icon there)', () => {
		const ua = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(FIREFOX_UA);
		const dispose = installPickerInputs();
		const { input, showPicker } = field('time');
		clickAt(input, 290);
		expect(showPicker).toHaveBeenCalledOnce();
		input.remove();
		dispose();
		ua.mockRestore();
	});

	it('opens the picker from the right edge in other browsers', () => {
		const dispose = installPickerInputs();
		const { input, showPicker } = field('date');
		clickAt(input, 290);
		expect(showPicker).toHaveBeenCalledOnce();
		input.remove();
		dispose();
	});
});
