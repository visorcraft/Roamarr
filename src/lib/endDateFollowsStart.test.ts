// @vitest-environment jsdom
import { describe, expect, test } from 'vitest';
import { endDateFollowsStart, endFollowsStartValue } from './endDateFollowsStart';

describe('endFollowsStartValue', () => {
	test('moves an empty or earlier end to the start and keeps a later end', () => {
		expect(endFollowsStartValue('2026-08-10', '')).toBe('2026-08-10');
		expect(endFollowsStartValue('2026-08-10', '2026-08-01')).toBe('2026-08-10');
		expect(endFollowsStartValue('2026-08-10', '2026-08-12')).toBe('2026-08-12');
		expect(endFollowsStartValue('2026-08-10T15:00', '2026-08-10T09:00')).toBe('2026-08-10T15:00');
		expect(endFollowsStartValue('', '2026-08-01')).toBe('2026-08-01');
	});
});

describe('endDateFollowsStart', () => {
	function form() {
		const el = document.createElement('form');
		el.innerHTML = `
			<input name="startDate" type="date" value="2026-08-10" />
			<input name="endDate" type="date" />
		`;
		document.body.appendChild(el);
		const start = el.elements.namedItem('startDate') as HTMLInputElement;
		const end = el.elements.namedItem('endDate') as HTMLInputElement;
		const action = endDateFollowsStart(end, 'startDate');
		return { el, start, end, action };
	}

	test('sets min from the start and opens an empty end on that date', () => {
		const { el, end, action } = form();
		expect(end.min).toBe('2026-08-10');
		end.dispatchEvent(new FocusEvent('focus'));
		expect(end.value).toBe('2026-08-10');
		action.destroy();
		el.remove();
	});

	test('pulls an earlier end forward when the start changes', () => {
		const { el, start, end, action } = form();
		end.value = '2026-08-01';
		start.value = '2026-08-20';
		start.dispatchEvent(new Event('input'));
		expect(end.min).toBe('2026-08-20');
		expect(end.value).toBe('2026-08-20');
		action.destroy();
		el.remove();
	});

	test('leaves a later end alone', () => {
		const { el, start, end, action } = form();
		end.value = '2026-09-01';
		start.value = '2026-08-15';
		start.dispatchEvent(new Event('change'));
		expect(end.value).toBe('2026-09-01');
		action.destroy();
		el.remove();
	});
});
