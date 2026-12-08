import assert from "node:assert/strict"
import test from "node:test"
import { insertCloseByExit } from "./last-n-stage-score.ts"

test("closes are windowed in exit-time order, not entry order", () => {
  // A opened first but closed last; B opened later and closed first.
  // Entry order would put A before B; the newest window must read by exit.
  const closes: Array<{ exitTime: number; label: string }> = []
  insertCloseByExit(closes, { exitTime: 10, label: "A" })
  insertCloseByExit(closes, { exitTime: 3, label: "B" })
  insertCloseByExit(closes, { exitTime: 7, label: "C" })
  assert.deepEqual(closes.map((c) => c.label), ["B", "C", "A"])
  const newestFirst = [...closes].reverse().map((c) => c.label)
  assert.deepEqual(newestFirst, ["A", "C", "B"])
})

test("equal exit times keep arrival order", () => {
  const closes: Array<{ exitTime: number; label: string }> = []
  insertCloseByExit(closes, { exitTime: 5, label: "first" })
  insertCloseByExit(closes, { exitTime: 5, label: "second" })
  assert.deepEqual(closes.map((c) => c.label), ["first", "second"])
})
