import { derivePosWindowStats, strategyOutcomeRecord } from "@/lib/pos-history"
import { blockPrefix, type BlockPolicy } from "@/shared/cts-lastn/blocks"

// Alternating +1.05 % and -1 % closes: every window has gross profit / gross loss = 1.05.
function alternatingRecords(count: number, win = 1.05): string[] {
  const out: string[] = []
  for (let i = 0; i < count; i++) {
    const move = i % 2 === 0 ? win : -1
    const record = strategyOutcomeRecord({ pnl: move, pnlPct: move, positionCostPct: 0.1, drawdownMinutes: 5 })
    if (record) out.push(record)
  }
  return out
}

const LONG_ONLY: BlockPolicy = { long: 10, short: 0, minimal: 0, shortPolarity: "positive", minimalPolarity: "positive" }
const AUTO_LONG_ONLY: BlockPolicy = { ...LONG_ONLY, autoPfRatio: 4 }

describe("block PF floor starts at the stage minimum", () => {
  test("a block with classic PF 1.05 fails under a 1.2 stage minimum", () => {
    const stats = derivePosWindowStats(alternatingRecords(10), 10, LONG_ONLY, 1.2)
    expect(stats.blockDecision?.minPf).toBe(1.2)
    expect(stats.blockDecision?.state).toBe("failed")
    expect(stats.hasSignal).toBe(false)
  })

  test("the same block qualifies when its PF clears the stage minimum", () => {
    const stats = derivePosWindowStats(alternatingRecords(10, 1.4), 10, LONG_ONLY, 1.02)
    expect(stats.blockDecision?.minPf).toBe(1.02)
    expect(stats.blockDecision?.state).toBe("qualified")
    expect(stats.hasSignal).toBe(true)
  })

  test("a Long window is judged on the stage minimum, not a fixed 1.25 floor", () => {
    // PF 1.2 clears a 1.02 stage minimum and fails a 1.25 stage minimum.
    expect(derivePosWindowStats(alternatingRecords(10, 1.2), 10, LONG_ONLY, 1.02).blockDecision?.state).toBe("qualified")
    expect(derivePosWindowStats(alternatingRecords(10, 1.2), 10, LONG_ONLY, 1.25).blockDecision?.state).toBe("failed")
  })

  test("a Short window is judged on the stage minimum and holds its wins", () => {
    const short: BlockPolicy = { long: 0, short: 10, minimal: 0, shortPolarity: "positive", minimalPolarity: "positive" }
    expect(derivePosWindowStats(alternatingRecords(10, 1.2), 10, short, 1.02).blockDecision?.state).toBe("qualified")
    expect(derivePosWindowStats(alternatingRecords(10, 1.1), 10, short, 1.15).blockDecision?.state).toBe("failed")
    // 1 win in 10 is not enough when two are required, even at a high PF.
    const oneWin = ["8", ...Array(9).fill("-0.1")].map(v => strategyOutcomeRecord({ pnl: Number(v), pnlPct: Number(v), positionCostPct: 0.1, drawdownMinutes: 5 })!)
    expect(derivePosWindowStats(oneWin, 10, { ...short, shortMinWins: 2 }, 1.02).blockDecision?.state).toBe("failed")
    expect(derivePosWindowStats(oneWin, 10, short, 1.02).blockDecision?.state).toBe("qualified")
  })

  test("without a stage minimum the floor is the engine's one-epsilon default", () => {
    const stats = derivePosWindowStats(alternatingRecords(10, 1.4), 10, LONG_ONLY)
    expect(stats.blockDecision?.minPf).toBeCloseTo(1.000001, 9)
    expect(stats.blockDecision?.state).toBe("qualified")
  })

  test("auto calibration starts from the stage minimum, never below it", () => {
    // 34 closes = 10 required + 24 calibration. Older closes that held the minimum leave the floor on it.
    const held = derivePosWindowStats(alternatingRecords(34, 1.6), 10, AUTO_LONG_ONLY, 1.2)
    expect(held.blockDecision?.minPf).toBeCloseTo(1.2, 9)
    // Every window has PF 1.05, three quarters of the way from the 1.2 minimum to 1: three quarters of the 0.2 raise.
    const weak = derivePosWindowStats(alternatingRecords(34), 10, AUTO_LONG_ONLY, 1.2)
    expect(weak.blockDecision?.minPf).toBeCloseTo(1.35, 9)
    expect(weak.blockDecision?.state).toBe("failed")
  })
})

describe("blockPrefix keeps every supplied value by default", () => {
  test("values beyond the old 95-close cap stay visible", () => {
    const values = Array.from({ length: 123 }, () => 1)
    expect(blockPrefix(values).n).toBe(123)
  })
})
