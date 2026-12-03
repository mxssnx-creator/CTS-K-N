/**
 * Post-Base / post-stage PF invariants of the lane gate.
 *
 * Only a lane that is validated at its stage counts and is processed: every lane `selectStageLastNWindow` returns
 * carries a window whose PositionCost ratio is at or above that stage's floor, whose realised PF is above one, that is
 * complete (the exact number of measured closes the policy needs) and within the drawdown-time limit. A higher floor
 * only ever removes lanes (never adds one), so a rising stage ramp (Base <= Main <= Real <= Live) hands each stage a
 * subset of the previous stage's lanes, each with a ratio at least the floor of the stage it passed.
 */
import { stageLastNChoices } from "@/lib/disjoint-last-n"
import { laneConfigPolicies } from "@/lib/last-n-lane-configs"
import { strategyOutcomeRecord } from "@/lib/pos-history"
import { prepareStageLastNTape, selectStageLastNWindow, type StageLastNTape } from "@/lib/stage-last-n-lineage"
import { blockRequired, type BlockPolicy } from "@/shared/cts-lastn/blocks"

function mulberry32(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** A tape of `n` closes, newest first, with a seed-dependent edge so some tapes are good and some are not. */
function tape(seed: number, n: number): string[] {
  const random = mulberry32(seed)
  const edge = (random() - 0.35) * 0.2
  return Array.from({ length: n }, () => {
    const pct = (random() < 0.5 ? 1 : -1) * (0.05 + random() * 0.4) + edge
    return strategyOutcomeRecord({ pnl: pct, pnlPct: pct, positionCostPct: 0.1, drawdownMinutes: 6 })!
  })
}

const policies: BlockPolicy[] = stageLastNChoices(laneConfigPolicies("ongoing", 4), "main")
const floors = [1.1, 1.2, 1.3, 1.4]
const metrics = (minProfitFactor: number) => ({ minProfitFactor, maxDrawdownTime: 240, maxDrawdownRatio: 0 })

describe("stage PF floor invariants of the lane gate", () => {
  it("returns only complete windows at or above the stage floor with a realised PF above one", () => {
    let selected = 0
    for (let seed = 1; seed <= 60; seed++) {
      const key = `tape-${seed}`
      const tapes = new Map<string, StageLastNTape>([[key, prepareStageLastNTape(tape(seed, 80))]])
      for (const floor of floors) {
        for (const policy of policies) {
          const result = selectStageLastNWindow([key], tapes, policy, metrics(floor))
          if (!result) continue
          selected++
          const { stats } = result
          expect(stats.positionCostRatio).toBeGreaterThanOrEqual(floor)
          expect(stats.profitFactor).toBeGreaterThan(1)
          expect(stats.positionCostRatioCount).toBe(blockRequired(policy))
          expect(stats.avgDDT).toBeLessThanOrEqual(240)
        }
      }
    }
    expect(selected).toBeGreaterThan(0)
  })

  it("a higher floor only removes lanes, so a rising ramp passes subsets stage after stage", () => {
    let narrowed = 0
    for (let seed = 1; seed <= 60; seed++) {
      const key = `tape-${seed}`
      const tapes = new Map<string, StageLastNTape>([[key, prepareStageLastNTape(tape(seed, 80))]])
      let previous: Set<number> | undefined
      for (const floor of floors) {
        const passed = new Set<number>()
        policies.forEach((policy, index) => {
          if (selectStageLastNWindow([key], tapes, policy, metrics(floor))) passed.add(index)
        })
        if (previous) {
          for (const index of passed) expect(previous.has(index)).toBe(true)
          if (passed.size < previous.size) narrowed++
        }
        previous = passed
      }
    }
    expect(narrowed).toBeGreaterThan(0)
  })
})
