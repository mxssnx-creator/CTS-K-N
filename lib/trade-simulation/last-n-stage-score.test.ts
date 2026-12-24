import assert from "node:assert/strict"
import test from "node:test"
import { LAST_N_STAGES } from "@/lib/disjoint-last-n"
import { MAIN_TRADE_STAGE_PF_DEFAULTS, stageThresholdsFromTakeProfit } from "@/lib/main-trade-profit-factor"
import { prepareStageLastNTape, selectStageLastNWindow } from "@/lib/stage-last-n-lineage"
import { strategyOutcomeRecord } from "@/lib/pos-history"
import { progressLastNLanes, scoreLastNStageWindow } from "./last-n-stage-score.ts"
import type { BlockPolicy } from "@/shared/cts-lastn/blocks"

const policy = (minimalPolarity: "positive" | "negative"): BlockPolicy => ({
  long: 1, short: 0, minimal: 1, shortPolarity: "positive", minimalPolarity, autoPfRatio: 4,
})

test("last signs are independent and a failed stage is not entered downstream", () => {
  const result = scoreLastNStageWindow({
    policies: [policy("positive"), policy("negative")],
    stages: LAST_N_STAGES,
    stagePf: { base: 1.2, main: 1.22, real: 1.242, live: 1.2662 },
    positionCostPct: 0.1,
    stakeUsd: 10,
    trades: [
      { symbol: "BTC-USDT", type: "trend", direction: "long", rule: "a", entryTime: 0, exitTime: 10, netPct: 2, booked: false },
      { symbol: "BTC-USDT", type: "trend", direction: "long", rule: "a", entryTime: 11, exitTime: 20, netPct: -0.5, booked: false },
      { symbol: "BTC-USDT", type: "trend", direction: "long", rule: "a", entryTime: 21, exitTime: 30, netPct: 2, booked: true },
      { symbol: "BTC-USDT", type: "trend", direction: "long", rule: "a", entryTime: 31, exitTime: 40, netPct: 2, booked: true },
    ],
  })
  const base = result.stages[0]
  const main = result.stages[1]
  assert.equal(base.bookedPassed, 1)
  assert.equal(base.last.find(cell => cell.count === 1 && cell.polarity === "negative")?.bookedPassed, 1)
  assert.equal(base.last.find(cell => cell.count === 1 && cell.polarity === "positive")?.bookedPassed, 0)
  // A new stage starts empty. Main has no own closes yet, so it is not evaluated and does not pass.
  assert.equal(main.bookedEntered, 1)
  assert.equal(main.bookedPassed, 0)
  assert.ok(main.insufficientEvaluations > 0)
  assert.equal(main.qualifiedEvaluations, 0)
  assert.equal(result.stages[2].bookedEntered, 0)
  assert.equal(result.stages[3].bookedEntered, 0)
  assert.equal(main.last.find(cell => cell.polarity === "positive")?.bookedPassed, 0)
})

test("a full window that fails the Last sign is not admitted and does not open the next stage", () => {
  const failing = policy("positive")
  const result = scoreLastNStageWindow({
    policies: [failing],
    stages: LAST_N_STAGES,
    stagePf: MAIN_TRADE_STAGE_PF_DEFAULTS,
    positionCostPct: 0.1,
    stakeUsd: 10,
    trades: [
      { symbol: "BTC-USDT", type: "trend", direction: "long", rule: "a", entryTime: 0, exitTime: 10, netPct: 2, booked: false },
      { symbol: "BTC-USDT", type: "trend", direction: "long", rule: "a", entryTime: 11, exitTime: 20, netPct: 2, booked: false },
      { symbol: "BTC-USDT", type: "trend", direction: "long", rule: "a", entryTime: 21, exitTime: 30, netPct: -1, booked: true },
      { symbol: "BTC-USDT", type: "trend", direction: "long", rule: "a", entryTime: 31, exitTime: 40, netPct: -1, booked: true },
    ],
  })
  // The third trade still has a positive Last. The fourth sees that loss as its Last and fails a full window.
  assert.equal(result.stages[0].bookedEntered, 2)
  assert.equal(result.stages[0].bookedPassed, 1)
  // Main's own window is the one Base pass so far: too few, so it does not pass.
  assert.equal(result.stages[1].bookedEntered, 1)
  assert.equal(result.stages[1].bookedPassed, 0)
})

test("a validated negative Last keeps the set going and opens that lane's own entries", () => {
  const lane: BlockPolicy = { long: 0, short: 2, minimal: 4, shortPolarity: "positive", minimalPolarity: "negative" }
  const wins = [0, 1, 2, 3].map((index) => ({
    symbol: "ETH-USDT", type: "trend_break", direction: "long", rule: "lane",
    entryTime: index, exitTime: index + 1, netPct: 2, booked: true,
  }))
  const losses = [4, 5, 6, 7].map((index) => ({
    symbol: "ETH-USDT", type: "trend_break", direction: "long", rule: "lane",
    entryTime: index, exitTime: index + 1, netPct: -0.4, booked: false,
  }))
  const carried = {
    symbol: "ETH-USDT", type: "trend_break", direction: "long", rule: "lane",
    entryTime: 9, exitTime: 10, netPct: 2, booked: true,
  }
  const result = scoreLastNStageWindow({
    policies: [lane],
    stages: LAST_N_STAGES,
    stagePf: { base: 1.15, main: 1.2, real: 1.25, live: 1.3 },
    positionCostPct: 0.1,
    stakeUsd: 10,
    trades: [...wins, ...losses, carried],
  })
  assert.ok(result.stages[0].bookedPassed > 0)
  assert.ok(result.stages[0].continuedLaneSets > 0)
  assert.ok((result.stages[0].evalMinRatio ?? 0) >= 1.15)
  assert.ok(result.stages[1].bookedEntered > 0)
})

test("a block-qualified negative Last is not failed by the blended profit factor", () => {
  // Newest first. One large loss, then six wins. Combined classic PF is 15/8 = 1.875,
  // under a stage floor of 2, but each positive window is a pure win and the Last is a loss.
  const moves = [-8, 2.5, 2.5, 2.5, 2.5, 2.5, 2.5]
  const records = moves.map((move) => strategyOutcomeRecord({
    pnl: move, pnlPct: move, positionCostPct: 0.1, drawdownMinutes: 1,
  })!)
  const lane = { long: 4, short: 2, minimal: 1, shortPolarity: "positive" as const, minimalPolarity: "negative" as const }
  const decision = prepareStageLastNTape(records, 2)(lane)
  assert.equal(decision.state, "qualified")
  assert.ok((decision.stats?.profitFactor ?? 0) < 2)
  assert.ok((decision.stats?.positionCostRatio ?? 0) >= 2)
  const selected = selectStageLastNWindow(["lane"], new Map([["lane", prepareStageLastNTape(records, 2)]]), lane, {
    minProfitFactor: 2, maxDrawdownTime: 60, maxDrawdownRatio: 0,
  })
  assert.ok(selected)
  const weak = moves.map((move) => move / 4)
  const weakRecords = weak.map((move) => strategyOutcomeRecord({
    pnl: move, pnlPct: move, positionCostPct: 0.1, drawdownMinutes: 1,
  })!)
  assert.equal(prepareStageLastNTape(weakRecords, 2)(lane).state, "failed")
  assert.equal(selectStageLastNWindow(
    ["lane"],
    new Map([["lane", prepareStageLastNTape(weakRecords, 2)]]),
    lane,
    { minProfitFactor: 2, maxDrawdownTime: 60, maxDrawdownRatio: 0 },
  ), undefined)
})

test("a validated lane is a new set and the next stage sees only that lane's entries", () => {
  const base = { long: 0, short: 2, minimal: 0, shortPolarity: "positive" as const, minimalPolarity: "positive" as const }
  const main = { long: 0, short: 2, minimal: 0, shortPolarity: "positive" as const, minimalPolarity: "positive" as const }
  const losing = { long: 0, short: 2, minimal: 0, shortPolarity: "negative" as const, minimalPolarity: "positive" as const }
  const trade = (entryTime: number, netPct: number) => ({
    symbol: "SOL-USDT", type: "trend_break", direction: "long", rule: "lane",
    entryTime, exitTime: entryTime + 1, netPct, booked: true,
  })
  const result = progressLastNLanes({
    policiesByStage: { base: [base, losing], main: [main], real: [], live: [] },
    stages: LAST_N_STAGES,
    stagePf: { base: 1.15, main: 1.2, real: 1.25, live: 1.3 },
    positionCostPct: 0.1,
    stakeUsd: 10,
    trades: [0, 1, 2, 3, 4].map((index) => trade(index * 2, 1.2)),
  })
  const baseStage = result.stages[0]
  assert.equal(baseStage.laneSets, 1)
  assert.ok(baseStage.uniqueBookedTrades > 0)
  assert.ok((baseStage.evalMinRatio ?? 0) >= 1.15)
  assert.ok((baseStage.evalMeanRatio ?? 0) >= (baseStage.evalMinRatio ?? 0))
  const lane = result.sampleLanes.find((item) => item.stage === "base")
  assert.ok(lane)
  assert.match(lane.setKey, /#lastn-base:l0:s2p:m0p:a0$/)
  assert.ok(lane.entries >= 1)
  assert.ok(lane.window.length === 2)
  assert.ok(result.admitted.filter((item) => item.stage === "base").every((item) => item.netPct > 0))
  assert.ok(result.stages[1].parents >= 1)
  assert.ok(result.stages[1].laneSets >= 1)
  const mainTrades = result.admitted.filter((item) => item.stage === "main")
  assert.ok(mainTrades.length > 0)
  assert.ok(mainTrades.every((item) => item.netPct > 0))
})

test("each take-profit range keeps its own rising stage ladder", () => {
  // takeProfit on a tape is the market-price percent, not the step count.
  // 1% → base 1.20, main 1.22. 5% → base 2.00. Five steps is only 0.5% (base 1.10)
  // and must not be judged as if the step count were the distance.
  const lane: BlockPolicy = { long: 0, short: 2, minimal: 0, shortPolarity: "positive", minimalPolarity: "positive" }
  const low = stageThresholdsFromTakeProfit(1)
  const high = stageThresholdsFromTakeProfit(5)
  const trade = (takeProfit: number, entryTime: number) => ({
    symbol: "SOL-USDT", type: "trend", direction: "long", rule: "lane",
    entryTime, exitTime: entryTime + 1, netPct: 0.5, booked: true, takeProfit,
  })
  const trades = [
    ...[0, 1, 2, 3, 4].map((index) => trade(1, index * 2)),
    ...[0, 1, 2, 3, 4].map((index) => trade(5, 100 + index * 2)),
  ]
  const scored = scoreLastNStageWindow({
    policies: [lane],
    stages: LAST_N_STAGES,
    stagePf: MAIN_TRADE_STAGE_PF_DEFAULTS,
    positionCostPct: 0.1,
    stakeUsd: 10,
    trades,
  })
  assert.equal(scored.coordinateKey, "symbol|type|direction|takeProfit")
  assert.equal(scored.coordinates, 2)
  assert.equal(scored.stages[0].appliedFloorMin, low.base)
  assert.equal(scored.stages[0].appliedFloorMax, high.base)
  assert.equal(scored.stages[0].continuedLaneSets, 1)
  assert.ok((scored.stages[0].evalMinRatio ?? 0) + 1e-9 >= low.base)
  assert.ok((scored.stages[0].evalMinRatio ?? 99) < high.base)

  const result = progressLastNLanes({
    policiesByStage: { base: [lane], main: [lane], real: [], live: [] },
    stages: LAST_N_STAGES,
    stagePf: MAIN_TRADE_STAGE_PF_DEFAULTS,
    positionCostPct: 0.1,
    stakeUsd: 10,
    trades,
  })
  const base = result.stages[0]
  assert.equal(result.coordinates, 2)
  assert.equal(result.coordinateKey, "symbol|type|direction|takeProfit")
  assert.equal(base.appliedFloorMin, low.base)
  assert.equal(base.appliedFloorMax, high.base)
  assert.ok(base.appliedFloorMin != null && base.appliedFloorMax != null && base.appliedFloorMin < base.appliedFloorMax)
  assert.equal(base.laneSets, 1)
  assert.ok((base.evalMinRatio ?? 0) + 1e-9 >= (base.appliedFloorMin ?? 0))
  assert.ok((base.evalMinRatio ?? 99) < (base.appliedFloorMax ?? 0))
  assert.equal(result.stages[1].parents, 1)
  assert.equal(result.stages[1].appliedFloorMin, low.main)
  assert.equal(result.stages[1].appliedFloorMax, low.main)
  assert.ok(result.stages[1].laneSets >= 1)
})

test("a later stage does not borrow Base trades the lane never kept", () => {
  const base = { long: 0, short: 2, minimal: 0, shortPolarity: "positive" as const, minimalPolarity: "positive" as const }
  const main = { long: 0, short: 6, minimal: 0, shortPolarity: "positive" as const, minimalPolarity: "positive" as const }
  const trade = (entryTime: number, netPct: number) => ({
    symbol: "SOL-USDT", type: "trend_break", direction: "long", rule: "lane",
    entryTime, exitTime: entryTime + 1, netPct, booked: true,
  })
  // Eight wins. Base Short 2 is valid from the third entry on, so its new Set holds those six
  // entries only. Main Short 6 sees at most five of them closed: not evaluated, no lane.
  const trades = [0, 1, 2, 3, 4, 5, 6, 7].map((index) => trade(index * 2, 1.5))
  const result = progressLastNLanes({
    policiesByStage: { base: [base], main: [main], real: [], live: [] },
    stages: LAST_N_STAGES,
    stagePf: { base: 1.15, main: 1.2, real: 1.25, live: 1.3 },
    positionCostPct: 0.1,
    stakeUsd: 10,
    trades,
  })
  assert.equal(result.stages[0].laneSets, 1)
  assert.equal(result.stages[0].uniqueBookedTrades, 6)
  assert.equal(result.stages[0].laneEntries, 6)
  assert.ok(result.stages[1].insufficientEvaluations > 0)
  assert.ok((result.stages[0].bookedProfitFactor.value ?? 0) > 1 || result.stages[0].bookedProfitFactor.infinite)
  assert.ok((result.stages[0].evalMinRatio ?? 0) > 1)
  assert.equal(result.stages[1].laneSets, 0)
  assert.equal(result.admitted.filter((item) => item.stage === "main").length, 0)
})

test("the current window has to stay above 1 or the lane does not continue", () => {
  const lane = { long: 0, short: 2, minimal: 0, shortPolarity: "positive" as const, minimalPolarity: "positive" as const }
  const trade = (entryTime: number, netPct: number) => ({
    symbol: "SOL-USDT", type: "trend_break", direction: "long", rule: "lane",
    entryTime, exitTime: entryTime + 1, netPct, booked: true,
  })
  const passed = progressLastNLanes({
    policiesByStage: { base: [lane], main: [lane], real: [], live: [] },
    stages: LAST_N_STAGES,
    stagePf: { base: 1.15, main: 1.2, real: 1.25, live: 1.3 },
    positionCostPct: 0.1,
    stakeUsd: 10,
    trades: [0, 1, 2, 3].map((index) => trade(index * 2, 1.2)),
  })
  assert.ok(passed.stages[0].laneSets >= 1)
  assert.ok((passed.stages[0].bookedProfitFactor.value ?? 0) > 1 || passed.stages[0].bookedProfitFactor.infinite)
  assert.ok(passed.admitted.filter((item) => item.stage === "base").every((item) => item.netPct > 0))
  const failed = progressLastNLanes({
    policiesByStage: { base: [lane], main: [], real: [], live: [] },
    stages: LAST_N_STAGES,
    stagePf: { base: 1.15, main: 1.2, real: 1.25, live: 1.3 },
    positionCostPct: 0.1,
    stakeUsd: 10,
    trades: [trade(0, 2), trade(2, 2), trade(4, -3), trade(6, -3)],
  })
  // Valid at the third entry (two wins known), so that entry is taken. Its loss closes the
  // window below 1 and the fourth entry is not taken.
  assert.equal(failed.stages[0].laneSets, 1)
  assert.deepEqual(failed.admitted.filter((item) => item.stage === "base").map((item) => item.entryTime), [4])
  assert.ok(failed.stages[0].failedEvaluations + failed.stages[0].rejectedEvaluations > 0)
})


const freshTrade = (entryTime: number, netPct: number, exitTime = entryTime + 1) => ({
  symbol: "SOL-USDT", type: "trend_break", direction: "long", rule: "lane",
  entryTime, exitTime, netPct, booked: true,
})
const short2: BlockPolicy = { long: 0, short: 2, minimal: 0, shortPolarity: "positive", minimalPolarity: "positive" }
const freshPf = { base: 1.15, main: 1.2, real: 1.25, live: 1.3 }

test("fresh sets: a new stage Set holds exactly the parent lane's active-valid entries", () => {
  // Two wins validate Base; the next three entries are taken while valid. One of them is still
  // open when later entries come in (exit 20), and it still belongs to the new Set.
  const trades = [freshTrade(0, 1.5), freshTrade(2, 1.5), freshTrade(4, 1.5, 20), freshTrade(6, 1.5), freshTrade(8, 1.5)]
  const result = progressLastNLanes({
    policiesByStage: { base: [short2], main: [short2], real: [], live: [] },
    stages: LAST_N_STAGES, stagePf: freshPf, positionCostPct: 0.1, stakeUsd: 10, trades,
  })
  const base = result.admitted.filter((item) => item.stage === "base").map((item) => item.entryTime)
  assert.deepEqual(base, [4, 6, 8])
  assert.equal(result.stages[0].laneEntries, 3)
  // Main starts empty: its first entry (4) sees no own close; entry 6 sees none (4 exits at 20);
  // entry 8 sees one (6). None reach Short 2, so Main is never evaluated and has no lane.
  assert.equal(result.stages[1].parents, 1)
  assert.equal(result.stages[1].qualifiedEvaluations, 0)
  assert.equal(result.stages[1].insufficientEvaluations, 3)
  assert.equal(result.stages[1].laneSets, 0)
  assert.equal(result.stages[1].bootstrappedEvaluations, 0)
})

test("fresh sets: entries taken while the lane was invalid never reach the next stage", () => {
  // Valid, then a loss makes it invalid, then valid again.
  const nets = [1.5, 1.5, 1.5, -3, 1.5, 1.5, 1.5, 1.5, 1.5]
  const trades = nets.map((net, index) => freshTrade(index * 2, net))
  const result = progressLastNLanes({
    policiesByStage: { base: [short2], main: [short2], real: [], live: [] },
    stages: LAST_N_STAGES, stagePf: freshPf, positionCostPct: 0.1, stakeUsd: 10, trades,
  })
  const base = result.admitted.filter((item) => item.stage === "base").map((item) => item.entryTime)
  // Valid at 4 and 6 (newest two known are wins). 8 and 10 see the loss. Valid again from 12.
  assert.deepEqual(base, [4, 6, 12, 14, 16])
  const main = result.admitted.filter((item) => item.stage === "main").map((item) => item.entryTime)
  // Main's Set is only those five: 4 (+), 6 (-3), 12, 14, 16. Its own closes decide from new:
  // at 12 and 14 the loss is in its Short 2, at 16 the newest two are wins.
  assert.deepEqual(main, [16])
  assert.ok(!main.includes(8) && !main.includes(10))
})

test("fresh sets: Main evaluates only its own closes, not the Base tape", () => {
  // Base tape has many wins before the lane is valid. Main must not count them.
  const trades = [0, 1, 2, 3, 4, 5].map((index) => freshTrade(index * 2, 1.5))
  const result = progressLastNLanes({
    policiesByStage: { base: [short2], main: [short2], real: [], live: [] },
    stages: LAST_N_STAGES, stagePf: freshPf, positionCostPct: 0.1, stakeUsd: 10, trades,
  })
  // Base active entries: 4, 6, 8, 10. Main own closes known at 8: exits 5, 7 -> valid at 8 and 10.
  assert.deepEqual(result.admitted.filter((item) => item.stage === "base").map((item) => item.entryTime), [4, 6, 8, 10])
  assert.deepEqual(result.admitted.filter((item) => item.stage === "main").map((item) => item.entryTime), [8, 10])
})

test("fresh sets: no lookahead, a later close never changes an earlier admission", () => {
  const nets = [1.5, 1.5, 1.5, 1.5, -2, 1.5, 1.5, -2, 1.5, 1.5, 1.5]
  const all = nets.map((net, index) => freshTrade(index * 2, net))
  const run = (trades: typeof all) => progressLastNLanes({
    policiesByStage: { base: [short2], main: [short2], real: [short2], live: [] },
    stages: LAST_N_STAGES, stagePf: freshPf, positionCostPct: 0.1, stakeUsd: 10, trades,
  }).admitted.map((item) => `${item.stage}@${item.entryTime}`)
  const full = run(all)
  for (let cut = 1; cut < all.length; cut++) {
    const prefix = run(all.slice(0, cut))
    const cutTime = all[cut - 1].entryTime
    assert.deepEqual(prefix, full.filter((key) => Number(key.split("@")[1]) <= cutTime), `cut ${cut}`)
  }
})

test("a new stage set is created empty and filled only with active-valid open positions", () => {
  // Four closed wins: the lane is valid from the third entry. Two positions are still open at the
  // end: one entered while the lane was valid, one entered while it was not (before two closes).
  const trades = [0, 1, 2, 3].map((index) => freshTrade(index * 2, 1.2))
  const open = (entryTime: number, netPct: number) => ({
    symbol: "SOL-USDT", type: "trend_break", direction: "long", rule: "lane",
    entryTime, exitTime: 21, netPct, booked: false,
  })
  const filled = progressLastNLanes({
    policiesByStage: { base: [short2], main: [short2], real: [], live: [] },
    stages: LAST_N_STAGES, stagePf: freshPf, positionCostPct: 0.1, stakeUsd: 10,
    trades,
    openPositions: [open(0.5, 0.3), open(20, 0.4), open(22, -0.5)],
  })
  const base = filled.stages[0]
  assert.equal(base.setsCreatedEmpty, 1)
  // Only the open position taken while valid with a mark above 1. The one opened at 0.5 saw no
  // closes; the one at 22 was taken while valid but its mark is under 1, so it is left out.
  assert.equal(base.entriesFilledOpen, 1)
  assert.equal(base.opensDroppedLowPf, 1)
  assert.ok((base.openMinRatio ?? 0) > 1)
  const diff = filled.laneDiffs?.find((row) => row.stage === "base")
  assert.equal(diff?.createdEntries, 0)
  assert.equal(diff?.filled, 1)
  assert.equal(diff?.droppedLowPf, 1)
  assert.equal(base.openOrders, 1)
  assert.equal(base.setsStillEmpty, 0)
  // Nothing is copied now; the old model would have copied its Short 2 window.
  assert.equal(base.entriesCopiedBefore, 2)
  // Active-valid closed entries (4, 6) plus the active-valid open one (20).
  assert.equal(base.laneEntries, 3)
  // An open position is not a close: it is not booked and is never part of a window.
  assert.deepEqual(filled.admitted.filter((item) => item.stage === "base").map((item) => item.entryTime), [4, 6])
  // Main's Set is 4, 6 closed and 20 open. At 20 Main's own closes (4, 6) are valid, so Main takes
  // the open position; nothing is booked there yet.
  assert.equal(filled.stages[1].laneSets, 1)
  assert.equal(filled.stages[1].entriesFilledOpen, 1)
  assert.equal(filled.admitted.filter((item) => item.stage === "main").length, 0)
})

test("a position joins a new Set when it becomes active and valid, not at entry", () => {
  // Two wins close by 3. Then: x entered at 2 (lane not yet valid) but went above 1 at 5 (lane valid) -> joins;
  // y entered at 4 while valid but never went above 1 -> joins nothing.
  const trades = [
    freshTrade(0, 1.5), freshTrade(1, 1.5, 3),
    { ...freshTrade(2, 1.2, 9), validAt: 5 },
    { ...freshTrade(4, -0.8, 10), validAt: null },
  ]
  const result = progressLastNLanes({
    policiesByStage: { base: [short2], main: [], real: [], live: [] },
    stages: LAST_N_STAGES, stagePf: freshPf, positionCostPct: 0.1, stakeUsd: 10, trades,
  })
  assert.deepEqual(result.admitted.filter((item) => item.stage === "base").map((item) => item.entryTime), [2])
  assert.equal(result.stages[0].laneEntries, 1)
})

test("stress: a persistent edge raises PF into Main and Real and Live keeps it, with many orders; no edge does not", async () => {
  const { ensureProcessingStageLastN, stageLastNChoices } = await import("../disjoint-last-n.ts")
  const { MAIN_TRADE_STAGE_PF_DEFAULTS } = await import("../main-trade-profit-factor.ts")
  const blocks = ensureProcessingStageLastN({}, 4, "full")
  const policiesByStage = Object.fromEntries(LAST_N_STAGES.map((stage) => [stage, stageLastNChoices(blocks, stage)]))
  // One seed is noise of about 0.1 PF per stage, so the edge runs are pooled.
  const run = (edgeShare: number, seeds: number[]) => {
    const rowsOf = seeds.flatMap((seed) => runSeed(edgeShare, seed))
    return LAST_N_STAGES.map((stage) => {
      const rows = rowsOf.filter((row) => row.stage === stage)
      let gain = 0
      let loss = 0
      for (const row of rows) row.netPct > 0 ? gain += row.netPct : loss -= row.netPct
      return { stage, orders: rows.length / seeds.length, pf: loss > 0 ? gain / loss : Infinity }
    })
  }
  const runSeed = (edgeShare: number, seed: number) => {
    const rnd = () => ((seed = (1664525 * seed + 1013904223) >>> 0) / 2 ** 32)
    const configs = 12
    const trades = []
    for (let config = 0; config < configs; config++) {
      const edge = config < configs * edgeShare
      for (let k = 0; k < 160; k++) {
        const entryTime = k * 900_000 + config * 1000
        const win = rnd() < (edge ? 0.62 : 0.48)
        trades.push({
          symbol: `S${config}`, type: "t", direction: "long", rule: "r", coordinate: `S${config}|r|long`,
          entryTime, exitTime: entryTime + 1_800_000, booked: true,
          netPct: win ? 0.3 + rnd() * 0.6 : -(0.3 + rnd() * 0.5),
        })
      }
    }
    const result = progressLastNLanes({ trades, policiesByStage, stages: LAST_N_STAGES, stagePf: MAIN_TRADE_STAGE_PF_DEFAULTS, positionCostPct: 0.08, stakeUsd: 10 })
    return result.admitted
  }
  const edge = run(0.5, [7, 11, 23, 42])
  const [base, main, real, live] = edge
  assert.ok(main.pf > base.pf && real.pf > main.pf, `PF rises into Main and Real: ${JSON.stringify(edge)}`)
  // Live repeats Real's evidence: it holds the level, it does not have to add to it.
  assert.ok(live.pf > main.pf, `Live stays above Main: ${JSON.stringify(edge)}`)
  assert.ok(edge.at(-1)!.orders >= 200, `Live keeps many orders: ${JSON.stringify(edge)}`)
  assert.ok(edge.every((row) => row.pf > 1.25), JSON.stringify(edge))
  const none = run(0, [7])
  assert.ok(none.every((row) => row.pf < 1.1), `no edge, no high PF: ${JSON.stringify(none)}`)
})

test("variant Sets appear where the engine creates them: Axis from Main, Block counts from Real, with their volumes", async () => {
  const { ensureProcessingStageLastN, stageLastNChoices } = await import("../disjoint-last-n.ts")
  const { MAIN_TRADE_STAGE_PF_DEFAULTS } = await import("../main-trade-profit-factor.ts")
  const blocks = ensureProcessingStageLastN({}, 4, "full")
  const policiesByStage = Object.fromEntries(LAST_N_STAGES.map((stage) => [stage, stageLastNChoices(blocks, stage)]))
  let seed = 11
  const rnd = () => ((seed = (1664525 * seed + 1013904223) >>> 0) / 2 ** 32)
  const trades: import("../trade-simulation/last-n-stage-score.ts").LastNScoreTrade[] = []
  for (let config = 0; config < 8; config++) {
    for (let k = 0; k < 200; k++) {
      const entryTime = k * 900_000 + config * 1000
      const win = rnd() < 0.64
      trades.push({
        symbol: `S${config}`, type: "t", direction: config % 2 ? "short" : "long", rule: "r", coordinate: `S${config}|r|${config % 2 ? "short" : "long"}`,
        entryTime, exitTime: entryTime + 1_800_000, booked: true,
        netPct: win ? 0.3 + rnd() * 0.6 : -(0.3 + rnd() * 0.5),
      })
    }
  }
  const run = (variants?: Parameters<typeof progressLastNLanes>[0]["variants"]) => progressLastNLanes({
    trades, policiesByStage, stages: LAST_N_STAGES, stagePf: MAIN_TRADE_STAGE_PF_DEFAULTS, positionCostPct: 0.08, stakeUsd: 10, variants,
  })
  const plain = run()
  const result = run({ axis: { performingOnly: true, axisMinProfitFactor: 1.2 }, block: { maxStack: 6 } })
  const row = (stage: string) => result.stages.find((item) => item.stage === stage)!
  assert.equal(row("base").variantBooks?.axis.sets, 0)
  assert.ok((row("main").variantBooks?.axis.sets ?? 0) > 0, JSON.stringify(row("main").variantBooks))
  assert.equal(row("main").variantBooks?.block.sets, 0)
  assert.ok((row("real").variantBooks?.block.sets ?? 0) > 0, JSON.stringify(row("real").variantBooks))
  assert.equal(row("real").variantBooks?.axis.sets, 0)
  // Variant Sets are parents of the next stage, so the next stage evaluates more parents than without them.
  const parentsOf = (progress: typeof result, stage: string) => progress.stages.find((item) => item.stage === stage)!.parents
  assert.ok(parentsOf(result, "real") > parentsOf(plain, "real"))
  assert.ok(parentsOf(result, "live") > parentsOf(plain, "live"))
  // Long and Short coordinates both progress: nothing is netted.
  const directions = new Set(result.admitted.filter((trade) => trade.stage === "live").map((trade) => trade.direction))
  assert.deepEqual([...directions].sort(), ["long", "short"])
})

test("records from join: a stage Set keeps what its own order earned, not the move before the join", () => {
  // Two wins validate Base. x ends +1.2 from entry, but -0.3 from the price it joined at. Its fresh order (+5) ends
  // later, so it is not known at x's close and must never be what the Set records.
  const trades = [
    freshTrade(0, 1.5), freshTrade(1, 1.5, 3),
    { ...freshTrade(2, 1.2, 9), validAt: 5, laneNetPct: -0.3, joinNetPct: 5, joinExitTime: 40 },
    { ...freshTrade(6, 0.9, 12), validAt: 7 },
  ]
  const run = (recordFrom: "entry" | "join") => progressLastNLanes({
    policiesByStage: { base: [short2], main: [], real: [], live: [] },
    stages: LAST_N_STAGES, stagePf: freshPf, positionCostPct: 0.1, stakeUsd: 10, trades, recordFrom,
  })
  const entry = run("entry")
  assert.deepEqual(entry.admitted.filter((item) => item.stage === "base").map((item) => item.netPct), [1.2, 0.9])
  assert.equal(entry.admitted[0].joinNetPct, 5)
  assert.equal(entry.admitted[0].joinExitTime, 40)
  // From join: x is recorded at -0.3, and the entry without a join result is not recorded at all.
  const join = run("join")
  assert.deepEqual(join.admitted.filter((item) => item.stage === "base").map((item) => item.netPct), [-0.3])
})

test("edge gate: a position joins only while its Set's lifetime PF holds with enough samples", () => {
  // Base Set: two wins, then three losses, then an entry at 20. Its lifetime PF known at 20 is under 1.
  const trades = [
    freshTrade(0, 1.5), freshTrade(1, 1.5, 3),
    freshTrade(4, -1, 5), freshTrade(6, -1, 7), freshTrade(8, -1.5, 9),
    freshTrade(10, 1, 11), freshTrade(12, 1, 13),
    freshTrade(20, 0.5, 21),
  ]
  const run = (edgeGate?: { minSamples: number; minPf: number }) => progressLastNLanes({
    policiesByStage: { base: [short2], main: [], real: [], live: [] },
    stages: LAST_N_STAGES, stagePf: freshPf, positionCostPct: 0.1, stakeUsd: 10, trades, ...(edgeGate ? { edgeGate } : {}),
  })
  const open = run()
  assert.ok(open.admitted.some((item) => item.entryTime === 20), "the window alone admits the entry at 20")
  const gated = run({ minSamples: 4, minPf: 1.5 })
  assert.ok(!gated.admitted.some((item) => item.entryTime === 20), "lifetime PF 5/3.5 = 1.43 < 1.5 keeps it out")
  assert.ok((gated.stages[0].edgeGated ?? 0) > 0)
  // Too few lifetime samples: gated as well, never a pass.
  const thin = run({ minSamples: 50, minPf: 0.1 })
  assert.equal(thin.admitted.length, 0)
})
