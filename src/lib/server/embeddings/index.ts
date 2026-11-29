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

/** One in-flight corpus rebuild. Concurrent callers share it so wipes cannot interleave. */
let activeReindex: Promise<{ trips: number; segments: number; places: number }> | null = null;
/** One in-flight enable. Same model coalesces; a different model waits, then starts. */
let activeEnable: { modelId: string; promise: Promise<EmbeddingsConfig> } | null = null;

/**
 * Enable embeddings: mark downloading, fetch MiniLM ONNX from HF Hub, reindex,
 * then mark ready. Cached Hub files make subsequent enables fast.
 * Concurrent enables of the same model share one in-flight attempt.
 */
export async function enableEmbeddings(model?: string): Promise<EmbeddingsConfig> {
	const current = getEmbeddingsConfig();
	const modelId = (model?.trim() || current.model || DEFAULT_EMBEDDINGS_CONFIG.model).trim();

	if (activeEnable?.modelId === modelId) return activeEnable.promise;
	if (activeEnable) {
		await activeEnable.promise.catch(() => {});
		return enableEmbeddings(model);
	}

	const run = performEnable(modelId);
	activeEnable = { modelId, promise: run };
	try {
		return await run;
	} finally {
		if (activeEnable?.promise === run) activeEnable = null;
	}
}

async function performEnable(modelId: string): Promise<EmbeddingsConfig> {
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
		// Internal helper: calling reindexAll here would wait on activeEnable and deadlock.
		await runReindexAll();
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

/** Public trip tags as a space-separated string. Empty when `raw` is not a JSON array. */
function parseTripTags(raw: string): string {
	try {
		const parsed = JSON.parse(raw);
		return Array.isArray(parsed) ? parsed.join(' ') : '';
	} catch {
		return '';
	}
}

const TOKEN_SPLIT_RE = /[^\p{L}\p{N}]+/u;

/**
 * True when some whitespace-delimited query word is fully grounded in public
 * title/body tokens. Every alphanumeric part of that word must match, so a
 * compound probe such as SECRET-LISBON-777 does not pass on the public part alone.
 * A word that splits to no parts (pure punctuation) does not match: `[].every` is true.
 */
function queryMatchesPublicText(query: string, title: string, safeBody: string): boolean {
	const publicTokens = `${title} ${safeBody}`.toLowerCase().split(TOKEN_SPLIT_RE).filter(Boolean);
	if (publicTokens.length === 0) return false;
	const publicTokenSet = new Set(publicTokens);
	const queryWords = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
	return queryWords.some((word) => {
		const parts = word.split(TOKEN_SPLIT_RE).filter(Boolean);
		return (
			parts.length > 0 &&
			parts.every(
				(part) =>
					publicTokenSet.has(part) ||
					(part.length >= 2 && publicTokens.some((token) => token.startsWith(part)))
			)
		);
	});
}

function tripSearchDoc(trip: tripsRepo.Trip): SearchDocumentInput {
	const tags = parseTripTags(trip.tags);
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
	// Same href scope as removeTripSearchDocuments — no per-row segment lookup.
	const existingSegs = kit
		.selectFrom(searchDocuments)
		.where(
			and(
				eq(searchDocuments.entity_type, 'segment'),
				eq(searchDocuments.href, `/trips/${tripId}`)
			)
		)
		.executeSync();
	for (const row of existingSegs) {
		const entityId = Number(row.entity_id);
		if (!keep.has(entityId)) removeSearchDocument('segment', entityId);
	}
	for (const s of segs) {
		await writeSearchDocument(segmentSearchDoc(s, trip.ownerId));
	}
}

async function executeReindex(): Promise<{ trips: number; segments: number; places: number }> {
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
		if (!getEmbeddingsConfig().enabled) return { trips: 0, segments: 0, places: 0 };
		await writeSearchDocument(tripSearchDoc(trip));
		tripCount++;
		for (const s of segmentsRepo.listSegmentsForTrip(trip.id)) {
			if (!getEmbeddingsConfig().enabled) return { trips: 0, segments: 0, places: 0 };
			await writeSearchDocument(segmentSearchDoc(s, trip.ownerId));
			segmentCount++;
		}
	}
	let placeCount = 0;
	for (const place of kit.selectFrom(placesTable).executeSync()) {
		if (!getEmbeddingsConfig().enabled) return { trips: 0, segments: 0, places: 0 };
		await writeSearchDocument(placeSearchDoc(place));
		placeCount++;
	}
	return { trips: tripCount, segments: segmentCount, places: placeCount };
}

/** Serialized rebuild. `enableEmbeddings` calls this directly so it does not wait on itself. */
async function runReindexAll(): Promise<{ trips: number; segments: number; places: number }> {
	if (activeReindex) return activeReindex;
	const run = executeReindex();
	activeReindex = run;
	try {
		return await run;
	} finally {
		if (activeReindex === run) activeReindex = null;
	}
}

export async function reindexAll(): Promise<{ trips: number; segments: number; places: number }> {
	// Wait out every in-flight enable, including one that starts as the previous
	// settles, so this wipe cannot overlap an enable's own reindex.
	while (activeEnable) {
		await activeEnable.promise.catch(() => {});
	}
	if (activeReindex) return activeReindex;
	return runReindexAll();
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
		let safeTitle = row.title as string;
		let safeHref = row.href as string;
		let tripId: number | undefined;
		if (entityType === 'trip') {
			const trip = tripsRepo.getTripById(entityId);
			if (!trip || !canView(userId, trip)) continue;
			// Live name: a stale indexed title must not leak or mislead.
			safeTitle = trip.name;
			if (!canViewDetails(userId, trip)) {
				safeBody = [
					trip.destination,
					trip.destinationCityName,
					trip.destinationCountryCode,
					parseTripTags(trip.tags),
					trip.status
				]
					.filter(Boolean)
					.join(' ');
				// Drop ANN hits that only matched private notes. Never read notes here.
				if (!queryMatchesPublicText(q, safeTitle, safeBody)) continue;
			}
			tripId = entityId;
		} else if (entityType === 'segment') {
			const seg = segmentsRepo.getSegmentById(entityId);
			if (!seg) continue;
			const trip = tripsRepo.getTripById(seg.tripId);
			if (!trip || !canView(userId, trip)) continue;
			safeTitle = seg.title;
			if (!canViewDetails(userId, trip)) {
				safeBody = [seg.type, seg.location, seg.cityName, seg.countryCode, seg.venue]
					.filter(Boolean)
					.join(' ');
				// Drop ANN hits that only matched a confirmation number.
				if (!queryMatchesPublicText(q, safeTitle, safeBody)) continue;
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
			safeTitle = place.name;
			safeHref = `/places?q=${encodeURIComponent(place.name)}`;
		} else {
			continue;
		}

		seen.add(key);
		hits.push({
			entityType,
			entityId,
			ownerId: Number(row.owner_id),
			title: safeTitle,
			body: safeBody,
			href: safeHref,
			...(tripId !== undefined ? { tripId } : {})
		});
		if (hits.length >= limit) break;
	}
	return hits;
}

export { parseEmbeddingsConfig, serializeEmbeddingsConfig, DEFAULT_EMBEDDINGS_CONFIG };
export type { EmbeddingsConfig };
