import assert from "node:assert/strict"
import test from "node:test"
import { fillEmptyLaneSet, opensForNextStage, type LaneOpenPosition } from "./stage-lane-open-entries.ts"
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

test("the next stage receives opens the parent already accepted, not the base catalog", () => {
  const parentKey = `${parent}#lastn-main:l0:s4p:m1p:a4`
  const book: LaneOpenPosition[] = [
    { id: "still-open", setKey: parent, profitFactor: 1.4, status: "open" },
    { id: "other", setKey: "ETHUSDT|pattern|short", profitFactor: 1.8, status: "open" },
  ]
  const positions = opensForNextStage({
    setKey: parentKey,
    entries: [
      { id: "still-open", profitFactor: 1.4, positionState: "open" },
      { id: "catalog", profitFactor: 1.9, positionState: "new" },
      { id: "closed", profitFactor: 2, positionState: "closed" },
      { id: "low", profitFactor: 0.7, positionState: "open" },
    ],
  }, book)
  const lane = { setKey: `${parentKey}#lastn-real:l0:s4p:m1p:a4`, parentSetKey: parentKey, entries: [] as StrategySetEntry[], entryCount: 0 }
  const filled = fillEmptyLaneSet(lane, positions)
  assert.deepEqual(filled.kept, ["still-open"])
})

test("confirmed join: a position joins only after its mark stayed above 1 for the confirm time", async () => {
  const { stampConfirmedJoins, openPositionsForLane } = await import("./stage-lane-open-entries.ts")
  const since = new Map<string, number>()
  const book = () => [
    { id: "a", setKey: "P", status: "open", profitFactor: 1.2 },
    { id: "b", setKey: "P", status: "open", profitFactor: 0.9 },
  ]
  const lane = { setKey: "P#lane", parentSetKey: "P" }
  // First pass: a is valid but not confirmed yet, b is not valid.
  assert.deepEqual(openPositionsForLane(lane, stampConfirmedJoins(book(), since, 0, 300)).map((p) => p.id), [])
  // 299 s later: still not confirmed.
  assert.deepEqual(openPositionsForLane(lane, stampConfirmedJoins(book(), since, 299_000, 300)).map((p) => p.id), [])
  // 300 s later: a joins.
  assert.deepEqual(openPositionsForLane(lane, stampConfirmedJoins(book(), since, 300_000, 300)).map((p) => p.id), ["a"])
  // a drops to 1 or below: it starts over, and must stay valid the full time again.
  stampConfirmedJoins([{ id: "a", setKey: "P", status: "open", profitFactor: 1 }], since, 301_000, 300)
  assert.deepEqual(openPositionsForLane(lane, stampConfirmedJoins(book(), since, 302_000, 300)).map((p) => p.id), [])
  // A closed position leaves the map.
  stampConfirmedJoins([], since, 400_000, 300)
  assert.equal(since.size, 0)
  // 0 seconds: the first valid mark joins.
  assert.deepEqual(openPositionsForLane(lane, stampConfirmedJoins(book(), new Map(), 0, 0)).map((p) => p.id), ["a"])
})

test("confirmed join is on by default: one 5m bar, and an empty setting falls back to it", async () => {
  const { LANE_JOIN_CONFIRM_SECONDS_DEFAULT, normalizeLaneJoinConfirmSeconds } = await import("./stage-lane-open-entries.ts")
  assert.equal(LANE_JOIN_CONFIRM_SECONDS_DEFAULT, 300)
  assert.equal(normalizeLaneJoinConfirmSeconds(undefined), 300)
  assert.equal(normalizeLaneJoinConfirmSeconds(""), 300)
  assert.equal(normalizeLaneJoinConfirmSeconds(0), 0)
})
