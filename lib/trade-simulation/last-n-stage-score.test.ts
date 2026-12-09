import assert from "node:assert/strict"
import test from "node:test"
import { LAST_N_STAGES } from "@/lib/disjoint-last-n"
import { MAIN_TRADE_STAGE_PF_DEFAULTS } from "@/lib/main-trade-profit-factor"
import { scoreLastNStageWindow } from "./last-n-stage-score.ts"
import type { BlockPolicy } from "@/shared/cts-lastn/blocks"

const policy = (minimalPolarity: "positive" | "negative"): BlockPolicy => ({
  long: 1, short: 0, minimal: 1, shortPolarity: "positive", minimalPolarity, autoPfRatio: 4,
})

test("last signs are independent and a failed stage is not entered downstream", () => {
  const result = scoreLastNStageWindow({
    policies: [policy("positive"), policy("negative")],
    stages: LAST_N_STAGES,
    stagePf: { base: 1.2, main: 1.22, real: 1.242, live: 1.2662 },
    positionCostPct: 0.1,
    stakeUsd: 10,
    trades: [
      { symbol: "BTC-USDT", type: "trend", direction: "long", rule: "a", entryTime: 0, exitTime: 10, netPct: 2, booked: false },
      { symbol: "BTC-USDT", type: "trend", direction: "long", rule: "a", entryTime: 11, exitTime: 20, netPct: -0.5, booked: false },
      { symbol: "BTC-USDT", type: "trend", direction: "long", rule: "a", entryTime: 21, exitTime: 30, netPct: 2, booked: true },
      { symbol: "BTC-USDT", type: "trend", direction: "long", rule: "a", entryTime: 31, exitTime: 40, netPct: 2, booked: true },
    ],
  })
  const base = result.stages[0]
  const main = result.stages[1]
  assert.equal(base.bookedPassed, 1)
  assert.equal(base.last.find(cell => cell.count === 1 && cell.polarity === "negative")?.bookedPassed, 1)
  assert.equal(base.last.find(cell => cell.count === 1 && cell.polarity === "positive")?.bookedPassed, 0)
  // Own downstream windows are empty, so they bootstrap from the ancestor and pass the same trade.
  assert.equal(main.bookedEntered, 1)
  assert.equal(main.bookedPassed, 1)
  assert.equal(result.stages[2].bookedPassed, 1)
  assert.equal(result.stages[3].bookedPassed, 1)
  assert.equal(main.last.find(cell => cell.polarity === "positive")?.bookedPassed, 0)
})

test("a full window that fails the Last sign is not admitted and does not open the next stage", () => {
  const failing = policy("positive")
  const result = scoreLastNStageWindow({
    policies: [failing],
    stages: LAST_N_STAGES,
    stagePf: MAIN_TRADE_STAGE_PF_DEFAULTS,
    positionCostPct: 0.1,
    stakeUsd: 10,
    trades: [
      { symbol: "BTC-USDT", type: "trend", direction: "long", rule: "a", entryTime: 0, exitTime: 10, netPct: 2, booked: false },
      { symbol: "BTC-USDT", type: "trend", direction: "long", rule: "a", entryTime: 11, exitTime: 20, netPct: 2, booked: false },
      { symbol: "BTC-USDT", type: "trend", direction: "long", rule: "a", entryTime: 21, exitTime: 30, netPct: -1, booked: true },
      { symbol: "BTC-USDT", type: "trend", direction: "long", rule: "a", entryTime: 31, exitTime: 40, netPct: -1, booked: true },
    ],
  })
  // The third trade still has a positive Last. The fourth sees that loss as its Last and fails a full window.
  assert.equal(result.stages[0].bookedEntered, 2)
  assert.equal(result.stages[0].bookedPassed, 1)
  assert.equal(result.stages[1].bookedEntered, 1)
  assert.equal(result.stages[1].bookedPassed, 1)
})
