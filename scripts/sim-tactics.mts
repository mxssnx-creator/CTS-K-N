/**
 * Tactic grid over one generated trade book (SIM_TRADES_OUT from scripts/sim-25x3d-lastn.mts).
 *
 *   node --import tsx scripts/sim-tactics.mts <book.json> [tactic,...]
 *
 * For each tactic and stage it prints orders, PF from entry (the engine ledger, flattered by the join),
 * PF of a fresh order opened at the join (what Real/Live earn), the validated evaluation PF, and the config edge:
 * the share of configs admitted at that stage whose join PF is above 1 in both halves of the trading window.
 */
import { readFileSync, writeFileSync } from "node:fs"
import { LAST_N_STAGES, ensureProcessingStageLastN, stageLastNChoices, stageLongMode, type LastNStage } from "../lib/disjoint-last-n.ts"
import { AXIS_MIN_PROFIT_FACTOR_DEFAULT } from "../lib/axis-performing.ts"
import { MAIN_TRADE_STAGE_PF_DEFAULTS } from "../lib/main-trade-profit-factor.ts"
import { createRequire } from "node:module"
import { blockPolicyKey } from "../shared/cts-lastn/blocks.ts"
import { progressLastNLanes, type LastNScoreTrade } from "../lib/trade-simulation/last-n-stage-score.ts"

// The engine code loads its own instance of a module that holds settings. A setter imported here would change a second
// copy the engine never reads, so take it from the instance the engine uses.
const { setOverallPfMinSamples, overallPfMinSamples } =
  createRequire(import.meta.url)("../shared/cts-lastn/blocks.ts") as typeof import("../shared/cts-lastn/blocks.ts")

interface BookTrade extends LastNScoreTrade {
  joinBars?: number
  confirmAt?: number | null
  confirmNetPct?: number
  joinExitTime?: number
  confirmExitTime?: number
  joinLaneNetPct?: number
  confirmLaneNetPct?: number
  confirms?: Record<string, [number, number, number, number]>
}
interface Book { tradeStart: number; start: number; end: number; cost: number; positionCost?: number; stake: number; trades: BookTrade[]; opens: BookTrade[] }

export interface Tactic {
  name: string
  /** Takes every knob of the named tactic; the ones given here win. */
  base?: string
  /** "confirm:N": valid for N minutes without a break (books made with SIM_CONFIRMS). "mark": first valid bar. "confirm": valid for the engine's confirm time (300 s). "early:k": first valid bar within k bars of entry. */
  join?: "mark" | "confirm" | `early:${number}` | `confirm:${number}`
  recordFrom?: "entry" | "join"
  edgeGate?: { minSamples: number; minPf: number; stages?: LastNStage[] }
  /** Overall positive-range minimum samples (lastNOverallMinSamples). */
  overallMinSamples?: number
  /** Scales every Long/Short window count (Last-N samples) at the stages after Base; Last stays as it is. */
  lastNScale?: number
  /** Added to each stage floor after Base, e.g. { live: 0.05 }. */
  floorAdd?: Partial<Record<LastNStage, number>>
  /** Axis from every Main Set and Block counts from every Real Set, as the engine creates them. */
  variants?: { axis?: boolean; block?: boolean; blockBest?: boolean; blockFloor?: boolean; axisMinPf?: number }
  /** Real's Last-N grid, replacing the engine's: explicit Short and Last (count, polarity) options. */
  realGrid?: { short: Opt[]; last: Opt[] }
  /** Live takes Real's Last-N policies, floor and long mode directly. */
  liveMirrorsReal?: boolean
  /** Live's Short minimum wins (Live only). */
  liveShortMinWins?: number
}
type Opt = { count: number; polarity: "positive" | "negative" }

export const TACTICS: Tactic[] = [
  { name: "T0 baseline" },
  { name: "T1 records-from-join", recordFrom: "join" },
  { name: "T2 early:2", join: "early:2" },
  { name: "T2 early:4", join: "early:4" },
  { name: "T2 early:8", join: "early:8" },
  { name: "T3 confirm", join: "confirm" },
  { name: "T4 edge 1.0/8 main+", edgeGate: { minSamples: 8, minPf: 1, stages: ["main", "real", "live"] } },
  { name: "T4 edge 1.1/16 main+", edgeGate: { minSamples: 16, minPf: 1.1, stages: ["main", "real", "live"] } },
  { name: "T4 edge 1.0/8 all", edgeGate: { minSamples: 8, minPf: 1 } },
  { name: "T5 overall-min 8", overallMinSamples: 8 },
  { name: "T5 overall-min 2", overallMinSamples: 2 },
  { name: "T5 lastN x0.5", lastNScale: 0.5 },
  { name: "T5 lastN x2", lastNScale: 2 },
  { name: "T6 live +0.05", floorAdd: { live: 0.05 } },
  { name: "T6 real+live +0.05", floorAdd: { real: 0.05, live: 0.05 } },
  { name: "C1 confirm + edge 1.0/8 live", join: "confirm", edgeGate: { minSamples: 8, minPf: 1, stages: ["live"] } },
  { name: "C2 confirm + edge 1.0/8 real+live", join: "confirm", edgeGate: { minSamples: 8, minPf: 1, stages: ["real", "live"] } },
  { name: "C3 confirm + lastN x0.5", join: "confirm", lastNScale: 0.5 },
  { name: "C4 confirm + lastN x2", join: "confirm", lastNScale: 2 },
  { name: "C5 confirm + live +0.05", join: "confirm", floorAdd: { live: 0.05 } },
  { name: "V1 axis+block", variants: { axis: true, block: true } },
  { name: "V2 axis", variants: { axis: true } },
  { name: "V3 block", variants: { block: true } },
  { name: "V4 block best+floor", join: "confirm", variants: { block: true, blockBest: true, blockFloor: true } },
  { name: "V5 axis min 1.5", join: "confirm", variants: { axis: true, axisMinPf: 1.5 } },
  { name: "V6 axis min 2", join: "confirm", variants: { axis: true, axisMinPf: 2 } },
  { name: "V7 block best+floor + axis 2", join: "confirm", variants: { axis: true, axisMinPf: 2, block: true, blockBest: true, blockFloor: true } },
  { name: "V0 confirm", join: "confirm" },
  { name: "J1 confirm + records-from-join", join: "confirm", recordFrom: "join" },
  ...[1, 15, 30, 60].map((wait): Tactic => ({ name: `W${wait} from-join, confirm ${wait}m`, join: `confirm:${wait}`, recordFrom: "join" })),
  { name: "J2 from-join + live mirrors real", join: "confirm", recordFrom: "join", liveMirrorsReal: true },
  // Real Last-N grid (Real stage only). R0 is the engine's current Real grid.
  { name: "R0 real current", join: "confirm", realGrid: { short: [{ count: 2, polarity: "positive" }, { count: 4, polarity: "positive" }, { count: 6, polarity: "positive" }], last: [{ count: 0, polarity: "positive" }, { count: 1, polarity: "negative" }, { count: 2, polarity: "negative" }, { count: 3, polarity: "negative" }, { count: 4, polarity: "negative" }, { count: 5, polarity: "negative" }] } },
  { name: "R1 real short +8,10", join: "confirm", realGrid: { short: [{ count: 2, polarity: "positive" }, { count: 4, polarity: "positive" }, { count: 6, polarity: "positive" }, { count: 8, polarity: "positive" }, { count: 10, polarity: "positive" }], last: [{ count: 0, polarity: "positive" }, { count: 1, polarity: "negative" }, { count: 2, polarity: "negative" }, { count: 3, polarity: "negative" }, { count: 4, polarity: "negative" }, { count: 5, polarity: "negative" }] } },
  { name: "R2 real last +pos 1-3", join: "confirm", realGrid: { short: [{ count: 2, polarity: "positive" }, { count: 4, polarity: "positive" }, { count: 6, polarity: "positive" }], last: [{ count: 0, polarity: "positive" }, { count: 1, polarity: "positive" }, { count: 2, polarity: "positive" }, { count: 3, polarity: "positive" }, { count: 1, polarity: "negative" }, { count: 2, polarity: "negative" }, { count: 3, polarity: "negative" }, { count: 4, polarity: "negative" }, { count: 5, polarity: "negative" }] } },
  { name: "R3 real short neg 4,8", join: "confirm", realGrid: { short: [{ count: 2, polarity: "positive" }, { count: 4, polarity: "positive" }, { count: 6, polarity: "positive" }, { count: 4, polarity: "negative" }, { count: 8, polarity: "negative" }], last: [{ count: 0, polarity: "positive" }, { count: 1, polarity: "negative" }, { count: 2, polarity: "negative" }, { count: 3, polarity: "negative" }, { count: 4, polarity: "negative" }, { count: 5, polarity: "negative" }] } },
  { name: "R4 real last neg 1-8", join: "confirm", realGrid: { short: [{ count: 2, polarity: "positive" }, { count: 4, polarity: "positive" }, { count: 6, polarity: "positive" }], last: [{ count: 0, polarity: "positive" }, { count: 1, polarity: "negative" }, { count: 2, polarity: "negative" }, { count: 3, polarity: "negative" }, { count: 4, polarity: "negative" }, { count: 5, polarity: "negative" }, { count: 6, polarity: "negative" }, { count: 7, polarity: "negative" }, { count: 8, polarity: "negative" }] } },
  { name: "R5 real short 3-10 last 0,1-3 pos", join: "confirm", realGrid: { short: [{ count: 3, polarity: "positive" }, { count: 4, polarity: "positive" }, { count: 5, polarity: "positive" }, { count: 6, polarity: "positive" }, { count: 8, polarity: "positive" }, { count: 10, polarity: "positive" }], last: [{ count: 0, polarity: "positive" }, { count: 1, polarity: "positive" }, { count: 2, polarity: "positive" }, { count: 3, polarity: "positive" }, { count: 1, polarity: "negative" }, { count: 2, polarity: "negative" }, { count: 3, polarity: "negative" }, { count: 4, polarity: "negative" }, { count: 5, polarity: "negative" }] } },
  ...["R3 real short neg 4,8", "R4 real last neg 1-8"].map((name): Tactic => ({ name: name.replace(" ", "J "), base: name, recordFrom: "join" })),
  // Live mirrors Real: the Live stage takes Real's policies and floor.
  { name: "M1 live mirrors real", join: "confirm", liveMirrorsReal: true },
  { name: "M2 live mirrors real, short wins 3", join: "confirm", liveMirrorsReal: true, liveShortMinWins: 3 },
  // Edge gate on Real and Live: a configuration is admitted only while its recent closes hold PF >= minPf.
  { name: "E1 edge 1.05/16 real+live", join: "confirm", edgeGate: { minSamples: 16, minPf: 1.05, stages: ["real", "live"] } },
  { name: "E2 edge 1.05/16 real+live, live mirrors real", join: "confirm", liveMirrorsReal: true, edgeGate: { minSamples: 16, minPf: 1.05, stages: ["real", "live"] } },
  { name: "E3 edge 1.10/32 real+live", join: "confirm", edgeGate: { minSamples: 32, minPf: 1.1, stages: ["real", "live"] } },
]

function pf(nets: number[]): number {
  let gain = 0
  let loss = 0
  for (const net of nets) { if (net > 0) gain += net; else loss -= net }
  return loss > 0 ? +(gain / loss).toFixed(3) : gain > 0 ? 999 : 0
}

/** Largest peak-to-trough of the summed percent results, in exit order. */
/** A fresh order ends at its own exit, not at the exit of the position it joined. */
const orderEnd = (trade: { exitTime: number; joinExitTime?: number }) => trade.joinExitTime ?? trade.exitTime

function drawdown(trades: ReadonlyArray<{ exitTime: number; joinExitTime?: number; joinNetPct?: number }>): number {
  let equity = 0
  let peak = 0
  let worst = 0
  for (const trade of trades.slice().sort((a, b) => orderEnd(a) - orderEnd(b))) {
    equity += trade.joinNetPct as number
    if (equity > peak) peak = equity
    if (peak - equity > worst) worst = peak - equity
  }
  return +worst.toFixed(1)
}

type GateTrade = { symbol: string; type: string; rule: string; direction: string; entryTime: number; exitTime: number; validAt?: number | null; netPct: number; joinNetPct?: number; joinExitTime?: number; laneNetPct?: number }
const gateGroup = (trade: GateTrade) => `${trade.type}|${trade.rule.split("|")[0]}|${trade.direction}`
/** Identical trades from several rules are one outcome. */
const outcomeKey = (trade: GateTrade) => `${trade.symbol}|${gateGroup(trade)}|${trade.validAt}|${trade.exitTime}|${(trade.joinNetPct as number).toFixed(4)}`

/**
 * Pre-execution Last-25 gate (docs/CTS-WIDE-POST-BASE-EVALUATION-POLICY.md): an order is sent only while the newest 25
 * distinct paper closes of its family x timeframe x side, scored from the join, hold PF >= floor. Fewer than 25: none.
 */
export function last25Gate<T extends GateTrade>(paper: readonly GateTrade[], orders: readonly T[], floor: number, window = 25) {
  const distinct = new Map<string, GateTrade>()
  for (const trade of paper) if (trade.validAt != null && Number.isFinite(trade.laneNetPct)) distinct.set(`${trade.symbol}|${gateGroup(trade)}|${trade.validAt}|${trade.exitTime}|${(trade.laneNetPct as number).toFixed(4)}`, trade)
  const closes = [...distinct.values()].sort((a, b) => a.exitTime - b.exitTime)
  const rings = new Map<string, number[]>()
  const passed: T[] = []
  let rejected = 0
  let tooFew = 0
  let pointer = 0
  for (const order of orders.slice().sort((a, b) => (a.validAt ?? a.entryTime) - (b.validAt ?? b.entryTime))) {
    const at = order.validAt ?? order.entryTime
    while (pointer < closes.length && closes[pointer].exitTime <= at) {
      const close = closes[pointer++]
      const ring = rings.get(gateGroup(close)) ?? []
      ring.push(close.laneNetPct as number)
      if (ring.length > window) ring.shift()
      rings.set(gateGroup(close), ring)
    }
    const ring = rings.get(gateGroup(order)) ?? []
    if (ring.length < window) tooFew++
    else if (pf(ring) > 1 && pf(ring) >= floor) passed.push(order)
    else rejected++
  }
  return { passed, rejected, tooFew }
}

function prepare(book: Book, tactic: Tactic): { trades: LastNScoreTrade[]; opens: LastNScoreTrade[] } {
  const early = tactic.join?.startsWith("early:") ? Number(tactic.join.slice(6)) : null
  const shape = (trade: BookTrade, open: boolean): LastNScoreTrade => {
    let validAt = trade.validAt ?? null
    let joinNetPct = trade.joinNetPct
    let joinExitTime = trade.joinExitTime
    let laneNetPct = trade.joinLaneNetPct
    if (tactic.join === "confirm") {
      validAt = trade.confirmAt ?? null
      joinNetPct = trade.confirmNetPct
      joinExitTime = trade.confirmExitTime
      laneNetPct = trade.confirmLaneNetPct
    } else if (tactic.join?.startsWith("confirm:")) {
      const alternative = trade.confirms?.[tactic.join.slice(8)]
      validAt = alternative?.[0] ?? null
      joinNetPct = alternative?.[1]
      joinExitTime = alternative?.[2]
      laneNetPct = alternative?.[3]
    } else if (early !== null && !open && (trade.joinBars === undefined || trade.joinBars > early)) {
      validAt = null
    }
    return {
      symbol: trade.symbol, type: trade.type, direction: trade.direction, rule: trade.rule,
      entryTime: trade.entryTime, exitTime: trade.exitTime, netPct: trade.netPct,
      // Warm-up history is evaluated, never booked.
      booked: !open && trade.entryTime >= book.tradeStart,
      coordinate: `${trade.symbol}|${trade.type}|${trade.rule}|${trade.direction}`,
      ...(trade.takeProfit ? { takeProfit: trade.takeProfit } : {}),
      validAt,
      ...(joinNetPct !== undefined ? { joinNetPct } : {}),
      ...(joinExitTime !== undefined ? { joinExitTime } : {}),
      ...(laneNetPct !== undefined ? { laneNetPct } : {}),
    }
  }
  const seen = new Set<string>()
  const trades: LastNScoreTrade[] = []
  for (const trade of book.trades) {
    const key = `${trade.symbol}|${trade.type}|${trade.rule}|${trade.direction}|${trade.entryTime}`
    if (seen.has(key)) continue
    seen.add(key)
    trades.push(shape(trade, false))
  }
  return { trades, opens: book.opens.map((trade) => shape(trade, true)) }
}

export function runTactic(book: Book, requested: Tactic) {
  const tactic: Tactic = requested.base
    ? { ...(TACTICS.find((item) => item.name === requested.base) as Tactic), ...requested }
    : requested
  const blocks = ensureProcessingStageLastN({}, 4, "full")
  const policiesByStage = Object.fromEntries(LAST_N_STAGES.map((stage) => {
    const choices = stageLastNChoices(blocks, stage)
    if (!tactic.lastNScale || stage === "base") return [stage, choices]
    const scaled = new Map<string, (typeof choices)[number]>()
    for (const choice of choices) {
      const next = {
        ...choice,
        long: choice.long ? Math.max(1, Math.round(choice.long * tactic.lastNScale)) : 0,
        short: choice.short ? Math.max(1, Math.round(choice.short * tactic.lastNScale)) : 0,
      }
      if (next.shortMinWins) next.shortMinWins = Math.min(next.shortMinWins, next.short)
      scaled.set(blockPolicyKey(next), next)
    }
    return [stage, [...scaled.values()]]
  }))
  if (tactic.realGrid) {
    const { short, last } = tactic.realGrid
    const real = {
      long: 0, short: short[0].count, minimal: last[0].count, shortPolarity: "positive" as const, minimalPolarity: "positive" as const,
      autoPfRatio: blocks.real?.autoPfRatio,
      grid: {
        long: [0],
        short: [...new Set(short.map((o) => o.count))],
        minimal: [...new Set(last.map((o) => o.count))],
        shortPolarity: ["positive", "negative"] as ("positive" | "negative")[],
        minimalPolarity: ["positive", "negative"] as ("positive" | "negative")[],
        shortOptions: short.map((o) => ({ ...o })),
        minimalOptions: last.map((o) => ({ ...o })),
      },
      longMode: "none" as const,
    }
    policiesByStage.real = stageLastNChoices({ ...blocks, real } as unknown as typeof blocks, "real")
  }
  const longModeByStage = Object.fromEntries(LAST_N_STAGES.map((stage) => [stage, stageLongMode(blocks, stage)])) as Record<LastNStage, ReturnType<typeof stageLongMode>>
  if (tactic.liveMirrorsReal) {
    policiesByStage.live = policiesByStage.real
    longModeByStage.live = longModeByStage.real
  }
  if (tactic.liveShortMinWins) {
    policiesByStage.live = policiesByStage.live.map((choice) => choice.short > 0
      ? { ...choice, shortMinWins: Math.min(tactic.liveShortMinWins as number, choice.short) }
      : choice)
  }
  const stagePf = { ...MAIN_TRADE_STAGE_PF_DEFAULTS }
  for (const [stage, add] of Object.entries(tactic.floorAdd ?? {})) stagePf[stage as LastNStage] += add as number
  if (tactic.liveMirrorsReal) stagePf.live = stagePf.real
  const { trades, opens } = prepare(book, tactic)
  const previousMinSamples = overallPfMinSamples()
  if (tactic.overallMinSamples) setOverallPfMinSamples(tactic.overallMinSamples)
  const mid = book.tradeStart + (book.end - book.tradeStart) / 2
  const progress = progressLastNLanes({
    trades, openPositions: opens, policiesByStage, stages: LAST_N_STAGES, stagePf,
    positionCostPct: book.positionCost ?? book.cost, stakeUsd: book.stake, splitAt: mid,
    longModeByStage,
    recordFrom: tactic.recordFrom ?? "entry",
    ...(tactic.edgeGate ? { edgeGate: tactic.edgeGate } : {}),
    variants: {
      ...(tactic.variants?.axis ? { axis: { performingOnly: true, axisMinProfitFactor: tactic.variants.axisMinPf ?? AXIS_MIN_PROFIT_FACTOR_DEFAULT } } : {}),
      ...(tactic.variants?.block ? { block: { maxStack: 6, volumeRatio: 0.2, incrementSteps: 3, pauseRatio: 1, bestOnly: tactic.variants.blockBest, floorGate: tactic.variants.blockFloor } } : {}),
    },
  })
  setOverallPfMinSamples(previousMinSamples)
  const rows = LAST_N_STAGES.map((stage) => {
    const admitted = progress.admitted.filter((trade) => trade.stage === stage)
    const replayed = admitted.filter((trade) => Number.isFinite(trade.joinNetPct))
    // Edge: configs admitted here with join PF above 1 in both halves.
    const halves = new Map<string, [number[], number[]]>()
    for (const trade of replayed) {
      const key = `${trade.symbol}|${trade.type}|${trade.rule}|${trade.direction}`
      const pair = halves.get(key) ?? [[], []]
      pair[trade.entryTime < mid ? 0 : 1].push(trade.joinNetPct as number)
      halves.set(key, pair)
    }
    let both = 0
    let firstGood = 0
    let firstGoodSecondGood = 0
    for (const [first, second] of halves.values()) {
      if (first.length && second.length) {
        both++
        if (pf(first) > 1) { firstGood++; if (pf(second) > 1) firstGoodSecondGood++ }
      }
    }
    // T7 regime guard: an order is placed only while the stage's shadow book (every order it would have placed)
    // holds PF >= 1 over its last W closes known at the join. The shadow keeps running while orders are paused.
    const guard = (window: number, byDirection = false) => {
      const ordered = replayed.slice().sort((a, b) => (a.validAt ?? a.entryTime) - (b.validAt ?? b.entryTime))
      const byExit = replayed.slice().sort((a, b) => orderEnd(a) - orderEnd(b))
      const placed: number[] = []
      let pointer = 0
      // byDirection: one ring per direction, an order only while its own direction's recent closes hold PF >= 1.
      const rings = new Map<string, number[]>()
      for (const trade of ordered) {
        const at = trade.validAt ?? trade.entryTime
        while (pointer < byExit.length && orderEnd(byExit[pointer]) <= at) {
          const ringKey = byDirection ? byExit[pointer].direction : "all"
          const ring = rings.get(ringKey) ?? []
          ring.push(byExit[pointer].joinNetPct as number)
          if (ring.length > window) ring.shift()
          rings.set(ringKey, ring)
          pointer++
        }
        const recent = rings.get(byDirection ? trade.direction : "all") ?? []
        // Cold start: too few known closes, no orders (too few samples is invalid).
        if (recent.length >= Math.min(window, 20) && pf(recent) >= 1) placed.push(trade.joinNetPct as number)
      }
      return { orders: placed.length, pf: pf(placed), net: +placed.reduce((sum, net) => sum + net, 0).toFixed(2) }
    }
    const row = progress.stages.find((item) => item.stage === stage)
    // The same order from several rules counts once: `distinct` is what an account would hold.
    const summary = (list: typeof replayed) => {
      const distinct = [...new Map(list.map((trade) => [outcomeKey(trade), trade])).values()]
      return { orders: list.length, pf: pf(list.map((t) => t.joinNetPct as number)), dd: drawdown(list),
        distinct: distinct.length, distinctPf: pf(distinct.map((t) => t.joinNetPct as number)),
        distinctNet: +distinct.reduce((sum, t) => sum + (t.joinNetPct as number), 0).toFixed(1), distinctDd: drawdown(distinct) }
    }
    const gate = last25Gate(trades, replayed, stagePf[stage])
    return {
      stage,
      orders: admitted.length,
      pfEntry: pf(admitted.map((trade) => trade.netPct)),
      pfJoin: pf(replayed.map((trade) => trade.joinNetPct as number)),
      netJoin: +replayed.reduce((sum, trade) => sum + (trade.joinNetPct as number), 0).toFixed(2),
      validated: row?.evalMeanRatio ?? null,
      configs: halves.size,
      // P(second half PF > 1 | first half PF > 1): how well a config's past predicts its next trades.
      edgePersist: firstGood ? +(firstGoodSecondGood / firstGood).toFixed(3) : null,
      edgeConfigs: both,
      edgeGated: row?.edgeGated ?? 0,
      variants: Object.fromEntries(["axis", "block"].map((kind) => {
        const of = admitted.filter((trade) => trade.rule.includes(`#${kind}:`))
        return [kind, { orders: of.length, pfEntry: pf(of.map((t) => t.netPct)), pfJoin: pf(of.filter((t) => Number.isFinite(t.joinNetPct)).map((t) => t.joinNetPct as number)) }]
      })),
      plain: summary(replayed),
      last25: { ...summary(gate.passed), rejected: gate.rejected, tooFew: gate.tooFew },
      guard50: guard(50),
      guard200: guard(200),
      guardDir50: guard(50, true),
      guardDir200: guard(200, true),
    }
  })
  // `admitted`: every admitted trade with its stage, for the per-lane diagnostics (scripts/sim-live-diagnose.mts).
  return { tactic: tactic.name, admitted: progress.admitted, raw: { trades: trades.filter((t) => t.booked).length, pfEntry: pf(trades.filter((t) => t.booked).map((t) => t.netPct)), pfJoin: pf(trades.filter((t) => t.booked && Number.isFinite(t.joinNetPct)).map((t) => t.joinNetPct as number)) }, rows }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const book = JSON.parse(readFileSync(process.argv[2], "utf8")) as Book
  const only = process.argv[3]?.split(",")
  const tactics = only ? TACTICS.filter((tactic) => only.some((name) => tactic.name.startsWith(name))) : TACTICS
  const results = []
  for (const tactic of tactics) {
    const started = Date.now()
    const result = runTactic(book, tactic)
    results.push(result)
    process.stdout.write(`\n${result.tactic}  (raw ${result.raw.trades} trades, PF entry ${result.raw.pfEntry}, PF join ${result.raw.pfJoin}; ${((Date.now() - started) / 1000).toFixed(0)}s)\n`)
    for (const row of result.rows) {
      process.stdout.write(`  ${row.stage.padEnd(5)} orders ${String(row.orders).padStart(7)}  PF entry ${String(row.pfEntry).padStart(6)}  PF join ${String(row.pfJoin).padStart(6)}  net join ${String(row.netJoin).padStart(9)}  validated ${row.validated ?? "-"}  configs ${row.configs}  edge ${row.edgePersist ?? "-"} (${row.edgeConfigs})  gated ${row.edgeGated}  | guard50 ${row.guard50.orders}@${row.guard50.pf} net ${row.guard50.net}  guard200 ${row.guard200.orders}@${row.guard200.pf} net ${row.guard200.net}  dir50 ${row.guardDir50.orders}@${row.guardDir50.pf} net ${row.guardDir50.net}  dir200 ${row.guardDir200.orders}@${row.guardDir200.pf} net ${row.guardDir200.net}${tactic.variants ? `  | axis ${row.variants.axis.orders}@${row.variants.axis.pfJoin} block ${row.variants.block.orders}@${row.variants.block.pfJoin}` : ""}\n`)
    }
  }
  process.stdout.write("\ntactic | stage | distinct orders @ PF net dd | Last-25 gate: distinct orders @ PF net dd (rejected, too few)\n")
  for (const result of results) for (const row of result.rows) {
    const text = (item: typeof row.plain) => `${item.distinct}@${item.distinctPf} net ${item.distinctNet} dd ${item.distinctDd}`
    process.stdout.write(`${result.tactic} | ${row.stage} | ${text(row.plain)} | ${text(row.last25)} (${row.last25.rejected}, ${row.last25.tooFew})\n`)
  }
  if (process.env.SIM_TACTICS_OUT) writeFileSync(process.env.SIM_TACTICS_OUT, JSON.stringify(results, null, 1))
}
