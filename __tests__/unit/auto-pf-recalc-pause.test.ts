import {
  AUTO_PF_RECALC_SAMPLES_MAX,
  DEFAULT_AUTO_PF_RECALC_SAMPLES,
  autoPfFloorFor,
  clearAutoPfCalibrations,
  normalizeAutoPfRecalcSamples,
  setAutoPfRecalcSamples,
} from "@/lib/auto-pf-cache"
import { derivePosWindowStats, measuredLastNNetPercent, strategyOutcomeRecord } from "@/lib/pos-history"
import { blockPrefix, settledBlockProfitFactorFloor, type BlockPolicy } from "@/shared/cts-lastn/blocks"

// Newest-first closes: wins and losses alternate, so the window PF is win / loss.
function closes(count: number, win: number, loss: number): string[] {
  const out: string[] = []
  for (let i = 0; i < count; i++) {
    const move = i % 2 === 0 ? win : -loss
    const record = strategyOutcomeRecord({ pnl: move, pnlPct: move, positionCostPct: 0.1, drawdownMinutes: 5 })
    if (record) out.push(record)
  }
  return out
}

// Long 10 with auto calibration: the ring must hold 10 + 24 closes before a floor exists.
const AUTO: BlockPolicy = { long: 10, short: 0, minimal: 0, shortPolarity: "positive", minimalPolarity: "positive", autoPfRatio: 4 }
const STAGE_MINIMUM = 1.2

// The floor a fresh, uncached calibration gives for the same ring.
function uncachedFloor(records: string[]): number {
  const retention = 10 + 24
  const prefix = blockPrefix(records.slice(0, retention).map(measuredLastNNetPercent), retention)
  return settledBlockProfitFactorFloor(prefix, AUTO, STAGE_MINIMUM)
}

beforeEach(() => {
  clearAutoPfCalibrations()
  setAutoPfRecalcSamples(DEFAULT_AUTO_PF_RECALC_SAMPLES)
})

describe("auto PF recalculation setting", () => {
  test("defaults to half the calibration span and clamps to the allowed range", () => {
    expect(DEFAULT_AUTO_PF_RECALC_SAMPLES).toBe(12)
    expect(normalizeAutoPfRecalcSamples(undefined)).toBe(12)
    expect(normalizeAutoPfRecalcSamples("nope")).toBe(12)
    expect(normalizeAutoPfRecalcSamples(0)).toBe(1)
    expect(normalizeAutoPfRecalcSamples(7.9)).toBe(7)
    expect(normalizeAutoPfRecalcSamples(10_000)).toBe(AUTO_PF_RECALC_SAMPLES_MAX)
  })
})

describe("autoPfFloorFor pauses each Set's calibration by closes", () => {
  test("nothing is held before the minimal samples exist", () => {
    let calls = 0
    const compute = () => (calls++, 1.5)
    autoPfFloorFor("set-a", 20, 34, compute)
    autoPfFloorFor("set-a", 21, 34, compute)
    expect(calls).toBe(2)
  })

  test("calibrates once at the minimum, holds for the recalc span, then recalculates", () => {
    let calls = 0
    const compute = () => (calls++, 1.2 + calls / 100)
    const first = autoPfFloorFor("set-a", 34, 34, compute)
    expect(autoPfFloorFor("set-a", 45, 34, compute)).toBe(first)
    expect(calls).toBe(1)
    const second = autoPfFloorFor("set-a", 46, 34, compute)
    expect(second).not.toBe(first)
    expect(calls).toBe(2)
  })

  test("each Set calibrates independently", () => {
    let calls = 0
    const compute = () => (calls++, 1.2)
    autoPfFloorFor("set-a", 34, 34, compute)
    autoPfFloorFor("set-b", 34, 34, compute)
    expect(calls).toBe(2)
  })

  test("a ring that shrank recalculates at once", () => {
    let calls = 0
    const compute = () => (calls++, 1.2)
    autoPfFloorFor("set-a", 60, 34, compute)
    autoPfFloorFor("set-a", 40, 34, compute)
    expect(calls).toBe(2)
  })
})

describe("derivePosWindowStats uses the held floor between recalculations", () => {
  test("the first calibration equals an uncached one", () => {
    const high = closes(34, 3, 1)
    const stats = derivePosWindowStats(high, 10, AUTO, STAGE_MINIMUM, "set-a")
    expect(stats.blockDecision?.minPf).toBeCloseTo(uncachedFloor(high), 9)
  })

  // A weak regime (PF 0.8) gives a floor of exactly the stage minimum, while the strong regime (PF 3)
  // gives the capped 1.4; the two differ, so each assertion below can tell held from recalculated.
  test("closes below the recalc span keep the held floor", () => {
    const strong = closes(34, 3, 1)
    const first = derivePosWindowStats(strong, 10, AUTO, STAGE_MINIMUM, "set-a")
    const weak = closes(40, 0.8, 1)
    expect(uncachedFloor(weak)).toBeCloseTo(STAGE_MINIMUM, 9)
    expect(uncachedFloor(strong)).toBeGreaterThan(STAGE_MINIMUM)
    const held = derivePosWindowStats(weak, 10, AUTO, STAGE_MINIMUM, "set-a")
    expect(held.blockDecision?.minPf).toBeCloseTo(first.blockDecision?.minPf ?? NaN, 9)
    expect(held.blockDecision?.minPf).toBeGreaterThan(STAGE_MINIMUM)
  })

  test("after the recalc span the floor matches a fresh calibration of the new ring", () => {
    const strong = closes(34, 3, 1)
    derivePosWindowStats(strong, 10, AUTO, STAGE_MINIMUM, "set-a")
    const weak = closes(46, 0.8, 1)
    const recalculated = derivePosWindowStats(weak, 10, AUTO, STAGE_MINIMUM, "set-a")
    expect(recalculated.blockDecision?.minPf).toBeCloseTo(uncachedFloor(weak), 9)
    expect(recalculated.blockDecision?.minPf).toBeCloseTo(STAGE_MINIMUM, 9)
  })

  test("without a calibration key every call recalculates", () => {
    const strong = closes(34, 3, 1)
    const weak = closes(40, 0.8, 1)
    expect(derivePosWindowStats(strong, 10, AUTO, STAGE_MINIMUM).blockDecision?.minPf)
      .toBeCloseTo(uncachedFloor(strong), 9)
    expect(derivePosWindowStats(weak, 10, AUTO, STAGE_MINIMUM).blockDecision?.minPf)
      .toBeCloseTo(uncachedFloor(weak), 9)
  })
})
