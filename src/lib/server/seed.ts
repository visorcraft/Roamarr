import { DateTime } from 'luxon';
import { SeedDateBuilder } from './seedDates';
import * as tripsRepo from './repositories/tripsRepo';
import * as usersRepo from './repositories/usersRepo';
import * as segmentsRepo from './repositories/segmentsRepo';
import * as profileRepo from './repositories/profileRepo';

export const DEMO_USER_EMAIL = 'demo.traveler@example.com';

/** True when tags is a JSON array containing "demo" (any case). Invalid JSON is not a demo tag. */
function hasDemoTag(tags: unknown): boolean {
	let parsed: unknown = tags;
	if (typeof tags === 'string') {
		try {
			parsed = JSON.parse(tags);
		} catch {
			return false;
		}
	}
	if (!Array.isArray(parsed)) return false;
	return parsed.some((tag) => typeof tag === 'string' && tag.toLowerCase() === 'demo');
}

export function seedDemoData(adminId: number, now?: Date) {
	// Replace only the sample traveler and this admin's demo-tagged rows.
	// Every other account, and this admin's real trips and wallet rows, stay.
	const existingDemo = usersRepo.getUserByEmail(DEMO_USER_EMAIL);
	if (existingDemo && Number(existingDemo.id) !== adminId) {
		const demoId = Number(existingDemo.id);
		for (const trip of tripsRepo.listTripsForUser(demoId)) {
			tripsRepo.deleteTrip(trip.id);
		}
		usersRepo.deleteUser(demoId);
	}

	for (const trip of tripsRepo.listTripsForUser(adminId)) {
		if (hasDemoTag(trip.tags)) tripsRepo.deleteTrip(trip.id);
	}

	for (const card of profileRepo.listCards(adminId)) {
		if (
			card.nickname === 'Travel Card' &&
			card.network === 'visa' &&
			card.last4 === '4242' &&
			card.notes === 'Demo card'
		) {
			profileRepo.deleteCard(card.id, adminId);
		}
	}

	for (const policy of profileRepo.listInsurancePolicies(adminId)) {
		if (policy.provider === 'Demo Insurer' && policy.policyNumber === 'DEMO-123') {
			profileRepo.deleteInsurancePolicy(policy.id, adminId);
		}
	}

	for (const program of profileRepo.listLoyaltyPrograms(adminId)) {
		if (program.programName === 'Demo Air' && program.membershipNumber === 'DA12345') {
			profileRepo.deleteLoyaltyProgram(program.id, adminId);
		}
	}

	const dates = new SeedDateBuilder(now);
	const tokyo = dates.futureTrips()[0]!;
	const tokyoDay2 = DateTime.fromISO(tokyo.startDate, { zone: 'utc' }).plus({ days: 1 }).toISODate()!;
	const paris = dates.paymentDueSoon();

	const demoUser =
		usersRepo.getUserByEmail(DEMO_USER_EMAIL) ??
		usersRepo.createUser({
			email: DEMO_USER_EMAIL,
			password_hash: 'disabled-demo-account',
			display_name: 'Demo Traveler',
			calendar_token: null,
			calendar_token_expires_at: null
		});

	const t1 = tripsRepo.createTrip(adminId, {
		name: 'Demo Trip to Tokyo',
		destinationCountryCode: 'JP',
		destinationCityName: 'Tokyo',
		destinationCityLat: 35.6762,
		destinationCityLng: 139.6503,
		startDate: tokyo.startDate,
		endDate: tokyo.endDate,
		notes: 'A sample walking-skeleton trip.',
		tags: JSON.stringify(['demo', 'asia'])
	});

	segmentsRepo.createSegment({
		trip_id: BigInt(t1.id),
		type: 'flight',
		title: 'JL outbound',
		start_at: `${tokyo.startDate}T08:00:00Z`,
		start_tz: 'UTC',
		end_at: `${tokyo.startDate}T16:00:00Z`,
		location: 'NRT'
	});
	segmentsRepo.createSegment({
		trip_id: BigInt(t1.id),
		type: 'hotel',
		title: 'Shinjuku Hotel',
		start_at: `${tokyo.startDate}T17:00:00Z`,
		start_tz: 'Asia/Tokyo',
		end_at: `${tokyo.endDate}T10:00:00Z`,
		location: 'Shinjuku, Tokyo'
	});
	segmentsRepo.createSegment({
		trip_id: BigInt(t1.id),
		type: 'food',
		title: 'Tsukiji lunch',
		start_at: `${tokyoDay2}T12:00:00Z`,
		start_tz: 'Asia/Tokyo',
		location: 'Tsukiji'
	});

	const t2 = tripsRepo.createTrip(Number(demoUser.id), {
		name: 'Shared demo trip',
		destinationCountryCode: 'FR',
		destinationCityName: 'Paris',
		destinationCityLat: 48.8566,
		destinationCityLng: 2.3522,
		startDate: paris.startDate,
		endDate: paris.endDate,
		tags: JSON.stringify(['demo', 'europe'])
	});

	tripsRepo.createShare({
		tripId: t2.id,
		sharedWithUserId: adminId,
		permission: 'read'
	});

	profileRepo.createCard(adminId, {
		nickname: 'Travel Card',
		network: 'visa',
		last4: '4242',
		notes: 'Demo card'
	});

	profileRepo.createInsurancePolicy(adminId, {
		provider: 'Demo Insurer',
		policyNumber: 'DEMO-123',
		coverageSummary: 'Trip cancellation',
		coverageAmount: 5000,
		currency: 'USD',
		startDate: `${dates.now.year}-01-01`,
		endDate: `${dates.now.year + 1}-12-31`
	});

	profileRepo.createLoyaltyProgram(adminId, {
		programName: 'Demo Air',
		membershipNumber: 'DA12345',
		balance: 5000
	});

	return { demoUser, trips: [t1, t2] };
}
