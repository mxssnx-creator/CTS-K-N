/**
 * Short-lived, shared result of an expensive read.
 *
 * A dashboard, a verifier and several browser tabs may poll the same statistics route every few seconds. A route
 * that walks the whole Redis keyspace (SCAN over hundreds of thousands of keys) must not do that once per poll:
 * concurrent callers share the one load that is in flight, and callers within `ttlMs` of a finished load get its
 * result. A failed load is not kept, so the next call retries. The map is bounded (oldest entries leave first).
 *
 * `staleWhileRevalidateMs` (default 0 = off) lets a poll that arrives after the TTL but still inside that extra window
 * get the previous result at once while ONE background load refreshes it. A statistics poll then never waits for the
 * keyspace walk once it has been done a single time; a failed refresh keeps serving the previous result (and is retried
 * after a short pause) until the window closes, after which the caller loads and waits as usual.
 */
export interface TtlSingleFlight<T> {
  /** The cached or in-flight result for `key`; `load` runs only when there is neither. */
  get(key: string, load: () => Promise<T>): Promise<T>
  /** Forget one key, or everything (tests and explicit invalidation). */
  clear(key?: string): void
  readonly size: number
}

interface Entry<T> {
  at: number
  value: Promise<T>
  /** Set once `value` has resolved; the stale path serves it without waiting. */
  settled?: { value: T }
  /** A background refresh is running for this entry. */
  refreshing?: boolean
  /** After a failed refresh, no new refresh before this time. */
  retryAt?: number
}

const REFRESH_RETRY_MS = 2_000

export function createTtlSingleFlight<T>(ttlMs: number, maxEntries = 64, staleWhileRevalidateMs = 0): TtlSingleFlight<T> {
  const entries = new Map<string, Entry<T>>()

  const begin = (load: () => Promise<T>): Entry<T> => {
    const entry: Entry<T> = { at: Date.now(), value: load() }
    entry.value.then(
      (value) => { entry.settled = { value } },
      () => undefined,
    )
    return entry
  }

  const place = (key: string, entry: Entry<T>) => {
    entries.delete(key)
    entries.set(key, entry)
    while (entries.size > Math.max(1, maxEntries)) {
      const oldest = entries.keys().next().value
      if (oldest === undefined) break
      entries.delete(oldest)
    }
  }

  return {
    get(key, load) {
      const now = Date.now()
      const hit = entries.get(key)
      if (hit) {
        const age = now - hit.at
        if (age < ttlMs) return hit.value
        if (hit.settled && age < ttlMs + staleWhileRevalidateMs) {
          if (!hit.refreshing && now >= (hit.retryAt ?? 0)) {
            hit.refreshing = true
            const next = begin(load)
            next.value.then(
              () => {
                // Replace the stale entry only if it is still the one served for this key.
                if (entries.get(key) === hit) place(key, next)
              },
              () => {
                hit.refreshing = false
                hit.retryAt = Date.now() + REFRESH_RETRY_MS
              },
            )
          }
          return Promise.resolve(hit.settled.value)
        }
      }
      const entry = begin(load)
      place(key, entry)
      // A rejected load must not be served again; leave a newer entry for the key alone.
      entry.value.catch(() => { if (entries.get(key) === entry) entries.delete(key) })
      return entry.value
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
