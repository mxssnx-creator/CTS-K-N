import { readFileSync, writeFileSync } from "node:fs"
import { performance } from "node:perf_hooks"
import {
  LAST_N_STAGES,
  lanePoliciesForParent,
  stageLastNAncestors,
  stageLastNBaseLong,
  stageLastNChoices,
  stageLongMode,
  type LastNStage,
  type StageBlockPolicy,
} from "@/lib/disjoint-last-n"
import { LANE_CONFIG_NAMES, isLaneConfigName, laneConfigPolicies } from "@/lib/last-n-lane-configs"
import { runDcaBacktest, type DcaBacktestCandle, type DcaBacktestEntry, type DcaBacktestTrade } from "@/lib/dca-backtest"
import { DEFAULT_DCA_PROFILE, normalizeDcaProfile } from "@/lib/dca-strategy"
import { MAIN_TRADE_STAGE_PF_DEFAULTS } from "@/lib/main-trade-profit-factor"
import { strategyOutcomeRecord } from "@/lib/pos-history"
import { prepareStageLastNTape, selectStageLastNWindow, stageLastNLaneKey, stageLastNRetention, type StageLastNTape } from "@/lib/stage-last-n-lineage"
import { AUTO_PF_CALIBRATION, blockRequired, blockWindow, settledBlockProfitFactorFloor, type BlockPolicy, type BlockPrefix } from "@/shared/cts-lastn/blocks"
import { DAY, MINUTE, loadReplayCandles, type ReplayPeriod } from "./replay-market-input"
import { AUTO_HOLD_MINUTES, AUTO_HOLD_PROOF_WINDOW, chooseAutomaticHoldMs, type HoldTimeTrial } from "@/lib/position-hold-time"

const NOTIONAL = 100
// Study knob: LASTN_STAGE_PF="base,main,real,live" overrides the stage PF floors (default: the product defaults).
const STAGE_PF_OVERRIDE = (process.env.LASTN_STAGE_PF ?? "").split(",").map(Number)
const stageFloor = (stage: LastNStage): number => {
  const index = LAST_N_STAGES.indexOf(stage)
  const value = STAGE_PF_OVERRIDE.length === LAST_N_STAGES.length ? STAGE_PF_OVERRIDE[index] : NaN
  return Number.isFinite(value) && value > 1 ? value : MAIN_TRADE_STAGE_PF_DEFAULTS[stage]
}
const STARTING_EQUITY = 10_000
const BASE_COST = 0.15
const STRESS_COST = 0.26
const POSITION_COST = 0.1

type Plan = { name: string; entry: DcaBacktestEntry; tf: 5 | 15 | 30; tp: number; sl: number; adds: number }
const STARTER_PLANS: Plan[] = [
  { name: "momentum-5", entry: "momentum", tf: 5, tp: 0.9, sl: 0.6, adds: 0 },
  { name: "momentum-15", entry: "momentum", tf: 15, tp: 1.4, sl: 0.85, adds: 0 },
  { name: "breakout-5", entry: "breakout", tf: 5, tp: 0.85, sl: 0.6, adds: 0 },
  { name: "breakout-15", entry: "breakout", tf: 15, tp: 1.4, sl: 0.85, adds: 0 },
  { name: "reversion-5", entry: "mean_reversion", tf: 5, tp: 0.8, sl: 0.6, adds: 0 },
  { name: "reversion-15", entry: "mean_reversion", tf: 15, tp: 1.25, sl: 0.8, adds: 0 },
  { name: "reversion-dca", entry: "mean_reversion", tf: 15, tp: 1.1, sl: 1.3, adds: 1 },
  { name: "relative-5", entry: "relative", tf: 5, tp: 0.85, sl: 0.6, adds: 0 },
]
const positive: BlockPolicy = { long: 10, short: 4, minimal: 1, shortPolarity: "positive", minimalPolarity: "positive", autoPfRatio: 4 }
const signed = (policy: BlockPolicy) => ["positive", "negative"].flatMap(shortPolarity =>
  ["positive", "negative"].map(minimalPolarity => ({ ...policy, shortPolarity, minimalPolarity } as BlockPolicy)))
const perStage = (choose: (stage: LastNStage) => BlockPolicy[]) => LAST_N_STAGES.map(choose)
type Grid = {
  name: string
  stages: BlockPolicy[][]
  legacyFloor?: boolean
  execFloor?: number
  /** Present for production lane configurations: each parent evaluates only the lanes its Base lane allows. */
  longModes?: Array<StageBlockPolicy["longMode"]>
}
const autoPfStudy = process.argv.includes("--auto-pf-study")
const laneConfigArgument = process.argv.find(argument => argument.startsWith("--lane-configs="))
const laneConfigNames = laneConfigArgument ? laneConfigArgument.slice("--lane-configs=".length).split(",").filter(Boolean) : undefined
if (laneConfigNames) {
  const unknown = laneConfigNames.filter(name => !isLaneConfigName(name))
  if (laneConfigNames.length === 0 || unknown.length > 0) {
    throw new Error(`Unknown lane configuration ${unknown.join(", ") || "(none)"}; choose from ${LANE_CONFIG_NAMES.join(", ")}`)
  }
}
/**
 * Whose closes judge a lane. symbol: this symbol and side only (the engine today). side: one side of the configuration
 * across every symbol. config: the configuration's own closes across all symbols and both sides, so no single
 * symbol can veto it (docs/config-wide-windows.md). The configuration here is one starter plan.
 */
type WindowScope = "symbol" | "side" | "config"
const WINDOW_SCOPES: readonly WindowScope[] = ["symbol", "side", "config"]
const scopeArgument = process.argv.find(argument => argument.startsWith("--window-scope="))
const windowScope = (scopeArgument ? scopeArgument.slice("--window-scope=".length) : "symbol") as WindowScope
if (!WINDOW_SCOPES.includes(windowScope)) throw new Error(`--window-scope must be one of ${WINDOW_SCOPES.join(", ")}`)
const maxChildrenArgument = process.argv.find(argument => argument.startsWith("--max-children="))
/** Most qualified children one parent passes to the next stage (production: lastNMaxChildrenPerParent); 0 keeps all. */
const maxChildren = maxChildrenArgument ? Number(maxChildrenArgument.slice("--max-children=".length)) : 0
if (!Number.isSafeInteger(maxChildren) || maxChildren < 0 || maxChildren > 64) throw new Error("--max-children must be a whole number from 0 to 64")
/** Per-stage admitted-trade statistics, the unfiltered tape, and which lane types qualified. */
const stageStats = autoPfStudy || laneConfigNames !== undefined || process.argv.includes("--stage-stats")
const autoHoldStudy = process.argv.includes("--auto-hold-study")
const holdArgument = process.argv.find(argument => argument.startsWith("--hold-minutes="))
const holdMinutes = holdArgument ? Number(holdArgument.split("=")[1]) : 120
if (!Number.isSafeInteger(holdMinutes) || holdMinutes < 5 || holdMinutes > 720) {
  throw new Error("Hold study requires a whole number from 5 to 720 minutes")
}
const GRIDS: Grid[] = laneConfigNames ? laneConfigNames.map(name => {
  const policies = laneConfigPolicies(name as (typeof LANE_CONFIG_NAMES)[number])
  return {
    name,
    stages: LAST_N_STAGES.map(stage => stageLastNChoices(policies, stage)),
    longModes: LAST_N_STAGES.map(stage => stageLongMode(policies, stage)),
  }
}) : autoPfStudy ? [
  { name: "signed-before", stages: perStage(() => signed(positive)), legacyFloor: true },
  ...[undefined, 1, 4, 7, 10].map(ratio => ({
    name: `signed-auto-${ratio ?? "off"}`,
    stages: perStage(() => signed({ ...positive, autoPfRatio: ratio })),
  })),
  ...[1.2, 1.35].map(execFloor => ({
    name: `signed-exec-pf-${execFloor}`, stages: perStage(() => signed(positive)), execFloor,
  })),
] : holdArgument ? [
  { name: "signed", stages: perStage(() => signed(positive)) },
] : [
  { name: "single-positive", stages: perStage(() => [positive]) },
  { name: "signed", stages: perStage(() => signed(positive)) },
  { name: "signed-no-long-option", stages: perStage(stage => stage === "base"
    ? signed(positive) : signed(positive).concat(signed({ ...positive, long: 0 }))) },
  { name: "signed-recovery-widths", stages: perStage(stage => stage === "real" || stage === "live"
    ? signed(positive).concat(signed({ ...positive, short: 8, minimal: 2 })) : signed(positive)) },
]

function previousAutoPfFloor(prefix: BlockPrefix, policy: BlockPolicy): number {
  if (policy.autoPfRatio === undefined) return 1.000001
  const count = blockRequired(policy)
  const half = AUTO_PF_CALIBRATION / 2
  const recent = blockWindow(prefix, count, half, 1.000001).pf
  const earlier = blockWindow(prefix, count + half, half, 1.000001).pf
  return recent === null || earlier === null || !Number.isFinite(recent) || !Number.isFinite(earlier)
    ? 1.000001 : settledBlockProfitFactorFloor(prefix, policy)
}
const sweep = process.argv.includes("--sweep")
const expandedPlans: Plan[] = sweep
  ? STARTER_PLANS.concat((["momentum", "mean_reversion", "breakout", "relative"] as const).flatMap(entry =>
      ([5, 15, 30] as const).flatMap(tf => [0.6, 1.2, 1.8].flatMap(tp => [0.5, 1, 1.5].map(ratio => ({
        name: `${entry}-${tf}-tp${tp}-slr${ratio}`, entry, tf, tp, sl: Math.max(0.6, tp * ratio), adds: 0,
      }))))))
  : STARTER_PLANS
const PLANS = [...new Map(expandedPlans.map(plan => [
  [plan.entry, plan.tf, plan.tp, plan.sl, plan.adds].join("|"), plan,
])).values()]
type Decision = { key: string; history: string; pf: number; type?: string }
type HoldStudyTrade = DcaBacktestTrade & { automaticHold?: boolean }
type Fill = { closedAt: number; pnlPct: number; adds: number; automaticHold?: boolean }
type LaneTypeCounts = Map<string, [evaluated: number, passed: number]>
type Run = {
  fills: Fill[]
  /** Every opportunity the tape offers, before any Last-N gate. */
  rawFills: Fill[]
  /** Trades each stage admits: some lane qualified at that stage and every stage before it. */
  stageFills: Fill[][]
  evaluated: number[]
  passed: number[]
  /** Qualified lanes carried on to the next stage (equal to `passed` unless a child limit applies). */
  carried: number[]
  /** Per stage: lane type (Long|Short|Last with conditions) -> [lanes evaluated, lanes qualified]. */
  laneTypes: LaneTypeCounts[]
  /** Per stage: lane type -> the trades some lane of that type carried on, to judge what each type selects. */
  typeFills: Map<string, Fill[]>[]
  opportunities: number
}
const laneTypeOf = (policy: BlockPolicy) =>
  `l${policy.long}:s${policy.short}${policy.short === 0 ? "" : policy.shortPolarity === "positive" ? "p" : "n"}` +
  `:m${policy.minimal}${policy.minimal === 0 ? "" : policy.minimalPolarity === "positive" ? "p" : "n"}`

function aggregateCandles(candles: readonly DcaBacktestCandle[], minutes: number): DcaBacktestCandle[] {
  const aggregated: DcaBacktestCandle[] = []
  for (let first = 0; first + minutes <= candles.length; first += minutes) {
    const open = candles[first]
    const close = candles[first + minutes - 1]
    let high = open.high, low = open.low, volume = 0
    for (let index = first; index < first + minutes; index++) {
      high = Math.max(high, candles[index].high)
      low = Math.min(low, candles[index].low)
      volume += candles[index].volume
    }
    aggregated.push({ time: close.time + MINUTE - 1, open: open.open, high, low, close: close.close, volume })
  }
  return aggregated
}

/** Paired shadows finish under the control cap before their outcomes can tune future entries. */
function replayAutomaticHolds(trades: readonly DcaBacktestTrade[], bars: readonly DcaBacktestCandle[], tf: number): HoldStudyTrade[] {
  const priceByTime = new Map(bars.map(bar => [bar.time, bar.close]))
  const trials: HoldTimeTrial[] = []
  return trades.map(trade => {
    const holdMs = chooseAutomaticHoldMs(trials, holdMinutes * MINUTE, trade.entryTime)
    const timedNetPct: HoldTimeTrial["timedNetPct"] = {}
    for (const minutes of AUTO_HOLD_MINUTES) {
      if (minutes >= holdMinutes) break
      if (minutes % tf !== 0) continue
      const deadline = trade.entryTime + minutes * MINUTE
      if (trade.exitTime <= deadline) timedNetPct[minutes] = trade.pnlPctOfInitialNotional
      else {
        const mark = priceByTime.get(deadline)
        if (mark !== undefined) timedNetPct[minutes] = (mark / trade.initialEntryPrice - 1) * (trade.direction === "long" ? 100 : -100) - BASE_COST
      }
    }
    trials.push({ closedAt: trade.exitTime, baselineNetPct: trade.pnlPctOfInitialNotional, timedNetPct })
    if (trials.length > AUTO_HOLD_PROOF_WINDOW) trials.shift()
    if (!holdMs || trade.entryTime + holdMs >= trade.exitTime) return trade
    const exitTime = trade.entryTime + holdMs
    const pnlPct = timedNetPct[holdMs / MINUTE]
    if (pnlPct === undefined) return trade
    return { ...trade, exitTime, pnlPctOfInitialNotional: pnlPct,
      drawdownTimeMin: Math.min(trade.drawdownTimeMin, holdMs / MINUTE), automaticHold: true }
  })
}

const newRun = (): Run => ({
  fills: [], rawFills: [], stageFills: [[], [], [], []], opportunities: 0, evaluated: [0, 0, 0, 0], passed: [0, 0, 0, 0], carried: [0, 0, 0, 0],
  laneTypes: [new Map(), new Map(), new Map(), new Map()], typeFills: [new Map(), new Map(), new Map(), new Map()],
})

/**
 * Replays the tapes of several markets (one entry per symbol) in time order. The scope decides which closes a lane
 * sees: its own symbol's (one ring set per tape) or a shared ring set. Every close is booked, in exit order,
 * before any later entry is judged, so no lane ever sees an outcome that had not happened yet.
 */
function replay(marketTapes: readonly (readonly HoldStudyTrade[])[], grid: Grid, start: number, cost: number, scope: WindowScope = "symbol"): Run[] {
  const results = marketTapes.map(newRun)
  const typeOfPolicy = new Map<BlockPolicy, string>()
  const typeOf = (policy: BlockPolicy) => {
    let type = typeOfPolicy.get(policy)
    if (type === undefined) typeOfPolicy.set(policy, type = laneTypeOf(policy))
    return type
  }
  const retain = stageLastNRetention(grid.stages.flat())
  const ringSets = scope === "symbol" ? marketTapes.map(() => new Map<string, string[]>()) : [new Map<string, string[]>()]
  const ringsOf = (market: number) => ringSets[scope === "symbol" ? market : 0]
  const rootOf = (trade: HoldStudyTrade) => scope === "config" ? "config" : trade.direction
  // qualified: the deepest stage's qualified lanes for this trade. Each one owns the outcome of its own exact path.
  type Pending = { market: number; trade: HoldStudyTrade; path?: Decision; stagesReached: number; qualified: Decision[]; measured: boolean; typesByStage: string[][] }
  const pendingByMarket: Array<Pending | undefined> = marketTapes.map(() => undefined)
  const open = new Set<Pending>()
  const bookClose = (pending: Pending) => {
    const { trade, path, qualified } = pending
    const rings = ringsOf(pending.market)
    const result = results[pending.market]
    const modelNet = trade.pnlPctOfInitialNotional - (cost - BASE_COST) * trade.volumeRatio
    const record = strategyOutcomeRecord({
      pnl: modelNet, pnlPct: modelNet, positionCostPct: POSITION_COST, drawdownMinutes: trade.drawdownTimeMin,
    })
    if (record) {
      // Every qualified lane records the trade once, so no lane depends on which sibling was chosen for the position.
      const keys = [...new Set([rootOf(trade), ...qualified.flatMap(lane => stageLastNAncestors(lane.key))])]
      for (const key of keys) {
        const ring = rings.get(key) ?? []
        ring.unshift(record)
        if (ring.length > retain) ring.pop()
        rings.set(key, ring)
      }
    }
    const fill = { closedAt: trade.exitTime, pnlPct: modelNet, adds: trade.dcaSteps, automaticHold: trade.automaticHold }
    if (path) result.fills.push(fill)
    if (stageStats) {
      if (pending.measured) result.rawFills.push(fill)
      for (let stage = 0; stage < pending.stagesReached; stage++) {
        result.stageFills[stage].push(fill)
        for (const type of pending.typesByStage[stage]) {
          const fills = result.typeFills[stage].get(type)
          if (fills) fills.push(fill)
          else result.typeFills[stage].set(type, [fill])
        }
      }
    }
  }
  // Books, in exit order, every trade that had closed strictly before `before`.
  const flush = (before: number) => {
    if (open.size === 0) return
    const closed = [...open].filter(item => item.trade.exitTime < before)
      .sort((a, b) => a.trade.exitTime - b.trade.exitTime || a.market - b.market)
    for (const item of closed) {
      open.delete(item)
      pendingByMarket[item.market] = undefined
      bookClose(item)
    }
  }
  const events = marketTapes.flatMap((trades, market) => trades.map(trade => ({ market, trade })))
  if (marketTapes.length > 1) events.sort((a, b) => a.trade.entryTime - b.trade.entryTime || a.market - b.market)
  for (const { market, trade } of events) {
    flush(trade.entryTime)
    // One position at a time per symbol: a trade that opens while this symbol's previous one is still open is skipped.
    if (pendingByMarket[market]) continue
    const pending: Pending = { market, trade, stagesReached: 0, qualified: [], measured: trade.entryTime >= start, typesByStage: [] }
    pendingByMarket[market] = pending
    open.add(pending)
    if (trade.entryTime < start) continue
    const result = results[market]
    const rings = ringsOf(market)
    result.opportunities++
    let parents: Decision[] = [{ key: rootOf(trade), history: rootOf(trade), pf: 0 }]
    const tapes = new Map<string, StageLastNTape>()
    for (let index = 0; index < LAST_N_STAGES.length && parents.length > 0; index++) {
      const stage = LAST_N_STAGES[index]
      const finalFloor = stage === "live" ? grid.execFloor : undefined
      const stageTapes = finalFloor ? new Map<string, StageLastNTape>() : tapes
      const floor = grid.legacyFloor ? previousAutoPfFloor : finalFloor
        ? (prefix: BlockPrefix, policy: BlockPolicy) => Math.max(finalFloor, settledBlockProfitFactorFloor(prefix, policy))
        : undefined
      const children: Decision[] = []
      const laneTypes = result.laneTypes[index]
      for (const parent of parents) {
        // A lane that started at Long 20 is judged on Long 20 or no Long, never on Long 50.
        const lanes = grid.longModes
          ? lanePoliciesForParent(grid.stages[index], grid.longModes[index], stageLastNBaseLong(parent.key))
          : grid.stages[index]
        const qualifiedHere: Decision[] = []
        for (const policy of lanes) {
          result.evaluated[index]++
          const counts = stageStats ? laneTypes.get(typeOf(policy)) ?? (laneTypes.set(typeOf(policy), [0, 0]), laneTypes.get(typeOf(policy))!) : undefined
          if (counts) counts[0]++
          const key = stageLastNLaneKey(parent.key, stage, policy)
          const evidence = Array.from(new Set([key, parent.key, parent.history]))
          for (const item of evidence) {
            const ring = rings.get(item)
            if (ring && !stageTapes.has(item)) stageTapes.set(item, prepareStageLastNTape(ring, floor))
          }
          const selected = selectStageLastNWindow(evidence, stageTapes, policy, {
            minProfitFactor: stageFloor(stage),
            maxDrawdownTime: 240,
          })
          if (selected) {
            result.passed[index]++
            if (counts) counts[1]++
            qualifiedHere.push({ key, history: selected.historySetKey, pf: selected.stats.positionCostRatio, ...(stageStats && { type: typeOf(policy) }) })
          }
        }
        // Bounded fan-out, as in production: a parent passes its best children on (highest PositionCost ratio, ties by key).
        children.push(...(maxChildren > 0 && qualifiedHere.length > maxChildren
          ? qualifiedHere.sort((a, b) => (b.pf - a.pf) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)).slice(0, maxChildren)
          : qualifiedHere))
      }
      result.carried[index] += children.length
      parents = children
      if (children.length > 0) {
        pending.stagesReached++
        pending.qualified = children
        if (stageStats) pending.typesByStage[index] = [...new Set(children.map(child => child.type!))]
      }
    }
    const choice = parents.reduce<Decision | undefined>((best, row) =>
      !best || row.pf > best.pf || (row.pf === best.pf && row.key < best.key) ? row : best, undefined)
    pending.path = choice
  }
  flush(Infinity)
  return results
}

function mergeLaneTypes(maps: readonly LaneTypeCounts[]): Record<string, [number, number]> {
  const merged = new Map<string, [number, number]>()
  for (const map of maps) for (const [type, [evaluated, passed]] of map) {
    const total = merged.get(type) ?? [0, 0]
    total[0] += evaluated
    total[1] += passed
    merged.set(type, total)
  }
  return Object.fromEntries([...merged].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
}

/** What the trades carried by each lane type did inside the window (types overlap: a trade counts for every type that carried it). */
function mergeTypeFills(maps: readonly Map<string, Fill[]>[], from: number, to: number) {
  const merged = new Map<string, Fill[]>()
  for (const map of maps) for (const [type, fills] of map) {
    const all = merged.get(type)
    if (all) for (const fill of fills) all.push(fill)
    else merged.set(type, [...fills])
  }
  const rows: Array<[string, { positions: number; grossProfit: number; grossLoss: number; netUsd: number }]> = []
  for (const [type, fills] of [...merged].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const { positions, grossProfit, grossLoss, netUsd } = measure(fills, from, to)
    if (positions > 0) rows.push([type, { positions, grossProfit, grossLoss, netUsd }])
  }
  return Object.fromEntries(rows)
}

function measure(fills: Fill[], from: number, to: number) {
  const sorted = fills.filter(fill => fill.closedAt >= from && fill.closedAt < to).sort((a, b) => a.closedAt - b.closedAt)
  let grossProfit = 0, grossLoss = 0, equity = STARTING_EQUITY, peak = equity, drawdown = 0
  const netDays = new Map<number, number>()
  const netHours = new Map<number, number>()
  for (const fill of sorted) {
    const pnl = NOTIONAL * fill.pnlPct / 100
    grossProfit += Math.max(0, pnl)
    grossLoss += Math.max(0, -pnl)
    equity += pnl
    peak = Math.max(peak, equity)
    drawdown = Math.max(drawdown, (peak - equity) * 100 / peak)
    const day = Math.floor(fill.closedAt / DAY)
    netDays.set(day, (netDays.get(day) || 0) + pnl)
    const hour = Math.floor(fill.closedAt / 3_600_000)
    netHours.set(hour, (netHours.get(hour) || 0) + pnl)
  }
  return {
    positions: sorted.length, entryOrders: sorted.length, additionalEntryOrders: sorted.reduce((sum, fill) => sum + fill.adds, 0),
    exitOrders: sorted.length,
    pf: grossLoss > 0 ? grossProfit / grossLoss : null, allWin: grossProfit > 0 && grossLoss === 0,
    grossProfit, grossLoss,
    netUsd: equity - STARTING_EQUITY, maxClosedEquityDrawdownPct: drawdown,
    positiveDays: [...netDays.values()].filter(net => net > 0).length,
    positiveHours: [...netHours.values()].filter(net => net > 0).length,
    activeHours: netHours.size,
    ...(autoHoldStudy && { automaticHoldExits: sorted.filter(fill => fill.automaticHold).length }),
  }
}

const [inputPath, outputPath, ...options] = process.argv.slice(2)
const frozenPath = sweep ? options[options.indexOf("--sweep") + 1] : undefined
if (!inputPath || !outputPath) throw new Error("Usage: last-n-stage-market-replay.ts STUDY.json RESULTS.json [--sweep [FROZEN.json]] [--auto-pf-study] [--hold-minutes=N] [--auto-hold-study] [--lane-configs=a,b,...] [--stage-stats] [--max-children=N] [--window-scope=symbol|side|config]")
const frozen: Array<{ plan: string; windows: string }> | undefined = frozenPath && !frozenPath.startsWith("--") ? JSON.parse(readFileSync(frozenPath, "utf8")) : undefined
const periods = JSON.parse(readFileSync(inputPath, "utf8")) as ReplayPeriod[]
const began = performance.now()
const study = periods.map(period => {
  const starts = [period.begin, period.warmupEnd, period.selectionEnd, period.end]
  const validBounds = autoPfStudy
    ? period.warmupEnd - period.begin === 2 * DAY && period.selectionEnd === period.warmupEnd && period.end - period.selectionEnd === 2 * DAY
    // The final boundary may equal the selection end: a single development day has an empty validation window.
    : starts.every((value, index) => index === 0 || value > starts[index - 1] || (index === 3 && value === starts[2]))
  if (!validBounds || !starts.every(value => Number.isSafeInteger(value) && value % DAY === 0)) {
    throw new Error(`Invalid complete UTC day boundaries for ${period.name}`)
  }
  const rows = PLANS.filter(plan => !holdArgument || holdMinutes % plan.tf === 0)
    .flatMap(plan => GRIDS.filter(grid => !frozen || frozen.some(row => row.plan === plan.name && row.windows === grid.name))
    .map(grid => ({ plan, grid, markets: Array<[Run, Run]>(), tapes: Array<readonly HoldStudyTrade[]>() })))
  if (rows.length === 0) throw new Error("The frozen profiles matched no configured replay profiles")
  for (const market of period.markets) {
    const candles = loadReplayCandles(market, period)
    const activePlans = [...new Set(rows.map(row => row.plan))]
    const aggregated = new Map([5, 15, 30].map(minutes => [minutes, aggregateCandles(candles, minutes)]))
    const tradeTapes = new Map(activePlans.map(plan => [plan.name, runDcaBacktest(aggregated.get(plan.tf)!, {
      profile: normalizeDcaProfile({
        ...DEFAULT_DCA_PROFILE, maxSteps: 1,
        stepDistancesPct: [0.4], stepVolumeMultipliers: [0.5],
      }),
      enableAdds: plan.adds > 0,
      timeframeMinutes: plan.tf, entry: plan.entry, takeProfitPct: plan.tp, stopLossPct: plan.sl,
      maxHoldMinutes: holdMinutes, roundTripCostPct: BASE_COST, slippagePct: 0,
    }).trades.filter(trade => trade.exitReason !== "timeout" || trade.holdTimeMin >= holdMinutes)]))
    for (const row of rows) {
      const baseline = tradeTapes.get(row.plan.name)!
      const trades = autoHoldStudy && row.plan.adds === 0 ? replayAutomaticHolds(baseline, aggregated.get(row.plan.tf)!, row.plan.tf) : baseline
      if (windowScope === "symbol") {
        row.markets.push([
          replay([trades], row.grid, period.warmupEnd, BASE_COST)[0],
          replay([trades], row.grid, period.warmupEnd, STRESS_COST)[0],
        ])
      } else row.tapes.push(trades)
    }
  }
  // Shared windows judge a lane on closes from every symbol, so all markets are replayed together, in time order.
  if (windowScope !== "symbol") {
    for (const row of rows) {
      const normal = replay(row.tapes, row.grid, period.warmupEnd, BASE_COST, windowScope)
      const stress = replay(row.tapes, row.grid, period.warmupEnd, STRESS_COST, windowScope)
      row.markets = normal.map((run, index): [Run, Run] => [run, stress[index]])
      row.tapes = []
    }
  }
  const summarize = (runs: Run[], from: number, to: number) => measure(runs.flatMap(run => run.fills), from, to)
  const candidates = rows.map(row => {
    const normal = row.markets.map(([run]) => run)
    const stress = row.markets.map(([, run]) => run)
    return {
      plan: row.plan, windows: row.grid.name,
      development: summarize(normal, period.warmupEnd, period.selectionEnd),
      developmentStress: summarize(stress, period.warmupEnd, period.selectionEnd),
      validation: summarize(normal, period.selectionEnd, period.end),
      validationStress: summarize(stress, period.selectionEnd, period.end),
      opportunities: normal.reduce((sum, run) => sum + run.opportunities, 0),
      stageEvaluated: LAST_N_STAGES.map((_, index) => normal.reduce((sum, run) => sum + run.evaluated[index], 0)),
      stagePassed: LAST_N_STAGES.map((_, index) => normal.reduce((sum, run) => sum + run.passed[index], 0)),
      stageCarried: LAST_N_STAGES.map((_, index) => normal.reduce((sum, run) => sum + run.carried[index], 0)),
      ...(stageStats && {
        rawDevelopment: measure(normal.flatMap(run => run.rawFills), period.warmupEnd, period.selectionEnd),
        rawValidation: measure(normal.flatMap(run => run.rawFills), period.selectionEnd, period.end),
        rawValidationStress: measure(stress.flatMap(run => run.rawFills), period.selectionEnd, period.end),
        stageDevelopment: LAST_N_STAGES.map((_, index) => measure(normal.flatMap(run => run.stageFills[index]), period.warmupEnd, period.selectionEnd)),
        stageValidation: LAST_N_STAGES.map((_, index) => measure(normal.flatMap(run => run.stageFills[index]), period.selectionEnd, period.end)),
        stageValidationStress: LAST_N_STAGES.map((_, index) => measure(stress.flatMap(run => run.stageFills[index]), period.selectionEnd, period.end)),
        laneTypes: LAST_N_STAGES.map((_, index) => mergeLaneTypes(normal.map(run => run.laneTypes[index]))),
        laneTypeValidation: LAST_N_STAGES.map((_, index) => mergeTypeFills(normal.map(run => run.typeFills[index]), period.selectionEnd, period.end)),
      }),
    }
  })
  const qualifies = (value: ReturnType<typeof measure>) =>
    value.positions >= 30 && (value.pf ?? (value.allWin ? Infinity : 0)) >= 1.1 &&
    value.netUsd > 0 && value.maxClosedEquityDrawdownPct <= 5
  const selected = candidates.filter(row => qualifies(row.development) && qualifies(row.developmentStress))
    .sort((a, b) => (b.developmentStress.pf ?? 0) - (a.developmentStress.pf ?? 0) || b.development.positions - a.development.positions)
  return { period: { ...period, markets: period.markets.map(({ symbol, sha256 }) => ({ symbol, sha256 })) },
    selected: selected.map(row => ({ plan: row.plan.name, windows: row.windows })),
    validated: selected.filter(row => qualifies(row.validation) && qualifies(row.validationStress))
      .map(row => ({ plan: row.plan.name, windows: row.windows })),
    candidates,
  }
})
writeFileSync(outputPath, JSON.stringify({
  costsPct: { base: BASE_COST, stress: STRESS_COST }, notionalUsd: NOTIONAL, startingEquityUsd: STARTING_EQUITY,
  grid: GRIDS.map(grid => ({ name: grid.name, lanesPerStage: grid.stages.map(lanes => lanes.length), longModes: grid.longModes,
    ...(laneConfigNames ? {} : { stages: grid.stages }), legacyFloor: grid.legacyFloor, execFloor: grid.execFloor })),
  laneConfigs: laneConfigNames, maxChildren, windowScope, holdMinutes, automaticHold: autoHoldStudy, study, elapsedMs: performance.now() - began, maxRssKiB: process.resourceUsage().maxRSS,
}, null, 2) + "\n")
