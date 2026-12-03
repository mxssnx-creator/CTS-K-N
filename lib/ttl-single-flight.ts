/**
 * Short-lived, shared result of an expensive read.
 *
 * A dashboard, a verifier and several browser tabs may poll the same statistics route every few seconds. A route
 * that walks the whole Redis keyspace (SCAN over hundreds of thousands of keys) must not do that once per poll:
 * concurrent callers share the one load that is in flight, and callers within `ttlMs` of a finished load get its
 * result. A failed load is not kept, so the next call retries. The map is bounded (oldest entries leave first).
 */
export interface TtlSingleFlight<T> {
  /** The cached or in-flight result for `key`; `load` runs only when there is neither. */
  get(key: string, load: () => Promise<T>): Promise<T>
  /** Forget one key, or everything (tests and explicit invalidation). */
  clear(key?: string): void
  readonly size: number
}

export function createTtlSingleFlight<T>(ttlMs: number, maxEntries = 64): TtlSingleFlight<T> {
  const entries = new Map<string, { at: number; value: Promise<T> }>()
  return {
    get(key, load) {
      const now = Date.now()
      const hit = entries.get(key)
      if (hit && now - hit.at < ttlMs) return hit.value
      const value = load()
      const entry = { at: now, value }
      entries.delete(key)
      entries.set(key, entry)
      // A rejected load must not be served again; leave a newer entry for the key alone.
      value.catch(() => { if (entries.get(key) === entry) entries.delete(key) })
      while (entries.size > Math.max(1, maxEntries)) {
        const oldest = entries.keys().next().value
        if (oldest === undefined) break
        entries.delete(oldest)
      }
      return value
    },
    clear(key) {
      if (key === undefined) entries.clear()
      else entries.delete(key)
    },
    get size() {
      return entries.size
    },
  }
}
