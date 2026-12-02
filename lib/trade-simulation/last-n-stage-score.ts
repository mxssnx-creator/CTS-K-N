import { LAST_N_STAGES, type LastNStage } from "@/lib/disjoint-last-n"
import { movePctToMainTradePfRatio, promotionProfitFactorFloor } from "@/lib/main-trade-profit-factor"
import { profitFactor, winRatePct, type ProfitFactorValue } from "@/lib/stats-canonical"
import {
  AUTO_PF_CALIBRATION,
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
 * Each evaluated set (symbol|type|direction|rule) has one causal tape. A
 * sibling rule cannot qualify it. A stage is entered only after the previous
 * stage passed. The PositionCost ratio and the classic ProfitFactor must clear
 * the stage minimum and must not sit below the best ratio that already
 * qualified the previous stage, so the required PF never falls. An insufficient
 * own window bootstraps from that same set's ancestor tape. A mature block or
 * stage failure does not. Passing any one policy passes the stage. This is not
 * the engine's private ring per policy path. Closes here have no drawdown
 * minutes, so the drawdown-time gate is not applied. No orders.
 */
export const LAST_N_PAPER_MODEL =
  "One causal tape per evaluated set (symbol|type|direction|rule). A sibling rule cannot qualify the set. Each stage processes every Long, Short and Last choice. Block windows clear the stage minimum; the whole-window classic ProfitFactor and PositionCost ratio clear that stage and do not fall below the best ratio that already qualified the previous stage. An insufficient own window bootstraps from the same set's ancestor tape; a mature failure does not. One passing policy admits the trade. Private rings are not forked. No drawdown-time gate. No orders."

export interface LastNScoreTrade {
  symbol: string
  type: string
  direction: string
  rule: string
  entryTime: number
  exitTime: number
  netPct: number
  booked: boolean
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
  bookedGrossProfitUsd: number
  bookedGrossLossUsd: number
  bookedWinRatePct: number | null
  bookedProfitFactor: ProfitFactorValue
  policyEvaluations: number
  qualifiedEvaluations: number
  failedEvaluations: number
  /** Block passed, then the whole-window PF or stage PositionCost ratio did not. */
  blockQualifiedStageRejected: number
  insufficientEvaluations: number
  unknownEvaluations: number
  policiesQualifiedAtLeastOnce: number
  /** 1 when that policy qualified at least once. Present only if requested. */
  policyEver?: Uint8Array
  policiesQualifiedOnAnyFinalTape: number
  meanQualifyingPoliciesOnFinalTape: number
  meanQualifyingPoliciesWhenEntered: number
  last: LastNCellScore[]
  short: LastNCellScore[]
  long: LastNCellScore[]
}

export interface LastNWindowScore {
  model: string
  coordinateKey: "symbol|type|direction|rule"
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

interface PolicyScan {
  states: PolicyState[]
  /** Mean PositionCost ratio of the whole window. Meaningful when the blocks qualified. */
  ratio: Float64Array
  /** Classic gross-profit / gross-loss of the whole window. Infinity when there is no loss. */
  classic: Float64Array
}

function classicHolds(windowPf: number, floor: number): boolean {
  return windowPf === Number.POSITIVE_INFINITY || (Number.isFinite(windowPf) && windowPf + 1e-9 >= floor)
}

function scanPolicies(
  newestFirst: readonly number[],
  policies: readonly BlockPolicy[],
  stagePf: number,
  positionCostPct: number,
  carriedRatio?: Float64Array,
  carriedClassic?: Float64Array,
): PolicyScan {
  const states = new Array<PolicyState>(policies.length)
  const ratioOut = new Float64Array(policies.length)
  const classicOut = new Float64Array(policies.length)
  const prefix = blockPrefix(newestFirst, newestFirst.length)
  const floors = new Map<number, number>()
  for (let i = 0; i < policies.length; i++) {
    const policy = policies[i]
    const required = blockRequired(policy)
    const floorKey = required * 11 + (policy.autoPfRatio ?? 0)
    let autoFloor = floors.get(floorKey)
    if (autoFloor === undefined) {
      autoFloor = settledBlockProfitFactorFloor(prefix, policy)
      floors.set(floorKey, autoFloor)
    }
    // Blocks stay on the stage minimum (or the calibrated auto floor). The
    // parent's measured PositionCost ratio is not a classic block floor: a
    // weaker block can sit below the combined window and the same tape would
    // then fail the bootstrap.
    const blockFloor = Math.max(autoFloor, stagePf)
    const ratioNeed = promotionProfitFactorFloor(stagePf, carriedRatio?.[i] ?? 0)
    const classicNeed = promotionProfitFactorFloor(stagePf, carriedClassic?.[i] ?? 0)
    const decision = evaluateBlocks(prefix, policy, blockFloor)
    if (decision.state === "insufficient") { states[i] = "insufficient"; continue }
    if (decision.state === "unknown") { states[i] = "unknown"; continue }
    if (decision.state !== "qualified") { states[i] = "failed"; continue }
    const gp = decision.long.gp + decision.short.gp + decision.minimal.gp
    const gl = decision.long.gl + decision.short.gl + decision.minimal.gl
    const windowPf = gl > 0 ? gp / gl : gp > 0 ? Number.POSITIVE_INFINITY : 0
    let ratio = 0
    for (let k = 0; k < required; k++) ratio += movePctToMainTradePfRatio(newestFirst[k], positionCostPct)
    const meanRatio = required > 0 ? ratio / required : 0
    ratioOut[i] = meanRatio
    classicOut[i] = windowPf
    states[i] = classicHolds(windowPf, classicNeed) && meanRatio + 1e-9 >= ratioNeed ? "qualified" : "rejected"
  }
  return { states, ratio: ratioOut, classic: classicOut }
}

function resolveStates(own: readonly PolicyState[], ancestor: readonly PolicyState[] | null): PolicyState[] {
  if (!ancestor) return own.slice()
  return own.map((state, index) => state === "insufficient" ? ancestor[index] : state)
}

function rememberQualified(scan: PolicyScan, qualified: readonly number[], carriedRatio: Float64Array, carriedClassic: Float64Array) {
  for (const policyIndex of qualified) {
    const measuredRatio = scan.ratio[policyIndex]
    const measuredClassic = scan.classic[policyIndex]
    if (measuredRatio > carriedRatio[policyIndex]) carriedRatio[policyIndex] = measuredRatio
    if (Number.isFinite(measuredClassic) && measuredClassic < 99 && measuredClassic > carriedClassic[policyIndex]) {
      carriedClassic[policyIndex] = measuredClassic
    }
  }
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
  /** When set, each stage includes a 0/1 flag per policy that qualified at least once. */
  includePolicyEver?: boolean
}): LastNWindowScore {
  const stages = input.stages ?? LAST_N_STAGES
  const policies = input.policies
  const maxWindow = policies.reduce((max, policy) => Math.max(max, blockRequired(policy)), 0)
  const groups = new Map<string, LastNScoreTrade[]>()
  for (const trade of input.trades) {
    const key = `${trade.symbol}|${trade.type}|${trade.direction}|${trade.rule}`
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

  for (const list of groups.values()) {
    list.sort((a, b) => a.entryTime - b.entryTime || a.exitTime - b.exitTime)
    const closes: Array<{ exitTime: number; netPct: number; passed: boolean[] }> = []
    const carriedRatio = new Float64Array(policies.length)
    const carriedClassic = new Float64Array(policies.length)
    const stageHighRatio = stages.map(() => new Float64Array(policies.length))
    const stageHighClassic = stages.map(() => new Float64Array(policies.length))
    const cap = maxWindow > 0 ? maxWindow + AUTO_PF_CALIBRATION : Number.POSITIVE_INFINITY
    // Newest already-closed nets, plus the Auto-PF calibration tail. A later
    // entry cannot see a close that has not exited, and a sibling set is not
    // here. Clipping at the decision window alone drops the 24 older samples
    // the calibrated floor is computed from.
    const newest = (entryTime: number, passStage: number | null): number[] => {
      const out: number[] = []
      for (let index = closes.length - 1; index >= 0 && out.length < cap; index--) {
        const close = closes[index]
        if (close.exitTime > entryTime) continue
        if (passStage !== null && !close.passed[passStage]) continue
        out.push(close.netPct)
      }
      return out
    }
    const liftPreviousStage = (stageIndex: number) => {
      if (stageIndex === 0) return
      const ratioFloor = stageHighRatio[stageIndex - 1]
      const classicFloor = stageHighClassic[stageIndex - 1]
      for (let policyIndex = 0; policyIndex < policies.length; policyIndex++) {
        if (ratioFloor[policyIndex] > carriedRatio[policyIndex]) carriedRatio[policyIndex] = ratioFloor[policyIndex]
        if (classicFloor[policyIndex] > carriedClassic[policyIndex]) carriedClassic[policyIndex] = classicFloor[policyIndex]
      }
    }
    const raiseHigh = (stageIndex: number, scan: PolicyScan, indexes: readonly number[]) => {
      const ratioHigh = stageHighRatio[stageIndex]
      const classicHigh = stageHighClassic[stageIndex]
      for (const policyIndex of indexes) {
        const measuredRatio = scan.ratio[policyIndex]
        const measuredClassic = scan.classic[policyIndex]
        if (measuredRatio > ratioHigh[policyIndex]) ratioHigh[policyIndex] = measuredRatio
        if (Number.isFinite(measuredClassic) && measuredClassic < 99 && measuredClassic > classicHigh[policyIndex]) {
          classicHigh[policyIndex] = measuredClassic
        }
      }
    }
    for (const trade of list) {
      const passed: boolean[] = []
      let open = true
      for (let stageIndex = 0; stageIndex < stages.length; stageIndex++) {
        decisions[stageIndex]++
        if (!open) { passed[stageIndex] = false; continue }
        entered[stageIndex]++
        if (trade.booked) bookedEntered[stageIndex]++
        if (stageIndex === 0) {
          carriedRatio.fill(0)
          carriedClassic.fill(0)
        } else {
          liftPreviousStage(stageIndex)
        }
        const stagePf = input.stagePf[stages[stageIndex]]
        const ownScan = scanPolicies(
          newest(trade.entryTime, stageIndex === 0 ? null : stageIndex - 1),
          policies, stagePf, input.positionCostPct, carriedRatio, carriedClassic,
        )
        const ancestorScan = stageIndex === 0 || !ownScan.states.includes("insufficient") ? null
          : scanPolicies(newest(trade.entryTime, null), policies, stagePf, input.positionCostPct, carriedRatio, carriedClassic)
        const states = resolveStates(ownScan.states, ancestorScan?.states ?? null)
        const qualified: number[] = []
        for (let policyIndex = 0; policyIndex < states.length; policyIndex++) {
          const state = states[policyIndex]
          if (state === "qualified") qualified.push(policyIndex)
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
        const ownQualified = qualified.filter(index => states[index] === ownScan.states[index])
        const ancestorQualified = ancestorScan
          ? qualified.filter(index => states[index] !== ownScan.states[index])
          : []
        // A bootstrapped policy keeps the ancestor measurement. An own-tape
        // pass keeps its own. The next stage cannot sit below either, and a
        // later trade cannot sit below the best ratio this stage already cleared.
        rememberQualified(ownScan, ownQualified, carriedRatio, carriedClassic)
        raiseHigh(stageIndex, ownScan, ownQualified)
        if (ancestorScan) {
          rememberQualified(ancestorScan, ancestorQualified, carriedRatio, carriedClassic)
          raiseHigh(stageIndex, ancestorScan, ancestorQualified)
        }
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
      closes.push({ exitTime: trade.exitTime, netPct: trade.netPct, passed })
    }
    carriedRatio.fill(0)
    carriedClassic.fill(0)
    for (let stageIndex = 0; stageIndex < stages.length; stageIndex++) {
      if (stageIndex === 0) {
        carriedRatio.fill(0)
        carriedClassic.fill(0)
      } else {
        liftPreviousStage(stageIndex)
      }
      const stagePf = input.stagePf[stages[stageIndex]]
      const ownScan = scanPolicies(
        newest(Number.POSITIVE_INFINITY, stageIndex === 0 ? null : stageIndex - 1),
        policies, stagePf, input.positionCostPct, carriedRatio, carriedClassic,
      )
      const ancestorScan = stageIndex === 0 || !ownScan.states.includes("insufficient") ? null
        : scanPolicies(newest(Number.POSITIVE_INFINITY, null), policies, stagePf, input.positionCostPct, carriedRatio, carriedClassic)
      const states = resolveStates(ownScan.states, ancestorScan?.states ?? null)
      const qualified: number[] = []
      for (let policyIndex = 0; policyIndex < states.length; policyIndex++) {
        if (states[policyIndex] !== "qualified") continue
        qualified.push(policyIndex)
        finalCounts[stageIndex]++
        finals[stageIndex][policyIndex] = 1
      }
      rememberQualified(ownScan, qualified.filter(index => states[index] === ownScan.states[index]), carriedRatio, carriedClassic)
      if (ancestorScan) {
        rememberQualified(ancestorScan, qualified.filter(index => states[index] !== ownScan.states[index]), carriedRatio, carriedClassic)
      }
    }
  }

  const minWindow = policies.reduce((min, policy) => Math.min(min, blockRequired(policy)), Number.POSITIVE_INFINITY)
  let coordinatesReachingMinWindow = 0
  let coordinatesReachingMaxWindow = 0
  for (const list of groups.values()) {
    if (list.length >= minWindow) coordinatesReachingMinWindow++
    if (list.length >= maxWindow) coordinatesReachingMaxWindow++
  }
  const coordinates = groups.size
  return {
    model: LAST_N_PAPER_MODEL,
    coordinateKey: "symbol|type|direction|rule",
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
        bookedGrossProfitUsd: acc.gp,
        bookedGrossLossUsd: acc.gl,
        bookedWinRatePct: winRatePct(acc.wins, acc.losses),
        bookedProfitFactor: profitFactor(acc.gp, acc.gl),
        policyEvaluations: policyEvaluations[stageIndex],
        qualifiedEvaluations: qualified,
        failedEvaluations: failedEvaluations[stageIndex],
        blockQualifiedStageRejected: blockQualifiedStageRejected[stageIndex],
        insufficientEvaluations: insufficientEvaluations[stageIndex],
        unknownEvaluations: unknownEvaluations[stageIndex],
        policiesQualifiedAtLeastOnce: everCount,
        ...(input.includePolicyEver ? { policyEver: ever[stageIndex] } : {}),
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
