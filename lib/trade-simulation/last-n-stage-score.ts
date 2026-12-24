import { LAST_N_STAGES, lanePoliciesForParent, stageLastNBaseLong, type LastNStage, type StageBlockPolicy } from "@/lib/disjoint-last-n"
import { DDR_DEFAULT_MAX } from "@/lib/drawdown-ratio"
import { movePctToMainTradePfRatio, stageFloorsForTakeProfit } from "@/lib/main-trade-profit-factor"
import { prepareStageLastNTape, selectStageLastNWindow, stageLastNLaneKey, stageLastNRetention } from "@/lib/stage-last-n-lineage"
import { engineAxisSets, engineBlockSets, type EngineBlockSetOptions } from "@/lib/trade-simulation/block-axis-variants"
import { profitFactor, winRatePct, type ProfitFactorValue } from "@/lib/stats-canonical"
import {
  blockPrefix,
  blockRequired,
  evaluateBlocks,
  settledBlockProfitFactorFloor,
  type BlockPolicy,
  type Polarity,
} from "@/shared/cts-lastn/blocks"

/**
 * Paper scoring for the trade-window sim.
 *
 * Each coordinate (symbol|type|direction, the Base gate's bucket) has one causal
 * tape of Base-admitted closes. The indication rule stays on the trade, but it
 * does not split the tape: a per-rule split is shorter than the minimum
 * Long+Short+Last window. A stage is entered only after the previous stage
 * passed. Its own window is only the closes that passed the previous stage, so a
 * new stage starts empty. Too few own closes is not evaluated and does not pass:
 * no ancestor tape is borrowed. Passing any one policy passes
 * the stage. This is not the engine's private ring per policy path. Closes here
 * have no drawdown minutes, so the drawdown-time gate is not applied. A block the
 * policy validates is admitted and is not rejected again because a negative Last
 * pulls the combined profit factor down. No orders.
 */
export const LAST_N_PAPER_MODEL =
  "Shared causal tape per symbol|type|direction and, when the config carries one, its own take-profit. A stage runs only after the previous stage passed. Its minimum is that set's take-profit ladder, not one global ladder. Its own window is only closes that passed the previous stage, so it starts empty; too few own closes is not evaluated and does not pass, and no ancestor tape is borrowed. One pass among the stage policies admits the trade. A block the policy validates is not rejected again because a negative Last pulls the combined profit factor down. Drawdown time is not on these closes. No orders."

export interface LastNScoreTrade {
  symbol: string
  type: string
  direction: string
  rule: string
  entryTime: number
  exitTime: number
  netPct: number
  booked: boolean
  /**
   * The Base Set this trade belongs to. Live keeps one Set per configuration (symbol, indication config,
   * strategy, timeframe, direction). Absent: symbol|type|direction.
   */
  coordinate?: string
  /** Market-price take-profit in percent. One step is 0.1%. The stage ladder is calculated from this distance. */
  takeProfit?: number
  /**
   * First time the open position's mark was above 1 (active and valid). A lane's new Set takes the position at
   * that moment if the lane is valid then. Null: never valid while open, so it joins no new Set. Absent: the
   * entry time is used.
   */
  validAt?: number | null
  /**
   * A fresh order opened when the position joined (validAt), with the same exits from that price and the cost once.
   * What a Real/Live order opened at the join earns. Absent: no replay inside the tape. Known only at joinExitTime,
   * which is usually later than this position's own exitTime.
   */
  joinNetPct?: number
  joinExitTime?: number
  /** From the join price to this position's own close, cost once: what a lane Set books. Known at exitTime. */
  laneNetPct?: number
}

export interface LastNCellScore {
  block: "last" | "short" | "long"
  count: number
  polarity: Polarity | null
  policies: number
  bookedPassed: number
  bookedNetUsd: number
  bookedWinRatePct: number | null
  bookedProfitFactor: ProfitFactorValue
  qualifiedEvaluations: number
}

export interface LastNStageScore {
  stage: LastNStage
  choices: number
  decisions: number
  entered: number
  bookedEntered: number
  bookedPassed: number
  bookedNetUsd: number
  bookedWinRatePct: number | null
  bookedProfitFactor: ProfitFactorValue
  policyEvaluations: number
  qualifiedEvaluations: number
  failedEvaluations: number
  /** Block passed, then the window PositionCost ratio was under this stage's minimum. */
  blockQualifiedStageRejected: number
  insufficientEvaluations: number
  unknownEvaluations: number
  policiesQualifiedAtLeastOnce: number
  /** Coordinate × policy pairs that validated and therefore continue. */
  continuedLaneSets: number
  /** Lowest and mean PositionCost ratio of the windows that cleared this stage. Both are at or above that set's own minimum. */
  evalMinRatio: number | null
  evalMeanRatio: number | null
  /** Floors actually applied. They differ when configs carry different take-profits. */
  appliedFloorMin: number | null
  appliedFloorMax: number | null
  policiesQualifiedOnAnyFinalTape: number
  meanQualifyingPoliciesOnFinalTape: number
  meanQualifyingPoliciesWhenEntered: number
  last: LastNCellScore[]
  short: LastNCellScore[]
  long: LastNCellScore[]
}

export interface LastNWindowScore {
  model: string
  coordinateKey: string
  coordinates: number
  /** Coordinates whose full tape is at least the shortest / longest policy. */
  coordinatesReachingMinWindow: number
  coordinatesReachingMaxWindow: number
  minWindow: number
  maxWindow: number
  choicesPerStage: number
  grid: {
    long: number[]
    short: number[]
    minimal: number[]
    shortPolarity: Polarity[]
    minimalPolarity: Polarity[]
  }
  stages: LastNStageScore[]
}

interface Acc {
  passed: number
  wins: number
  losses: number
  gp: number
  gl: number
  qualifiedEvaluations: number
}

function emptyAcc(): Acc {
  return { passed: 0, wins: 0, losses: 0, gp: 0, gl: 0, qualifiedEvaluations: 0 }
}

function addPass(acc: Acc, netPct: number, stakeUsd: number) {
  acc.passed++
  const usd = netPct * stakeUsd / 100
  if (usd > 0) { acc.wins++; acc.gp += usd }
  else if (usd < 0) { acc.losses++; acc.gl += -usd }
}

function finish(acc: Acc, policies: number, block: LastNCellScore["block"], count: number, polarity: Polarity | null): LastNCellScore {
  return {
    block,
    count,
    polarity,
    policies,
    bookedPassed: acc.passed,
    bookedNetUsd: Math.round((acc.gp - acc.gl) * 10000) / 10000,
    bookedWinRatePct: winRatePct(acc.wins, acc.losses),
    bookedProfitFactor: profitFactor(acc.gp, acc.gl),
    qualifiedEvaluations: acc.qualifiedEvaluations,
  }
}

type PolicyState = "qualified" | "failed" | "insufficient" | "unknown" | "rejected"

/** The live stage gates (StrategyCoordinator METRICS): Base keeps drawdown open, later stages cap the drawdown ratio. */
function liveStageMetrics(stage: LastNStage, floor: number) {
  return stage === "base"
    ? { minProfitFactor: floor, maxDrawdownTime: 999999, maxDrawdownRatio: 0 }
    : { minProfitFactor: floor, maxDrawdownTime: 240, maxDrawdownRatio: DDR_DEFAULT_MAX }
}

/**
 * One parent tape judged by the engine's own lane functions: `prepareStageLastNTape` (blocks, auto-PF floor held by
 * the lifetime close count, the PositionCost ratio) and `selectStageLastNWindow` (stage minimum, drawdown time and
 * drawdown ratio), then the coordinator's `ratio > 1 && ratio >= stage minimum`. Closes from bars carry no drawdown
 * time, so that gate never binds here.
 */
function liveLaneStates(
  newestFirst: readonly number[],
  policies: readonly BlockPolicy[],
  floor: number,
  stage: LastNStage,
  positionCostPct: number,
  /** Holds the auto-PF floor per parent like the engine; undefined recalculates on every call. */
  calibrationKey: string | undefined,
  retention: number,
): { states: PolicyState[]; ratios: number[] } {
  const n = Math.min(newestFirst.length, retention)
  const records = new Array<string>(n)
  for (let i = 0; i < n; i++) records[i] = `${newestFirst[i]}|0|0|${newestFirst[i]}|${positionCostPct}`
  const tape = prepareStageLastNTape(records, floor, calibrationKey, newestFirst.length)
  const tapes = new Map([["parent", tape]])
  const metrics = liveStageMetrics(stage, floor)
  const states = new Array<PolicyState>(policies.length)
  const ratios = new Array<number>(policies.length).fill(0)
  for (let i = 0; i < policies.length; i++) {
    const decision = tape(policies[i], floor)
    if (decision.state === "insufficient" || decision.state === "unknown" || decision.state === "failed") {
      states[i] = decision.state
      continue
    }
    const selection = selectStageLastNWindow(["parent"], tapes, policies[i], metrics)
    if (!selection) { states[i] = "rejected"; continue }
    const ratio = selection.stats.positionCostRatio
    ratios[i] = ratio
    states[i] = ratio > 1 && ratio + 1e-9 >= floor ? "qualified" : "rejected"
  }
  return { states, ratios }
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000
}

function groupKey(trade: LastNScoreTrade): string {
  const takeProfit = Number(trade.takeProfit)
  const suffix = Number.isFinite(takeProfit) && takeProfit > 0 ? `|tp${round4(takeProfit)}` : ""
  return `${trade.coordinate || `${trade.symbol}|${trade.type}|${trade.direction}`}${suffix}`
}

/** The same live lane decision for the window scorer: no separate copy of the rules. */
function scanPolicies(
  newestFirst: readonly number[],
  policies: readonly BlockPolicy[],
  stagePf: number,
  positionCostPct: number,
  ratios: { [index: number]: number } | undefined,
  stage: LastNStage,
): PolicyState[] {
  const { states, ratios: live } = liveLaneStates(newestFirst, policies, stagePf, stage, positionCostPct,
    undefined, Math.max(stageLastNRetention(policies), newestFirst.length))
  if (ratios) for (let i = 0; i < live.length; i++) if (states[i] === "qualified") ratios[i] = live[i]
  return states
}

/** Insert a close at its exit-time position (ties keep arrival order). */
export function insertCloseByExit<T extends { exitTime: number }>(closes: T[], close: T): void {
  let index = closes.length
  while (index > 0 && closes[index - 1].exitTime > close.exitTime) index--
  if (index === closes.length) closes.push(close)
  else closes.splice(index, 0, close)
}

function toNewest(rows: readonly { netPct: number }[]): number[] {
  const newestFirst = new Array<number>(rows.length)
  for (let i = 0; i < rows.length; i++) newestFirst[i] = rows[rows.length - 1 - i].netPct
  return newestFirst
}

interface CellDef {
  block: LastNCellScore["block"]
  count: number
  polarity: Polarity | null
  indexes: number[]
}

function cellDefs(policies: readonly BlockPolicy[], block: LastNCellScore["block"]): CellDef[] {
  const map = new Map<string, CellDef>()
  policies.forEach((policy, index) => {
    const count = block === "last" ? policy.minimal : block === "short" ? policy.short : policy.long
    const polarity = block === "last" ? policy.minimalPolarity : block === "short" ? policy.shortPolarity : null
    const key = `${count}|${polarity ?? ""}`
    let cell = map.get(key)
    if (!cell) {
      cell = { block, count, polarity, indexes: [] }
      map.set(key, cell)
    }
    cell.indexes.push(index)
  })
  return [...map.values()].sort((a, b) => a.count - b.count || String(a.polarity).localeCompare(String(b.polarity)))
}

function uniqueSorted(values: readonly number[]): number[] {
  return [...new Set(values)].sort((a, b) => a - b)
}

function uniquePolarity(values: readonly Polarity[]): Polarity[] {
  const present = new Set(values)
  return (["positive", "negative"] as const).filter(value => present.has(value))
}

export function scoreLastNStageWindow(input: {
  trades: readonly LastNScoreTrade[]
  policies: readonly BlockPolicy[]
  stages?: readonly LastNStage[]
  stagePf: Readonly<Record<LastNStage, number>>
  positionCostPct: number
  stakeUsd: number
}): LastNWindowScore {
  const stages = input.stages ?? LAST_N_STAGES
  const policies = input.policies
  const groups = new Map<string, LastNScoreTrade[]>()
  let usesTakeProfit = false
  for (const trade of input.trades) {
    if (Number(trade.takeProfit) > 0) usesTakeProfit = true
    const key = groupKey(trade)
    const list = groups.get(key)
    if (list) list.push(trade)
    else groups.set(key, [trade])
  }

  const ever = stages.map(() => new Uint8Array(policies.length))
  const finals = stages.map(() => new Uint8Array(policies.length))
  const finalCounts = stages.map(() => 0)
  const stageAcc = stages.map(() => emptyAcc())
  const entered = stages.map(() => 0)
  const bookedEntered = stages.map(() => 0)
  const decisions = stages.map(() => 0)
  const policyEvaluations = stages.map(() => 0)
  const qualifiedEvaluations = stages.map(() => 0)
  const failedEvaluations = stages.map(() => 0)
  const blockQualifiedStageRejected = stages.map(() => 0)
  const insufficientEvaluations = stages.map(() => 0)
  const unknownEvaluations = stages.map(() => 0)
  const cellLists = stages.map(() => ({
    last: cellDefs(policies, "last"),
    short: cellDefs(policies, "short"),
    long: cellDefs(policies, "long"),
  }))
  const cellAcc = stages.map((_, stageIndex) => {
    const lists = cellLists[stageIndex]
    return {
      last: lists.last.map(() => emptyAcc()),
      short: lists.short.map(() => emptyAcc()),
      long: lists.long.map(() => emptyAcc()),
    }
  })
  const policyCell = stages.map((_, stageIndex) => {
    const lists = cellLists[stageIndex]
    const last = new Int16Array(policies.length).fill(-1)
    const short = new Int16Array(policies.length).fill(-1)
    const long = new Int16Array(policies.length).fill(-1)
    lists.last.forEach((cell, cellIndex) => { for (const policyIndex of cell.indexes) last[policyIndex] = cellIndex })
    lists.short.forEach((cell, cellIndex) => { for (const policyIndex of cell.indexes) short[policyIndex] = cellIndex })
    lists.long.forEach((cell, cellIndex) => { for (const policyIndex of cell.indexes) long[policyIndex] = cellIndex })
    return { last, short, long }
  })

  const continued = stages.map(() => new Set<string>())
  const evalSum = stages.map(() => 0)
  const evalCount = stages.map(() => 0)
  const evalMin = stages.map(() => Number.POSITIVE_INFINITY)
  const floorMin = stages.map(() => Number.POSITIVE_INFINITY)
  const floorMax = stages.map(() => 0)
  const floorSeen = stages.map(() => false)
  let coordinate = 0
  for (const list of groups.values()) {
    const coordinateId = coordinate++
    list.sort((a, b) => a.entryTime - b.entryTime || a.exitTime - b.exitTime)
    const floors = stageFloorsForTakeProfit(list[0]?.takeProfit, input.stagePf)
    if (list.length > 0) {
      for (let stageIndex = 0; stageIndex < stages.length; stageIndex++) {
        const floor = floors[stages[stageIndex]]
        if (floor < floorMin[stageIndex]) floorMin[stageIndex] = floor
        if (floor > floorMax[stageIndex]) floorMax[stageIndex] = floor
        floorSeen[stageIndex] = true
      }
    }
    // Closes are kept in exit-time order (the order they became known), so the
    // newest-N window is the N most recent exits, not the N latest entries.
    const closes: Array<{ exitTime: number; netPct: number; passed: boolean[] }> = []
    for (const trade of list) {
      const visible: typeof closes = []
      for (const close of closes) if (close.exitTime <= trade.entryTime) visible.push(close)
      const passed: boolean[] = []
      let open = true
      for (let stageIndex = 0; stageIndex < stages.length; stageIndex++) {
        decisions[stageIndex]++
        if (!open) { passed[stageIndex] = false; continue }
        entered[stageIndex]++
        if (trade.booked) bookedEntered[stageIndex]++
        const stagePf = floors[stages[stageIndex]]
        const ownRatios = new Float64Array(policies.length)
        const ownRows = stageIndex === 0 ? visible : visible.filter(close => close.passed[stageIndex - 1])
        const ownStates = scanPolicies(toNewest(ownRows), policies, stagePf, input.positionCostPct, ownRatios, stages[stageIndex])
        // A new stage is fed only by closes that passed the previous one. While it
        // has too few, it is not evaluated and does not pass.
        const states = ownStates
        const qualified: number[] = []
        for (let policyIndex = 0; policyIndex < states.length; policyIndex++) {
          const state = states[policyIndex]
          if (state === "qualified") {
            qualified.push(policyIndex)
            continued[stageIndex].add(`${coordinateId}:${policyIndex}`)
            const ratio = ownRatios[policyIndex]
            evalSum[stageIndex] += ratio
            evalCount[stageIndex]++
            if (ratio < evalMin[stageIndex]) evalMin[stageIndex] = ratio
          }
          else if (state === "failed") failedEvaluations[stageIndex]++
          else if (state === "rejected") blockQualifiedStageRejected[stageIndex]++
          else if (state === "unknown") unknownEvaluations[stageIndex]++
          else insufficientEvaluations[stageIndex]++
        }
        policyEvaluations[stageIndex] += policies.length
        qualifiedEvaluations[stageIndex] += qualified.length
        const ok = qualified.length > 0
        passed[stageIndex] = ok
        if (!ok) { open = false; continue }
        const seenLast = new Set<number>()
        const seenShort = new Set<number>()
        const seenLong = new Set<number>()
        for (const policyIndex of qualified) {
          ever[stageIndex][policyIndex] = 1
          seenLast.add(policyCell[stageIndex].last[policyIndex])
          seenShort.add(policyCell[stageIndex].short[policyIndex])
          seenLong.add(policyCell[stageIndex].long[policyIndex])
          cellAcc[stageIndex].last[policyCell[stageIndex].last[policyIndex]].qualifiedEvaluations++
          cellAcc[stageIndex].short[policyCell[stageIndex].short[policyIndex]].qualifiedEvaluations++
          cellAcc[stageIndex].long[policyCell[stageIndex].long[policyIndex]].qualifiedEvaluations++
        }
        if (trade.booked) {
          addPass(stageAcc[stageIndex], trade.netPct, input.stakeUsd)
          for (const cellIndex of seenLast) addPass(cellAcc[stageIndex].last[cellIndex], trade.netPct, input.stakeUsd)
          for (const cellIndex of seenShort) addPass(cellAcc[stageIndex].short[cellIndex], trade.netPct, input.stakeUsd)
          for (const cellIndex of seenLong) addPass(cellAcc[stageIndex].long[cellIndex], trade.netPct, input.stakeUsd)
        }
      }
      insertCloseByExit(closes, { exitTime: trade.exitTime, netPct: trade.netPct, passed })
    }
    for (let stageIndex = 0; stageIndex < stages.length; stageIndex++) {
      const ownRatios = new Float64Array(policies.length)
      const stagePf = floors[stages[stageIndex]]
      const ownRows = stageIndex === 0 ? closes : closes.filter(close => close.passed[stageIndex - 1])
      const states = scanPolicies(toNewest(ownRows), policies, stagePf, input.positionCostPct, ownRatios, stages[stageIndex])
      for (let policyIndex = 0; policyIndex < states.length; policyIndex++) {
        if (states[policyIndex] !== "qualified") continue
        finalCounts[stageIndex]++
        finals[stageIndex][policyIndex] = 1
      }
    }
  }

  const minWindow = policies.reduce((min, policy) => Math.min(min, blockRequired(policy)), Number.POSITIVE_INFINITY)
  const maxWindow = policies.reduce((max, policy) => Math.max(max, blockRequired(policy)), 0)
  let coordinatesReachingMinWindow = 0
  let coordinatesReachingMaxWindow = 0
  for (const list of groups.values()) {
    if (list.length >= minWindow) coordinatesReachingMinWindow++
    if (list.length >= maxWindow) coordinatesReachingMaxWindow++
  }
  const coordinates = groups.size
  return {
    model: LAST_N_PAPER_MODEL,
    coordinateKey: usesTakeProfit ? "symbol|type|direction|takeProfit" : "symbol|type|direction",
    coordinates,
    coordinatesReachingMinWindow,
    coordinatesReachingMaxWindow,
    minWindow: Number.isFinite(minWindow) ? minWindow : 0,
    maxWindow,
    choicesPerStage: policies.length,
    grid: {
      long: uniqueSorted(policies.map(policy => policy.long)),
      short: uniqueSorted(policies.map(policy => policy.short)),
      minimal: uniqueSorted(policies.map(policy => policy.minimal)),
      shortPolarity: uniquePolarity(policies.map(policy => policy.shortPolarity)),
      minimalPolarity: uniquePolarity(policies.map(policy => policy.minimalPolarity)),
    },
    stages: stages.map((stage, stageIndex) => {
      const acc = stageAcc[stageIndex]
      const lists = cellLists[stageIndex]
      const cells = cellAcc[stageIndex]
      let everCount = 0
      let finalAny = 0
      for (let i = 0; i < policies.length; i++) {
        everCount += ever[stageIndex][i]
        finalAny += finals[stageIndex][i]
      }
      const qualified = qualifiedEvaluations[stageIndex]
      return {
        stage,
        choices: policies.length,
        decisions: decisions[stageIndex],
        entered: entered[stageIndex],
        bookedEntered: bookedEntered[stageIndex],
        bookedPassed: acc.passed,
        bookedNetUsd: Math.round((acc.gp - acc.gl) * 10000) / 10000,
        bookedWinRatePct: winRatePct(acc.wins, acc.losses),
        bookedProfitFactor: profitFactor(acc.gp, acc.gl),
        policyEvaluations: policyEvaluations[stageIndex],
        qualifiedEvaluations: qualified,
        failedEvaluations: failedEvaluations[stageIndex],
        blockQualifiedStageRejected: blockQualifiedStageRejected[stageIndex],
        insufficientEvaluations: insufficientEvaluations[stageIndex],
        unknownEvaluations: unknownEvaluations[stageIndex],
        policiesQualifiedAtLeastOnce: everCount,
        continuedLaneSets: continued[stageIndex].size,
        evalMinRatio: evalCount[stageIndex] > 0 ? Math.round(evalMin[stageIndex] * 10000) / 10000 : null,
        evalMeanRatio: evalCount[stageIndex] > 0 ? Math.round((evalSum[stageIndex] / evalCount[stageIndex]) * 10000) / 10000 : null,
        appliedFloorMin: floorSeen[stageIndex] ? round4(floorMin[stageIndex]) : null,
        appliedFloorMax: floorSeen[stageIndex] ? round4(floorMax[stageIndex]) : null,
        policiesQualifiedOnAnyFinalTape: finalAny,
        meanQualifyingPoliciesOnFinalTape: coordinates > 0 ? Math.round((finalCounts[stageIndex] / coordinates) * 100) / 100 : 0,
        meanQualifyingPoliciesWhenEntered: entered[stageIndex] > 0
          ? Math.round((qualified / entered[stageIndex]) * 100) / 100
          : 0,
        last: lists.last.map((cell, index) => finish(cells.last[index], cell.indexes.length, "last", cell.count, cell.polarity)),
        short: lists.short.map((cell, index) => finish(cells.short[index], cell.indexes.length, "short", cell.count, cell.polarity)),
        long: lists.long.map((cell, index) => finish(cells.long[index], cell.indexes.length, "long", cell.count, cell.polarity)),
      }
    }),
  }
}

/**
 * Live stage order. Every lane (one policy on one Set) is evaluated causally, at
 * each entry, on the closed results of its Set that were known then. A lane with
 * fewer closes than its window is not evaluated. A lane that validates (block
 * pass, window above 1 and at the stage minimum) becomes a new Set for the next
 * stage. That new Set starts empty and is filled only with the entries this lane
 * took while it was valid, its active-valid positions, which close later. The
 * next stage evaluates that Set from new on its own closes. No earlier tape, no
 * copy of the window that cleared, and no entry the lane took while invalid.
 */
export const LAST_N_LIVE_PROGRESS_MODEL =
  "Each lane is evaluated at every entry on its Set's closes known then; too few closes is not evaluated. A lane that validates above 1 and at the stage minimum becomes a new Set. That Set starts empty and is filled only with the entries the lane took while valid, which close later. The next stage evaluates it from new on those closes: no earlier tape, no copy of the window that cleared."

export interface LastNLaneSample {
  setKey: string
  stage: LastNStage
  coordinate: string
  entries: number
  bookedEntries: number
  bookedNetPct: number
  bookedProfitFactor: ProfitFactorValue
  positionCostRatio: number
  /** Newest-first nets of the window that last validated this lane. */
  window: number[]
}

export interface LastNStageProgress {
  stage: LastNStage
  policies: number
  parents: number
  laneSets: number
  laneEntries: number
  uniqueBookedTrades: number
  bookedNetUsd: number
  bookedProfitFactor: ProfitFactorValue
  bookedWinRatePct: number | null
  qualifiedEvaluations: number
  failedEvaluations: number
  /** Block passed, then the window PositionCost ratio was under the stage minimum. */
  rejectedEvaluations: number
  insufficientEvaluations: number
  /** Always 0. A new Set is never evaluated on an ancestor tape. Kept for report readers. */
  bootstrappedEvaluations: number
  lanesClearingPositionCost: number
  /** Lowest and mean PositionCost ratio of the windows that cleared this stage. */
  evalMinRatio: number | null
  evalMeanRatio: number | null
  /** Floors actually applied. A set with its own take-profit is not judged on another set's ladder. */
  appliedFloorMin: number | null
  appliedFloorMax: number | null
  /** New lane Sets are created with no entries. All of them start empty; this counts them. */
  setsCreatedEmpty?: number
  /** Lane Sets holding no still-open position at the end of the tape. */
  setsStillEmpty?: number
  /** Still-open positions a lane took while it was valid, written into its new Set. */
  entriesFilledOpen?: number
  /** Closed window rows the previous model would have copied into these Sets. None are copied now. */
  entriesCopiedBefore?: number
  /** Distinct open orders written into the new Sets, and their mark-to-market profit factor. */
  openOrders?: number
  openProfitFactor?: ProfitFactorValue
  openNetPct?: number
  /** Opens left out because their profit factor was not above 1. */
  opensDroppedLowPf?: number
  openMinRatio?: number | null
  /**
   * Booked closes of every lane, per Last-N policy (long/short polarity/last polarity), split at `splitAt`
   * when given: the first half selects, the second half validates.
   */
  /** Lane Sets of this stage whose entries are identical to another lane of the same parent (duplicates). */
  duplicateLaneSets?: number
  /** Positions the edge gate kept out of every lane. */
  edgeGated?: number
  byPolicy?: Record<string, { first: { n: number; gp: number; gl: number }; second: { n: number; gp: number; gl: number } }>
  /** Every lane Set's own position (no de-duplication across lanes), volume-weighted. */
  setBook?: { positions: number; netUsd: number; profitFactor: ProfitFactorValue }
  /** Variant Sets created at this stage (Axis at Main, Block at Real) and their volume-weighted positions. */
  variantBooks?: Record<"axis" | "block", { sets: number; positions: number; netUsd: number; profitFactor: ProfitFactorValue }>
}

export interface LastNAdmittedTrade {
  stage: LastNStage
  symbol: string
  type: string
  direction: string
  rule: string
  entryTime: number
  exitTime: number
  netPct: number
  /** Fresh order from the join (see LastNScoreTrade.joinNetPct). */
  joinNetPct?: number
  joinExitTime?: number
  /** When it joined this stage's Set (first valid mark). */
  validAt?: number | null
  lanes: number
}

export interface LastNLaneEntryDiff {
  stage: LastNStage
  setKey: string
  /** Closed rows the old Set copied in. The new Set does not have these. */
  beforeClosed: number
  createdEntries: 0
  /** Still-open positions above 1 taken while the lane was valid. */
  filled: number
  droppedLowPf: number
  filledRatios: number[]
}

export interface LastNLiveProgress {
  model: string
  coordinateKey: string
  coordinates: number
  stages: LastNStageProgress[]
  admitted: LastNAdmittedTrade[]
  sampleLanes: LastNLaneSample[]
  laneDiffs?: LastNLaneEntryDiff[]
}

interface ProgressClose {
  id: number
  symbol: string
  type: string
  direction: string
  rule: string
  entryTime: number
  exitTime: number
  netPct: number
  booked: boolean
  /** PositionCost ratio of an open mark. Above 1 is a valid open. Closed history has none. */
  profitFactor?: number
  /** When the position became active and valid (mark above 1). Null: never. */
  validAt: number | null
  joinNetPct?: number
  joinExitTime?: number
  laneNetPct?: number
  /** Volume multiplier of this Set's position (Block 1 + C x ratio x step, Axis the Pos-Count ratio). Booked PnL scales by it; Last-N evaluates the unscaled percent, like the engine's result rings. */
  volume?: number
}

interface ProgressParent {
  /** Positions this Set holds that are still open at the end of the tape. Never evaluated. */
  open: ProgressClose[]
  setKey: string
  coordinate: string
  /** PositionCost multiple this Set was stamped with. 0 keeps the shared fallback ladder. */
  takeProfit: number
  /** This Set's own stage ladder. Children keep it; the floor rises, the take-profit does not. */
  floors: Readonly<Record<LastNStage, number>>
  /** Exit-sorted closes of this Set. A lane's Set holds only the entries it took while valid. */
  closes: ProgressClose[]
  /** PositionCost ratio when the lane first validated. Absent on the raw coordinate. */
  validatedRatio?: number
}

function visibleEnd(closes: readonly { exitTime: number }[], entryTime: number): number {
  let lo = 0
  let hi = closes.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (closes[mid].exitTime <= entryTime) lo = mid + 1
    else hi = mid
  }
  return lo
}

function newestNets(closes: readonly { netPct: number }[], end: number): number[] {
  const nets = new Array<number>(end)
  for (let i = 0; i < end; i++) nets[i] = closes[end - 1 - i].netPct
  return nets
}

function windowRatio(nets: readonly number[], positionCostPct: number): number {
  if (nets.length === 0) return 0
  let sum = 0
  for (const net of nets) sum += movePctToMainTradePfRatio(net, positionCostPct)
  return sum / nets.length
}

/** Post-stage progress: validated lanes continue as Sets with their own entries. */
export function progressLastNLanes(input: {
  trades: readonly LastNScoreTrade[]
  policiesByStage: Readonly<Partial<Record<LastNStage, readonly BlockPolicy[]>>>
  stages?: readonly LastNStage[]
  stagePf: Readonly<Record<LastNStage, number>>
  positionCostPct: number
  stakeUsd: number
  /**
   * Positions still open at the end of the tape (netPct is the mark). A lane's
   * new Set takes one only if that lane was valid at its entry, like any other
   * entry. An open position is never a close, so it is never evaluated.
   */
  openPositions?: readonly LastNScoreTrade[]
  /** Entry time that splits the per-policy books into a selection and a validation half. */
  splitAt?: number
  /**
   * What a stage Set records for a joined position. "join": the move from the price it joined at to its own close
   * (laneNetPct), as the engine's ledger books it; a position without one is not recorded. "entry": the whole move
   * from the Base entry, the ledger before 24 Dec 2026, which credits a lane with profit made before the join.
   */
  recordFrom?: "entry" | "join"
  /**
   * Edge gate: a position joins a lane only if its stage Set's lifetime closes known then (every close, not only the
   * Last-N window) hold PF >= minPf with at least minSamples. The config keeps its edge or takes nothing.
   */
  edgeGate?: { minSamples: number; minPf: number; stages?: readonly LastNStage[] }
  /** Each stage's Long mode (`stageLongMode`): with "inherit"/"both" a parent evaluates only its Base lane's Long. */
  longModeByStage?: Readonly<Partial<Record<LastNStage, StageBlockPolicy["longMode"]>>>
  /**
   * Variant Sets where the engine creates them: Axis from every Main Set (expandAxisSets), Block counts from every
   * Real Set (buildIndependentBlockCountOverlaysForReal). Each variant Set then gets its own lanes at later stages.
   */
  variants?: {
    axis?: { performingOnly: boolean; axisMinProfitFactor: number }
    block?: Omit<EngineBlockSetOptions, "stageMinimum" | "normalProfitFactor" | "positionCostPct"> & {
      /** Keep only the best Block count of a Real Set (highest own PF), not every count. */
      bestOnly?: boolean
      /** A Block Set validates only with its own PF at the stage floor (true) instead of just above 1. */
      floorGate?: boolean
    }
  }
}): LastNLiveProgress {
  const stages = input.stages ?? LAST_N_STAGES
  const groups = new Map<string, { closes: ProgressClose[]; takeProfit: number }>()
  let usesTakeProfit = false
  let nextId = 1
  for (const trade of input.trades) {
    const takeProfit = Number(trade.takeProfit)
    const hasTakeProfit = Number.isFinite(takeProfit) && takeProfit > 0
    if (hasTakeProfit) usesTakeProfit = true
    const key = groupKey(trade)
    const close: ProgressClose = {
      id: nextId++,
      symbol: trade.symbol,
      type: trade.type,
      direction: trade.direction,
      rule: trade.rule,
      entryTime: trade.entryTime,
      exitTime: trade.exitTime,
      netPct: trade.netPct,
      booked: trade.booked,
      validAt: trade.validAt === undefined ? trade.entryTime : trade.validAt,
      ...(Number.isFinite(trade.joinNetPct) ? { joinNetPct: trade.joinNetPct } : {}),
      ...(Number.isFinite(trade.joinExitTime) ? { joinExitTime: trade.joinExitTime } : {}),
      ...(Number.isFinite(trade.laneNetPct) ? { laneNetPct: trade.laneNetPct } : {}),
    }
    const group = groups.get(key)
    if (group) group.closes.push(close)
    else groups.set(key, { closes: [close], takeProfit: hasTakeProfit ? takeProfit : 0 })
  }
  for (const group of groups.values()) {
    group.closes.sort((a, b) => a.exitTime - b.exitTime || a.entryTime - b.entryTime)
  }
  const fillFromOpen = input.openPositions != null
  const openByCoordinate = new Map<string, ProgressClose[]>()
  if (fillFromOpen) {
    for (const trade of input.openPositions ?? []) {
      const key = groupKey(trade)
      const close: ProgressClose = {
        id: nextId++,
        symbol: trade.symbol,
        type: trade.type,
        direction: trade.direction,
        rule: trade.rule,
        entryTime: trade.entryTime,
        exitTime: trade.exitTime,
        netPct: trade.netPct,
        booked: false,
        profitFactor: movePctToMainTradePfRatio(trade.netPct, input.positionCostPct),
        validAt: trade.validAt === undefined ? trade.entryTime : trade.validAt,
      }
      const list = openByCoordinate.get(key)
      if (list) list.push(close)
      else openByCoordinate.set(key, [close])
    }
  }

  let parents: ProgressParent[] = []
  for (const [coordinate, group] of groups) {
    parents.push({
      setKey: coordinate,
      coordinate,
      takeProfit: group.takeProfit,
      floors: stageFloorsForTakeProfit(group.takeProfit > 0 ? group.takeProfit : undefined, input.stagePf),
      closes: group.closes,
      open: openByCoordinate.get(coordinate) ?? [],
    })
  }

  const stageRows: LastNStageProgress[] = []
  const admitted: LastNAdmittedTrade[] = []
  const sampleLanes: LastNLaneSample[] = []
  const laneDiffs: LastNLaneEntryDiff[] = []

  for (const stage of stages) {
    const policies = input.policiesByStage[stage] ?? []
    const required = policies.map(policy => blockRequired(policy))
    // The closes the live tape reads for this stage's lanes (blocks plus the auto-PF calibration).
    const retention = stageLastNRetention(policies)
    const acc = emptyAcc()
    const setAcc = emptyAcc()
    const variantAcc = { axis: emptyAcc(), block: emptyAcc() }
    const variantSets = { axis: 0, block: 0 }
    const unique = new Map<number, LastNAdmittedTrade>()
    let laneSets = 0
    let laneEntries = 0
    let qualifiedEvaluations = 0
    let failedEvaluations = 0
    let rejectedEvaluations = 0
    let insufficientEvaluations = 0
    const bootstrappedEvaluations = 0
    let lanesClearingPositionCost = 0
    let setsCreatedEmpty = 0
    let setsStillEmpty = 0
    let entriesFilledOpen = 0
    let entriesCopiedBefore = 0
    const seenOpen = new Map<number, number>()
    const droppedLowPf = new Set<number>()
    let openMinRatio = Number.POSITIVE_INFINITY
    let evalSum = 0
    let evalCount = 0
    let evalMin = Number.POSITIVE_INFINITY
    let floorMin = Number.POSITIVE_INFINITY
    let floorMax = 0
    let floorSeen = false
    const nextParents: ProgressParent[] = []
    const samples: LastNLaneSample[] = []
    const splitAt = input.splitAt ?? Number.POSITIVE_INFINITY
    let duplicateLaneSets = 0
    let edgeGated = 0
    const policyNames = policies.map((policy) => `${policy.long}/${policy.short}${policy.shortPolarity === "negative" ? "n" : "p"}/${policy.minimal}${policy.minimalPolarity === "negative" ? "n" : "p"}`)
    const byPolicy: NonNullable<LastNStageProgress["byPolicy"]> = {}
    for (const name of policyNames) byPolicy[name] ??= { first: { n: 0, gp: 0, gl: 0 }, second: { n: 0, gp: 0, gl: 0 } }

    for (const parent of parents) {
      if (policies.length === 0 || parent.closes.length === 0) continue
      const floor = parent.floors[stage]
      if (!(floor > 1)) continue
      if (floor < floorMin) floorMin = floor
      if (floor > floorMax) floorMax = floor
      floorSeen = true
      // Entries in the order they were taken. Each is judged on the closes known at its entry.
      const openIds = new Set(parent.open.map((position) => position.id))
      // Positions in the order they became active and valid. Each joins a lane's new Set at that moment, judged
      // on the parent's closes known then. A position never valid while open joins nothing.
      const byEntry = [...parent.closes, ...parent.open]
        .filter((position) => position.validAt !== null)
        .sort((a, b) => (a.validAt as number) - (b.validAt as number) || a.exitTime - b.exitTime)
      // A lane is judged on its stage's Set (this parent) at every entry. Its own closes are the next stage's tape.
      // Judging it on its own closes would freeze it: once they fail it takes no entry, so they never change.
      const lanes: Array<{ entries: ProgressClose[]; open: ProgressClose[]; firstRatio: number; lastWindow: number[]; snaps?: Map<number, number[]> } | undefined> =
        new Array(policies.length)
      const laneDropped = new Int32Array(policies.length)
      let cachedEnd = -1
      let nets: number[] = []
      let states: PolicyState[] = []
      let liveRatios: number[] = []
      // The lanes this parent evaluates, as the coordinator's lanePoliciesForParent picks them.
      const parentPolicies = new Set(lanePoliciesForParent(policies, input.longModeByStage?.[stage], stageLastNBaseLong(parent.setKey)))
      const gate = input.edgeGate && (!input.edgeGate.stages || input.edgeGate.stages.includes(stage)) ? input.edgeGate : null
      let gains: Float64Array | null = null
      let pains: Float64Array | null = null
      if (gate) {
        gains = new Float64Array(parent.closes.length + 1)
        pains = new Float64Array(parent.closes.length + 1)
        for (let i = 0; i < parent.closes.length; i++) {
          const net = parent.closes[i].netPct
          gains[i + 1] = gains[i] + (net > 0 ? net : 0)
          pains[i + 1] = pains[i] + (net < 0 ? -net : 0)
        }
      }
      for (const trade of byEntry) {
        const end = visibleEnd(parent.closes, trade.validAt as number)
        if (gate && gains && pains) {
          const lifetimePf = pains[end] > 0 ? gains[end] / pains[end] : gains[end] > 0 ? Infinity : 0
          if (end < gate.minSamples || lifetimePf < gate.minPf) { edgeGated++; continue }
        }
        if (end !== cachedEnd) {
          cachedEnd = end
          nets = newestNets(parent.closes, end)
          ;({ states, ratios: liveRatios } = liveLaneStates(nets, policies, floor, stage, input.positionCostPct, `sim:${stage}:${parent.setKey}`, retention))
        }
        for (let index = 0; index < policies.length; index++) {
          if (!parentPolicies.has(policies[index])) continue
          const state = states[index]
          if (state === "insufficient") { insufficientEvaluations++; continue }
          if (state === "failed" || state === "unknown") { failedEvaluations++; continue }
          if (state === "rejected") { rejectedEvaluations++; continue }
          const ratio = liveRatios[index]
          qualifiedEvaluations++
          evalSum += ratio
          evalCount++
          if (ratio < evalMin) evalMin = ratio
          const isOpen = openIds.has(trade.id)
          // An open position is active-valid only if its mark is already above 1, like the live fill.
          if (isOpen && !(Number(trade.profitFactor) > 1)) {
            droppedLowPf.add(trade.id)
            laneDropped[index]++
            continue
          }
          let lane = lanes[index]
          if (!lane) {
            lane = { entries: [], open: [], firstRatio: ratio, lastWindow: [] }
            lanes[index] = lane
            laneSets++
            lanesClearingPositionCost++
          }
          lane.lastWindow = nets.slice(0, required[index])
          // Axis reads the tape this Main Set was judged on, as known at the entry (its prevPos history).
          if (stage === "main" && input.variants?.axis) (lane.snaps ??= new Map()).set(trade.id, nets.slice(0, 12))
          if (isOpen) lane.open.push({ ...trade })
          else if (input.recordFrom !== "join") lane.entries.push({ ...trade })
          else if (Number.isFinite(trade.laneNetPct)) lane.entries.push({ ...trade, netPct: trade.laneNetPct as number })
        }
      }
      const signatures = new Set<string>()
      for (const lane of lanes) {
        if (!lane) continue
        const signature = lane.entries.map((entry) => entry.id).join(",") + "|" + lane.open.map((entry) => entry.id).join(",")
        if (signatures.has(signature)) duplicateLaneSets++
        else signatures.add(signature)
      }
      for (let index = 0; index < policies.length; index++) {
        const lane = lanes[index]
        if (!lane) continue
        const setKey = parent.setKey + stageLastNLaneKey("", stage, policies[index])
        laneEntries += lane.entries.length + lane.open.length
        if (fillFromOpen) {
          setsCreatedEmpty++
          entriesCopiedBefore += required[index]
          entriesFilledOpen += lane.open.length
          if (lane.open.length === 0) setsStillEmpty++
          for (const position of lane.open) {
            if (!seenOpen.has(position.id)) seenOpen.set(position.id, position.netPct)
            const mark = Number(position.profitFactor)
            if (mark < openMinRatio) openMinRatio = mark
          }
          const filledCount = laneDiffs.filter((row) => row.filled > 0).length
          if (lane.open.length > 0 ? filledCount < 8 : laneDiffs.length - filledCount < 4) {
            laneDiffs.push({
              stage,
              setKey,
              beforeClosed: required[index],
              createdEntries: 0,
              filled: lane.open.length,
              droppedLowPf: laneDropped[index],
              filledRatios: lane.open.slice(0, 6).map((position) => Math.round(Number(position.profitFactor) * 1000) / 1000),
            })
          }
        }
        let bookedNet = 0
        let bookedEntries = 0
        let wins = 0
        let losses = 0
        const policyBook = byPolicy[policyNames[index]]
        for (const trade of lane.entries) {
          if (!trade.booked) continue
          const half = trade.entryTime < splitAt ? policyBook.first : policyBook.second
          half.n++
          if (trade.netPct > 0) half.gp += trade.netPct
          else half.gl -= trade.netPct
          bookedEntries++
          bookedNet += trade.netPct
          if (trade.netPct > 0) wins += trade.netPct
          else if (trade.netPct < 0) losses += -trade.netPct
          // Every lane Set takes its own position: the per-Set book counts each one.
          if (trade.netPct !== 0) addPass(setAcc, trade.netPct * (trade.volume ?? 1), input.stakeUsd)
          const prior = unique.get(trade.id)
          if (prior) { prior.lanes++; continue }
          if (trade.netPct !== 0) addPass(acc, trade.netPct * (trade.volume ?? 1), input.stakeUsd)
          unique.set(trade.id, {
            stage,
            symbol: trade.symbol,
            type: trade.type,
            direction: trade.direction,
            rule: trade.rule,
            entryTime: trade.entryTime,
            exitTime: trade.exitTime,
            netPct: trade.netPct,
            ...(Number.isFinite(trade.joinNetPct) ? { joinNetPct: trade.joinNetPct } : {}),
            ...(Number.isFinite(trade.joinExitTime) ? { joinExitTime: trade.joinExitTime } : {}),
            validAt: trade.validAt,
            lanes: 1,
          })
        }
        const sample: LastNLaneSample = {
          setKey,
          stage,
          coordinate: parent.coordinate,
          entries: lane.entries.length + lane.open.length,
          bookedEntries,
          bookedNetPct: Math.round(bookedNet * 10000) / 10000,
          bookedProfitFactor: profitFactor(wins, losses),
          positionCostRatio: Math.round(lane.firstRatio * 10000) / 10000,
          window: lane.lastWindow,
        }
        if (bookedEntries > 0) {
          samples.push(sample)
          if (samples.length > 24) {
            samples.sort((a, b) => sampleRank(b) - sampleRank(a))
            samples.length = 12
          }
        }
        // A fresh Set: only this lane's active-valid entries, in exit order.
        const closes = lane.entries.slice().sort((a, b) => a.exitTime - b.exitTime || a.entryTime - b.entryTime)
        nextParents.push({
          setKey,
          coordinate: parent.coordinate,
          takeProfit: parent.takeProfit,
          floors: parent.floors,
          closes,
          open: lane.open,
          validatedRatio: lane.firstRatio,
        })

        // Variant Sets of this stage Set, where the engine creates them. Each is its own Set and position.
        const variantParents: Array<{ kind: "axis" | "block"; key: string; trades: ProgressClose[] }> = []
        const laneOpenIds = new Set(lane.open.map((trade) => trade.id))
        const variantOpenIds = new Set<number>()
        const copyAsVariant = (trade: ProgressClose, volume: number): ProgressClose => {
          const id = nextId++
          if (laneOpenIds.has(trade.id)) variantOpenIds.add(id)
          return { ...trade, id, volume }
        }
        if (stage === "main" && input.variants?.axis && lane.snaps) {
          const entries = [...lane.entries, ...lane.open].map((trade) => ({ trade, parentNewestFirst: lane.snaps!.get(trade.id) ?? [] }))
          const axisSets = engineAxisSets(entries, {
            inheritedProfitFactor: lane.firstRatio,
            axisMinProfitFactor: Math.max(floor, input.variants.axis.axisMinProfitFactor),
            performingOnly: input.variants.axis.performingOnly,
            positionCostPct: input.positionCostPct,
            direction: String(parent.closes[0]?.direction ?? lane.entries[0]?.direction ?? "long"),
          })
          for (const [key, set] of axisSets) {
            variantParents.push({ kind: "axis", key, trades: set.trades.map((trade) => copyAsVariant(trade, set.volume)) })
          }
        }
        if (stage === "real" && input.variants?.block) {
          const blockSets = engineBlockSets([...lane.entries, ...lane.open], {
            ...input.variants.block,
            stageMinimum: floor,
            normalProfitFactor: lane.firstRatio,
            positionCostPct: input.positionCostPct,
          })
          // A Block Set validates only with its PF above 1 (with floorGate: at the stage floor), like every stage Set.
          const blockMin = input.variants.block.floorGate ? Math.max(1, floor) : 1
          const passing = blockSets.filter((set) => set.profitFactor > blockMin)
          const kept = input.variants.block.bestOnly
            ? passing.sort((a, b) => b.profitFactor - a.profitFactor || a.count - b.count).slice(0, 1)
            : passing
          for (const set of kept) {
            variantParents.push({ kind: "block", key: `block:${set.count}`, trades: set.trades.map(({ trade, volume }) => copyAsVariant(trade, volume)) })
          }
        }
        for (const variant of variantParents) {
          variantSets[variant.kind]++
          const variantClosed: ProgressClose[] = []
          const variantOpen: ProgressClose[] = []
          for (const trade of variant.trades) {
            if (trade.booked) {
              const volumeNet = trade.netPct * (trade.volume ?? 1)
              if (trade.netPct !== 0) { addPass(acc, volumeNet, input.stakeUsd); addPass(setAcc, volumeNet, input.stakeUsd); addPass(variantAcc[variant.kind], volumeNet, input.stakeUsd) }
              unique.set(trade.id, { stage, symbol: trade.symbol, type: trade.type, direction: trade.direction, rule: `${trade.rule}#${variant.key}`, entryTime: trade.entryTime, exitTime: trade.exitTime, netPct: volumeNet, ...(Number.isFinite(trade.joinNetPct) ? { joinNetPct: (trade.joinNetPct as number) * (trade.volume ?? 1) } : {}), validAt: trade.validAt, lanes: 1 })
            }
            if (variantOpenIds.has(trade.id)) variantOpen.push(trade)
            else variantClosed.push(trade)
          }
          nextParents.push({
            setKey: `${setKey}#${variant.key}`,
            coordinate: parent.coordinate,
            takeProfit: parent.takeProfit,
            floors: parent.floors,
            closes: variantClosed.sort((a, b) => a.exitTime - b.exitTime || a.entryTime - b.entryTime),
            open: variantOpen,
            validatedRatio: lane.firstRatio,
          })
        }
      }
    }

    for (const trade of unique.values()) admitted.push(trade)
    samples.sort((a, b) => sampleRank(b) - sampleRank(a))
    sampleLanes.push(...samples.slice(0, 8))
    let openGp = 0
    let openGl = 0
    let openNet = 0
    for (const net of seenOpen.values()) {
      openNet += net
      if (net > 0) openGp += net
      else if (net < 0) openGl += -net
    }
    stageRows.push({
      setBook: { positions: setAcc.passed, netUsd: Math.round((setAcc.gp - setAcc.gl) * 10000) / 10000, profitFactor: profitFactor(setAcc.gp, setAcc.gl) },
      variantBooks: {
        axis: { sets: variantSets.axis, positions: variantAcc.axis.passed, netUsd: Math.round((variantAcc.axis.gp - variantAcc.axis.gl) * 10000) / 10000, profitFactor: profitFactor(variantAcc.axis.gp, variantAcc.axis.gl) },
        block: { sets: variantSets.block, positions: variantAcc.block.passed, netUsd: Math.round((variantAcc.block.gp - variantAcc.block.gl) * 10000) / 10000, profitFactor: profitFactor(variantAcc.block.gp, variantAcc.block.gl) },
      },
      byPolicy,
      duplicateLaneSets,
      edgeGated,
      stage,
      policies: policies.length,
      parents: parents.length,
      laneSets,
      laneEntries,
      uniqueBookedTrades: unique.size,
      bookedNetUsd: Math.round((acc.gp - acc.gl) * 10000) / 10000,
      bookedProfitFactor: profitFactor(acc.gp, acc.gl),
      bookedWinRatePct: winRatePct(acc.wins, acc.losses),
      qualifiedEvaluations,
      failedEvaluations,
      rejectedEvaluations,
      insufficientEvaluations,
      bootstrappedEvaluations,
      lanesClearingPositionCost,
      evalMinRatio: evalCount > 0 ? Math.round(evalMin * 10000) / 10000 : null,
      evalMeanRatio: evalCount > 0 ? Math.round((evalSum / evalCount) * 10000) / 10000 : null,
      appliedFloorMin: floorSeen ? round4(floorMin) : null,
      appliedFloorMax: floorSeen ? round4(floorMax) : null,
      ...(fillFromOpen ? {
        setsCreatedEmpty,
        setsStillEmpty,
        entriesFilledOpen,
        entriesCopiedBefore,
        openOrders: seenOpen.size,
        openProfitFactor: profitFactor(openGp, openGl),
        openNetPct: Math.round(openNet * 100) / 100,
        opensDroppedLowPf: droppedLowPf.size,
        openMinRatio: seenOpen.size > 0 ? Math.round(openMinRatio * 10000) / 10000 : null,
      } : {}),
    })
    parents = nextParents
  }

  return {
    model: LAST_N_LIVE_PROGRESS_MODEL,
    coordinateKey: usesTakeProfit ? "symbol|type|direction|takeProfit" : "symbol|type|direction",
    coordinates: groups.size,
    stages: stageRows,
    admitted,
    sampleLanes,
    ...(fillFromOpen ? { laneDiffs } : {}),
  }
}

function sampleRank(sample: LastNLaneSample): number {
  const pf = sample.bookedProfitFactor
  const score = pf.infinite ? 99 : pf.value ?? 0
  return score * 1000 + sample.bookedEntries
}

