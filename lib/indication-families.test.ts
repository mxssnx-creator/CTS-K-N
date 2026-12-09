import assert from "node:assert/strict"
import test from "node:test"
import {
  equalizingVolumeRatio,
  evaluateIndicationFamilies,
  familyOrderScale,
  holdReturnPct,
  normalizeFamilySettings,
  signalHoldBars,
} from "./indication-families.ts"

function series(kind: "drift" | "reversal" | "chop", bars: number, seed: number): number[] {
  let state = seed
  const random = () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 4294967296
  }
  const prices = [100]
  for (let index = 1; index < bars; index++) {
    const noise = (random() - 0.5) * 0.08
    const previous = prices[Math.max(0, index - 2)]
    const last = (prices[index - 1] - previous) / previous * 100
    const phase = index < 80 ? "chop" : kind
    const step = phase === "drift" ? 0.04 + noise * 0.5 : phase === "reversal" ? -0.35 * last + noise : noise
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

test("one position per config, fresh signals only, mixed tapes stay above cost", () => {
  const settings = normalizeFamilySettings({})
  const book = { win: 0, loss: 0, n: 0 }
  const byKind = new Map<string, number>()
  for (let symbol = 0; symbol < 36; symbol++) {
    const kind = symbol < 12 ? "drift" : symbol < 24 ? "reversal" : "chop"
    const prices = series(kind, 700, 5000 + symbol * 97)
    const busy = new Map<string, number>()
    for (let index = 40; index < prices.length - 30; index++) {
      for (const [key, until] of busy) if (until <= index) busy.delete(key)
      const signals = evaluateIndicationFamilies(prices.slice(0, index + 1), settings)
      const seen = new Set<string>()
      for (const signal of signals) {
        const key = `${signal.family}|${signal.name}|r${signal.range}`
        assert.equal(seen.has(key), false)
        seen.add(key)
        if (busy.has(key)) continue
        const pnl = holdReturnPct(prices, index, signal.direction, signalHoldBars(signal), settings.costPct)
        if (pnl === null) continue
        busy.set(key, index + signalHoldBars(signal))
        book.n += 1
        if (pnl > 0) book.win += pnl
        else book.loss += -pnl
        const lane = `${kind}:${signal.family}`
        byKind.set(lane, (byKind.get(lane) ?? 0) + 1)
      }
    }
  }
  const profitFactor = book.win / book.loss
  assert.ok(book.n > 100, `trades ${book.n}`)
  assert.ok(profitFactor > 2, `pf ${profitFactor}`)
  assert.ok((byKind.get("drift:trend_combo") ?? 0) > (byKind.get("chop:trend_combo") ?? 0))
  const drifted = series("drift", 220, 9)
  const first = evaluateIndicationFamilies(drifted, settings).map((signal) => `${signal.family}|${signal.name}|${signal.range}`)
  const next = evaluateIndicationFamilies(drifted.concat(drifted[drifted.length - 1] * 1.0004), settings)
    .map((signal) => `${signal.family}|${signal.name}|${signal.range}`)
  if (first.length > 0) assert.ok(first.some((key) => !next.includes(key)))
})

test("micro impulse follows a fast drift and stays quieter in chop", () => {
  const settings = normalizeFamilySettings({})
  const tape = (kind: "drift" | "chop", seed: number) => {
    let state = seed
    const random = () => {
      state = (state * 1664525 + 1013904223) >>> 0
      return state / 4294967296
    }
    const prices = [100]
    for (let index = 1; index < 240; index++) {
      const noise = (random() - 0.5) * 0.06
      const step = index < 30 ? noise : kind === "drift" ? 0.1 + noise * 0.4 : noise
      prices.push(prices[index - 1] * (1 + step / 100))
    }
    return prices
  }
  const fires = (kind: "drift" | "chop") => {
    let count = 0
    for (let seed = 1; seed <= 8; seed++) {
      const prices = tape(kind, seed * 17)
      for (let index = 20; index < prices.length; index++) {
        if (evaluateIndicationFamilies(prices.slice(0, index + 1), settings).some((signal) => signal.name === "micro_impulse")) count += 1
      }
    }
    return count
  }
  const drift = fires("drift")
  const chop = fires("chop")
  assert.ok(drift > 0, `drift ${drift}`)
  assert.ok(chop < drift, `chop ${chop} drift ${drift}`)
})

test("a fibonacci pullback still fires on a built swing", () => {
  const settings = normalizeFamilySettings({})
  const prices: number[] = []
  for (let index = 0; index < 13; index++) prices.push(100 + index * (16 / 12))
  for (let index = 1; index <= 4; index++) prices.push(116 - index * 3)
  for (const price of [104.5, 105.2, 105.7, 106.11]) prices.push(price)
  const fired = prices.map((_, index) => evaluateIndicationFamilies(prices.slice(0, index + 1), settings)).some((signals) =>
    signals.some((signal) => signal.family === "fibonacci" && signal.direction === "long"),
  )
  assert.equal(fired, true)
})
