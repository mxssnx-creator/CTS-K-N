import { LAST_N_STAGES, type LastNStage } from "@/lib/disjoint-last-n"
import { movePctToMainTradePfRatio, stageFloorsForTakeProfit } from "@/lib/main-trade-profit-factor"
import { stageLastNLaneKey } from "@/lib/stage-last-n-lineage"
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
 * passed. An insufficient own window bootstraps from the Base-admitted ancestor
 * tape. A mature block or stage failure does not. Passing any one policy passes
 * the stage. This is not the engine's private ring per policy path. Closes here
 * have no drawdown minutes, so the drawdown-time gate is not applied. A block the
 * policy validates is admitted and is not rejected again because a negative Last
 * pulls the combined profit factor down. No orders.
 */
export const LAST_N_PAPER_MODEL =
  "Shared causal tape per symbol|type|direction and, when the config carries one, its own take-profit. A stage runs only after the previous stage passed. Its minimum is that set's take-profit ladder, not one global ladder. Its own window is closes that passed the previous stage; an insufficient window bootstraps from the ancestor, and a mature failure does not. One pass among the stage policies admits the trade. A block the policy validates is not rejected again because a negative Last pulls the combined profit factor down. Drawdown time is not on these closes. No orders."

export interface LastNScoreTrade {
  symbol: string
  type: string
  direction: string
  rule: string
  entryTime: number
  exitTime: number
  netPct: number
  booked: boolean
  /** Market-price take-profit in percent. One step is 0.1%. The stage ladder is calculated from this distance. */
  takeProfit?: number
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

function round4(value: number): number {
  return Math.round(value * 10000) / 10000
}

function groupKey(trade: LastNScoreTrade): string {
  const takeProfit = Number(trade.takeProfit)
  const suffix = Number.isFinite(takeProfit) && takeProfit > 0 ? `|tp${round4(takeProfit)}` : ""
  return `${trade.symbol}|${trade.type}|${trade.direction}${suffix}`
}

function windowStageRatio(newestFirst: readonly number[], required: number, positionCostPct: number): number {
  const n = Math.min(required, newestFirst.length)
  if (n <= 0) return 0
  let sum = 0
  for (let k = 0; k < n; k++) sum += movePctToMainTradePfRatio(newestFirst[k], positionCostPct)
  return sum / n
}

function scanPolicies(
  newestFirst: readonly number[],
  policies: readonly BlockPolicy[],
  stagePf: number,
  positionCostPct: number,
  ratios?: number[],
): PolicyState[] {
  const states = new Array<PolicyState>(policies.length)
  const prefix = blockPrefix(newestFirst, newestFirst.length)
  const floors = new Map<number, number>()
  for (let i = 0; i < policies.length; i++) {
    const policy = policies[i]
    const required = blockRequired(policy)
    const floorKey = required * 11 + (policy.autoPfRatio ?? 0)
    let floor = floors.get(floorKey)
    if (floor === undefined) {
      floor = settledBlockProfitFactorFloor(prefix, policy, stagePf)
      floors.set(floorKey, floor)
    }
    const decision = evaluateBlocks(prefix, policy, floor)
    if (decision.state === "insufficient") { states[i] = "insufficient"; continue }
    if (decision.state === "unknown") { states[i] = "unknown"; continue }
    if (decision.state !== "qualified") { states[i] = "failed"; continue }
    // The stage minimum is a PositionCost ratio. A negative Last may be a loss
    // and is not folded into a second classic profit factor, but the window's
    // own ratio still has to clear this stage or the set does not continue.
    const ratio = windowStageRatio(newestFirst, required, positionCostPct)
    if (ratios) ratios[i] = ratio
    states[i] = ratio + 1e-9 >= stagePf ? "qualified" : "rejected"
  }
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

/** Insufficient own windows may use the ancestor. A mature failure stays failed. */
function resolveStates(own: readonly PolicyState[], ancestor: readonly PolicyState[] | null): PolicyState[] {
  if (!ancestor) return own.slice()
  return own.map((state, index) => state === "insufficient" ? ancestor[index] : state)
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
        const ownStates = scanPolicies(toNewest(ownRows), policies, stagePf, input.positionCostPct, ownRatios)
        let states = ownStates
        if (stageIndex > 0 && ownStates.includes("insufficient")) {
          const ancestorRatios = new Float64Array(policies.length)
          const ancestorStates = scanPolicies(toNewest(visible), policies, stagePf, input.positionCostPct, ancestorRatios)
          states = resolveStates(ownStates, ancestorStates)
          for (let policyIndex = 0; policyIndex < policies.length; policyIndex++) {
            if (ownStates[policyIndex] === "insufficient") ownRatios[policyIndex] = ancestorRatios[policyIndex]
          }
        }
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
      const ownStates = scanPolicies(toNewest(ownRows), policies, stagePf, input.positionCostPct, ownRatios)
      const states = resolveStates(
        ownStates,
        stageIndex === 0 || !ownStates.includes("insufficient") ? null
          : scanPolicies(toNewest(closes), policies, stagePf, input.positionCostPct),
      )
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
 * Live stage order. A Set continues only when its current window is above 1 and
 * at this stage's minimum. That window becomes a complete new Set: a fresh copy
 * of those closes, nothing before them and nothing after them. The next stage
 * evaluates that new Set from the start. It does not keep later losing fills
 * and it does not read the earlier tape.
 */
export const LAST_N_LIVE_PROGRESS_MODEL =
  "Each stage is independent. A lane that clears becomes its own new Set, filled with that lane's valid entries and nothing older. The next stage's Last-N reads those entries, and the profit factor it publishes is that evaluation."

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
  bootstrappedEvaluations: number
  lanesClearingPositionCost: number
  /** Lowest and mean PositionCost ratio of the windows that cleared this stage. */
  evalMinRatio: number | null
  evalMeanRatio: number | null
  /** Floors actually applied. A set with its own take-profit is not judged on another set's ladder. */
  appliedFloorMin: number | null
  appliedFloorMax: number | null
  /** New lane Sets are created with no entries. This is how many were then filled from open positions. */
  setsCreatedEmpty?: number
  setsStillEmpty?: number
  entriesFilledOpen?: number
  /** Closed window rows the previous model copied into the new Set. */
  entriesCopiedBefore?: number
  /** Distinct open orders written into the new Sets, and their mark-to-market profit factor. */
  openOrders?: number
  openProfitFactor?: ProfitFactorValue
  openNetPct?: number
  /** Opens left out because their profit factor was not above 1. */
  opensDroppedLowPf?: number
  openMinRatio?: number | null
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
  lanes: number
}

export interface LastNLaneEntryDiff {
  stage: LastNStage
  setKey: string
  /** Closed rows the old Set copied in. The new Set does not have these. */
  beforeClosed: number
  createdEntries: 0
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
}

interface ProgressParent {
  setKey: string
  coordinate: string
  /** PositionCost multiple this Set was stamped with. 0 keeps the shared fallback ladder. */
  takeProfit: number
  /** This Set's own stage ladder. Children keep it; the floor rises, the take-profit does not. */
  floors: Readonly<Record<LastNStage, number>>
  /** Exit-sorted closes of this Set. A validated lane holds only the window that cleared. */
  closes: ProgressClose[]
  /** Same closes. Kept so a caller that still reads the ancestor sees this Set, not an older tape. */
  ancestor: ProgressClose[]
  /** Open positions carried by this Set. Not the scoring tape. */
  opens: ProgressClose[]
  /** PositionCost ratio of the window that created this Set. Absent on the raw coordinate. */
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
   * When set, a new lane Set is created empty and then filled with these open
   * positions. The closed window is not copied in. Absent keeps the window copy.
   */
  openPositions?: readonly LastNScoreTrade[]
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
      ancestor: group.closes,
      opens: fillFromOpen ? (openByCoordinate.get(coordinate) ?? []) : [],
    })
  }

  const stageRows: LastNStageProgress[] = []
  const admitted: LastNAdmittedTrade[] = []
  const sampleLanes: LastNLaneSample[] = []
  const laneDiffs: LastNLaneEntryDiff[] = []

  for (const stage of stages) {
    const policies = input.policiesByStage[stage] ?? []
    const required = policies.map(policy => blockRequired(policy))
    const acc = emptyAcc()
    const unique = new Map<number, LastNAdmittedTrade>()
    let laneSets = 0
    let laneEntries = 0
    let qualifiedEvaluations = 0
    let failedEvaluations = 0
    let rejectedEvaluations = 0
    let insufficientEvaluations = 0
    let bootstrappedEvaluations = 0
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

    for (const parent of parents) {
      if (policies.length === 0 || parent.closes.length === 0) continue
      // A Set that already validated has to still be above 1. The raw coordinate has not validated yet.
      if (parent.validatedRatio != null && !(parent.validatedRatio > 1)) continue
      const floor = parent.floors[stage]
      if (!(floor > 1)) continue
      if (floor < floorMin) floorMin = floor
      if (floor > floorMax) floorMax = floor
      floorSeen = true
      const nets = newestNets(parent.closes, parent.closes.length)
      const states = scanPolicies(nets, policies, floor, input.positionCostPct)
      for (let index = 0; index < policies.length; index++) {
        const state = states[index]
        if (state === "qualified") {
          const ratio = windowStageRatio(nets, required[index], input.positionCostPct)
          // Base minimum is above 1. A window under that, or not above 1, does not become a Set.
          if (!(ratio > 1) || ratio + 1e-9 < floor) {
            rejectedEvaluations++
            continue
          }
          qualifiedEvaluations++
          evalSum += ratio
          evalCount++
          if (ratio < evalMin) evalMin = ratio
          const window = parent.closes.slice(parent.closes.length - required[index]).map((close) => ({ ...close }))
          // The Set is created empty and filled only with opens already above 1.
          // The window that cleared stays the scoring tape, so the next stage's
          // profit factor is that window under the next higher floor, not the open marks.
          const openSource = fillFromOpen ? parent.opens : null
          const openEntries: ProgressClose[] = []
          let droppedHere = 0
          if (openSource) {
            const seenHere = new Set<number>()
            for (const close of openSource) {
              if (close.booked || seenHere.has(close.id)) continue
              seenHere.add(close.id)
              if (!(Number(close.profitFactor) > 1)) {
                droppedLowPf.add(close.id)
                droppedHere++
                continue
              }
              openEntries.push({ ...close })
            }
          }
          const entries = openSource ? openEntries : window
          if (openSource) {
            setsCreatedEmpty++
            entriesCopiedBefore += window.length
            entriesFilledOpen += openEntries.length
            if (openEntries.length === 0) setsStillEmpty++
            for (const trade of openEntries) {
              if (!seenOpen.has(trade.id)) seenOpen.set(trade.id, trade.netPct)
              const openRatio = Number(trade.profitFactor)
              if (openRatio < openMinRatio) openMinRatio = openRatio
            }
            const diff = {
              stage,
              setKey: parent.setKey + stageLastNLaneKey("", stage, policies[index]),
              beforeClosed: window.length,
              createdEntries: 0 as const,
              filled: openEntries.length,
              droppedLowPf: droppedHere,
              filledRatios: openEntries.slice(0, 6).map((trade) => Math.round(Number(trade.profitFactor) * 1000) / 1000),
            }
            const filledShown = laneDiffs.filter((row) => row.filled > 0).length
            const emptyShown = laneDiffs.length - filledShown
            if (openEntries.length > 0 && filledShown < 8) {
              const replace = laneDiffs.length >= 12 ? laneDiffs.findIndex((row) => row.filled === 0 && emptyShown > 4) : -1
              if (replace >= 0) laneDiffs[replace] = diff
              else if (laneDiffs.length < 12) laneDiffs.push(diff)
            } else if (openEntries.length === 0 && emptyShown < 4 && laneDiffs.length < 12) {
              laneDiffs.push(diff)
            }
          }
          laneSets++
          laneEntries += entries.length
          lanesClearingPositionCost++
          const setKey = parent.setKey + stageLastNLaneKey("", stage, policies[index])
          let bookedNet = 0
          let bookedEntries = 0
          let wins = 0
          let losses = 0
          for (const trade of window) {
            bookedEntries++
            bookedNet += trade.netPct
            if (trade.netPct > 0) wins += trade.netPct
            else if (trade.netPct < 0) losses += -trade.netPct
            if (trade.netPct !== 0) addPass(acc, trade.netPct, input.stakeUsd)
            const prior = unique.get(trade.id)
            if (prior) prior.lanes++
            else unique.set(trade.id, {
              stage,
              symbol: trade.symbol,
              type: trade.type,
              direction: trade.direction,
              rule: trade.rule,
              entryTime: trade.entryTime,
              exitTime: trade.exitTime,
              netPct: trade.netPct,
              lanes: 1,
            })
          }
          const sample: LastNLaneSample = {
            setKey,
            stage,
            coordinate: parent.coordinate,
            entries: entries.length,
            bookedEntries,
            bookedNetPct: Math.round(bookedNet * 10000) / 10000,
            bookedProfitFactor: profitFactor(wins, losses),
            positionCostRatio: Math.round(ratio * 10000) / 10000,
            window: nets.slice(0, required[index]),
          }
          if (bookedEntries > 0) {
            samples.push(sample)
            if (samples.length > 24) {
              samples.sort((a, b) => sampleRank(b) - sampleRank(a))
              samples.length = 12
            }
          }
          const carried = fillFromOpen ? openEntries.map((entry) => ({ ...entry })) : window
          if (fillFromOpen && carried.length === 0) continue
          nextParents.push({
            setKey,
            coordinate: parent.coordinate,
            takeProfit: parent.takeProfit,
            floors: parent.floors,
            closes: carried,
            ancestor: carried,
            opens: openEntries,
            validatedRatio: ratio,
          })
        } else if (state === "failed") failedEvaluations++
        else if (state === "rejected") rejectedEvaluations++
        else insufficientEvaluations++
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
    let uniqueGp = 0
    let uniqueGl = 0
    for (const trade of unique.values()) {
      if (trade.netPct > 0) uniqueGp += trade.netPct
      else if (trade.netPct < 0) uniqueGl += -trade.netPct
    }
    stageRows.push({
      stage,
      policies: policies.length,
      parents: parents.length,
      laneSets,
      laneEntries,
      uniqueBookedTrades: unique.size,
      bookedNetUsd: Math.round((uniqueGp - uniqueGl) * 100) / 100,
      bookedProfitFactor: profitFactor(uniqueGp, uniqueGl),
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

