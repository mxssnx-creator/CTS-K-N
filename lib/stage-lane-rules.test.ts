import assert from "node:assert/strict"
import test from "node:test"
import { blockPrefix, evaluateBlocks, type BlockPolicy } from "../shared/cts-lastn/blocks.ts"
import { stageBlockPolicies, stageLastNChoices, DEFAULT_STAGE_SHORT } from "./disjoint-last-n.ts"

const policy = (p: Partial<BlockPolicy>): BlockPolicy => ({ long: 0, short: 4, minimal: 2, shortPolarity: "positive", minimalPolarity: "positive", ...p })

test("a negative range validates when its positions are negative on average", () => {
  // Newest first: Last 2 slightly negative on average, then Short 4 strongly positive.
  const pre = blockPrefix([-0.1, 0.05, 1, 1, 1, 1])
  assert.equal(evaluateBlocks(pre, policy({ minimalPolarity: "negative" }), 1.2).state, "qualified")
  // Positive on average is not a negative range.
  assert.equal(evaluateBlocks(blockPrefix([0.2, -0.1, 1, 1, 1, 1]), policy({ minimalPolarity: "negative" }), 1.2).state, "failed")
})

test("ranges are decided sequentially: Last, then Short, then Long", () => {
  const decision = evaluateBlocks(blockPrefix([-1, -1, 1, 1, 1, 1]), policy({}), 1.2)
  assert.equal(decision.state, "failed")
  assert.equal(decision.minimal.state, "failed")
  assert.equal(decision.short.state, "qualified")
  // A qualified Last and Short still fail on a losing Long.
  assert.equal(evaluateBlocks(blockPrefix([1, 1, 1, 1, 1, 1, -1, -1]), policy({ long: 2 }), 1.2).state, "failed")
})

test("too few closes for the whole policy is insufficient, not failed", () => {
  assert.equal(evaluateBlocks(blockPrefix([-1, -1, 1]), policy({}), 1.2).state, "insufficient")
})

test("an empty Short is Short 10, positive", () => {
  const policies = stageBlockPolicies({ base: { long: 0, minimal: 0, short: null } })
  assert.equal(DEFAULT_STAGE_SHORT, 10)
  assert.equal(policies.base?.short, 10)
  assert.equal(policies.base?.shortPolarity, "positive")
  const grid = stageBlockPolicies({ base: { long: 0, short: 12, minimal: 0, shortPolarity: "positive", minimalPolarity: "positive", grid: { long: [0], short: [], minimal: [0], shortPolarity: [], minimalPolarity: ["positive"] } } })
  assert.deepEqual(grid.base?.grid?.short, [10])
  assert.deepEqual(grid.base?.grid?.shortPolarity, ["positive"])
})

test("overall PF of 1 pools the positive ranges, and needs Long or Short and the minimal samples", async () => {
  const { overallPositivePf, blockWindow } = await import("../shared/cts-lastn/blocks.ts")
  const pre = blockPrefix([0.6, -0.5, 0.4, -0.6, 0.3, -0.5])
  const p = policy({})
  const w = (offset: number, n: number) => blockWindow(pre, offset, n, 1.2)
  // Last 2 + Short 4 positive, pooled: gains 1.3, losses 1.6, PF < 1.
  assert.deepEqual(overallPositivePf(w(6, 0), w(2, 4), w(0, 2), p).passed, false)
  // Fewer than the minimal samples: the check does not apply.
  assert.equal(overallPositivePf(w(6, 0), w(2, 4), w(0, 2), p, 7).applies, false)
  // Only Last set: no PF check.
  assert.equal(overallPositivePf(w(2, 0), w(2, 0), w(0, 2), policy({ short: 0 })).applies, false)
  // Short negative: only the positive Last counts, 2 samples under 4, so it does not apply.
  assert.equal(overallPositivePf(w(6, 0), w(2, 4), w(0, 2), policy({ shortPolarity: "negative" })).applies, false)
})

test("a lane without a Long or Short range gets Short 10, so a Last alone never validates it", () => {
  const policies = stageBlockPolicies({ main: { long: 0, short: 0, minimal: 3, shortPolarity: "positive", minimalPolarity: "negative" } })
  const choices = stageLastNChoices(policies, "main")
  assert.ok(choices.length > 0)
  for (const choice of choices) {
    assert.ok(choice.long + choice.short > 0)
    if (choice.long === 0) { assert.equal(choice.short, 10); assert.equal(choice.shortPolarity, "positive") }
  }
  // A negative Last 3 with 10 positive Short closes behind it: Last negative on average, Short PF clears the floor.
  const values = [-0.2, 0.1, -0.1, ...Array.from({ length: 10 }, (_, i) => (i % 3 === 2 ? -0.1 : 0.3))]
  assert.equal(evaluateBlocks(blockPrefix(values), choices[0], 1.2).state, "qualified")
  // The same Last with a losing Short is not validated.
  const losing = [-0.2, 0.1, -0.1, ...Array.from({ length: 10 }, (_, i) => (i % 2 ? -0.3 : 0.1))]
  assert.equal(evaluateBlocks(blockPrefix(losing), choices[0], 1.2).state, "failed")
})

test("closed outcomes only: an unknown (open or incomplete) close makes the window unknown, never a pass", () => {
  const values = [null, 0.3, 0.3, 0.3, 0.3, 0.3]
  assert.equal(evaluateBlocks(blockPrefix(values), policy({}), 1.2).state, "unknown")
})

test("a negative Short is sign-only; the positive Long still needs the floor and the overall PF of 1", () => {
  const p = policy({ long: 4, short: 4, minimal: 0, shortPolarity: "negative" })
  // Short (newest 4) negative on average, Long 4 positive with PF >= 1.2.
  assert.equal(evaluateBlocks(blockPrefix([-0.1, -0.1, 0.05, -0.1, 0.4, 0.4, -0.1, 0.4]), p, 1.2).state, "qualified")
  // Long PF under the floor fails even though the Short is negative.
  assert.equal(evaluateBlocks(blockPrefix([-0.1, -0.1, 0.05, -0.1, 0.2, -0.2, 0.1, -0.1]), p, 1.2).state, "failed")
})
