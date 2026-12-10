import { LAST_N_STAGES, ensureProcessingStageLastN, stageLastNChoices } from "@/lib/disjoint-last-n"
import { prepareStageLastNTape, selectStageLastNWindow } from "@/lib/stage-last-n-lineage"
import { derivePosWindowStats, strategyOutcomeRecord } from "@/lib/pos-history"
import { MAIN_TRADE_STAGE_PF_DEFAULTS } from "@/lib/main-trade-profit-factor"

// Deterministic pseudo-random outcomes (mulberry32) so the invariant is reproducible.
function rng(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function records(seed: number, count: number): string[] {
  const next = rng(seed)
  const out: string[] = []
  for (let i = 0; i < count; i++) {
    const move = 1.2 + next() * 1.6
    const cost = 0.05 + next() * 0.2
    const record = strategyOutcomeRecord({ pnl: move, pnlPct: move, positionCostPct: cost, drawdownMinutes: Math.floor(next() * 60) })
    if (record) out.push(record)
  }
  return out
}

// The shipped stage minimums come from the take-profit market distance (5 steps × 0.1% = 0.5%, base 1.10, then higher).
const MIN = MAIN_TRADE_STAGE_PF_DEFAULTS

describe("post-Base admission respects the stage PF floor", () => {
  test("every admitted row has positionCostRatio at or above its stage minimum", () => {
    const policies = ensureProcessingStageLastN({}, 4, "full")
    let admitted = 0
    let netBelowStageMin = 0
    for (let seed = 1; seed <= 40; seed++) {
      const tape = prepareStageLastNTape(records(seed, 120))
      for (const stage of LAST_N_STAGES) {
        if (stage === "base") continue
        const minProfitFactor = MIN[stage]
        for (const policy of stageLastNChoices(policies, stage)) {
          const selection = selectStageLastNWindow(["parent"], new Map([["parent", tape]]), policy, {
            minProfitFactor, maxDrawdownTime: 1e9, maxDrawdownRatio: 0,
          })
          if (!selection) continue
          admitted++
          expect(selection.stats.positionCostRatio).toBeGreaterThanOrEqual(minProfitFactor)
          if (selection.stats.profitFactor < minProfitFactor) netBelowStageMin++
        }
      }
    }
    // Diagnostic: how often the net-percent PF of an admitted row sits below the stage floor.
    process.stdout.write(`[pf-floor] admitted=${admitted} netBelowStageMin=${netBelowStageMin}\n`)
    expect(admitted).toBeGreaterThan(0)
  })

  test("derivePosWindowStats exposes both PF measures for the same sample", () => {
    const stats = derivePosWindowStats(records(7, 30), 30)
    expect(Number.isFinite(stats.profitFactor)).toBe(true)
    expect(Number.isFinite(stats.positionCostRatio)).toBe(true)
  })
})
