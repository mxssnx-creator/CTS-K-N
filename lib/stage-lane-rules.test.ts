import assert from "node:assert/strict"
import test from "node:test"
import { blockPrefix, evaluateBlocks, type BlockPolicy } from "../shared/cts-lastn/blocks.ts"
import { stageBlockPolicies, DEFAULT_STAGE_SHORT } from "./disjoint-last-n.ts"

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

test("an empty Short is Short 12, positive", () => {
  const policies = stageBlockPolicies({ base: { long: 0, minimal: 0, short: null } })
  assert.equal(DEFAULT_STAGE_SHORT, 12)
  assert.equal(policies.base?.short, 12)
  assert.equal(policies.base?.shortPolarity, "positive")
  const grid = stageBlockPolicies({ base: { long: 0, short: 12, minimal: 0, shortPolarity: "positive", minimalPolarity: "positive", grid: { long: [0], short: [], minimal: [0], shortPolarity: [], minimalPolarity: ["positive"] } } })
  assert.deepEqual(grid.base?.grid?.short, [12])
  assert.deepEqual(grid.base?.grid?.shortPolarity, ["positive"])
})
