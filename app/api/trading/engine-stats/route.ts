import { type NextRequest, NextResponse } from "next/server"
import { getRedisClient, getConnection, initRedis } from "@/lib/redis-db"
import { resolveCanonicalSymbols } from "@/lib/connection-symbols"
import { scanRedisKeys, scanRedisSetMembers } from "@/lib/redis-scan"
import { ProgressionStateManager } from "@/lib/progression-state-manager"
import { readCreatedIndicationCounts } from "@/lib/created-indication-counts"
import { createTtlSingleFlight } from "@/lib/ttl-single-flight"

export const dynamic = "force-dynamic"

const READ_BATCH_SIZE = 250

// Fallback only: the strategy Set counts of a connection whose progression hash has none yet (engine just
// started). It finds the per-symbol `settings:strategies:{id}:{symbol}:{stage}:sets` hashes with a SCAN over the
// whole keyspace, which at hundreds of thousands of keys is thousands of round trips. Polls share one scan and
// reuse its result for a few seconds instead of repeating the walk on every request; after that the previous counts
// are served at once while one background walk refreshes them, so a poll never waits for the walk once it has run.
const STRATEGY_SET_FALLBACK_TTL_MS = 10_000
const STRATEGY_SET_FALLBACK_STALE_MS = 60_000
const strategySetCountFallback = createTtlSingleFlight<{ base: number; main: number; real: number; live: number }>(
  STRATEGY_SET_FALLBACK_TTL_MS,
  32,
  STRATEGY_SET_FALLBACK_STALE_MS,
)

async function readStrategySetCountFallback(redis: any, connectionId: string) {
  return strategySetCountFallback.get(connectionId, async () => {
    const counts = { base: 0, main: 0, real: 0, live: 0 }
    const keys = await scanRedisKeys(redis, `settings:strategies:${connectionId}:*:sets`, { count: 1000 })
    for (let offset = 0; offset < keys.length; offset += READ_BATCH_SIZE) {
      const batch = keys.slice(offset, offset + READ_BATCH_SIZE)
      const hashes = await Promise.all(batch.map((key) => redis.hgetall(key).catch(() => null)))
      batch.forEach((key, index) => {
        const count = parseInt(String((hashes[index] as Record<string, any> | null)?.count || "0"), 10) || 0
        if (key.includes(":base:")) counts.base = Math.max(counts.base, count)
        else if (key.includes(":main:")) counts.main = Math.max(counts.main, count)
        else if (key.includes(":real:")) counts.real = Math.max(counts.real, count)
        else if (key.includes(":live:")) counts.live = Math.max(counts.live, count)
      })
    }
    return counts
  })
}

// Count the open rows of a pseudo-position index. One awaited HGETALL per
// position serialized every poll behind the engine; read in parallel batches.
async function countOpenRows(
  redis: any,
  indexKey: string,
  rowKey: (id: string) => string,
): Promise<number> {
  const ids = await scanRedisSetMembers(redis, indexKey, { count: 250 }).catch(() => [] as string[])
  let open = 0
  for (let offset = 0; offset < ids.length; offset += READ_BATCH_SIZE) {
    const rows = await Promise.all(ids.slice(offset, offset + READ_BATCH_SIZE).map((id) =>
      redis.hgetall(rowKey(id)).catch(() => null),
    ))
    open += rows.filter((row) => (row as Record<string, any> | null)?.status === "open").length
  }
  return open
}

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url)
    const connectionId = searchParams.get("connection_id")

    if (!connectionId) {
      return NextResponse.json({ error: "connection_id required" }, { status: 400 })
    }

    await initRedis()
    const redis = getRedisClient()

    // ── 1. Read live cycle counts from the progression hashes ─────────────────
    // Updated EVERY cycle. The long-lived engine writes the engine-scoped hash,
    // other writers the legacy progression:{connId}; reading only the legacy
    // one missed the engine's counters. Same merge as getProgressionState.
    const [progHashRaw, baseDetailRaw, realDetailRaw] = await Promise.all([
      ProgressionStateManager.getMergedProgressionHash(connectionId).catch(() => null),
      redis.hgetall(`strategy_detail:${connectionId}:base`).catch(() => null),
      redis.hgetall(`strategy_detail:${connectionId}:real`).catch(() => null),
    ])
    const progHash = progHashRaw || {}
    const baseDetail = baseDetailRaw || {}
    const realDetail = realDetailRaw || {}

    const indicationCycleCount = parseInt(progHash.indication_cycle_count || "0", 10)
    const indicationsCount     = parseInt(progHash.indications_count     || "0", 10)

    // Per-type indication counts, one unit (created indications) and the same
    // source order as /api/connections/progression/{id}/stats: the standalone
    // `indications:{id}:{type}:count` counter, else the progression hash
    // field `indications_{type}_count`, so both routes show the same number.
    const indicationsByType = await readCreatedIndicationCounts(redis, connectionId, progHash)

    // ── 2. Read strategy counts ──────────────────────────────────────────────────
    // PRIMARY: progression hash. Live total is cumulative selected/created Live
    // sets after active dispatch-model selection; candidate totals are tracked
    // separately as strategies_live_candidates_total.
    let baseSetCount = parseInt(progHash.strategies_base_total || "0", 10)
    let mainSetCount = parseInt(progHash.strategies_main_total || "0", 10)
    let realSetCount = parseInt(progHash.strategies_real_total || "0", 10)
    let liveSetCount = parseInt(progHash.strategies_live_total || "0", 10)
    const liveCandidateCount = parseInt(progHash.strategies_live_candidates_total || "0", 10)

    // FALLBACK: settings:strategies:{connId}:*:sets hash keys (written by setSettings).
    // Only use if progression hash has no data yet (engine just started).
    if (baseSetCount === 0 && mainSetCount === 0) {
      try {
        const fallback = await readStrategySetCountFallback(redis, connectionId)
        baseSetCount = Math.max(baseSetCount, fallback.base)
        mainSetCount = Math.max(mainSetCount, fallback.main)
        realSetCount = Math.max(realSetCount, fallback.real)
        liveSetCount = Math.max(liveSetCount, fallback.live)
      } catch (e) {
        console.warn("[v0] [EngineStats] Error reading strategy set keys:", e)
      }
    }

    // ── 3. Read strategy cycle count from progression hash (written every cycle) ─
    // The engine-manager writes strategy_cycle_count to progression:{connId}
    // every single cycle. settings:trade_engine_state is only persisted every 100 cycles.
    let strategyCycleCount = parseInt(progHash.strategy_cycle_count || "0", 10)
    // realtime_cycle_count is written to the progression hash every cycle by the
    // live driver (cron/generate-indications). Read it here directly — the old
    // code only read it from the settings:trade_engine_state fallback, which
    // never runs once strategyCycleCount > 0, so the realtime tiles stayed 0.
    let realtimeCycleCount = parseInt(progHash.realtime_cycle_count || "0", 10)
    let cycleSuccessRate = parseFloat(progHash.cycle_success_rate || "100")

    // Fallback: read from settings:trade_engine_state if progression hash is empty
    if (strategyCycleCount === 0) {
      try {
        const stateHash = await redis.hgetall(`settings:trade_engine_state:${connectionId}`) || {}
        strategyCycleCount = parseInt(stateHash.strategy_cycle_count || "0", 10)
        if (realtimeCycleCount === 0) {
          realtimeCycleCount = parseInt(stateHash.realtime_cycle_count || "0", 10)
        }
        if (!cycleSuccessRate) {
          cycleSuccessRate = parseFloat(stateHash.cycle_success_rate || "100")
        }
      } catch (e) {
        console.warn("[v0] [EngineStats] Error reading engine state fallback:", e)
      }
    }

    // Also read cycles_completed from ProgressionStateManager field for the overall count
    const cyclesCompleted = parseInt(progHash.cycles_completed || "0", 10)

    const n = (value: unknown): number => {
      const parsed = Number(value || 0)
      return Number.isFinite(parsed) ? parsed : 0
    }

    const stageDetail = (detail: Record<string, any>) => {
      const avgProfitFactorCount = Math.max(0, Math.floor(n(detail.avg_profit_factor_count)))
      return {
        avgProfitFactor: n(detail.avg_profit_factor),
        avgProfitFactorCount,
        avgProfitFactorAvailable: avgProfitFactorCount > 0,
        avgProfitFactorSource: String(detail.avg_profit_factor_source || "unavailable"),
        avgPosPerSet: n(detail.avg_pos_per_set),
      }
    }

    // ── 4. Read active pseudo positions count ────────────────────────────────────
    // PseudoPositionManager stores positions at:
    //   pseudo_positions:{connectionId}  → Redis set of IDs
    //   pseudo_position:{connectionId}:{id}  → Redis hash per position
    let positionsCount = 0
    try {
      positionsCount = await countOpenRows(
        redis,
        `pseudo_positions:${connectionId}`,
        (posId) => `pseudo_position:${connectionId}:${posId}`,
      )
      // Also check stage-specific position sets
      if (positionsCount === 0) {
        for (const stage of ["base", "main", "real", "live"]) {
          positionsCount += await countOpenRows(
            redis,
            `${stage}_pseudo_positions:${connectionId}`,
            (posId) => `${stage}_pseudo_position:${connectionId}:${posId}`,
          )
        }
      }
    } catch (e) {
      // non-critical
    }

    // ── 4b. Resolve the real configured symbol count ─────────────────────────────
    // A generic connection.symbols field can be the complete exchange catalog
    // (for example 536 markets) while the active worker owns a much smaller
    // basket. Keep this route on the same semantic-field precedence as the
    // status route so all dashboard tiles report the actual scope.
    let symbolCount = 0
    let symbolCountSource = "none"
    try {
      const conn = (await getConnection(connectionId).catch(() => null)) as Record<string, any> | null
      const resolved = resolveCanonicalSymbols(
        progHash,
        conn,
        baseDetail,
        realDetail,
      )
      symbolCount = resolved.count
      symbolCountSource = resolved.source
      // Fallback: progression hash may track the processed-symbol count.
      if (symbolCount === 0) {
        const ps = parseInt(progHash.symbols_total || progHash.symbol_count || "0", 10)
        if (Number.isFinite(ps) && ps > 0) {
          symbolCount = ps
          symbolCountSource = "progression_scalar"
        }
      }
    } catch {
      // non-critical — leave at 0 if unavailable
    }

    // ── 5. Build response ────────────────────────────────────────────────────────
    // Canonical "total strategies" = REAL-stage count (the final filtered output).
    // Main derives related axis/variant Sets from Base; Real is the final
    // evaluated output. Summing stages mixes parent and derived populations.
    // Live is a runtime subset of Real, also not part of the canonical total.
    const totalStrategySets = realSetCount

    return NextResponse.json({
      success: true,
      connectionId,
      // Flat fields (consumed by quickstart-section and dashboard)
      indicationCycleCount,
      strategyCycleCount,
      realtimeCycleCount,
      cyclesCompleted,
      cycleSuccessRate,
      totalIndicationsCount: indicationsCount,
      indicationsByType,
      baseStrategyCount:  baseSetCount,
      mainStrategyCount:  mainSetCount,
      realStrategyCount:  realSetCount,
      liveStrategyCount:  liveSetCount,
      liveStrategyCandidateCount: liveCandidateCount,
      totalStrategyCount: totalStrategySets,
      positionsCount,
      strategyDetail: {
        base: stageDetail(baseDetail),
        real: stageDetail(realDetail),
      },
      stageBase: stageDetail(baseDetail),
      stageReal: stageDetail(realDetail),
      baseAvgProfitFactor: n(baseDetail.avg_profit_factor),
      baseAvgProfitFactorCount: Math.max(0, Math.floor(n(baseDetail.avg_profit_factor_count))),
      baseAvgProfitFactorAvailable: n(baseDetail.avg_profit_factor_count) > 0,
      realActivePosAvg: n(progHash.real_active_pos_avg),
      openPositions: {
        real: {
          activeAvg: n(progHash.real_active_pos_avg),
          activeSamples: parseInt(progHash.real_active_pos_samples || "0", 10) || 0,
        },
      },
      progression: {
        // The detail hash is the current coordination snapshot. The
        // progression field can retain a prehistoric compatibility mirror and
        // is used only when the current writer has not produced a field yet.
        strategy_base_avg_profit_factor:
          Object.prototype.hasOwnProperty.call(baseDetail, "avg_profit_factor")
            ? baseDetail.avg_profit_factor
            : progHash.strategy_base_avg_profit_factor || "0",
      },
      totalProfit: 0, // calculated from closed positions if needed
      // Legacy nested shapes for backward compat
      indications: {
        cycleCount: indicationCycleCount,
        totalRecords: indicationsCount,
        byType: indicationsByType,
      },
      strategies: {
        cycleCount: strategyCycleCount,
        base: baseSetCount,
        main: mainSetCount,
        real: realSetCount,
        live: liveSetCount,
        liveCandidates: liveCandidateCount,
        total: totalStrategySets,
        totalRecords: totalStrategySets,
      },
      realtime: {
        cycleCount: realtimeCycleCount,
      },
      metadata: {
        symbolCount,
        symbolCountSource,
      },
    })
  } catch (error) {
    console.error("[v0] Engine stats error:", error)
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Unknown error" },
      { status: 500 }
    )
  }
}
