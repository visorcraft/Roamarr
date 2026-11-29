import { test, expect, vi } from 'vitest';
import { eq, KitDuplicateError, KitForeignKeyError, KitValidationError, type KitDatabase } from '@visorcraft/mongreldb-kit';
import { encrypt, decrypt } from '$lib/server/crypto';
import { resetRateLimit } from '$lib/server/rateLimit';
import { makeTrip, makeUser, makeCompanion } from '../../../../tests/helpers';

const ctx = vi.hoisted(() => ({ kit: null as unknown as KitDatabase }));
vi.mock('$lib/server/db', async () => {
	const { freshDb } = await import('../../../../tests/helpers');
	Object.assign(ctx, freshDb());
	return ctx;
});

import { kit } from '$lib/server/db';
import {
	getConstraintKit,
	toBigInt,
	idFromBigInt,
	optionalBigInt,
	optionalNumber,
	optionalFkNumber,
	nullableText,
	kitReinsertWithId
} from './kitHelpers';
import { travelDocuments, insurancePolicies, tripDayNotes, cards, places, attachments } from '$lib/server/db/mongrelSchema';
import { createCard, updateTravelDocument } from './profileRepo';
import { detachInsurancePolicyFromTrip, updateInsurancePolicy } from './profileInsuranceRepo';
import {
	removePlaceGpx,
	setPlaceImageAttachment,
	setPlaceVisited,
	updatePlace
} from '$lib/server/places';
import { setDayNote } from '$lib/server/tripDayNotes';
import { actions as createCardActions } from '../../../routes/cards/new/+page.server';
import { actions as editCardActions } from '../../../routes/cards/[id]/edit/+page.server';

test('getConstraintKit returns { db, schema } matching kit', () => {
	const ck = getConstraintKit();
	expect(ck.db).toBe(kit.nativeDb);
	expect(ck.schema).toBe(kit.schema);
});

test('toBigInt converts a number to bigint', () => {
	expect(toBigInt(42)).toBe(42n);
	expect(toBigInt(0)).toBe(0n);
});

test('idFromBigInt converts bigint to number', () => {
	expect(idFromBigInt(42n)).toBe(42);
	expect(idFromBigInt(0n)).toBe(0);
	expect(idFromBigInt(7)).toBe(7);
});

test('optionalBigInt returns null for null/undefined and bigint otherwise', () => {
	expect(optionalBigInt(null)).toBeNull();
	expect(optionalBigInt(undefined)).toBeNull();
	expect(optionalBigInt(42)).toBe(42n);
	expect(optionalBigInt(0)).toBe(0n);
});

test('optionalNumber returns null for null/undefined and number otherwise', () => {
	expect(optionalNumber(null)).toBeNull();
	expect(optionalNumber(undefined)).toBeNull();
	expect(optionalNumber(42n)).toBe(42);
	expect(optionalNumber(0n)).toBe(0);
});

test('optionalFkNumber returns null for null/undefined and 0n', () => {
	expect(optionalFkNumber(null)).toBeNull();
	expect(optionalFkNumber(undefined)).toBeNull();
	expect(optionalFkNumber(0n)).toBeNull();
	expect(optionalFkNumber(42n)).toBe(42);
});

test('nullableText returns null for null/undefined and empty string', () => {
	expect(nullableText(null)).toBeNull();
	expect(nullableText(undefined)).toBeNull();
	expect(nullableText('')).toBeNull();
	expect(nullableText('hello')).toBe('hello');
});

function asRow(row: object): Record<string, unknown> {
	return row as Record<string, unknown>;
}

test('kitReinsertWithId clears companion_id to SQL NULL and keeps the encrypted number', () => {
	const user = makeUser(ctx.kit);
	const trip = makeTrip(ctx.kit, user.id);
	const companion = makeCompanion(ctx.kit, trip.id);
	const plain = 'P1234567';
	const inserted = ctx.kit
		.insertInto(travelDocuments)
		.values({
			user_id: BigInt(user.id),
			companion_id: BigInt(companion.id),
			type: 'passport',
			number: encrypt(plain)
		})
		.executeSync();

	const updated = kitReinsertWithId(travelDocuments, asRow(inserted), { companion_id: null });
	expect(updated.id).toBe(inserted.id);
	expect(updated.companion_id).toBeNull();
	expect(updated.number).toBe(inserted.number);
	expect(decrypt(String(updated.number))).toBe(plain);

	const stored = ctx.kit
		.selectFrom(travelDocuments)
		.where(eq(travelDocuments.id, inserted.id))
		.executeSync()[0];
	expect(stored?.id).toBe(inserted.id);
	expect(stored?.companion_id).toBeNull();
	expect(stored?.number).toBe(inserted.number);
	expect(decrypt(stored!.number!)).toBe(plain);
});

test('kitReinsertWithId clears trip_id to SQL NULL and keeps the insurance policy id', () => {
	const user = makeUser(ctx.kit);
	const trip = makeTrip(ctx.kit, user.id);
	const inserted = ctx.kit
		.insertInto(insurancePolicies)
		.values({
			user_id: BigInt(user.id),
			provider: 'Acme Cover',
			trip_id: BigInt(trip.id)
		})
		.executeSync();

	const updated = kitReinsertWithId(insurancePolicies, asRow(inserted), { trip_id: null });
	expect(updated.id).toBe(inserted.id);
	expect(updated.trip_id).toBeNull();

	const stored = ctx.kit
		.selectFrom(insurancePolicies)
		.where(eq(insurancePolicies.id, inserted.id))
		.executeSync()[0];
	expect(stored?.id).toBe(inserted.id);
	expect(stored?.trip_id).toBeNull();
	expect(stored?.provider).toBe('Acme Cover');
});

test('kitReinsertWithId keeps the trip_day_notes unique guard when clearing icon', () => {
	const user = makeUser(ctx.kit);
	const trip = makeTrip(ctx.kit, user.id);
	const inserted = ctx.kit
		.insertInto(tripDayNotes)
		.values({
			trip_id: BigInt(trip.id),
			date: '2026-08-01',
			icon: 'star',
			body: 'Keep the guard'
		})
		.executeSync();

	const updated = kitReinsertWithId(tripDayNotes, asRow(inserted), { icon: null });
	expect(updated.id).toBe(inserted.id);
	expect(updated.icon).toBeNull();
	expect(updated.trip_id).toBe(inserted.trip_id);
	expect(updated.date).toBe('2026-08-01');

	const stored = ctx.kit
		.selectFrom(tripDayNotes)
		.where(eq(tripDayNotes.id, inserted.id))
		.executeSync()[0];
	expect(stored?.icon).toBeNull();

	expect(() =>
		ctx.kit
			.insertInto(tripDayNotes)
			.values({
				trip_id: BigInt(trip.id),
				date: '2026-08-01',
				body: 'Duplicate day'
			})
			.executeSync()
	).toThrow(KitDuplicateError);
});

test('kitReinsertWithId leaves the travel document intact when a constraint fails', () => {
	const user = makeUser(ctx.kit);
	const trip = makeTrip(ctx.kit, user.id);
	const companion = makeCompanion(ctx.kit, trip.id);
	const plain = 'ZZ998877';
	const inserted = ctx.kit
		.insertInto(travelDocuments)
		.values({
			user_id: BigInt(user.id),
			companion_id: BigInt(companion.id),
			type: 'passport',
			number: encrypt(plain)
		})
		.executeSync();

	expect(() =>
		kitReinsertWithId(travelDocuments, asRow(inserted), { companion_id: 999_999n })
	).toThrow(KitForeignKeyError);
	expect(() => kitReinsertWithId(travelDocuments, asRow(inserted), { type: null })).toThrow(
		KitValidationError
	);

	const stored = ctx.kit
		.selectFrom(travelDocuments)
		.where(eq(travelDocuments.id, inserted.id))
		.executeSync()[0];
	expect(stored?.id).toBe(inserted.id);
	expect(stored?.companion_id).toBe(BigInt(companion.id));
	expect(stored?.type).toBe('passport');
	expect(stored?.number).toBe(inserted.number);
	expect(decrypt(stored!.number!)).toBe(plain);
});

test('kitReinsertWithId rolls back when put throws after delete is staged', () => {
	const user = makeUser(ctx.kit);
	const trip = makeTrip(ctx.kit, user.id);
	const companion = makeCompanion(ctx.kit, trip.id);
	const plain = 'AB123456';
	const inserted = ctx.kit
		.insertInto(travelDocuments)
		.values({
			user_id: BigInt(user.id),
			companion_id: BigInt(companion.id),
			type: 'passport',
			number: encrypt(plain)
		})
		.executeSync();

	const native = ctx.kit.nativeDb;
	const originalBegin = native.begin.bind(native);
	let deletedTravelDoc = false;
	(native as { begin: typeof native.begin }).begin = () => {
		const txn = originalBegin();
		const originalDelete = txn.delete.bind(txn);
		const originalPut = txn.put.bind(txn);
		txn.delete = (table, rowId) => {
			if (table === 'travel_documents') deletedTravelDoc = true;
			originalDelete(table, rowId);
		};
		txn.put = (table, cells) => {
			if (deletedTravelDoc && table === 'travel_documents') {
				throw new Error('simulated put failure');
			}
			return originalPut(table, cells);
		};
		return txn;
	};

	try {
		expect(() =>
			kitReinsertWithId(travelDocuments, asRow(inserted), { companion_id: null })
		).toThrow('simulated put failure');
		expect(deletedTravelDoc).toBe(true);
	} finally {
		(native as { begin: typeof native.begin }).begin = originalBegin;
	}

	const stored = ctx.kit
		.selectFrom(travelDocuments)
		.where(eq(travelDocuments.id, inserted.id))
		.executeSync()[0];
	expect(stored).toBeTruthy();
	expect(stored!.companion_id).toBe(BigInt(companion.id));
	expect(stored!.number).toBe(inserted.number);
	expect(decrypt(stored!.number!)).toBe(plain);
});

async function expectAtomicUpdate(
	tableName: string,
	read: () => unknown,
	write: () => unknown
) {
	const before = read();
	expect(before).toBeDefined();
	const native = ctx.kit.nativeDb;
	const begin = native.begin.bind(native);
	const beginSpy = vi.spyOn(native, 'begin').mockImplementation(() => {
		const txn = begin();
		const put = txn.put.bind(txn);
		txn.put = (table, cells) => {
			const result = put(table, cells);
			if (table === tableName) throw new Error('simulated update put failure');
			return result;
		};
		return txn;
	});
	const updateSpy = vi.spyOn(ctx.kit, 'updateTable');
	try {
		await expect(Promise.resolve().then(write)).rejects.toThrow('simulated update put failure');
		expect(updateSpy).toHaveBeenCalledTimes(1);
	} finally {
		beginSpy.mockRestore();
		updateSpy.mockRestore();
	}
	expect(read()).toEqual(before);
	await write();
}

test('updateTravelDocument atomically clears companion_id and retains the document number', async () => {
	const user = makeUser(ctx.kit);
	const trip = makeTrip(ctx.kit, user.id);
	const companion = makeCompanion(ctx.kit, trip.id);
	const number = 'P9876543';
	const inserted = ctx.kit
		.insertInto(travelDocuments)
		.values({
			user_id: BigInt(user.id),
			companion_id: BigInt(companion.id),
			type: 'passport',
			number: encrypt(number)
		})
		.executeSync();
	const read = () =>
		ctx.kit.selectFrom(travelDocuments).where(eq(travelDocuments.id, inserted.id)).executeSync()[0];

	await expectAtomicUpdate(travelDocuments.name, read, () =>
		updateTravelDocument(Number(inserted.id), user.id, { type: 'passport', companionId: null, number })
	);
	expect(read()?.companion_id).toBeNull();
	expect(decrypt(read()!.number!)).toBe(number);
});

test.each([
	['updateInsurancePolicy', (id: number, userId: number) =>
		updateInsurancePolicy(id, userId, { provider: 'Acme Cover', tripId: null })],
	['detachInsurancePolicyFromTrip', (id: number, userId: number) =>
		detachInsurancePolicyFromTrip(userId, id)]
] as const)('%s atomically clears trip_id', async (_name, clearTrip) => {
	const user = makeUser(ctx.kit);
	const trip = makeTrip(ctx.kit, user.id);
	const inserted = ctx.kit
		.insertInto(insurancePolicies)
		.values({
			user_id: BigInt(user.id),
			provider: 'Acme Cover',
			trip_id: BigInt(trip.id)
		})
		.executeSync();
	const read = () =>
		ctx.kit.selectFrom(insurancePolicies).where(eq(insurancePolicies.id, inserted.id)).executeSync()[0];

	await expectAtomicUpdate(insurancePolicies.name, read, () => clearTrip(Number(inserted.id), user.id));
	expect(read()).toMatchObject({ trip_id: null, provider: 'Acme Cover' });
});

test.each([
	['updatePlace', 'address', (id: number, userId: number) => updatePlace(id, userId, { address: null })],
	['setPlaceImageAttachment', 'image_attachment_id', (id: number, userId: number) => setPlaceImageAttachment(id, userId, null)],
	['setPlaceVisited', 'visited_at', (id: number, userId: number) => setPlaceVisited(id, userId, false)]
] as const)('%s atomically clears %s', async (_name, column, clearField) => {
	const user = makeUser(ctx.kit);
	const inserted = ctx.kit
		.insertInto(places)
		.values({
			user_id: BigInt(user.id),
			name: 'Trailhead',
			address: 'Main Street',
			status: 'visited',
			visited_at: '2026-08-01T12:00:00.000Z',
			image_attachment_id: 42n
		})
		.executeSync();
	const read = () =>
		ctx.kit.selectFrom(places).where(eq(places.id, inserted.id)).executeSync()[0];

	await expectAtomicUpdate(places.name, read, () => clearField(Number(inserted.id), user.id));
	expect(read()).toMatchObject({ [column]: null, name: 'Trailhead' });
	if (column === 'visited_at') expect(read()?.status).toBe('planned');
});

test('removePlaceGpx atomically clears gpx_attachment_id', async () => {
	const user = makeUser(ctx.kit);
	const attachment = ctx.kit
		.insertInto(attachments)
		.values({
			owner_id: BigInt(user.id),
			storage_key: crypto.randomUUID(),
			filename: 'track.gpx',
			content_type: 'application/gpx+xml',
			context: '{}'
		})
		.executeSync();
	const inserted = ctx.kit
		.insertInto(places)
		.values({
			user_id: BigInt(user.id),
			name: 'Trailhead',
			gpx_attachment_id: attachment.id
		})
		.executeSync();
	const read = () =>
		ctx.kit.selectFrom(places).where(eq(places.id, inserted.id)).executeSync()[0];

	await expectAtomicUpdate(places.name, read, () => removePlaceGpx(user.id, Number(inserted.id)));
	expect(read()).toMatchObject({ gpx_attachment_id: null, name: 'Trailhead' });
});

test('setDayNote atomically clears icon and preserves the unique guard', async () => {
	const user = makeUser(ctx.kit);
	const trip = makeTrip(ctx.kit, user.id);
	const date = '2026-08-01';
	const original = setDayNote(user.id, trip.id, date, { icon: 'star', body: 'Original note' });
	const read = () =>
		ctx.kit.selectFrom(tripDayNotes).where(eq(tripDayNotes.id, BigInt(original.id))).executeSync()[0];

	await expectAtomicUpdate(tripDayNotes.name, read, () =>
		setDayNote(user.id, trip.id, date, { icon: null, body: 'Updated note' })
	);
	expect(read()).toMatchObject({ icon: null, body: 'Updated note' });
	expect(() =>
		ctx.kit.insertInto(tripDayNotes).values({ trip_id: BigInt(trip.id), date, body: 'Duplicate note' }).executeSync()
	).toThrow(KitDuplicateError);
});

const BAD_LAST4 = ['12', 'abcd', '12345', '4111111111111234'] as const;

function cardForm(fields: Record<string, string>) {
	const form = new FormData();
	for (const [key, value] of Object.entries(fields)) form.set(key, value);
	return form;
}

function cardEvent(
	user: { id: number },
	body: FormData,
	params: Record<string, string> = {},
	clientAddress = '127.0.0.1'
) {
	return {
		locals: { user } as App.Locals,
		params,
		request: { formData: async () => body } as Request,
		getClientAddress: () => clientAddress
	} as any;
}

test('card create rejects a last4 that is not exactly 4 digits and does not store it', async () => {
	resetRateLimit();
	const user = makeUser(ctx.kit);
	for (const last4 of BAD_LAST4) {
		const result = (await createCardActions.create(
			cardEvent(
				user,
				cardForm({ nickname: 'Sapphire', network: 'visa', last4 }),
				{},
				'10.1.0.1'
			)
		)) as {
			status: number;
			data: { errors: Record<string, string>; values: { last4: string } };
		};
		expect(result.status).toBe(400);
		expect(result.data.errors.last4).toBe('last4 must be exactly 4 digits');
		expect(result.data.values.last4).toBe(last4.length <= 4 ? last4 : '');
		expect(result.data.values.last4).not.toBe('4111111111111234');
	}
	const rows = ctx.kit.selectFrom(cards).where(eq(cards.user_id, BigInt(user.id))).executeSync();
	expect(rows).toHaveLength(0);
});

test('card create stores null for a blank last4 and keeps an exact 4-digit last4', async () => {
	resetRateLimit();
	const user = makeUser(ctx.kit);
	await expect(
		createCardActions.create(
			cardEvent(user, cardForm({ nickname: 'Blank', network: 'visa', last4: '' }), {}, '10.1.0.2')
		)
	).rejects.toEqual(expect.objectContaining({ status: 303 }));
	await expect(
		createCardActions.create(
			cardEvent(user, cardForm({ nickname: 'Four', network: 'visa', last4: '1234' }), {}, '10.1.0.2')
		)
	).rejects.toEqual(expect.objectContaining({ status: 303 }));

	const rows = ctx.kit
		.selectFrom(cards)
		.where(eq(cards.user_id, BigInt(user.id)))
		.executeSync()
		.sort((a, b) => Number(a.id) - Number(b.id));
	expect(rows).toHaveLength(2);
	expect(rows[0]?.last4).toBeNull();
	expect(rows[1]?.last4).toBe('1234');
});

test('card edit rejects a last4 that is not exactly 4 digits and does not change the card', async () => {
	resetRateLimit();
	const user = makeUser(ctx.kit);
	const card = createCard(user.id, { nickname: 'Old', network: 'visa', last4: '9999' });
	for (const last4 of BAD_LAST4) {
		const result = (await editCardActions.updateCard(
			cardEvent(
				user,
				cardForm({ nickname: 'Old', network: 'visa', last4 }),
				{ id: String(card.id) },
				'10.1.0.3'
			)
		)) as {
			status: number;
			data: { errors: Record<string, string>; values: { last4: string } };
		};
		expect(result.status).toBe(400);
		expect(result.data.errors.last4).toBe('last4 must be exactly 4 digits');
		expect(result.data.values.last4).toBe(last4.length <= 4 ? last4 : '');
		const stored = ctx.kit.selectFrom(cards).where(eq(cards.id, BigInt(card.id))).executeSync()[0];
		expect(stored?.last4).toBe('9999');
		expect(stored?.nickname).toBe('Old');
	}
});

test('card edit stores null for a blank last4 and keeps an exact 4-digit last4', async () => {
	resetRateLimit();
	const user = makeUser(ctx.kit);
	const card = createCard(user.id, { nickname: 'Edit', network: 'mc', last4: '9999' });
	await expect(
		editCardActions.updateCard(
			cardEvent(
				user,
				cardForm({ nickname: 'Edit', network: 'mc', last4: '' }),
				{ id: String(card.id) },
				'10.1.0.4'
			)
		)
	).rejects.toEqual(expect.objectContaining({ status: 303 }));
	let stored = ctx.kit.selectFrom(cards).where(eq(cards.id, BigInt(card.id))).executeSync()[0];
	expect(stored?.last4).toBeNull();

	await expect(
		editCardActions.updateCard(
			cardEvent(
				user,
				cardForm({ nickname: 'Edit', network: 'mc', last4: '1234' }),
				{ id: String(card.id) },
				'10.1.0.4'
			)
		)
	).rejects.toEqual(expect.objectContaining({ status: 303 }));
	stored = ctx.kit.selectFrom(cards).where(eq(cards.id, BigInt(card.id))).executeSync()[0];
	expect(stored?.last4).toBe('1234');
	expect(stored?.nickname).toBe('Edit');
});
