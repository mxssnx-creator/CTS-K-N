import assert from "node:assert/strict"
import test from "node:test"
import { fillEmptyLaneSet, type LaneOpenPosition } from "./stage-lane-open-entries.ts"
import type { StrategySetEntry } from "./strategy-coordinator.ts"

const parent = "BTCUSDT|pattern|long"
const laneKey = `${parent}#lastn-main:l0:s4p:m1p:a4`

test("a new stage set starts empty and is filled only with its open valid positions", () => {
  const set = {
    setKey: laneKey,
    parentSetKey: parent,
    entries: [] as StrategySetEntry[],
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
})

test("a Real lane under a Main lane Set fills only from that Set's active entries, not the Base book", () => {
  const mainLane = `${parent}#lastn-main:l0:s4p:m1p:a4`
  const realLane = `${mainLane}#lastn-real:l0:s2p:m1p:a4`
  const set = { setKey: realLane, parentSetKey: mainLane, entries: [] as StrategySetEntry[], entryCount: 0 }
  // Positions keep their Base key when they open. Only "in-main" is one of the Main lane Set's active entries.
  const book: LaneOpenPosition[] = [
    { id: "in-main", setKey: parent, profitFactor: 1.3, status: "open" },
    { id: "base-only", setKey: parent, profitFactor: 1.8, status: "open" },
    { id: "in-main-low", setKey: parent, profitFactor: 0.9, status: "open" },
    { id: "on-real", setKey: realLane, profitFactor: 1.1, status: "open" },
  ]
  const diff = fillEmptyLaneSet(set, book, { parentEntryIds: new Set(["in-main", "in-main-low"]) })
  assert.deepEqual(diff.before, [])
  assert.deepEqual(diff.kept, ["in-main", "on-real"])
  assert.deepEqual(diff.dropped.map((row) => row.id).sort(), ["base-only", "in-main-low"])
})

test("the fill is continuous: each pass starts empty and takes the active valid opens of that moment", () => {
  const set = { setKey: laneKey, parentSetKey: parent, entries: [] as StrategySetEntry[], entryCount: 0 }
  fillEmptyLaneSet(set, [
    { id: "a", setKey: parent, profitFactor: 1.2, status: "open" },
    { id: "b", setKey: parent, profitFactor: 0.7, status: "open" },
  ])
  assert.deepEqual(set.entries.map((entry) => entry.id), ["a"])
  // Next pass: a closed, b is now above 1, c opened. Nothing from the earlier pass is carried over.
  const diff = fillEmptyLaneSet({ ...set, entries: [], entryCount: 0 }, [
    { id: "a", setKey: parent, profitFactor: 1.4, status: "closed" },
    { id: "b", setKey: parent, profitFactor: 1.05, status: "open" },
    { id: "c", setKey: parent, profitFactor: 1.6, status: "open" },
  ])
  assert.deepEqual(diff.kept, ["b", "c"])
})
