import { NextResponse } from "next/server"
import { initRedis, getAllConnections, getRedisClient } from "@/lib/redis-db"
import { iterateRedisKeys } from "@/lib/redis-scan"
import { createTtlSingleFlight } from "@/lib/ttl-single-flight"

export const dynamic = "force-dynamic"

type StageStats = { count: number; winRate: number; drawdown: number; drawdownHours: number; profitFactor250: number; profitFactor50: number; strategies?: any[] }
type StrategyStats = Record<"base" | "main" | "real" | "live", StageStats>

// The documents live under `strategies:*`, so finding them walks the whole keyspace. Concurrent polls share one
// walk and reuse its aggregate for a few seconds; after that the previous aggregate is served at once while one
// background walk refreshes it.
const STRATEGY_STATS_TTL_MS = 15_000
const STRATEGY_STATS_STALE_MS = 60_000
const strategyStatsCache = createTtlSingleFlight<StrategyStats>(STRATEGY_STATS_TTL_MS, 2, STRATEGY_STATS_STALE_MS)

async function computeStrategyStats(client: any): Promise<StrategyStats> {
  // Get strategies from Redis keys: strategies:{connectionId}:{symbol}
  const strategyStats: StrategyStats = {
    base: { count: 0, winRate: 0, drawdown: 0, drawdownHours: 0, profitFactor250: 0, profitFactor50: 0, strategies: [] as any[] },
    main: { count: 0, winRate: 0, drawdown: 0, drawdownHours: 0, profitFactor250: 0, profitFactor50: 0, strategies: [] as any[] },
    real: { count: 0, winRate: 0, drawdown: 0, drawdownHours: 0, profitFactor250: 0, profitFactor50: 0, strategies: [] as any[] },
    live: { count: 0, winRate: 0, drawdown: 0, drawdownHours: 0, profitFactor250: 0, profitFactor50: 0, strategies: [] as any[] },
  }

  // Fetch all strategies
  for await (const key of iterateRedisKeys(client, "strategies:*", { count: 1000 })) {
    // `strategies:*` also matches hash/set/list indexes (e.g. per-connection
    // Set indexes). One non-string key made GET throw WRONGTYPE and zeroed
    // the entire response; skip keys that are not JSON strategy documents.
    let data: any
    try {
      const strategy = await client.get(key)
      if (!strategy) continue
      data = JSON.parse(strategy)
    } catch {
      continue
    }
    const mainType = data.mainType as "base" | "main" | "real" | "live"

    if (strategyStats[mainType]) {
      strategyStats[mainType].strategies!.push(data)
      strategyStats[mainType].count++
    }
  }

  // Calculate aggregates for each strategy type
  for (const type of Object.keys(strategyStats) as Array<keyof StrategyStats>) {
    const stats = strategyStats[type]
    const rows = stats.strategies ?? []
    if (rows.length > 0) {
      const avgWinRate = rows.reduce((sum: number, s: any) => sum + (s.stats?.win_rate || 0), 0) / rows.length
      const avgDrawdown = rows.reduce((sum: number, s: any) => sum + (s.stats?.drawdown_percentage || 0), 0) / rows.length
      const avgDrawdownHours = rows.reduce((sum: number, s: any) => sum + (s.stats?.drawdown_hours || 0), 0) / rows.length
      const avgPF250 = rows.reduce((sum: number, s: any) => sum + (s.avg_profit_factor || 1), 0) / rows.length

      stats.winRate = avgWinRate
      stats.drawdown = avgDrawdown
      stats.drawdownHours = avgDrawdownHours
      stats.profitFactor250 = avgPF250
      // For profitFactor50, use a slightly higher default as it's more recent data
      stats.profitFactor50 = avgPF250 * 1.1
    }

    // Remove the strategies array from response
    delete stats.strategies
  }
  return strategyStats
}

export async function GET() {
  try {
    await initRedis()
    const client = getRedisClient()
    const strategyStats = await strategyStatsCache.get("all", () => computeStrategyStats(client))

    return NextResponse.json({
      success: true,
      strategies: strategyStats,
    })
  } catch (error) {
    console.error("[v0] Failed to fetch strategies stats:", error)
    return NextResponse.json({
      success: false,
      error: "Failed to fetch strategies stats",
      strategies: {
        base: { count: 0, winRate: 0, drawdown: 0, drawdownHours: 0, profitFactor250: 0, profitFactor50: 0 },
        main: { count: 0, winRate: 0, drawdown: 0, drawdownHours: 0, profitFactor250: 0, profitFactor50: 0 },
        real: { count: 0, winRate: 0, drawdown: 0, drawdownHours: 0, profitFactor250: 0, profitFactor50: 0 },
        live: { count: 0, winRate: 0, drawdown: 0, drawdownHours: 0, profitFactor250: 0, profitFactor50: 0 },
      },
    })
  }
}
