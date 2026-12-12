/**
 * Live regime guard.
 *
 * Every closed Live order, exchange or simulated, is booked once into a per-connection ring of net percent results.
 * While the last `window` closes hold PF below `minPf`, or fewer than `minSamples` are known, a new Live order is
 * simulated (paper, same TP/SL from the fill price) instead of sent to the exchange. The simulated orders keep the
 * ring current, so the guard opens again as soon as the market turns.
 *
 * Measured with scripts/sim-tactics.mts (25 symbols, 5m/15m/1h, fresh order at the join): Last-N x0.5 at Live made
 * +916 net in Nov 30-Dec 5 and -485 in Dec 5-10; with this guard (window 200) +779 and -128.
 */
import { getRedisClient } from "@/lib/redis-db"

export const LIVE_REGIME_GUARD_ENABLED_DEFAULT = true
export const LIVE_REGIME_GUARD_WINDOW_DEFAULT = 200
export const LIVE_REGIME_GUARD_MIN_PF_DEFAULT = 1
export const LIVE_REGIME_GUARD_MIN_SAMPLES_DEFAULT = 20
const RING_CAP = 1000
const TTL_SECONDS = 30 * 24 * 60 * 60

export interface LiveRegimeGuardSettings {
  enabled: boolean
  window: number
  minPf: number
  minSamples: number
}

export interface LiveRegimeGuardDecision {
  paused: boolean
  /** PF of the last `window` closes, null when no loss and no gain yet. */
  profitFactor: number | null
  samples: number
  reason: string
}

const ringKey = (connectionId: string) => `live:regime:ring:${connectionId}`
const idsKey = (connectionId: string) => `live:regime:ids:${connectionId}`

function bounded(value: unknown, fallback: number, min: number, max: number, integer = false): number {
  const n = Number(value)
  if (value === undefined || value === null || value === "" || !Number.isFinite(n)) return fallback
  const clamped = Math.min(max, Math.max(min, n))
  return integer ? Math.round(clamped) : clamped
}

export function normalizeLiveRegimeGuardSettings(source: Record<string, unknown> | null | undefined): LiveRegimeGuardSettings {
  const raw = source || {}
  const enabledRaw = raw.liveRegimeGuardEnabled ?? raw.live_regime_guard_enabled
  const enabled = enabledRaw === undefined || enabledRaw === null || enabledRaw === ""
    ? LIVE_REGIME_GUARD_ENABLED_DEFAULT
    : !(enabledRaw === false || enabledRaw === "false" || enabledRaw === "0" || enabledRaw === 0)
  return {
    enabled,
    window: bounded(raw.liveRegimeGuardWindow ?? raw.live_regime_guard_window, LIVE_REGIME_GUARD_WINDOW_DEFAULT, 10, RING_CAP, true),
    minPf: bounded(raw.liveRegimeGuardMinPf ?? raw.live_regime_guard_min_pf, LIVE_REGIME_GUARD_MIN_PF_DEFAULT, 0, 10),
    minSamples: bounded(raw.liveRegimeGuardMinSamples ?? raw.live_regime_guard_min_samples, LIVE_REGIME_GUARD_MIN_SAMPLES_DEFAULT, 0, RING_CAP, true),
  }
}

/** The decision on the newest-first net results. Pure; the sim uses the same rule. */
export function liveRegimeGuardDecision(newestFirst: readonly number[], settings: LiveRegimeGuardSettings): LiveRegimeGuardDecision {
  if (!settings.enabled) return { paused: false, profitFactor: null, samples: newestFirst.length, reason: "guard off" }
  const recent = newestFirst.slice(0, settings.window)
  let gain = 0
  let loss = 0
  for (const net of recent) {
    if (!Number.isFinite(net)) continue
    if (net > 0) gain += net
    else loss -= net
  }
  const profitFactor = loss > 0 ? gain / loss : gain > 0 ? Number.POSITIVE_INFINITY : null
  const needed = Math.min(settings.window, settings.minSamples)
  if (recent.length < needed) {
    return { paused: true, profitFactor, samples: recent.length, reason: `${recent.length} of ${needed} Live closes known` }
  }
  const pf = profitFactor ?? 0
  if (pf < settings.minPf) {
    return { paused: true, profitFactor, samples: recent.length, reason: `last ${recent.length} Live closes PF ${pf.toFixed(3)} < ${settings.minPf}` }
  }
  return { paused: false, profitFactor, samples: recent.length, reason: `last ${recent.length} Live closes PF ${Number.isFinite(pf) ? pf.toFixed(3) : "inf"}` }
}

/** Book one closed Live order (exchange or simulated) exactly once. */
export async function recordLiveRegimeOutcome(connectionId: string, positionId: string, netPct: number): Promise<void> {
  if (!connectionId || !positionId || !Number.isFinite(netPct)) return
  const client = getRedisClient()
  const inserted = Number(await client.sadd(idsKey(connectionId), positionId).catch(() => 0)) || 0
  if (inserted === 0) return
  const pipeline = client.multi()
  pipeline.lpush(ringKey(connectionId), netPct.toFixed(6))
  pipeline.ltrim(ringKey(connectionId), 0, RING_CAP - 1)
  pipeline.expire(ringKey(connectionId), TTL_SECONDS)
  pipeline.expire(idsKey(connectionId), TTL_SECONDS)
  await pipeline.exec().catch(() => undefined)
  guardCache.delete(connectionId)
}

const guardCache = new Map<string, { at: number; nets: number[] }>()

/** Current decision for a connection. The ring read is cached for 5 s. */
export async function getLiveRegimeGuardDecision(connectionId: string, settings: LiveRegimeGuardSettings): Promise<LiveRegimeGuardDecision> {
  if (!settings.enabled) return liveRegimeGuardDecision([], settings)
  const cached = guardCache.get(connectionId)
  let nets = cached && Date.now() - cached.at < 5_000 ? cached.nets : null
  if (!nets) {
    const raw = await getRedisClient().lrange(ringKey(connectionId), 0, RING_CAP - 1).catch(() => [] as string[])
    nets = (raw || []).map(Number).filter(Number.isFinite)
    guardCache.set(connectionId, { at: Date.now(), nets })
    if (guardCache.size > 256) guardCache.delete(guardCache.keys().next().value as string)
  }
  return liveRegimeGuardDecision(nets, settings)
}
