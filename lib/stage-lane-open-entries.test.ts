import assert from "node:assert/strict"
import test from "node:test"
import { fillEmptyLaneSet, type LaneOpenPosition } from "./stage-lane-open-entries.ts"

const parent = "BTCUSDT|pattern|long"
const laneKey = `${parent}#lastn-main:l0:s4p:m1p:a4`

test("a new stage set starts empty and is filled only with its open valid positions", () => {
  const set = {
    setKey: laneKey,
    parentSetKey: parent,
    entries: [] as { id: string; profitFactor: number; positionState: string }[],
    entryCount: 0,
  }
  const book: LaneOpenPosition[] = [
    { id: "open-valid", setKey: parent, profitFactor: 1.42, status: "open", sizeMultiplier: 0.5, leverage: 3 },
    { id: "open-on-lane", setKey: laneKey, profitFactor: 1.2, status: "open" },
    { id: "open-low-pf", setKey: parent, profitFactor: 0.8, status: "open" },
    { id: "closed-high-pf", setKey: parent, profitFactor: 1.9, status: "closed" },
    { id: "catalog-new", setKey: parent, profitFactor: 1.7, status: "new" },
    { id: "sibling-open", setKey: `${parent}#lastn-main:l10:s6p:m2n:a4`, profitFactor: 1.5, status: "open" },
    { id: "other-symbol", setKey: "ETHUSDT|pattern|short", profitFactor: 1.6, status: "open" },
  ]
  assert.deepEqual(set.entries.map((entry) => entry.id), [])
  const diff = fillEmptyLaneSet(set, book)
  assert.deepEqual(diff.before.map((entry) => entry.id), [])
  assert.deepEqual(diff.kept, ["open-valid", "open-on-lane"])
  assert.deepEqual(set.entries.map((entry) => entry.id), ["open-valid", "open-on-lane"])
  assert.equal(set.entryCount, 2)
  const again = fillEmptyLaneSet(set, [
    ...book,
    { id: "open-later", setKey: parent, profitFactor: 1.3, status: "open" },
    { id: "base-closed", setKey: parent, profitFactor: 2, status: "closed" },
  ])
  assert.deepEqual(again.kept, ["open-valid", "open-on-lane", "open-later"])
  assert.equal(set.entries.some((entry) => entry.id === "base-closed"), false)
  assert.equal(set.entries[0].positionState, "open")
  assert.ok(set.entries.every((entry) => entry.profitFactor > 1))
})
