import assert from "node:assert/strict"
import test from "node:test"
import {
  clearOptimalPauses,
  indicationPauseDecision,
  normalizeOptimalPauseSettings,
  noteIndicationResolved,
  noteIndicationValidated,
  resolvePauseDistance,
  selectOptimalPause,
  type PauseSample,
} from "./indication-optimal-pause.ts"

const settings = normalizeOptimalPauseSettings({})

test("time and distance both have to clear, and only for that direction and outcome", () => {
  clearOptimalPauses()
  const now = 1_000_000
  noteIndicationValidated({ lane: "long", setKey: "long-set", at: now, price: 100, settings })
  noteIndicationResolved({ setKey: "long-set", won: false, at: now + 1_000, settings })
  noteIndicationValidated({ lane: "short", setKey: "short-set", at: now, price: 100, settings })
  noteIndicationResolved({ setKey: "short-set", won: true, at: now + 1_000, settings })

  const longSoon = indicationPauseDecision({ lane: "long", now: now + 30_000, price: 100.5, settings })
  assert.equal(longSoon.allow, false)
  assert.equal(longSoon.outcome, "loss")
  assert.equal(longSoon.needSeconds, settings.lossSeconds)

  const longTimeOnly = indicationPauseDecision({ lane: "long", now: now + 130_000, price: 100.05, settings })
  assert.equal(longTimeOnly.allow, false)
  assert.equal(longTimeOnly.reason, "waiting-distance")

  const longReady = indicationPauseDecision({ lane: "long", now: now + 130_000, price: 100.5, settings })
  assert.equal(longReady.allow, true)

  const shortReady = indicationPauseDecision({ lane: "short", now: now + 31_000, price: 100.2, settings })
  assert.equal(shortReady.allow, true)
  assert.equal(shortReady.outcome, "win")
  assert.equal(shortReady.needSeconds, settings.winSeconds)
  assert.notEqual(shortReady.needDistancePct, longReady.needDistancePct)
})

test("the grid picks a short pause after wins and a long one after losses, across symbols", () => {
  const samples: PauseSample[] = []
  let state = 1
  const random = () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 4294967296
  }
  for (let symbol = 0; symbol < 48; symbol++) {
    for (let index = 0; index < 400; index++) {
      const after = random() < 0.5 ? "win" : "loss"
      if (after === "win") {
        const early = random() < 0.5
        samples.push(early
          ? { gapMs: (3 + random() * 9) * 1000, distancePct: 0.01 + random() * 0.03, won: false, after }
          : { gapMs: (25 + random() * 20) * 1000, distancePct: 0.08 + random() * 0.1, won: true, after })
      } else {
        const early = random() < 0.55
        samples.push(early
          ? { gapMs: (5 + random() * 35) * 1000, distancePct: 0.02 + random() * 0.13, won: false, after }
          : { gapMs: (120 + random() * 80) * 1000, distancePct: 0.4 + random() * 0.3, won: true, after })
      }
    }
  }
  const win = selectOptimalPause(samples, settings, "win")
  const loss = selectOptimalPause(samples, settings, "loss")
  const admitted = (rows: PauseSample[], choice: { seconds: number; distancePct: number }) =>
    rows.filter((row) => row.gapMs >= choice.seconds * 1000 && row.distancePct >= choice.distancePct)
  const winRows = samples.filter((row) => row.after === "win")
  const lossRows = samples.filter((row) => row.after === "loss")
  const keptWins = admitted(winRows, win)
  const keptLosses = admitted(lossRows, loss)
  assert.ok(win.seconds <= 60)
  assert.ok(win.distancePct <= 0.2)
  assert.ok(keptWins.length > 1000)
  assert.ok(keptWins.filter((row) => row.won).length > keptWins.filter((row) => !row.won).length)
  assert.ok(keptLosses.length > 1000)
  assert.ok(keptLosses.every((row) => row.won))
  assert.ok(loss.seconds >= win.seconds || loss.distancePct >= win.distancePct)
})

test("low take-profit stays tradable and higher interference raises the volatility multiple", () => {
  const quiet = resolvePauseDistance({
    baseDistancePct: 0.1, volatilityPct: 0.02, takeProfitPct: 0.08, interference: 1.5, outcome: "win",
  })
  const quietLoss = resolvePauseDistance({
    baseDistancePct: 0.4, volatilityPct: 0.02, takeProfitPct: 0.08, interference: 1.5, outcome: "loss",
  })
  assert.ok(quiet < 0.08 * 0.6 + 1e-9)
  assert.ok(quietLoss < 0.08 * 0.9 + 1e-9)
  assert.ok(quietLoss > quiet)
  const noisy = resolvePauseDistance({
    baseDistancePct: 0.1, volatilityPct: 0.2, takeProfitPct: 0.5, interference: 1.5, outcome: "win",
  })
  const noisier = resolvePauseDistance({
    baseDistancePct: 0.1, volatilityPct: 0.2, takeProfitPct: 0.5, interference: 3, outcome: "win",
  })
  assert.ok(noisier > noisy)
  assert.ok(noisy <= 0.5 * 0.6 + 1e-9)
})

test("each symbol, type and config keeps its own pause, and low-TP lanes stay net positive", () => {
  clearOptimalPauses()
  const settings = normalizeOptimalPauseSettings({ optimalPauseInterference: 1.5 })
  const types = ["direction", "move", "active", "common"]
  const configs = [0.06, 0.08, 0.12, 0.5]
  const symbols = Array.from({ length: 12 }, (_, index) => ({
    name: `S${index}`,
    volatilityPct: 0.015 + index * 0.03,
  }))
  let net = 0
  let taken = 0
  let blockedNoise = 0
  for (const symbol of symbols) {
    for (const type of types) {
      for (const takeProfitPct of configs) {
        for (const direction of ["long", "short"] as const) {
          const lane = `${symbol.name}|${type}|tp${takeProfitPct}|${direction}`
          const cost = takeProfitPct <= 0.12 ? 0.02 : 0.1
          let clock = 0
          let price = 100
          noteIndicationValidated({ lane, setKey: lane, at: clock, price, settings })
          noteIndicationResolved({ setKey: lane, won: true, at: clock + 500, settings })
          for (let step = 0; step < 40; step++) {
            const noise = step % 3 !== 2
            const gapMs = noise ? 2_000 : takeProfitPct <= 0.12 ? 8_000 : 40_000
            const move = noise ? symbol.volatilityPct * 0.2 : Math.min(takeProfitPct * 0.55, symbol.volatilityPct * 1.3)
            clock += gapMs
            price *= 1 + move / 100
            const decision = indicationPauseDecision({
              lane, now: clock, price, settings,
              volatilityPct: symbol.volatilityPct,
              takeProfitPct,
            })
            if (!decision.allow) {
              if (noise) blockedNoise += 1
              continue
            }
            const won = !noise
            const pnl = won ? takeProfitPct - cost : -cost
            net += pnl
            taken += 1
            noteIndicationValidated({ lane, setKey: lane, at: clock, price, settings })
            noteIndicationResolved({ setKey: lane, won, at: clock + 100, settings })
          }
        }
      }
    }
  }
  assert.ok(taken > 1000, `taken ${taken}`)
  assert.ok(blockedNoise > taken, `noise blocked ${blockedNoise} vs taken ${taken}`)
  assert.ok(net > 0, `net ${net}`)
  clearOptimalPauses()
  noteIndicationValidated({ lane: "S0|direction|tp0.06|long", setKey: "only-long", at: 0, price: 100, settings })
  const same = indicationPauseDecision({
    lane: "S0|direction|tp0.06|long", now: 1_000, price: 100.01, settings, volatilityPct: 0.015, takeProfitPct: 0.06,
  })
  const otherSide = indicationPauseDecision({
    lane: "S0|direction|tp0.06|short", now: 1_000, price: 100.01, settings, volatilityPct: 0.015, takeProfitPct: 0.06,
  })
  const otherType = indicationPauseDecision({
    lane: "S0|move|tp0.06|long", now: 1_000, price: 100.01, settings, volatilityPct: 0.015, takeProfitPct: 0.06,
  })
  const otherConfig = indicationPauseDecision({
    lane: "S0|direction|tp0.12|long", now: 1_000, price: 100.01, settings, volatilityPct: 0.015, takeProfitPct: 0.12,
  })
  assert.equal(same.allow, false)
  assert.equal(otherSide.reason, "first")
  assert.equal(otherType.reason, "first")
  assert.equal(otherConfig.reason, "first")
})
