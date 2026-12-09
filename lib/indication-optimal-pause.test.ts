import assert from "node:assert/strict"
import test from "node:test"
import {
  clearOptimalPauses,
  indicationPauseDecision,
  normalizeOptimalPauseSettings,
  noteIndicationResolved,
  noteIndicationValidated,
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
