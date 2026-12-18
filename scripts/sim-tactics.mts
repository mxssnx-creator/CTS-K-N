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
import { setOverallPfMinSamples, overallPfMinSamples, blockPolicyKey } from "../shared/cts-lastn/blocks.ts"
import { progressLastNLanes, type LastNScoreTrade } from "../lib/trade-simulation/last-n-stage-score.ts"

interface BookTrade extends LastNScoreTrade {
  joinBars?: number
  confirmAt?: number | null
  confirmNetPct?: number
}
interface Book { tradeStart: number; start: number; end: number; cost: number; stake: number; trades: BookTrade[]; opens: BookTrade[] }

export interface Tactic {
  name: string
  /** "mark": first valid bar. "confirm": second valid bar in a row. "early:k": first valid bar within k bars of entry. */
  join?: "mark" | "confirm" | `early:${number}`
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
}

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
]

function pf(nets: number[]): number {
  let gain = 0
  let loss = 0
  for (const net of nets) { if (net > 0) gain += net; else loss -= net }
  return loss > 0 ? +(gain / loss).toFixed(3) : gain > 0 ? 999 : 0
}

function prepare(book: Book, tactic: Tactic): { trades: LastNScoreTrade[]; opens: LastNScoreTrade[] } {
  const early = tactic.join?.startsWith("early:") ? Number(tactic.join.slice(6)) : null
  const shape = (trade: BookTrade, open: boolean): LastNScoreTrade => {
    let validAt = trade.validAt ?? null
    let joinNetPct = trade.joinNetPct
    if (tactic.join === "confirm") {
      validAt = trade.confirmAt ?? null
      joinNetPct = trade.confirmNetPct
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

export function runTactic(book: Book, tactic: Tactic) {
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
  const stagePf = { ...MAIN_TRADE_STAGE_PF_DEFAULTS }
  for (const [stage, add] of Object.entries(tactic.floorAdd ?? {})) stagePf[stage as LastNStage] += add as number
  const { trades, opens } = prepare(book, tactic)
  const previousMinSamples = overallPfMinSamples()
  if (tactic.overallMinSamples) setOverallPfMinSamples(tactic.overallMinSamples)
  const mid = book.tradeStart + (book.end - book.tradeStart) / 2
  const progress = progressLastNLanes({
    trades, openPositions: opens, policiesByStage, stages: LAST_N_STAGES, stagePf,
    positionCostPct: book.cost, stakeUsd: book.stake, splitAt: mid,
    longModeByStage: Object.fromEntries(LAST_N_STAGES.map((stage) => [stage, stageLongMode(blocks, stage)])),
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
      const byExit = replayed.slice().sort((a, b) => a.exitTime - b.exitTime)
      const placed: number[] = []
      let pointer = 0
      // byDirection: one ring per direction, an order only while its own direction's recent closes hold PF >= 1.
      const rings = new Map<string, number[]>()
      for (const trade of ordered) {
        const at = trade.validAt ?? trade.entryTime
        while (pointer < byExit.length && byExit[pointer].exitTime <= at) {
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
      guard50: guard(50),
      guard200: guard(200),
      guardDir50: guard(50, true),
      guardDir200: guard(200, true),
    }
  })
  return { tactic: tactic.name, raw: { trades: trades.filter((t) => t.booked).length, pfEntry: pf(trades.filter((t) => t.booked).map((t) => t.netPct)), pfJoin: pf(trades.filter((t) => t.booked && Number.isFinite(t.joinNetPct)).map((t) => t.joinNetPct as number)) }, rows }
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
  if (process.env.SIM_TACTICS_OUT) writeFileSync(process.env.SIM_TACTICS_OUT, JSON.stringify(results, null, 1))
}
