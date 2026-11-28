const store = new Map<string, { ip: string; route: string; count: number; resetAt: number }>();

/**
 * Injective, collision-free composite key without JSON serialization.
 * The ip length prefix makes the split unambiguous, so colons in either
 * the ip (e.g. IPv6) or the route are safe.
 */
function compositeKey(ip: string, route: string): string {
	return `${ip.length}:${ip}:${route}`;
}

export const DEFAULT_MAX_ATTEMPTS = 10;
export const DEFAULT_WINDOW_MS = 60_000;

/**
 * Hard cap on tracked (ip, route) buckets. Without a cap, every distinct
 * client/route pair creates a permanent entry and the map grows without bound
 * for the process lifetime (a restart-cured memory leak, and O(n) scans in
 * {@link resetRateLimit}). When the cap is reached we first drop expired
 * buckets, then — if still full — evict the bucket closest to expiring
 * (smallest `resetAt`), which minimizes how long any throttling state is lost.
 */
export const MAX_RATE_LIMIT_ENTRIES = 50_000;

const expiryHeap: Array<{ resetAt: number; key: string }> = [];

function heapPush(item: { resetAt: number; key: string }): void {
	expiryHeap.push(item);
	let i = expiryHeap.length - 1;
	while (i > 0) {
		const parent = (i - 1) >> 1;
		if (expiryHeap[parent]!.resetAt <= expiryHeap[i]!.resetAt) break;
		const tmp = expiryHeap[parent]!;
		expiryHeap[parent] = expiryHeap[i]!;
		expiryHeap[i] = tmp;
		i = parent;
	}
}

function heapPop(): { resetAt: number; key: string } | undefined {
	if (expiryHeap.length === 0) return undefined;
	const top = expiryHeap[0]!;
	const last = expiryHeap.pop()!;
	if (expiryHeap.length > 0) {
		expiryHeap[0] = last;
		let i = 0;
		for (;;) {
			const left = i * 2 + 1;
			const right = left + 1;
			let smallest = i;
			if (left < expiryHeap.length && expiryHeap[left]!.resetAt < expiryHeap[smallest]!.resetAt) {
				smallest = left;
			}
			if (right < expiryHeap.length && expiryHeap[right]!.resetAt < expiryHeap[smallest]!.resetAt) {
				smallest = right;
			}
			if (smallest === i) break;
			const tmp = expiryHeap[smallest]!;
			expiryHeap[smallest] = expiryHeap[i]!;
			expiryHeap[i] = tmp;
			i = smallest;
		}
	}
	return top;
}

function compactHeap(): void {
	const live: Array<{ resetAt: number; key: string }> = [];
	for (const [key, entry] of store) {
		live.push({ resetAt: entry.resetAt, key });
	}
	expiryHeap.length = 0;
	for (const item of live) heapPush(item);
}

interface RateLimitResult {
	allowed: boolean;
	retryAfter?: number;
}

/**
 * Delete every bucket whose window has already expired. Returns the number of
 * entries removed. Called by the scheduler each tick so memory is reclaimed on
 * a cadence even without new requests, and exported for tests.
 */
export function pruneExpiredRateLimit(now: number = Date.now()): number {
	let removed = 0;
	while (expiryHeap.length > 0 && expiryHeap[0]!.resetAt <= now) {
		const item = heapPop()!;
		const live = store.get(item.key);
		if (!live || live.resetAt !== item.resetAt) continue;
		store.delete(item.key);
		removed += 1;
	}
	return removed;
}

/** Current number of tracked buckets. Exported for tests/diagnostics. */
export function rateLimitSize(): number {
	return store.size;
}

function evictNearestExpiry(): void {
	while (expiryHeap.length > 0) {
		const item = heapPop()!;
		const live = store.get(item.key);
		if (!live || live.resetAt !== item.resetAt) continue;
		store.delete(item.key);
		return;
	}
}

export function checkRateLimit(
	ip: string,
	route: string,
	opts: { maxAttempts?: number; windowMs?: number } = {}
): RateLimitResult {
	const maxAttempts = opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
	const windowMs = opts.windowMs ?? DEFAULT_WINDOW_MS;
	const now = Date.now();
	const key = compositeKey(ip, route);
	const entry = store.get(key);

	if (!entry) {
		// New bucket: bound the map before growing it.
		if (store.size >= MAX_RATE_LIMIT_ENTRIES) {
			pruneExpiredRateLimit(now);
			if (store.size >= MAX_RATE_LIMIT_ENTRIES) evictNearestExpiry();
		}
		const newEntry = { ip, route, count: 1, resetAt: now + windowMs };
		store.set(key, newEntry);
		heapPush({ resetAt: newEntry.resetAt, key });
		if (expiryHeap.length > MAX_RATE_LIMIT_ENTRIES * 2) compactHeap();
		return { allowed: true };
	}

	if (now >= entry.resetAt) {
		// Existing key, expired window: reset in place (no growth).
		const newEntry = { ip, route, count: 1, resetAt: now + windowMs };
		store.set(key, newEntry);
		heapPush({ resetAt: newEntry.resetAt, key });
		if (expiryHeap.length > MAX_RATE_LIMIT_ENTRIES * 2) compactHeap();
		return { allowed: true };
	}

	entry.count += 1;
	if (entry.count > maxAttempts) {
		return { allowed: false, retryAfter: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) };
	}
	return { allowed: true };
}

export function resetRateLimit(ip?: string, route?: string) {
	if (!ip && !route) {
		store.clear();
		expiryHeap.length = 0;
		return;
	}
	for (const [key, entry] of store) {
		if ((!ip || entry.ip === ip) && (!route || entry.route === route)) {
			store.delete(key);
		}
	}
}
