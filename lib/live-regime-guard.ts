/**
 * Live regime guard.
 *
 * Every closed Live order, exchange or simulated, is booked once into a per-connection ring of net percent results.
 * While the last `window` closes hold PF below `minPf`, or fewer than `minSamples` are known, a new Live order is
 * simulated (paper, same TP/SL from the fill price) instead of sent to the exchange. The simulated orders keep the
 * ring current, so the guard opens again as soon as the market turns.
 *
 * The proof gate applies the same rule to each TP step and side on its own ring. Real orders need both to be open. In the
 * saved Live-stage orders of 2026-11-30 to 12-18 neither rule lifted PF above 1; together they let the fewest losing
 * orders through. They limit losses, they do not find winners.
 *
 * The figures first quoted for it came from a simulation that used results before they were known; see
 * docs/PROJECT-CONTINUATION.md, 2026-12-24.
 */
import { getRedisClient } from "@/lib/redis-db"

export * from "@/lib/live-regime-guard-settings"
import { LIVE_REGIME_GUARD_RING_CAP as RING_CAP, liveRegimeGuardDecision, type LiveRegimeGuardDecision, type LiveRegimeGuardSettings } from "@/lib/live-regime-guard-settings"

const TTL_SECONDS = 30 * 24 * 60 * 60
const connectionRing = (connectionId: string) => `live:regime:ring:${connectionId}`
const laneRing = (connectionId: string, lane: string) => `live:regime:ring:${connectionId}:${lane}`
const idsKey = (connectionId: string) => `live:regime:ids:${connectionId}`

/**
 * Book one closed Live order (exchange or simulated) exactly once: on its own proof lane, and on the connection's ring
 * unless `connectionBook` is false (Block, DCA and combined orders, which would count the same move again).
 */
export async function recordLiveRegimeOutcome(
  connectionId: string,
  positionId: string,
  netPct: number,
  options: { lane?: string | null; connectionBook?: boolean } = {},
): Promise<void> {
  if (!connectionId || !positionId || !Number.isFinite(netPct)) return
  const rings = [
    ...(options.connectionBook === false ? [] : [connectionRing(connectionId)]),
    ...(options.lane ? [laneRing(connectionId, options.lane)] : []),
  ]
  if (rings.length === 0) return
  const client = getRedisClient()
  const inserted = Number(await client.sadd(idsKey(connectionId), positionId).catch(() => 0)) || 0
  if (inserted === 0) return
  const pipeline = client.multi()
  for (const ring of rings) {
    pipeline.lpush(ring, netPct.toFixed(6))
    pipeline.ltrim(ring, 0, RING_CAP - 1)
    pipeline.expire(ring, TTL_SECONDS)
  }
  pipeline.expire(idsKey(connectionId), TTL_SECONDS)
  await pipeline.exec().catch(() => undefined)
  for (const ring of rings) guardCache.delete(ring)
}

const guardCache = new Map<string, { at: number; nets: number[] }>()

/** Net results of one ring, newest first, cached for 5 s. An unreadable ring reads as empty, which keeps it paused. */
async function readRing(ring: string): Promise<number[]> {
  const cached = guardCache.get(ring)
  if (cached && Date.now() - cached.at < 5_000) return cached.nets
  const raw = await getRedisClient().lrange(ring, 0, RING_CAP - 1).catch(() => [] as string[])
  const nets = (raw || []).map(Number).filter(Number.isFinite)
  guardCache.set(ring, { at: Date.now(), nets })
  if (guardCache.size > 1024) guardCache.delete(guardCache.keys().next().value as string)
  return nets
}

/** Current decision for a connection. */
export async function getLiveRegimeGuardDecision(connectionId: string, settings: LiveRegimeGuardSettings): Promise<LiveRegimeGuardDecision> {
  if (!settings.enabled) return liveRegimeGuardDecision([], settings)
  return liveRegimeGuardDecision(await readRing(connectionRing(connectionId)), settings)
}

/** Current decision for one TP step and side. An order without a lane cannot be proven and stays on paper. */
export async function getLiveProofGateDecision(
  connectionId: string,
  lane: string | null,
  settings: LiveRegimeGuardSettings,
  enabled: boolean,
): Promise<LiveRegimeGuardDecision> {
  if (!enabled) return { paused: false, profitFactor: null, samples: 0, reason: "proof gate off" }
  if (!lane) return { paused: true, profitFactor: null, samples: 0, reason: "TP step or side unknown" }
  const decision = liveRegimeGuardDecision(await readRing(laneRing(connectionId, lane)), { ...settings, enabled: true })
  return { ...decision, reason: `TP step ${lane.split(":")[1]} ${lane.split(":")[0]}: ${decision.reason}` }
}
