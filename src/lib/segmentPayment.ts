export type PaymentChoiceRow = {
	paymentStatus?: string | null;
	paymentDueDate?: string | null;
	cardId?: number | bigint | null;
};

/**
 * `quoted` with no due date and no card is the old column default, not a choice
 * the user made. A due date or a card is evidence they were tracking a payment.
 */
export function isLegacyDefaultQuote(row: PaymentChoiceRow): boolean {
	if (row.paymentStatus !== 'quoted') return false;
	if (row.paymentDueDate) return false;
	return row.cardId == null;
}

export type SegmentBadgeInput = {
	paymentStatus?: string | null;
	confirmationNumber?: string | null;
	detailsJson?: string | null;
};

export function paymentStatusLabel(statusValue: string | null | undefined): string | null {
	if (!statusValue) return null;
	return statusValue.replaceAll('_', ' ').replace(/\b\w/g, (m) => m.toUpperCase());
}

export function paymentStatusBadgeClass(statusValue: string | null | undefined): string {
	if (statusValue === 'fully_paid') return 'badge-green';
	if (statusValue === 'deposit_paid') return 'badge-brand';
	if (statusValue === 'quoted') return 'badge-amber';
	return 'badge-slate';
}

export function segmentDetailsBooked(detailsJson: string | null | undefined): boolean {
	if (!detailsJson) return false;
	try {
		const parsed = JSON.parse(detailsJson) as unknown;
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
		return (parsed as { booked?: unknown }).booked === true;
	} catch {
		return false;
	}
}

/**
 * Timeline side badge. A real payment state wins, then a confirmation number,
 * then the booked checkbox, then an explicit quote. An unset payment status
 * draws nothing.
 */
export function segmentSideLabel(segment: SegmentBadgeInput): string | null {
	if (segment.paymentStatus && segment.paymentStatus !== 'quoted') {
		return paymentStatusLabel(segment.paymentStatus);
	}
	if (segment.confirmationNumber) return 'Confirmed';
	if (segmentDetailsBooked(segment.detailsJson)) return 'Booked';
	if (segment.paymentStatus === 'quoted') return paymentStatusLabel('quoted');
	return null;
}

export function segmentSideClass(segment: SegmentBadgeInput): string {
	if (segment.paymentStatus && segment.paymentStatus !== 'quoted') {
		return paymentStatusBadgeClass(segment.paymentStatus);
	}
	if (segment.confirmationNumber) return 'badge-slate';
	if (segmentDetailsBooked(segment.detailsJson)) return 'badge-brand';
	return segment.paymentStatus === 'quoted' ? paymentStatusBadgeClass('quoted') : 'badge-slate';
}
