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

export * from "@/lib/live-regime-guard-settings"
import { LIVE_REGIME_GUARD_RING_CAP as RING_CAP, liveRegimeGuardDecision, type LiveRegimeGuardDecision, type LiveRegimeGuardSettings } from "@/lib/live-regime-guard-settings"

const TTL_SECONDS = 30 * 24 * 60 * 60
const ringKey = (connectionId: string) => `live:regime:ring:${connectionId}`
const idsKey = (connectionId: string) => `live:regime:ids:${connectionId}`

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
