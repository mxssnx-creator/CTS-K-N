import assert from "node:assert/strict"
import test from "node:test"
import { DEFAULT_PROTECTION_FLOORS } from "./protection-floors.ts"
import {
  SIGNAL_TAKE_PROFIT_STEP_LANES,
  buildSignalTradeConfigurations,
  normalizeSignalTakeProfitSteps,
  signalStepOfConfig,
  signalStepRange,
  signalStepStrategyRange,
} from "./signal-config-matrix.ts"

const floors = { ...DEFAULT_PROTECTION_FLOORS }
const stepLanes = (steps: readonly number[], extra = {}) =>
  buildSignalTradeConfigurations({ takeProfitSteps: steps, floors, ...extra }).filter((item) => signalStepOfConfig(item.id) !== null)

test("without selected steps the matrix is the previous one", () => {
  assert.equal(buildSignalTradeConfigurations({ floors }).length, 9 * 3 * 3)
  assert.equal(stepLanes([]).length, 0)
})

test("every step 1-18 has lanes with its exact target, a stop inside 1.5 x and at or above its minimum distance", () => {
  const lanes = stepLanes(SIGNAL_TAKE_PROFIT_STEP_LANES)
  assert.equal(new Set(lanes.map((item) => item.id)).size, lanes.length)
  for (const step of SIGNAL_TAKE_PROFIT_STEP_LANES) {
    const own = lanes.filter((item) => signalStepOfConfig(item.id) === step)
    assert.ok(own.some((item) => !item.trailing), `step ${step}`)
    for (const item of own) {
      assert.equal(item.takeProfitPct, step / 10)
      assert.ok(item.stopLossPct <= item.takeProfitPct * 1.5 + 1e-9, item.id)
      assert.ok(item.stopLossPct >= (step <= 3 ? floors.microMinSlDistancePct : floors.minStopLossPct), item.id)
      assert.equal(signalStepStrategyRange(item.id), step <= 3 ? "low-range" : undefined)
      if (item.trailing) assert.ok(Number(item.trailingStopPct) < item.takeProfitPct, item.id)
    }
  }
})

test("a step whose minimum stop would move the target gets no lane", () => {
  assert.equal(stepLanes([4], { floors: { ...floors, minStopLossPct: 0.8 } }).length, 0)
  assert.ok(stepLanes([6], { floors: { ...floors, minStopLossPct: 0.8 } }).length > 0)
})

test("steps are whole numbers 1-18, once each; ids of the matrix are not steps", () => {
  assert.deepEqual(normalizeSignalTakeProfitSteps([3, "1", 3, 0, 19, 2.5, null, "", "x"]), [1, 3])
  assert.deepEqual(normalizeSignalTakeProfitSteps("18, 2"), [2, 18])
  assert.deepEqual(normalizeSignalTakeProfitSteps(undefined), [])
  assert.equal(signalStepOfConfig("tp1_00:slr0_50:standard"), null)
  assert.equal(signalStepOfConfig("step19:sl1_00:standard"), null)
})

test("ranges: Micro 1, Minimal 2, Short 3-5, General 6-12, Long 13-18", () => {
  const by = (range: string) => SIGNAL_TAKE_PROFIT_STEP_LANES.filter((step) => signalStepRange(step) === range)
  assert.deepEqual([by("micro"), by("minimum"), by("short"), by("general").length, by("long").length], [[1], [2], [3, 4, 5], 7, 6])
})
