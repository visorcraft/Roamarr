import { and, eq } from '@visorcraft/mongreldb-kit';
import type { Row } from '@visorcraft/mongreldb-kit';
import { kit } from '../db';
import {
	geonamesCities,
	placeCategories,
	places as placesTable,
	searchDocuments,
	trips as tripsTable,
	SEARCH_EMBEDDING_DIM
} from '../db/mongrelSchema';
import { nowIso } from '../tz';
import {
	DEFAULT_EMBEDDINGS_CONFIG,
	type EmbeddingsConfig,
	parseEmbeddingsConfig,
	serializeEmbeddingsConfig
} from './config';
import { embedText, ensureEmbeddingModel, unloadEmbeddingModel } from './model';
import { getSettings, updateSettings } from '../repositories/settingsRepo';
import { canView, canViewDetails } from '../sharing';
import * as tripsRepo from '../repositories/tripsRepo';
import * as segmentsRepo from '../repositories/segmentsRepo';

export type SearchEntityType = 'trip' | 'segment' | 'place';

export type SearchHit = {
	entityType: SearchEntityType;
	entityId: number;
	ownerId: number;
	title: string;
	body: string;
	href: string;
	/** Trip the hit belongs to: the trip itself for 'trip' hits, the parent trip for 'segment' hits. Absent for 'place' hits. */
	tripId?: number;
};

export type SearchDocumentInput = {
	entityType: SearchEntityType;
	entityId: number;
	ownerId: number;
	title: string;
	body: string;
	href: string;
};

export function getEmbeddingsConfig(): EmbeddingsConfig {
	const s = getSettings();
	return s.embeddings ?? { ...DEFAULT_EMBEDDINGS_CONFIG };
}

export function setEmbeddingsConfig(cfg: EmbeddingsConfig): void {
	updateSettings({ embeddings: cfg });
}

function patchEmbeddings(partial: Partial<EmbeddingsConfig>): EmbeddingsConfig {
	const next = { ...getEmbeddingsConfig(), ...partial };
	setEmbeddingsConfig(next);
	return next;
}

/**
 * Enable embeddings: mark downloading, fetch MiniLM ONNX from HF Hub, reindex,
 * then mark ready. Cached Hub files make subsequent enables fast.
 */
export async function enableEmbeddings(model?: string): Promise<EmbeddingsConfig> {
	const current = getEmbeddingsConfig();
	const modelId = (model?.trim() || current.model || DEFAULT_EMBEDDINGS_CONFIG.model).trim();
	patchEmbeddings({
		enabled: true,
		model: modelId,
		status: 'downloading',
		error: null
	});
	try {
		await ensureEmbeddingModel(modelId);
		if (!getEmbeddingsConfig().enabled) return getEmbeddingsConfig();
		// Temporarily treat as ready so upsert helpers work during reindex.
		patchEmbeddings({ enabled: true, model: modelId, status: 'ready', error: null });
		await reindexAll();
		if (!getEmbeddingsConfig().enabled) return getEmbeddingsConfig();
		return patchEmbeddings({
			enabled: true,
			model: modelId,
			status: 'ready',
			error: null,
			readyAt: nowIso()
		});
	} catch (e) {
		if (!getEmbeddingsConfig().enabled) return getEmbeddingsConfig();
		const message = e instanceof Error ? e.message : String(e);
		return patchEmbeddings({
			enabled: true,
			model: modelId,
			status: 'error',
			error: message,
			readyAt: null
		});
	}
}

export async function disableEmbeddings(): Promise<EmbeddingsConfig> {
	const cfg = patchEmbeddings({
		enabled: false,
		status: 'disabled',
		error: null
	});
	await unloadEmbeddingModel();
	return cfg;
}

export function embeddingsReady(): boolean {
	const cfg = getEmbeddingsConfig();
	return cfg.enabled && cfg.status === 'ready';
}

/** Write one document into the ANN corpus (requires embeddings ready). */
export async function writeSearchDocument(input: SearchDocumentInput): Promise<void> {
	const cfg = getEmbeddingsConfig();
	if (!cfg.enabled || (cfg.status !== 'ready' && cfg.status !== 'downloading')) return;
	const text = `${input.title}\n${input.body}`.trim();
	const vector = await embedText(text, cfg.model);
	if (vector.length !== SEARCH_EMBEDDING_DIM) {
		throw new Error(`Bad embedding length ${vector.length}`);
	}
	const existing = kit
		.selectFrom(searchDocuments)
		.where(
			and(
				eq(searchDocuments.entity_type, input.entityType),
				eq(searchDocuments.entity_id, BigInt(input.entityId))
			)
		)
		.executeSync()[0];
	const row = {
		entity_type: input.entityType,
		entity_id: BigInt(input.entityId),
		owner_id: BigInt(input.ownerId),
		title: input.title.slice(0, 500),
		body: input.body.slice(0, 4000),
		href: input.href,
		vector,
		updated_at: nowIso()
	};
	if (existing) {
		kit
			.updateTable(searchDocuments)
			.set(row)
			.where(eq(searchDocuments.id, existing.id))
			.executeSync();
	} else {
		kit.insertInto(searchDocuments).values(row).executeSync();
	}
}

/** Upsert one document when embeddings are ready (no-op otherwise). */
export async function upsertSearchDocument(input: SearchDocumentInput): Promise<void> {
	if (!embeddingsReady()) return;
	await writeSearchDocument(input);
}

export function removeSearchDocument(entityType: SearchEntityType, entityId: number): void {
	kit
		.deleteFrom(searchDocuments)
		.where(
			and(
				eq(searchDocuments.entity_type, entityType),
				eq(searchDocuments.entity_id, BigInt(entityId))
			)
		)
		.executeSync();
}

/** Remove the trip's own document plus every segment document for that trip. */
export function removeTripSearchDocuments(tripId: number): void {
	removeSearchDocument('trip', tripId);
	kit
		.deleteFrom(searchDocuments)
		.where(
			and(
				eq(searchDocuments.entity_type, 'segment'),
				eq(searchDocuments.href, `/trips/${tripId}`)
			)
		)
		.executeSync();
}

function tripSearchDoc(trip: tripsRepo.Trip): SearchDocumentInput {
	const tags = (() => {
		try {
			const parsed = JSON.parse(trip.tags);
			return Array.isArray(parsed) ? parsed.join(' ') : '';
		} catch {
			return '';
		}
	})();
	const city = trip.destinationCityName ?? '';
	const country = trip.destinationCountryCode ?? '';
	const dest = trip.destination ?? '';
	const notes = trip.notes ?? '';
	return {
		entityType: 'trip',
		entityId: trip.id,
		ownerId: trip.ownerId,
		title: trip.name,
		body: [dest, city, country, tags, notes, trip.status].filter(Boolean).join(' '),
		href: `/trips/${trip.id}`
	};
}

function segmentSearchDoc(
	segment: ReturnType<typeof segmentsRepo.toSegmentRow>,
	ownerId: number
): SearchDocumentInput {
	return {
		entityType: 'segment',
		entityId: segment.id,
		ownerId,
		title: segment.title,
		body: [
			segment.type,
			segment.location,
			segment.cityName,
			segment.countryCode,
			segment.venue,
			segment.confirmationNumber
		]
			.filter(Boolean)
			.join(' '),
		href: `/trips/${segment.tripId}`
	};
}

function resolvePlaceCityName(cityId: bigint | null): string | null {
	if (cityId == null || cityId === 0n) return null;
	const row = kit
		.selectFrom(geonamesCities)
		.where(eq(geonamesCities.geoname_id, cityId))
		.executeSync()[0];
	return row?.name ?? null;
}

function resolvePlaceCategoryName(categoryId: bigint | null, userId: bigint): string | null {
	if (categoryId == null || categoryId === 0n) return null;
	const row = kit
		.selectFrom(placeCategories)
		.where(and(eq(placeCategories.id, categoryId), eq(placeCategories.user_id, userId)))
		.executeSync()[0];
	return row?.name ?? null;
}

function placeSearchDoc(place: Row<typeof placesTable>): SearchDocumentInput {
	return {
		entityType: 'place',
		entityId: Number(place.id),
		ownerId: Number(place.user_id),
		title: place.name,
		body: [
			place.address,
			resolvePlaceCityName(place.city_id),
			resolvePlaceCategoryName(place.category_id, place.user_id),
			place.description,
			place.status
		]
			.filter(Boolean)
			.join(' '),
		// Places have no detail page; land on the library list.
		href: '/places'
	};
}

/** Best-effort index of one saved place. No-op when embeddings off. */
export async function indexPlace(placeId: number): Promise<void> {
	if (!embeddingsReady()) return;
	const row = kit
		.selectFrom(placesTable)
		.where(eq(placesTable.id, BigInt(placeId)))
		.executeSync()[0];
	if (!row) {
		removeSearchDocument('place', placeId);
		return;
	}
	await writeSearchDocument(placeSearchDoc(row));
}

/** Best-effort index of one trip (and its segments). No-op when embeddings off. */
export async function indexTrip(tripId: number): Promise<void> {
	if (!embeddingsReady()) return;
	const trip = tripsRepo.getTripById(tripId);
	if (!trip) {
		removeTripSearchDocuments(tripId);
		return;
	}
	await writeSearchDocument(tripSearchDoc(trip));
	const segs = segmentsRepo.listSegmentsForTrip(tripId);
	const keep = new Set(segs.map((s) => s.id));
	// Drop segment docs that no longer exist for this trip. Match on the stored
	// href (and the live segment when it still exists) so deleted segments are
	// caught too — getSegmentById returns null for rows already gone.
	const existingSegs = kit
		.selectFrom(searchDocuments)
		.where(eq(searchDocuments.entity_type, 'segment'))
		.executeSync()
		.filter((r) => Number(r.owner_id) === trip.ownerId);
	for (const row of existingSegs) {
		const entityId = Number(row.entity_id);
		const seg = segmentsRepo.getSegmentById(entityId);
		const belongsToTrip = row.href === `/trips/${tripId}` || seg?.tripId === tripId;
		if (!belongsToTrip) continue;
		if (!keep.has(entityId)) removeSearchDocument('segment', entityId);
	}
	for (const s of segs) {
		await writeSearchDocument(segmentSearchDoc(s, trip.ownerId));
	}
}

export async function reindexAll(): Promise<{ trips: number; segments: number; places: number }> {
	const cfg = getEmbeddingsConfig();
	if (!cfg.enabled) return { trips: 0, segments: 0, places: 0 };

	// Wipe corpus so deletes/renames do not leave orphans.
	for (const row of kit.selectFrom(searchDocuments).executeSync()) {
		kit.deleteFrom(searchDocuments).where(eq(searchDocuments.id, row.id)).executeSync();
	}

	const allTrips = kit
		.selectFrom(tripsTable)
		.executeSync()
		.map((row) => tripsRepo.toTrip(row));

	let tripCount = 0;
	let segmentCount = 0;
	for (const trip of allTrips) {
		await writeSearchDocument(tripSearchDoc(trip));
		tripCount++;
		for (const s of segmentsRepo.listSegmentsForTrip(trip.id)) {
			await writeSearchDocument(segmentSearchDoc(s, trip.ownerId));
			segmentCount++;
		}
	}
	let placeCount = 0;
	for (const place of kit.selectFrom(placesTable).executeSync()) {
		await writeSearchDocument(placeSearchDoc(place));
		placeCount++;
	}
	return { trips: tripCount, segments: segmentCount, places: placeCount };
}

/**
 * Semantic ANN search filtered by trip visibility (places are owner-only).
 * Empty when embeddings off.
 */
export async function semanticSearch(
	userId: number,
	query: string,
	limit = 40
): Promise<SearchHit[]> {
	if (!embeddingsReady()) return [];
	const q = query.trim();
	if (!q) return [];
	const cfg = getEmbeddingsConfig();
	const vector = await embedText(q, cfg.model);
	const candidates = kit
		.selectFrom(searchDocuments)
		.annSearch(searchDocuments.vector, vector, Math.min(Math.max(limit * 4, 20), 200))
		.executeSync();

	const hits: SearchHit[] = [];
	const seen = new Set<string>();
	for (const row of candidates) {
		const entityType = row.entity_type as SearchEntityType;
		const entityId = Number(row.entity_id);
		const key = `${entityType}:${entityId}`;
		if (seen.has(key)) continue;

		let safeBody = row.body as string;
		let tripId: number | undefined;
		if (entityType === 'trip') {
			const trip = tripsRepo.getTripById(entityId);
			if (!trip || !canView(userId, trip)) continue;
			if (!canViewDetails(userId, trip)) {
				safeBody = [trip.destination, trip.destinationCityName, trip.destinationCountryCode, trip.status]
					.filter(Boolean)
					.join(' ');
			}
			tripId = entityId;
		} else if (entityType === 'segment') {
			const seg = segmentsRepo.getSegmentById(entityId);
			if (!seg) continue;
			const trip = tripsRepo.getTripById(seg.tripId);
			if (!trip || !canView(userId, trip)) continue;
			if (!canViewDetails(userId, trip)) {
				safeBody = [seg.type, seg.location, seg.cityName, seg.countryCode, seg.venue]
					.filter(Boolean)
					.join(' ');
			}
			tripId = seg.tripId;
		} else if (entityType === 'place') {
			// Saved places are owner-only (no sharing), so ownership is the whole check.
			if (Number(row.owner_id) !== userId) continue;
			const place = kit
				.selectFrom(placesTable)
				.where(eq(placesTable.id, BigInt(entityId)))
				.executeSync()[0];
			if (!place || Number(place.user_id) !== userId) continue;
		} else {
			continue;
		}

		seen.add(key);
		hits.push({
			entityType,
			entityId,
			ownerId: Number(row.owner_id),
			title: row.title as string,
			body: safeBody,
			href: row.href as string,
			...(tripId !== undefined ? { tripId } : {})
		});
		if (hits.length >= limit) break;
	}
	return hits;
}

export { parseEmbeddingsConfig, serializeEmbeddingsConfig, DEFAULT_EMBEDDINGS_CONFIG };
export type { EmbeddingsConfig };
