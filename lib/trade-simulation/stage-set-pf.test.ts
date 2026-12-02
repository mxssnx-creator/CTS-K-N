import assert from "node:assert/strict"
import test from "node:test"
import { evaluateStageSets } from "./stage-set-pf.ts"

const trade = (setKey: string, entry: number, net: number) => ({
  setKey, entryTime: entry, exitTime: entry + 1, netPct: net,
})

test("a set is judged on its own closes and a later stage does not drop below that PF", () => {
  const history = Array.from({ length: 5 }, (_, index) => trade("A", index, 0.8))
  const admitted = trade("A", 10, -0.05)
  const faded = trade("A", 12, 0.2)
  const other = trade("B", 12, 0.8)
  const result = evaluateStageSets([...history, admitted, faded, other], {
    positionCostPct: 0.1,
    minCount: 5,
    window: 5,
  })
  assert.equal(result.live.filter(row => row.setKey === "B").length, 0)
  assert.equal(result.byStage.base.includes(admitted), true)
  assert.equal(result.live.includes(admitted), true)
  assert.equal(result.byStage.base.includes(faded), true)
  assert.equal(result.byStage.main.includes(faded), false)
  assert.equal(result.live.includes(faded), false)
})

test("five closes are required before the first admission", () => {
  const rows = Array.from({ length: 4 }, (_, index) => trade("A", index, 1))
  const result = evaluateStageSets(rows, { positionCostPct: 0.1, minCount: 5, window: 5 })
  assert.equal(result.byStage.base.length, 0)
})
