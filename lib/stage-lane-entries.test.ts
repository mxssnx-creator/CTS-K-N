import test from "node:test"
import assert from "node:assert/strict"
import { stageLaneCarry, stageLanePositionEntries } from "./stage-last-n-lineage.ts"

test("a lane keeps active positions and drops the Base catalog", () => {
  const catalog = [
    { id: "a", positionState: "new" },
    { id: "b", positionState: "new" },
    { id: "c", positionState: "axis:p1" },
    { id: "d", positionState: "open" },
    { id: "e", positionState: "active" },
  ]
  const active = stageLanePositionEntries(catalog)
  assert.deepEqual(active.map((entry) => entry.id), ["d", "e"])
  const carry = stageLaneCarry(catalog, ["n0", "n1"])
  assert.equal(carry.entries.length, 2)
  assert.equal(carry.entryCount, 2)
  assert.deepEqual(carry.lastNBootstrap, ["n0", "n1"])
})

test("with no open position the lane stores the validating window, not the Base ring", () => {
  const catalog = [
    { id: "a", positionState: "new" },
    { id: "b", positionState: "new" },
    { id: "c", positionState: "new" },
  ]
  const window = ["n0", "n1", "n2"]
  const carry = stageLaneCarry(catalog, window)
  assert.deepEqual(carry.entries, [])
  assert.equal(carry.entryCount, 3)
  assert.deepEqual(carry.lastNBootstrap, window)
  assert.notEqual(carry.lastNBootstrap, undefined)
  assert.equal(carry.lastNBootstrap!.length, 3)
})
