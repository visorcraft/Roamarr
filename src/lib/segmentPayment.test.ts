import { describe, expect, test } from 'vitest';
import {
	isLegacyDefaultQuote,
	segmentDetailsBooked,
	segmentSideClass,
	segmentSideLabel
} from './segmentPayment';

describe('segment side badge', () => {
	test('hides the quote badge when payment status was never chosen', () => {
		expect(segmentSideLabel({ paymentStatus: null })).toBeNull();
		expect(segmentSideLabel({ paymentStatus: '' })).toBeNull();
		expect(segmentSideLabel({})).toBeNull();
	});

	test('shows a quote only when the stored status is quoted', () => {
		expect(segmentSideLabel({ paymentStatus: 'quoted' })).toBe('Quoted');
		expect(segmentSideClass({ paymentStatus: 'quoted' })).toBe('badge-amber');
	});

	test('lets the booked checkbox take effect ahead of a quote', () => {
		const segment = { paymentStatus: null, detailsJson: JSON.stringify({ booked: true, notes: 'drive' }) };
		expect(segmentDetailsBooked(segment.detailsJson)).toBe(true);
		expect(segmentSideLabel(segment)).toBe('Booked');
		expect(segmentSideClass(segment)).toBe('badge-brand');
		expect(segmentSideLabel({ paymentStatus: 'quoted', detailsJson: '{"booked":true}' })).toBe('Booked');
	});

	test('prefers a real payment state, then a confirmation number', () => {
		expect(segmentSideLabel({ paymentStatus: 'fully_paid', detailsJson: '{"booked":true}' })).toBe('Fully Paid');
		expect(segmentSideClass({ paymentStatus: 'deposit_paid' })).toBe('badge-brand');
		expect(segmentSideLabel({ paymentStatus: 'quoted', confirmationNumber: 'ABC' })).toBe('Confirmed');
		expect(segmentSideLabel({ confirmationNumber: 'ABC', detailsJson: '{"booked":true}' })).toBe('Confirmed');
	});

	test('ignores a booked flag that is not true', () => {
		expect(segmentDetailsBooked('{"booked":false}')).toBe(false);
		expect(segmentDetailsBooked('not-json')).toBe(false);
		expect(segmentSideLabel({ detailsJson: '{"booked":"yes"}' })).toBeNull();
	});
});

describe('isLegacyDefaultQuote', () => {
	test('clears only the automatic quoted default', () => {
		expect(isLegacyDefaultQuote({ paymentStatus: 'quoted', paymentDueDate: null, cardId: null })).toBe(true);
		expect(isLegacyDefaultQuote({ paymentStatus: 'quoted', paymentDueDate: '2026-07-01', cardId: null })).toBe(false);
		expect(isLegacyDefaultQuote({ paymentStatus: 'quoted', paymentDueDate: null, cardId: 4 })).toBe(false);
		expect(isLegacyDefaultQuote({ paymentStatus: 'fully_paid', paymentDueDate: null, cardId: null })).toBe(false);
		expect(isLegacyDefaultQuote({ paymentStatus: null })).toBe(false);
	});
});
