import assert from "node:assert/strict"
import test from "node:test"
import { fillEmptyLaneSet, recordsFromValidEntries, type LaneOpenPosition } from "./stage-lane-open-entries.ts"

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
  assert.equal(set.entries[0].positionState, "open")
  assert.ok(set.entries.every((entry) => entry.profitFactor > 1))
  const lines = [
    `set ${laneKey}`,
    `  created entries: []`,
    ...book.map((position) => {
      const kept = diff.kept.includes(position.id)
      const reason = diff.dropped.find((row) => row.id === position.id)?.reason
      return `  ${kept ? "+" : "-"} ${position.id}  ${kept ? "kept" : reason}`
    }),
    `  filled entries: [${diff.kept.join(", ")}]`,
  ]
  console.log(lines.join("\n"))
  const tape = recordsFromValidEntries(set.entries, 0.1)
  assert.equal(tape.length, 2)
  assert.ok(tape.every((record) => record.includes("0.10000000")))
})
