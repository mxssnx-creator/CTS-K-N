import assert from "node:assert/strict"
import test from "node:test"
import {
  equalizingVolumeRatio,
  evaluateIndicationFamilies,
  familyOrderScale,
  holdReturnPct,
  normalizeFamilySettings,
  type FamilySignal,
  type IndicationFamily,
} from "./indication-families.ts"

function series(kind: "drift" | "reversal", bars: number, seed: number): number[] {
  let state = seed
  const random = () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 4294967296
  }
  const prices = [100]
  for (let index = 1; index < bars; index++) {
    const noise = (random() - 0.5) * 0.06
    const last = (prices[index - 1] - prices[Math.max(0, index - 2)]) / prices[Math.max(0, index - 2)] * 100
    const step = kind === "drift" ? 0.05 + noise : -0.35 * last + noise
    prices.push(prices[index - 1] * (1 + step / 100))
  }
  return prices
}

test("volume equalizes a hot tape and does not increase size on a spike", () => {
  assert.equal(equalizingVolumeRatio(400, 100), 0.25)
  assert.equal(equalizingVolumeRatio(50, 100), 1)
  assert.ok(familyOrderScale("forecast", 400, 100) < familyOrderScale("trend_combo", 100, 100))
  assert.ok(familyOrderScale("trend_combo", 400, 100) <= 1)
})

test("families stay independent and the longer trend hold beats cost", () => {
  const settings = normalizeFamilySettings({})
  const totals = new Map<IndicationFamily, { pnl: number; n: number }>()
  for (const family of ["pattern", "fibonacci", "forecast", "geometric", "trend_combo"] as const) {
    totals.set(family, { pnl: 0, n: 0 })
  }
  for (let symbol = 0; symbol < 24; symbol++) {
    const kind = symbol < 16 ? "drift" : "reversal"
    const prices = series(kind, 420, 1000 + symbol * 17)
    for (let index = 40; index < prices.length - 35; index += 5) {
      const signals = evaluateIndicationFamilies(prices.slice(0, index + 1), settings)
      const seen = new Set<string>()
      for (const signal of signals) {
        const key = `${signal.family}:${signal.name}:${signal.range}:${signal.direction}`
        assert.equal(seen.has(key), false)
        seen.add(key)
        const hold = signal.range <= 8 ? 1 : Math.min(signal.range, 30)
        const pnl = holdReturnPct(prices, index, signal.direction, hold, settings.costPct)
        if (pnl === null) continue
        const bucket = totals.get(signal.family)!
        bucket.pnl += pnl
        bucket.n += 1
      }
    }
  }
  const trend = totals.get("trend_combo")!
  const micro = totals.get("forecast")!
  assert.ok(trend.n > 50, `trend samples ${trend.n}`)
  assert.ok(trend.pnl / trend.n > 0, `trend mean ${trend.pnl / trend.n}`)
  assert.ok(micro.n > 20)
  const one = evaluateIndicationFamilies(series("drift", 80, 3), settings)
  const copy: FamilySignal = { ...one[0], config: { ...one[0].config } }
  copy.config.lookback = 1
  assert.notEqual(one[0].config.lookback, 1)
})
