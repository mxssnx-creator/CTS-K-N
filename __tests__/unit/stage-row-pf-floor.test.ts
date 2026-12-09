import { derivePosWindowStats, measuredLastNNetPercent, type PosWindowStats } from "@/lib/pos-history"
import { MAIN_TRADE_STAGE_PF_DEFAULTS } from "@/lib/main-trade-profit-factor"
import { materializeContinuousStageRows, type StrategySet } from "@/lib/strategy-coordinator"
import { blockPrefix, blockRequired, evaluateBlocks, type BlockPolicy } from "@/shared/cts-lastn/blocks"

// Deterministic generator so the invariant is reproducible.
function rng(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function sourceSet(key: string): StrategySet {
  return {
    setKey: key, indicationType: "direction", direction: "long",
    avgProfitFactor: 1.5, avgConfidence: 0.9, avgDrawdownTime: 10, entryCount: 3,
    entries: [{ id: "e", sizeMultiplier: 1, leverage: 1, positionState: "new", profitFactor: 1.5, drawdownTime: 10, confidence: 0.9 }],
    createdAt: new Date(0).toISOString(),
  } as StrategySet
}

// Newest-first closes in percent. A close's ratio is 1 + pnl, so a mean pnl of 0.3 gives a ratio of about 1.3.
function closes(next: () => number, count: number, drift: number): number[] {
  return Array.from({ length: count }, () => Number(((next() - 0.5 + drift) * 1.0).toFixed(4)))
}
const record = (pnl: number) => `${pnl}|0|5|${pnl}|0.1`

describe("a Real or Live row that may open entries is never below its stage minimum", () => {
  test.each(["real", "live"] as const)("%s rows over random windows", (stage) => {
    const min = MAIN_TRADE_STAGE_PF_DEFAULTS[stage]
    let admitted = 0
    let heldBelow = 0
    for (let seed = 1; seed <= 200; seed++) {
      const next = rng(seed)
      // Mean ratio runs from about 1.0 to about 2.8, so both sides of the 2.21 / 2.331 floors are exercised.
      const pnls = closes(next, 25, (seed % 7) * 0.3)
      const key = `S${seed}:direction:long`
      const window: PosWindowStats = derivePosWindowStats(pnls.map(record), 25)
      // Real reads the exact Real-to-Live ledger key and Live reads its own; both carry the same window.
      const windows = new Map([[`${key}#row_real#row_live`, window], [`${key}#row_live`, window]])
      const active = seed % 4 === 0
      const out = materializeContinuousStageRows([sourceSet(key)], {
        stage, lookback: 25,
        metrics: { minProfitFactor: min, maxDrawdownTime: 240 },
        activeSetKeys: active ? new Set([key]) : undefined,
        windowBySetKey: windows,
      })
      for (const row of out.rows) {
        // The row was judged on the supplied window, not on the source Set's own PF of 1.5.
        expect(row.entryCount).toBe(25)
        expect(row.avgProfitFactor).toBeCloseTo(window.positionCostRatio, 12)
        if (row.rowEntryQualified !== false) {
          admitted++
          expect(row.avgProfitFactor).toBeGreaterThanOrEqual(min)
        } else {
          // A below-minimum row is only kept to manage a live position, never to open entries.
          expect(active).toBe(true)
          expect(row.avgProfitFactor).toBeLessThan(min)
          heldBelow++
        }
      }
      // Without a live position a row below the minimum does not exist at all.
      if (!active) for (const row of out.rows) expect(row.avgProfitFactor).toBeGreaterThanOrEqual(min)
    }
    expect(admitted).toBeGreaterThan(0)
    expect(heldBelow).toBeGreaterThan(0)
  })
})

describe("a block window that qualifies under a stage minimum is at least that minimum", () => {
  const policies: BlockPolicy[] = [
    { long: 20, short: 12, minimal: 0, shortPolarity: "positive", minimalPolarity: "positive", autoPfRatio: 4 },
    { long: 30, short: 0, minimal: 0, shortPolarity: "positive", minimalPolarity: "positive", autoPfRatio: 4 },
    { long: 10, short: 12, minimal: 0, shortPolarity: "positive", minimalPolarity: "positive" },
  ]
  const STAGE_MIN = MAIN_TRADE_STAGE_PF_DEFAULTS.live

  test.each(policies.map((p) => [JSON.stringify(p), p] as const))("%s", (_name, policy) => {
    let qualified = 0
    for (let seed = 1; seed <= 300; seed++) {
      const next = rng(seed + 1000)
      const records = closes(next, 80, (seed % 6) * 0.45).map(record)
      const stats = derivePosWindowStats(records, blockRequired(policy), policy, STAGE_MIN, `inv:${seed}`)
      const decision = stats.blockDecision
      if (!decision || decision.state !== "qualified") continue
      qualified++
      // The floor starts at the stage minimum and calibration only adds to it.
      expect(decision.minPf).toBeGreaterThanOrEqual(STAGE_MIN)
      // Re-evaluate the same ring at the reported floor and read each window's classic PF.
      const detail = evaluateBlocks(blockPrefix(records.map(measuredLastNNetPercent), blockRequired(policy)), policy, decision.minPf)
      expect(detail.state).toBe("qualified")
      expect(detail.long.pf ?? 0).toBeGreaterThanOrEqual(decision.minPf)
      if (policy.short > 0) expect(detail.short.pf ?? 0).toBeGreaterThanOrEqual(decision.minPf)
    }
    expect(qualified).toBeGreaterThan(0)
  })
})
