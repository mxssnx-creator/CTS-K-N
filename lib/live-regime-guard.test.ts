import assert from "node:assert/strict"
import test from "node:test"
import { liveProofLane, liveRegimeGuardDecision, normalizeLiveProofGateEnabled, normalizeLiveRegimeGuardSettings } from "./live-regime-guard.ts"

const on = normalizeLiveRegimeGuardSettings({})

test("defaults: on, window 200, PF 1, 20 samples", () => {
  assert.deepEqual(on, { enabled: true, window: 200, minPf: 1, minSamples: 20 })
  assert.equal(normalizeLiveRegimeGuardSettings({ liveRegimeGuardEnabled: "false" }).enabled, false)
  assert.equal(normalizeLiveRegimeGuardSettings({ liveRegimeGuardWindow: 5 }).window, 10)
})

test("too few Live closes: simulated (cold start), never a pass", () => {
  const decision = liveRegimeGuardDecision(Array(19).fill(1), on)
  assert.equal(decision.paused, true)
  assert.match(decision.reason, /19 of 20/)
})

test("PF of the last window decides; older closes outside the window do not", () => {
  // Newest 200: 120 wins of 1, 80 losses of 1 -> PF 1.5. Older 300 losses are outside the window.
  const nets = [...Array(120).fill(1), ...Array(80).fill(-1), ...Array(300).fill(-1)]
  const decision = liveRegimeGuardDecision(nets, on)
  assert.equal(decision.paused, false)
  assert.ok(Math.abs((decision.profitFactor ?? 0) - 1.5) < 1e-9)
  const losing = liveRegimeGuardDecision([...Array(90).fill(1), ...Array(110).fill(-1)], on)
  assert.equal(losing.paused, true)
})

test("guard off: never paused", () => {
  assert.equal(liveRegimeGuardDecision([], { ...on, enabled: false }).paused, false)
})

test("proof gate: on unless switched off", () => {
  assert.equal(normalizeLiveProofGateEnabled({}), true)
  assert.equal(normalizeLiveProofGateEnabled(null), true)
  for (const off of [false, "false", "0", 0]) assert.equal(normalizeLiveProofGateEnabled({ liveProofGateEnabled: off }), false)
})

test("proof lane: side and nearest 0.1 % step; unknown input has no lane", () => {
  for (let step = 1; step <= 18; step++) assert.equal(liveProofLane("long", step / 10), `long:${step}`)
  assert.equal(liveProofLane("SHORT", 1.24), "short:12")
  for (const [side, tp] of [["", 1], ["flat", 1], ["long", 0], ["long", 0.04], ["long", undefined], ["short", Number.NaN]]) {
    assert.equal(liveProofLane(side, tp), null)
  }
})
