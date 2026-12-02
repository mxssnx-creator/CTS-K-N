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
    stagePf: MAIN_TRADE_STAGE_PF_DEFAULTS,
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

test("a sibling rule does not qualify the set, and a later stage does not drop below the ratio already cleared", () => {
  const positive = policy("positive")
  const row = (rule: string, entry: number, net: number, booked: boolean) => ({
    symbol: "BTC-USDT", type: "direction", direction: "long" as const, rule,
    entryTime: entry, exitTime: entry + 1, netPct: net, booked,
  })
  const result = scoreLastNStageWindow({
    policies: [positive],
    stages: LAST_N_STAGES,
    stagePf: MAIN_TRADE_STAGE_PF_DEFAULTS,
    positionCostPct: 0.1,
    stakeUsd: 10,
    trades: [
      row("good", 0, 2, false),
      row("good", 2, 2, false),
      row("bad", 4, -1, true),
      row("good", 6, 0.15, true),
      row("good", 8, 0.15, true),
    ],
  })
  assert.equal(result.coordinateKey, "symbol|type|direction|rule")
  assert.equal(result.coordinates, 2)
  const base = result.stages[0]
  const main = result.stages[1]
  // The bad rule has no own history. The good rule's first booked trade clears
  // on two +2 closes; the next booked trade still clears base but not the
  // higher ratio main already required.
  assert.equal(base.bookedPassed, 2)
  assert.equal(main.bookedPassed, 1)
  assert.ok((main.bookedProfitFactor.value ?? 0) + 1e-9 >= (base.bookedProfitFactor.value ?? 0)
    || main.bookedProfitFactor.infinite)
})
