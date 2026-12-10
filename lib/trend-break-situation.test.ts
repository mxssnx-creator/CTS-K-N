import assert from "node:assert/strict"
import test from "node:test"
import { evaluateIndicationFamilies, holdReturnPct, normalizeFamilySettings, signalHoldBars } from "./indication-families.ts"
import { trendBreakReading } from "./trend-break-situation.ts"

function series(kind: "drift" | "chop", bars: number, seed: number): number[] {
  let state = seed
  const random = () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 4294967296
  }
  const prices = [100]
  for (let index = 1; index < bars; index++) {
    const noise = (random() - 0.5) * (kind === "chop" ? 0.1 : 0.04)
    const step = kind === "drift" ? 0.05 + noise : noise
    prices.push(prices[index - 1] * (1 + step / 100))
  }
  return prices
}

test("a clean drift is a break with a stronger last part than its prehistoric window", () => {
  const closes = Array.from({ length: 40 }, (_, index) => 100 * (1.002 ** index))
  const reading = trendBreakReading(closes, 24)
  assert.ok(reading)
  assert.equal(reading.direction, "long")
  assert.ok(reading.prehistoricRatio >= 0.8)
  assert.ok(reading.activityRatio >= 0.8)
  assert.ok(reading.priceDrawdownPct < reading.lookback)
})

test("the situation beats an unfiltered break on mixed tapes", () => {
  const settings = normalizeFamilySettings({ familyPatternEnabled: false, familyFibonacciEnabled: false, familyForecastEnabled: false, familyGeometricEnabled: false, familyTrendComboEnabled: false })
  let win = 0
  let loss = 0
  let trades = 0
  let chop = 0
  for (let symbol = 0; symbol < 24; symbol++) {
    const kind = symbol % 3 === 0 ? "chop" : "drift"
    const prices = series(kind, 360, 900 + symbol * 13)
    const busy = new Map<string, number>()
    for (let index = 40; index < prices.length - 40; index++) {
      for (const [key, until] of busy) if (until <= index) busy.delete(key)
      for (const signal of evaluateIndicationFamilies(prices.slice(0, index + 1), settings)) {
        const key = `${signal.name}:${signal.range}`
        if (busy.has(key)) continue
        const pnl = holdReturnPct(prices, index, signal.direction, signalHoldBars(signal), 0.05)
        if (pnl === null) continue
        busy.set(key, index + signalHoldBars(signal))
        trades += 1
        if (kind === "chop") chop += 1
        if (pnl > 0) win += pnl
        else loss += -pnl
      }
    }
  }
  const profitFactor = loss > 0 ? win / loss : 0
  assert.ok(trades > 20, `trades ${trades}`)
  assert.ok(profitFactor > 1.25, `pf ${profitFactor}`)
  assert.ok(chop * 3 < trades, `chop ${chop}/${trades}`)
})
