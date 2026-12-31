import assert from "node:assert/strict"
import test from "node:test"
import {
  SIGNAL_MIN_PER_DAY,
  SIGNAL_MIN_PF,
  dominatedDirection,
  performingSignalConfigs,
  scoreSignalConfigs,
  signalAutoPfReady,
  signalCoordinationRange,
} from "./signal-range-sets.ts"
import { calculateSignalTrailingTick } from "./signal-trailing.ts"

function tape(kind: "drift" | "chop", bars: number, seed: number, drift: number): number[] {
  let state = seed
  const random = () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 4294967296
  }
  const prices = [100]
  for (let index = 1; index < bars; index++) {
    const step = kind === "chop"
      ? (random() - 0.5) * 0.12
      : (index % 48 < 32 ? drift : -drift * 0.65) + (random() - 0.5) * 0.05
    prices.push(prices[index - 1] * (1 + step / 100))
  }
  return prices
}

test("two lookbacks must agree and one lookback is not enough", () => {
  const closes = Array.from({ length: 20 }, (_, index) => 100 + index * 0.2)
  assert.equal(dominatedDirection(closes, 18, 2), "long")
  assert.equal(dominatedDirection(closes, 18, 4), null)
})

test("only frequent profitable signal ranges are kept", () => {
  const tapes = []
  for (let seed = 0; seed < 24; seed++) {
    const kind = seed % 3 === 0 ? "chop" : "drift"
    tapes.push({ closes: tape(kind, 96 * 5, 4000 + seed * 19, 0.045), chop: kind === "chop" })
  }
  const scored = scoreSignalConfigs(tapes, 96)
  const kept = performingSignalConfigs(scored)
  assert.ok(scored.some((row) => Number.isFinite(row.profitFactor) && row.profitFactor > SIGNAL_MIN_PF))
  for (const config of kept) {
    const row = scored.find((item) => item.config.id === config.id)!
    assert.ok(row.profitFactor > SIGNAL_MIN_PF)
    assert.ok(row.signalsPerDay >= SIGNAL_MIN_PER_DAY)
    assert.equal(signalCoordinationRange(config.distance), `signal-${config.distance}`)
  }
  assert.ok(kept.some((config) => config.distance === "short"))
  assert.ok(kept.some((config) => config.distance === "medium"))
  assert.ok(kept.some((config) => config.distance === "long"))
  assert.deepEqual(performingSignalConfigs([{
    config: kept[0],
    trades: 10,
    signalsPerDay: 2,
    profitFactor: 0.4,
    drawdown: 20,
    chopTrades: 8,
  }]), [])
})

test("fixed trailing keeps the entry distance while dynamic uses the peak ratio", () => {
  const profile = {
    startRatio: 0, stopRatio: 0.01, stepRatio: 0.005, minStopRatio: 0.01,
    positiveMoveRatio: 0.2, updateStopRangeRatio: 0.5,
  }
  const fixed = calculateSignalTrailingTick({
    entryPrice: 100, currentPrice: 110, side: "long", profile: { ...profile, mode: "fixed" },
    active: false, anchor: 0, stopPrice: 0,
  })
  const dynamic = calculateSignalTrailingTick({
    entryPrice: 100, currentPrice: 110, side: "long", profile: { ...profile, mode: "signal_dynamic" },
    active: false, anchor: 0, stopPrice: 0,
  })
  assert.equal(fixed.stopRangeRatio, 0.01)
  assert.ok(dynamic.stopRangeRatio > fixed.stopRangeRatio)
  // 0.2 x (110 - 100) behind the peak, on both sides
  assert.equal(dynamic.stopPrice, 108)
  const short = calculateSignalTrailingTick({
    entryPrice: 100, currentPrice: 90, side: "short", profile: { ...profile, mode: "signal_dynamic" },
    active: false, anchor: 0, stopPrice: 0,
  })
  assert.equal(short.stopPrice, 92)
  // the next ratchet waits until the peak moved half the gap further (1.0 at this gap of 2)
  const early = calculateSignalTrailingTick({
    entryPrice: 100, currentPrice: 110.9, side: "long", profile: { ...profile, mode: "signal_dynamic" },
    active: true, anchor: 110, stopPrice: 108, stopRangeRatio: dynamic.stopRangeRatio,
  })
  assert.equal(early.changed, false)
  const later = calculateSignalTrailingTick({
    entryPrice: 100, currentPrice: 111, side: "long", profile: { ...profile, mode: "signal_dynamic" },
    active: true, anchor: 110, stopPrice: 108, stopRangeRatio: dynamic.stopRangeRatio,
  })
  assert.equal(Math.round(later.stopPrice * 100) / 100, 108.8)
})

test("auto PF waits for a full sample and then pauses", () => {
  assert.equal(signalAutoPfReady(23, 0, false), false)
  assert.equal(signalAutoPfReady(24, 0, false), true)
  assert.equal(signalAutoPfReady(30, 11, true), false)
  assert.equal(signalAutoPfReady(36, 12, true), true)
})
