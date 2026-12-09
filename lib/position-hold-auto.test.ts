import assert from "node:assert/strict"
import test from "node:test"
import {
  AUTO_HOLD_RECALC_PAUSE,
  HOLD_MINUTE_MS,
  chooseAutomaticHoldMs,
  selectOptimalHoldMs,
  shouldRecalculateHold,
  type HoldTimeTrial,
} from "./position-hold-time.ts"
import { chooseHeldMs } from "./auto-hold-time.ts"

const start = Date.UTC(2026, 10, 27, 9)
const minutes = (value: number) => value * HOLD_MINUTE_MS

function trials(count: number, timed: number, uncapped?: number): HoldTimeTrial[] {
  return Array.from({ length: count }, (_, index) => ({
    closedAt: start - minutes(count - index),
    baselineNetPct: index % 2 === 0 ? 0.14 : -0.65,
    timedNetPct: { 5: 0.07, 15: index % 2 === 0 ? timed : -0.12, 30: index % 2 === 0 ? 0.2 : -0.4 },
    ...(uncapped === undefined ? {} : { uncappedNetPct: index % 2 === 0 ? uncapped : -0.2 }),
  }))
}

test("12 closes can choose, and 24 closes stay on the same answer", () => {
  assert.equal(chooseAutomaticHoldMs(trials(11, 0.55), minutes(120), start, 12), undefined)
  assert.equal(selectOptimalHoldMs(trials(12, 0.55), minutes(120), start), minutes(15))
  assert.equal(selectOptimalHoldMs(trials(24, 0.55), minutes(120), start), minutes(15))
})

test("no time stop wins when holding longer beats the default cap", () => {
  const open = trials(24, 0.2, 1.2)
  assert.equal(selectOptimalHoldMs(open, minutes(120), start), 0)
})

test("a decision waits for a block of new closes before it is recalculated", () => {
  const key = `hold-pause-${start}`
  const first = trials(24, 0.55)
  assert.equal(chooseHeldMs(key, first, minutes(120), start), minutes(15))
  const newer = first.concat(trials(AUTO_HOLD_RECALC_PAUSE - 1, 0.01))
  assert.equal(shouldRecalculateHold(AUTO_HOLD_RECALC_PAUSE - 1), false)
  assert.equal(chooseHeldMs(key, newer, minutes(120), start), minutes(15))
  assert.equal(shouldRecalculateHold(AUTO_HOLD_RECALC_PAUSE), true)
})

test("on a giveback tape the shorter hold beats both no stop and the default stop", () => {
  const prices = [100]
  for (let index = 1; index <= 40; index++) {
    const move = index <= 8 ? index * 0.03 : 0.24 - (index - 8) * 0.02
    prices.push(100 * (1 + move / 100))
  }
  const trade = (hold: number) => (prices[Math.min(hold, prices.length - 1)] - prices[0]) / prices[0] * 100 - 0.05
  const noStop = trade(40)
  const defaultStop = trade(30)
  const shorter = trade(8)
  assert.ok(shorter > noStop)
  assert.ok(shorter > defaultStop)
})
