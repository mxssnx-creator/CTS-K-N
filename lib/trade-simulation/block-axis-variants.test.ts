import assert from "node:assert/strict"
import test from "node:test"
import { axisLaneTrades, blockLaneTrades } from "./block-axis-variants"

const seq = (pnls: number[]) => pnls.map((netPct, i) => ({ rule: "15m|rsi|normal", coordinate: "BTC|rsi|15m|long", entryTime: i * 10, exitTime: i * 10 + 5, netPct }))

test("Block Count 1 trades 1 + ratio x step and pauses one entry after a win", () => {
  const lane = blockLaneTrades(seq([-1, -1, 2, 1, -1]), { counts: [1], ratio: 0.5, steps: 3 })
  // Entry 0 step 1 (x1.5); loss -> step 2. Entry 1 x2; loss -> step 3. Entry 2 x2.5; win -> pause 1.
  // Entry 3 paused. Entry 4 step 1 again (x1.5).
  assert.deepEqual(lane.map(t => t.entryTime), [0, 10, 20, 40])
  assert.deepEqual(lane.map(t => t.volumeMultiplier), [1.5, 2, 2.5, 1.5])
  assert.deepEqual(lane.map(t => t.netPct), [-1.5, -2, 5, -1.5])
  assert.ok(lane.every(t => t.rule === "15m|rsi|normal#block:1" && t.coordinate === "BTC|rsi|15m|long#block:1"))
})

test("Block Count 2 needs two losses to raise its step and pauses two entries", () => {
  const lane = blockLaneTrades(seq([-1, -1, -1, 1, 1, 1, -1]), { counts: [2], ratio: 0.5, steps: 3 })
  // x2, x2 (two losses -> step 2), x3, win at entry 3 (x3), pause entries 4 and 5, entry 6 x2.
  assert.deepEqual(lane.map(t => [t.entryTime, t.volumeMultiplier]), [[0, 2], [10, 2], [20, 3], [30, 3], [60, 2]])
})

test("Block decides only on closes known at the entry", () => {
  // Overlapping trades: the win of entry 0 closes after entry 1 opens, so entry 1 is not paused.
  const trades = [
    { rule: "r", entryTime: 0, exitTime: 25, netPct: 2 },
    { rule: "r", entryTime: 10, exitTime: 15, netPct: -1 },
    { rule: "r", entryTime: 30, exitTime: 35, netPct: 1 },
  ]
  const lane = blockLaneTrades(trades, { counts: [1], ratio: 0.5 })
  // Entry 1: no close known yet, step 1. Its loss closes at 15 -> step 2; the win at 25 -> step 1, pause 1.
  assert.deepEqual(lane.map(t => t.entryTime), [0, 10])
})

test("Axis lanes filter on the parent's earlier closes and split by the last outcome", () => {
  const lanes = axisLaneTrades(seq([1, 1, 1, 1, -1, 1]), { prev: [0, 4], last: [0, 1], minPf: 1.1, positionCostPct: 0.1 })
  const keys = (entry: number) => lanes.filter(t => t.entryTime === entry).map(t => t.lane).sort()
  // Entry 0: nothing known, so only p0 with l1 would need a close: none.
  assert.deepEqual(keys(0), [])
  assert.deepEqual(keys(10), ["axis:p0_l1_opos"])
  // Entry 40: four winning closes known, p4 qualifies.
  assert.deepEqual(keys(40), ["axis:p0_l1_opos", "axis:p4_l0_opos", "axis:p4_l1_opos"])
  // Entry 50: last close lost; p4 mean ratio still clears 1.1 (three +1% and one -1% at 0.1 cost).
  assert.deepEqual(keys(50), ["axis:p0_l1_oneg", "axis:p4_l0_opos", "axis:p4_l1_oneg"])
  assert.ok(lanes.every(t => t.netPct === seq([1, 1, 1, 1, -1, 1])[t.entryTime / 10].netPct))
})

test("Axis drops the prev window once its PF is below the minimum", () => {
  const lanes = axisLaneTrades(seq([-1, -1, -1, -1, 1]), { prev: [4], last: [0], minPf: 1.1, positionCostPct: 0.1 })
  assert.equal(lanes.length, 0)
})

test("momentum Block mirrors the lifecycle: a loss pauses, wins raise the step", () => {
  const lane = blockLaneTrades(seq([1, 1, -1, 1, 1]), { counts: [1], ratio: 0.5, steps: 3, mode: "momentum" })
  // x1.5 win -> step 2; x2 win -> step 3; x2.5 loss -> pause 1 (entry 3 skipped); entry 4 x1.5.
  assert.deepEqual(lane.map(t => [t.entryTime, t.volumeMultiplier]), [[0, 1.5], [10, 2], [20, 2.5], [40, 1.5]])
})
