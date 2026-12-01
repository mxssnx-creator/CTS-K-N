import { readFileSync, writeFileSync } from "node:fs"
import { performance } from "node:perf_hooks"
import { LAST_N_STAGES, stageLastNAncestors, type LastNStage } from "@/lib/disjoint-last-n"
import { runDcaBacktest, type DcaBacktestCandle, type DcaBacktestEntry, type DcaBacktestTrade } from "@/lib/dca-backtest"
import { DEFAULT_DCA_PROFILE, normalizeDcaProfile } from "@/lib/dca-strategy"
import { MAIN_TRADE_STAGE_PF_DEFAULTS } from "@/lib/main-trade-profit-factor"
import { strategyOutcomeRecord } from "@/lib/pos-history"
import { prepareStageLastNTape, selectStageLastNWindow, stageLastNLaneKey, stageLastNRetention, type StageLastNTape } from "@/lib/stage-last-n-lineage"
import { AUTO_PF_CALIBRATION, blockRequired, blockWindow, settledBlockProfitFactorFloor, type BlockPolicy, type BlockPrefix } from "@/shared/cts-lastn/blocks"
import { DAY, MINUTE, loadReplayCandles, type ReplayPeriod } from "./replay-market-input"
import { AUTO_HOLD_MINUTES, AUTO_HOLD_PROOF_WINDOW, chooseAutomaticHoldMs, type HoldTimeTrial } from "@/lib/position-hold-time"

const NOTIONAL = 100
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
type Grid = { name: string; stages: BlockPolicy[][]; legacyFloor?: boolean; execFloor?: number }
const autoPfStudy = process.argv.includes("--auto-pf-study")
const autoHoldStudy = process.argv.includes("--auto-hold-study")
const holdArgument = process.argv.find(argument => argument.startsWith("--hold-minutes="))
const holdMinutes = holdArgument ? Number(holdArgument.split("=")[1]) : 120
if (!Number.isSafeInteger(holdMinutes) || holdMinutes < 5 || holdMinutes > 720) {
  throw new Error("Hold study requires a whole number from 5 to 720 minutes")
}
const GRIDS: Grid[] = autoPfStudy ? [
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
type Decision = { key: string; history: string; pf: number }
type HoldStudyTrade = DcaBacktestTrade & { automaticHold?: boolean }
type Fill = { closedAt: number; pnlPct: number; adds: number; automaticHold?: boolean }
type Run = { fills: Fill[]; stageFills: Fill[][]; evaluated: number[]; passed: number[]; opportunities: number }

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

function replay(trades: readonly HoldStudyTrade[], grid: Grid, start: number, cost: number): Run {
  const result: Run = { fills: [], stageFills: [[], [], [], []], opportunities: 0, evaluated: [0, 0, 0, 0], passed: [0, 0, 0, 0] }
  const retain = stageLastNRetention(grid.stages.flat())
  const rings = new Map<string, string[]>()
  // qualified: the deepest stage's qualified lanes for this trade. Each one owns the outcome of its own exact path.
  let pending: { trade: HoldStudyTrade; path?: Decision; stagesReached: number; qualified: Decision[] } | undefined
  const bookClose = () => {
    if (!pending) return
    const { trade, path, qualified } = pending
    const modelNet = trade.pnlPctOfInitialNotional - (cost - BASE_COST) * trade.volumeRatio
    const record = strategyOutcomeRecord({
      pnl: modelNet, pnlPct: modelNet, positionCostPct: POSITION_COST, drawdownMinutes: trade.drawdownTimeMin,
    })
    if (record) {
      // Every qualified lane records the trade once, so no lane depends on which sibling was chosen for the position.
      const keys = [...new Set([trade.direction, ...qualified.flatMap(lane => stageLastNAncestors(lane.key))])]
      for (const key of keys) {
        const ring = rings.get(key) ?? []
        ring.unshift(record)
        if (ring.length > retain) ring.pop()
        rings.set(key, ring)
      }
    }
    const fill = { closedAt: trade.exitTime, pnlPct: modelNet, adds: trade.dcaSteps, automaticHold: trade.automaticHold }
    if (path) result.fills.push(fill)
    if (autoPfStudy) for (let stage = 0; stage < pending.stagesReached; stage++) result.stageFills[stage].push(fill)
    pending = undefined
  }
  for (const trade of trades) {
    if (pending && pending.trade.exitTime >= trade.entryTime) continue
    bookClose()
    pending = { trade, stagesReached: 0, qualified: [] }
    if (trade.entryTime < start) continue
    result.opportunities++
    let parents: Decision[] = [{ key: trade.direction, history: trade.direction, pf: 0 }]
    const tapes = new Map<string, StageLastNTape>()
    for (let index = 0; index < LAST_N_STAGES.length && parents.length > 0; index++) {
      const stage = LAST_N_STAGES[index]
      const finalFloor = stage === "live" ? grid.execFloor : undefined
      const stageTapes = finalFloor ? new Map<string, StageLastNTape>() : tapes
      const floor = grid.legacyFloor ? previousAutoPfFloor : finalFloor
        ? (prefix: BlockPrefix, policy: BlockPolicy) => Math.max(finalFloor, settledBlockProfitFactorFloor(prefix, policy))
        : undefined
      const children: Decision[] = []
      for (const parent of parents) for (const policy of grid.stages[index]) {
        result.evaluated[index]++
        const key = stageLastNLaneKey(parent.key, stage, policy)
        const evidence = Array.from(new Set([key, parent.key, parent.history]))
        for (const item of evidence) {
          const ring = rings.get(item)
          if (ring && !stageTapes.has(item)) stageTapes.set(item, prepareStageLastNTape(ring, floor))
        }
        const selected = selectStageLastNWindow(evidence, stageTapes, policy, {
          minProfitFactor: MAIN_TRADE_STAGE_PF_DEFAULTS[stage],
          minClassicProfitFactor: MAIN_TRADE_STAGE_PF_DEFAULTS[stage],
          maxDrawdownTime: 240,
        })
        if (selected) {
          result.passed[index]++
          children.push({ key, history: selected.historySetKey, pf: selected.stats.positionCostRatio })
        }
      }
      parents = children
      if (children.length > 0) {
        pending.stagesReached++
        pending.qualified = children
      }
    }
    const choice = parents.reduce<Decision | undefined>((best, row) =>
      !best || row.pf > best.pf || (row.pf === best.pf && row.key < best.key) ? row : best, undefined)
    pending.path = choice
  }
  bookClose()
  return result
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
if (!inputPath || !outputPath) throw new Error("Usage: last-n-stage-market-replay.ts STUDY.json RESULTS.json [--sweep [FROZEN.json]] [--auto-pf-study] [--hold-minutes=N] [--auto-hold-study]")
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
    .map(grid => ({ plan, grid, markets: Array<[Run, Run]>() })))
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
      row.markets.push([
        replay(trades, row.grid, period.warmupEnd, BASE_COST),
        replay(trades, row.grid, period.warmupEnd, STRESS_COST),
      ])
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
      ...(autoPfStudy && {
        stageValidation: LAST_N_STAGES.map((_, index) => measure(normal.flatMap(run => run.stageFills[index]), period.selectionEnd, period.end)),
        stageValidationStress: LAST_N_STAGES.map((_, index) => measure(stress.flatMap(run => run.stageFills[index]), period.selectionEnd, period.end)),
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
  grid: GRIDS, holdMinutes, automaticHold: autoHoldStudy, study, elapsedMs: performance.now() - began, maxRssKiB: process.resourceUsage().maxRSS,
}, null, 2) + "\n")
