import assert from "node:assert/strict"
import test from "node:test"
import { stageSetValidated } from "./stage-set-validated.ts"

test("a Set validates only with an evaluation PF above 1 and at least its stage minimum", () => {
  assert.equal(stageSetValidated({ avgProfitFactor: 1 }), false)
  assert.equal(stageSetValidated({ avgProfitFactor: 0.95 }), false)
  assert.equal(stageSetValidated({ avgProfitFactor: undefined }), false)
  assert.equal(stageSetValidated({ avgProfitFactor: 1.05 }), true)
  assert.equal(stageSetValidated({ avgProfitFactor: 1.05, stageMinProfitFactor: 1.11 }), false)
  assert.equal(stageSetValidated({ avgProfitFactor: 1.11, stageMinProfitFactor: 1.11 }), true)
})
