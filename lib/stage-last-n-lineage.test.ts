import assert from "node:assert/strict"
import test from "node:test"
import { prepareStageLastNTape } from "./stage-last-n-lineage.ts"
import type { BlockPolicy } from "../shared/cts-lastn/blocks.ts"

const row = (pct: number) => `${pct}|0|0|${pct}|0.1`
const policy: BlockPolicy = { long: 0, short: 4, minimal: 0, shortPolarity: "positive", minimalPolarity: "positive", autoPfRatio: 1 }
// Newest first: the evaluated Short 4, then the 24 older closes the auto PF calibrates on.
const tapeWith = (older: number[]) => [0.5, 0.5, 0.5, 0.5, ...older].map(row)
const weak = Array.from({ length: 24 }, (_, i) => (i % 2 ? -0.3 : 0.3)) // PF 1: the full raise of 0.05 at ratio 1
const clean = Array.from({ length: 24 }, () => 0.3) // no losses
const floorOf = (records: string[], total: number) => {
  const decision = prepareStageLastNTape(records, 1.1, "test:held-floor", total)(policy)
  assert.equal(decision.state, "qualified")
  return Number(decision.stats?.blockDecision?.minPf)
}

test("the held auto-PF floor recalculates by the Set's lifetime closes, not the fixed tape length", () => {
  const first = floorOf(tapeWith(weak), 100)
  assert.ok(Math.abs(first - (1.1 + 0.05)) < 1e-9)
  // Same lifetime count: the floor is held even though the tape changed.
  assert.equal(floorOf(tapeWith(clean), 100), first)
  // Fewer new closes than the recalculation interval: still held.
  assert.equal(floorOf(tapeWith(clean), 111), first)
  // Enough new closes: recalculated on the current tape (no losses, so no raise).
  assert.ok(Math.abs(floorOf(tapeWith(clean), 112) - 1.1) < 1e-9)
})

test("a lane window whose ratio clears the floor but whose classic PF does not is failed (#617 on the lane path)", async () => {
  const { derivePosWindowStats } = await import("./pos-history.ts")
  const fixed: BlockPolicy = { long: 0, short: 6, minimal: 0, shortPolarity: "positive", minimalPolarity: "positive" }
  // Newest first: five winners and one large loss. The mean PositionCost ratio stays high; the classic PF does not.
  const records = [2, 2, 2, 2, 2, -9].map(row)
  const stats = derivePosWindowStats(records, 6)
  // Ratio ~1.167, classic PF ~1.111: a 1.15 floor is cleared by the ratio only.
  assert.ok(stats.positionCostRatio >= 1.15 && stats.profitFactor < 1.15, `ratio ${stats.positionCostRatio} PF ${stats.profitFactor}`)
  assert.equal(prepareStageLastNTape(records, 1.15)(fixed).state, "failed")
  // A floor under both still qualifies.
  assert.equal(prepareStageLastNTape(records, 1.1)(fixed).state, "qualified")
})
