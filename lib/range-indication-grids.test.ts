import assert from "node:assert/strict"
import test from "node:test"
import {
  RANGE_BAND_BAR_MINUTES,
  bandForLookback,
  closedBarCloses,
  closedBars,
  effectiveRangeProfiles,
  rangeHoldLimitMs,
  rangeContinuationSignal,
  rangeProfiles,
  rangeTradePnl,
} from "./range-indication-grids.ts"
import { evaluateIndicationFamilies, normalizeFamilySettings } from "./indication-families.ts"
import { PERFORMING_PROJECT_INDICATIONS } from "./performing-project-indications.ts"
import { strategySetRangeSuffix } from "./strategy-execution-policy.ts"

function series(kind: "drift" | "chop", bars: number, seed: number, drift: number): number[] {
  let state = seed
  const random = () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 4294967296
  }
  const prices = [100]
  for (let index = 1; index < bars; index++) {
    const phase = index < 30 ? "chop" : kind
    const step = phase === "drift" ? drift + (random() - 0.5) * 0.03 : (random() - 0.5) * 0.1
    prices.push(prices[index - 1] * (1 + step / 100))
  }
  return prices
}

function book(band: "micro" | "short", kind: "drift" | "chop", drift: number) {
  const profile = rangeProfiles(band, "thin")[0]
  let win = 0
  let loss = 0
  let count = 0
  let equity = 0
  let peak = 0
  let drawdown = 0
  for (let seed = 0; seed < 30; seed++) {
    const prices = series(kind, 900, 9000 + seed * 41, drift)
    let busy = 0
    for (let index = profile.span + 3; index < prices.length - profile.holdBars - 1; index++) {
      if (index < busy) continue
      const signal = rangeContinuationSignal(prices.slice(0, index + 1), profile)
      if (!signal) continue
      const pnl = rangeTradePnl(prices, index, signal.direction, profile, signal.size)
      if (pnl === null) continue
      count += 1
      if (pnl > 0) win += pnl
      else loss += -pnl
      equity += pnl
      peak = Math.max(peak, equity)
      drawdown = Math.max(drawdown, peak - equity)
      busy = index + profile.holdBars
    }
  }
  return { count, profitFactor: loss > 0 ? win / loss : win > 0 ? Number.POSITIVE_INFINITY : 0, drawdown }
}

test("thin micro and short continuations clear their drift and stay quiet in chop", () => {
  const microDrift = book("micro", "drift", 0.05)
  const microChop = book("micro", "chop", 0)
  const shortDrift = book("short", "drift", 0.035)
  const shortChop = book("short", "chop", 0)
  assert.ok(microDrift.count > 20, `micro drift trades ${microDrift.count}`)
  assert.ok(microDrift.profitFactor > 2, `micro drift pf ${microDrift.profitFactor}`)
  assert.ok(microDrift.drawdown < 2, `micro drift dd ${microDrift.drawdown}`)
  assert.ok(microChop.count < microDrift.count / 5, `micro chop ${microChop.count}`)
  assert.ok(shortDrift.count > 10, `short drift trades ${shortDrift.count}`)
  assert.ok(shortDrift.profitFactor > 1.5, `short drift pf ${shortDrift.profitFactor}`)
  assert.ok(shortDrift.drawdown < 3, `short drift dd ${shortDrift.drawdown}`)
  assert.ok(shortChop.count < shortDrift.count / 5, `short chop ${shortChop.count}`)
})

test("every range config is processed and a range does not collapse into main", () => {
  assert.equal(effectiveRangeProfiles().length, 6)
  assert.deepEqual(effectiveRangeProfiles().map((profile) => `${profile.band}:${profile.density}`), [
    "micro:thin", "micro:intense", "minimum:thin", "minimum:intense", "short:thin", "short:intense",
  ])
  assert.equal(bandForLookback(4), "micro")
  assert.equal(bandForLookback(10), "minimum")
  assert.equal(bandForLookback(16), "short")
  assert.equal(bandForLookback(30), "main")
  assert.equal(strategySetRangeSuffix("micro"), ":range:micro")
  assert.equal(strategySetRangeSuffix("low-range"), ":range:low-range")
  assert.equal(strategySetRangeSuffix("main"), "")
  const prices = series("drift", 120, 4, 0.08)
  const settings = normalizeFamilySettings({
    familyPatternEnabled: false,
    familyFibonacciEnabled: false,
    familyForecastEnabled: false,
    familyGeometricEnabled: false,
    familyTrendComboEnabled: false,
    familyTrendBreakEnabled: false,
  })
  const names = new Set<string>()
  for (let index = 20; index < prices.length; index++) {
    for (const signal of evaluateIndicationFamilies(prices.slice(0, index + 1), settings)) names.add(signal.name)
  }
  assert.ok([...names].some((name) => name.startsWith("micro_") || name.startsWith("minimum_") || name.startsWith("short_")))
  assert.ok(PERFORMING_PROJECT_INDICATIONS.every((item) => item.pf > 1 && item.closes >= 8 && item.range === "short"))
  for (const band of ["micro", "minimum", "short"] as const) {
    const [thin, intense] = rangeProfiles(band)
    assert.equal(intense.impulseMultiple, thin.impulseMultiple)
    assert.equal(thin.blockVolumeRatio, 0.2)
  }
})

test("intense density fires no more often than thin: it also needs RSI past the band level", () => {
  for (const band of ["micro", "minimum", "short"] as const) {
    const thin = rangeProfiles(band, "thin")[0]
    const intense = rangeProfiles(band, "intense")[0]
    let thinCount = 0
    let intenseCount = 0
    for (let seed = 0; seed < 20; seed++) {
      const prices = series("drift", 600, 500 + seed * 17, seed % 2 ? 0.05 : -0.05)
      for (let index = Math.max(thin.span, intense.span) + 6; index < prices.length; index++) {
        const window = prices.slice(0, index + 1)
        const a = rangeContinuationSignal(window, thin)
        const b = rangeContinuationSignal(window, intense)
        if (a) thinCount += 1
        if (b) intenseCount += 1
      }
    }
    assert.ok(thinCount > 0, `${band} thin fires`)
    assert.ok(intenseCount <= thinCount, `${band} intense fires no more than thin`)
  }
})

test("range trade pnl pays the position cost once", () => {
  const profile = rangeProfiles("micro", "thin")[0]
  const flat = Array.from({ length: profile.holdBars + 5 }, () => 100)
  assert.equal(rangeTradePnl(flat, 0, "long", profile, 1, 0.08), -0.08)
  assert.equal(rangeTradePnl(flat, 0, "long", profile, 1, 0), 0)
})

test("band bars are completed bars resampled from a finer tape; the forming bar is left out", () => {
  assert.equal(RANGE_BAND_BAR_MINUTES, 15)
  const t0 = Date.UTC(2026, 11, 1)
  // 1m candles over 12 minutes: bars [0,5), [5,10) complete; [10,12) is still forming.
  const candles = Array.from({ length: 12 }, (_, i) => ({ timestamp: t0 + i * 60_000, close: 100 + i }))
  assert.deepEqual(closedBarCloses(candles, 5), [104, 109])
  assert.equal(closedBars(candles, 5).barStartMs, t0 + 5 * 60_000)
  // Seconds timestamps, duplicates and broken rows are handled.
  const seconds = [...candles.map((c) => ({ time: c.timestamp / 1000, close: c.close })), { time: (t0 + 11 * 60_000) / 1000, close: 1 }, { close: 5 }]
  assert.deepEqual(closedBarCloses(seconds, 5), [104, 109])
  // The default band bar is 15m: none of these 12 minutes has completed one.
  assert.deepEqual(closedBarCloses(candles), [])
  // A 5m tape resamples to itself (minus the forming bar).
  const fiveMinute = Array.from({ length: 4 }, (_, i) => ({ t: t0 + i * 300_000, c: 10 + i }))
  assert.deepEqual(closedBarCloses(fiveMinute, 5), [10, 11, 12])
  assert.ok(Number.isNaN(closedBars([]).barStartMs))
})

test("a band's hold limit is holdBars of the band bar interval", () => {
  for (const profile of effectiveRangeProfiles()) {
    assert.equal(rangeHoldLimitMs(profile.holdBars), profile.holdBars * RANGE_BAND_BAR_MINUTES * 60_000)
  }
  assert.equal(rangeHoldLimitMs(18), 270 * 60_000)
  assert.equal(rangeHoldLimitMs(0), undefined)
  assert.equal(rangeHoldLimitMs("x"), undefined)
})

test("micro and minimum bands fire on band bars resampled from a 1m drift tape", () => {
  const t0 = Date.UTC(2026, 11, 1)
  const fiveMinute: number[] = []
  let price = 100
  for (let i = 0; i < 400; i++) {
    // A rising staircase with sharp pullbacks: continuation entries for the long bands.
    price *= i % 9 === 8 ? 0.992 : 1.0025
    fiveMinute.push(price)
  }
  const oneMinute = fiveMinute.flatMap((close, i) =>
    Array.from({ length: RANGE_BAND_BAR_MINUTES }, (_, k) => ({ timestamp: t0 + (i * RANGE_BAND_BAR_MINUTES + k) * 60_000, close: k === RANGE_BAND_BAR_MINUTES - 1 ? close : close * (1 - 0.0001 * (RANGE_BAND_BAR_MINUTES - 1 - k)) })))
  const bars = closedBarCloses(oneMinute)
  assert.equal(bars.length, fiveMinute.length - 1)
  assert.deepEqual(bars, fiveMinute.slice(0, -1))
  const settings = { ...normalizeFamilySettings(null), pattern: false, fibonacci: false, forecast: false, geometric: false, trendCombo: false, trendBreak: false, range: true }
  const fired = new Set<string>()
  for (let end = 40; end <= bars.length; end++) {
    for (const signal of evaluateIndicationFamilies(bars.slice(0, end), settings)) fired.add(signal.name.split("_")[0])
  }
  assert.ok(fired.has("micro"), `bands fired: ${[...fired].join(",")}`)
  assert.ok(fired.has("minimum"), `bands fired: ${[...fired].join(",")}`)
})
