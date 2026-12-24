import { applyStoredPause, changedPauseLanes, storedPause } from "@/lib/indication-optimal-pause"

/**
 * Keeps the pause of every indication lane across a restart: when it last validated, at which price, how that ended, and the
 * pauses it learned. One Redis hash per connection and symbol, field = lane. Memory stays the working copy.
 */
export const PAUSE_SAVE_INTERVAL_MS = 15_000
export const PAUSE_RETENTION_SECONDS = 7 * 24 * 60 * 60
const FIELDS_PER_WRITE = 500

interface PauseStoreClient {
  hgetall(key: string): Promise<Record<string, string> | null>
  hset(key: string, values: Record<string, string>): Promise<unknown>
  hdel(key: string, ...fields: string[]): Promise<unknown>
  expire(key: string, seconds: number): Promise<unknown>
}

const loads = new Map<string, Promise<void>>()
const savedAt = new Map<string, number>()

export const pauseStoreKey = (connectionId: string, symbol: string) => `indication_pause:${connectionId}:${symbol}`

/** Reads the saved pauses once per process, connection and symbol. A failed read is tried again on the next cycle. */
export function loadPausesOnce(client: PauseStoreClient, connectionId: string, symbol: string, now = Date.now()): Promise<void> {
  const key = pauseStoreKey(connectionId, symbol)
  const running = loads.get(key)
  if (running) return running
  const load = (async () => {
    const rows = await client.hgetall(key)
    const stale = Object.entries(rows ?? {})
      .filter(([lane, value]) => !applyStoredPause(lane, { connectionId, symbol }, value, now - PAUSE_RETENTION_SECONDS * 1000))
      .map(([lane]) => lane)
    for (let at = 0; at < stale.length; at += FIELDS_PER_WRITE) await client.hdel(key, ...stale.slice(at, at + FIELDS_PER_WRITE))
  })().catch(() => { loads.delete(key) })
  loads.set(key, load)
  return load
}

/** Writes the lanes that changed since the last save, at most once per interval. Lanes of a failed write are kept for the next. */
export async function savePauses(client: PauseStoreClient, connectionId: string, symbol: string, now = Date.now()): Promise<number> {
  const key = pauseStoreKey(connectionId, symbol)
  if (now - (savedAt.get(key) ?? 0) < PAUSE_SAVE_INTERVAL_MS) return 0
  savedAt.set(key, now)
  const changed = changedPauseLanes(connectionId, symbol)
  const lanes = [...changed]
  let written = 0
  for (let at = 0; at < lanes.length; at += FIELDS_PER_WRITE) {
    const values: Record<string, string> = {}
    const part = lanes.slice(at, at + FIELDS_PER_WRITE)
    for (const lane of part) {
      const value = storedPause(lane)
      if (value) values[lane] = value
      changed.delete(lane)
    }
    if (Object.keys(values).length === 0) continue
    try {
      await client.hset(key, values)
      written += Object.keys(values).length
    } catch {
      for (const lane of part) changed.add(lane)
      return written
    }
  }
  if (written > 0) await client.expire(key, PAUSE_RETENTION_SECONDS).catch(() => 0)
  return written
}

/** For tests: forget what was read and written, as a restart does. */
export function resetPauseStore(): void {
  loads.clear()
  savedAt.clear()
}
