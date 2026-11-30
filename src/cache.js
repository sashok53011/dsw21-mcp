// Tiny in-memory TTL cache.
// The GTFS-RT stream updates every 10 s and static-schedule lookups are cheap
// but repeated, so every upstream fetch goes through this cache. Keys are
// derived from the method and its arguments.

class TtlCache {
	constructor() {
		this.store = new Map();
		// key -> in-flight promise: collapses concurrent misses on the same
		// key into a single upstream call (several MCP clients can ask for the
		// same GTFS-RT feed at once, and upstreams throttle bursts).
		this.pending = new Map();
	}

	get(key) {
		const entry = this.store.get(key);
		if (!entry) return undefined;
		if (entry.expiresAt <= Date.now()) {
			this.store.delete(key);
			return undefined;
		}
		return entry.value;
	}

	set(key, value, ttlMs) {
		if (!(ttlMs > 0)) return value;
		this.store.set(key, {value, expiresAt: Date.now() + ttlMs});
		// Opportunistic cleanup to bound memory usage.
		if (this.store.size > 1000) {
			const now = Date.now();
			for (const [k, e] of this.store) {
				if (e.expiresAt <= now) this.store.delete(k);
			}
		}
		return value;
	}

	async wrap(key, ttlMs, fn) {
		const cached = this.get(key);
		if (cached !== undefined) return cached;
		const inFlight = this.pending.get(key);
		if (inFlight) return inFlight;

		const promise = (async () => {
			try {
				const value = await fn();
				// Do not cache failed/empty upstream responses as permanent hits.
				return this.set(key, value, ttlMs);
			} finally {
				this.pending.delete(key);
			}
		})();
		this.pending.set(key, promise);
		return promise;
	}
}

export {
	TtlCache,
};
