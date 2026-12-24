/**
 * 25 symbols, last 3 days, every indication, then Last-N the way live progress does.
 * Base, Main, Real and Exec each use that stage's own policy grid. A policy that
 * validates becomes its own Set, and the next stage only sees that Set's entries.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { LAST_N_STAGES, ensureProcessingStageLastN, stageLastNChoices, stageLongMode } from "../lib/disjoint-last-n.ts"
import { AXIS_MIN_PROFIT_FACTOR_DEFAULT } from "../lib/axis-performing.ts"
import {
  evaluateIndicationFamilies,
  holdReturnPct,
  normalizeFamilySettings,
  signalHoldBars,
} from "../lib/indication-families.ts"
import { MAIN_TRADE_STAGE_PF_DEFAULTS, movePctToMainTradePfRatio } from "../lib/main-trade-profit-factor.ts"
import { RANGE_BAND_BAR_MINUTES, RANGE_INDICATION_PROFILES, rangeTradeExit } from "../lib/range-indication-grids.ts"
import { POSITION_COST_PERCENT_DEFAULT } from "../lib/position-cost.ts"
import { roundTripCostPercent } from "../lib/trading-round-trip-cost.ts"
import { DEFAULT_POSITION_HOLD_MS } from "../lib/position-hold-time.ts"
import { LANE_JOIN_CONFIRM_SECONDS_DEFAULT } from "../lib/stage-lane-open-entries.ts"
import { buildSignalRangeConfigs, dominatedDirection, signalRangeExit } from "../lib/signal-range-sets.ts"
import { defaultSignalReplayConfig, distinctSignalSources, replaySignalConfigs, replaySignalMatrix, signalReplayGrid } from "../lib/trade-simulation/signal-replay.ts"
import { DEFAULT_SIGNAL_INDICATION_SETTINGS } from "../lib/signal-indication.ts"
import { buildSignalTradeConfigurations } from "../lib/signal-config-matrix.ts"
import { deriveProtectionFromSignalRisk } from "../lib/strategy-coordinator.ts"
import type { SignalTradeConfiguration } from "../lib/signal-config-matrix.ts"
import { replayDirectIndicationTypes, typeReplayWarmupMinutes } from "../lib/trade-engine/prehistoric-type-replay.ts"
import { loadDirectIndicationSettings } from "../lib/trade-engine/indication-processor-fixed.ts"
import { StepBasedIndicators } from "../lib/step-based-indicators.ts"
import { deriveAdaptiveTrendProtection, deriveDirectTypeProtection, deriveProtectionFromProfitFactor } from "../lib/strategy-coordinator.ts"
import { progressLastNLanes, type LastNAdmittedTrade, type LastNStage } from "../lib/trade-simulation/last-n-stage-score.ts"

/** The bracket the engine really places for a Signal configuration. */
const signalBracket = (config: SignalTradeConfiguration) => deriveProtectionFromSignalRisk({
  sourceIds: ["sim"], sourceId: "sim", configId: config.id, takeProfitPct: config.takeProfitPct, stopLossPct: config.stopLossPct,
  rewardRisk: config.takeProfitPct / config.stopLossPct, agreement: 1, confidence: 1, generatedAt: 0,
}) ?? config

const SYMBOLS = [
  "BTC", "ETH", "SOL", "BNB", "XRP", "DOGE", "ADA", "AVAX", "LINK", "DOT",
  "ATOM", "LTC", "UNI", "NEAR", "OP", "ARB", "APT", "SUI", "INJ", "TIA",
  "SEI", "WLD", "PYTH", "JUP", "TRX",
].map((base) => `${base}-USDT`).filter((symbol) => !process.env.SIM_SYMBOLS || process.env.SIM_SYMBOLS.split(",").includes(symbol.replace("-USDT", "")))

/**
 * What a close pays, in percent: the engine's round trip (0.15). SIM_COST overrides it for comparisons. The PF ratio is
 * counted in PositionCosts, which is a unit and not the fee.
 */
const COST = Number(process.env.SIM_COST) > 0 ? Number(process.env.SIM_COST) : roundTripCostPercent()
const POSITION_COST = POSITION_COST_PERCENT_DEFAULT
// SIM_DAYS up to 30, default 10. Bars are fetched in pages, so every timeframe covers the whole window.
const DAYS = Math.min(30, Math.max(1, Number(process.env.SIM_DAYS) || 10))
// SIM_HISTORY_BARS: closes each cycle evaluates (the newest N). The engine keeps a bounded tape too; a whole-window
// slice per bar is quadratic on a 1-minute tape. 0 keeps the whole history.
const HISTORY_BARS = Math.max(0, Number(process.env.SIM_HISTORY_BARS ?? 600))
// SIM_WARMUP_DAYS: history before the trading window ("prehistoric" calculation). Its trades are evaluated by every
// Last-N lane like any close, but never booked; only entries inside the last SIM_DAYS count.
const WARMUP_DAYS = Math.min(10, Math.max(0, Number(process.env.SIM_WARMUP_DAYS) || 0))
// SIM_INTERVALS: the timeframes to run. Default every one: 1m, 3m, 5m, 15m, 30m, 1h, 4h.
const INTERVALS = (process.env.SIM_INTERVALS || "1m,3m,5m,15m,30m,1h,4h").split(",").map((value) => value.trim()).filter(Boolean)
const INTERVAL_MS: Record<string, number> = { "1m": 60_000, "3m": 180_000, "5m": 300_000, "15m": 900_000, "30m": 1_800_000, "1h": 3_600_000, "4h": 14_400_000 }
const INTERVAL = INTERVALS.join("+")
const STAKE = 10
// Every strategy overlay. A strategy is its own configuration, so its own Base Set.
const STRATEGIES = (process.env.SIM_STRATEGIES || "normal,trailing-fixed,trailing-dynamic,dca").split(",").map((value) => value.trim()).filter(Boolean) as Strategy[]
type Strategy = "normal" | "trailing-fixed" | "trailing-dynamic" | "block" | "dca"
// Block and Axis are variant Sets where the engine creates them: Axis from every Main Set, Block counts from every
// Real Set (lib/trade-simulation/block-axis-variants.ts, engine functions). Default "axis" (Block is off in the engine by
// default); SIM_VARIANTS=block,axis adds Block, none turns both off.
// SIM_AXIS_FULL=1 runs the full Axis matrix instead of the performing lanes. The "block" strategy is the old x1.2
// overlay, kept for comparison only.
const VARIANTS = new Set((process.env.SIM_VARIANTS ?? "axis").split(",").map((value) => value.trim()).filter((value) => value && value !== "none"))

interface Bar { t: number; c: number; o: number; h: number; l: number; v?: number }

interface Exit { pnl: number; exitIndex: number }
/** One entry under a strategy overlay: PnL net of cost and the bar it ends on. Null while it is still open at the last bar. */
function strategyPnl(bars: Bar[], index: number, direction: "long" | "short", hold: number, strategy: Strategy): Exit | null {
  const entry = bars[index]?.c
  if (!(entry > 0)) return null
  const last = index + hold
  if (last <= index) return null
  const ended = last < bars.length
  const tapeEnd = Math.min(last, bars.length - 1)
  const sign = direction === "long" ? 1 : -1
  if (strategy === "normal" || strategy === "block") {
    if (!ended) return null
    const pnl = (bars[last].c - entry) / entry * 100 * sign - COST
    return { pnl: strategy === "block" ? pnl * 1.2 : pnl, exitIndex: last }
  }
  if (strategy === "dca") {
    if (!ended) return null
    let average = entry
    let added = false
    for (let step = index + 1; step <= last; step++) {
      const worst = direction === "long" ? bars[step].l : bars[step].h
      if ((entry - worst) / entry * 100 * sign >= 0.35) {
        const fill = direction === "long" ? Math.min(bars[step].o, entry * (1 - 0.0035)) : Math.max(bars[step].o, entry * (1 + 0.0035))
        average = (entry + fill) / 2
        added = true
        break
      }
    }
    return { pnl: ((bars[last].c - average) / average * 100 * sign - COST) * (added ? 2 : 1), exitIndex: last }
  }
  let peak = 0
  let stopPrice = direction === "long" ? entry * (1 - 0.008) : entry * (1 + 0.008)
  for (let step = index + 1; step <= tapeEnd; step++) {
    const bar = bars[step]
    const worst = direction === "long" ? bar.l : bar.h
    const best = direction === "long" ? bar.h : bar.l
    if (direction === "long" ? worst <= stopPrice : worst >= stopPrice) {
      const fill = direction === "long" ? Math.min(stopPrice, bar.o) : Math.max(stopPrice, bar.o)
      return { pnl: (fill - entry) / entry * 100 * sign - COST, exitIndex: step }
    }
    const favorable = Math.max(0, (best - entry) / entry * 100 * sign)
    if (favorable > peak) peak = favorable
    if (peak >= 0.3) {
      const gap = strategy === "trailing-fixed" ? 0.8 : Math.max(0.15, peak * 0.2)
      const next = direction === "long" ? entry * (1 + (peak - gap) / 100) : entry * (1 - (peak - gap) / 100)
      stopPrice = direction === "long" ? Math.max(stopPrice, next) : Math.min(stopPrice, next)
    }
  }
  return ended ? { pnl: (bars[last].c - entry) / entry * 100 * sign - COST, exitIndex: last } : null
}

/** From the join price to the position's own close, cost once. */
function laneNet(entry: number, join: number, direction: string, netPct: number): number | undefined {
  if (!(entry > 0) || !(join > 0)) return undefined
  const sign = direction === "long" ? 1 : -1
  const exit = entry * (1 + sign * (netPct + COST) / 100)
  return (exit - join) / join * 100 * sign - COST
}

/** Bars a mark must stay valid for the confirmed join: the engine's laneJoinConfirmSeconds default, at least one bar. */
const confirmBars = (intervalMs: number) => Math.max(1, Math.ceil(LANE_JOIN_CONFIRM_SECONDS_DEFAULT * 1000 / intervalMs))

/** First bar after entry, before `exitBar`, at which the mark has been above 1 for `needed` bars in a row. -1: never. */
function confirmedIndex(bars: Bar[], bar: number, exitBar: number, direction: string, needed: number): number {
  const entry = bars[bar]?.c
  if (!(entry > 0)) return -1
  const sign = direction === "long" ? 1 : -1
  let since = -1
  for (let at = bar + 1; at < exitBar && at < bars.length; at++) {
    if (!(movePctToMainTradePfRatio((bars[at].c - entry) / entry * 100 * sign - COST, POSITION_COST) > 1)) { since = -1; continue }
    if (since < 0) since = at
    if (at - since >= needed) return at
  }
  return -1
}
/** SIM_CONFIRMS=1,15,30: also replay these confirm times (minutes) for scripts/sim-tactics.mts "confirm:N". */
const CONFIRM_STUDY_MINUTES = (process.env.SIM_CONFIRMS || "").split(",").map(Number).filter((value) => value > 0)
interface RawTrade {
  confirms?: Record<number, [at: number, netPct: number, exitTime: number, laneNetPct: number]>
  symbol: string
  type: string
  direction: string
  rule: string
  entryTime: number
  exitTime: number
  netPct: number
  booked: true
  validAt: number | null
  /** A fresh order opened at the join bar (validAt), with the same exits from that price, cost once. What Live earns. */
  joinNetPct?: number
  /** Minutes from entry to the join. */
  joinBars?: number
  /** Confirmed join: the second bar in a row with a valid mark. Its time and fresh-order replay. */
  confirmAt?: number | null
  confirmNetPct?: number
  /** When each fresh order ends (it outlives the position it joined), so its result is never used earlier. */
  joinExitTime?: number
  confirmExitTime?: number
  /** From the join price to this position's own close: what a lane Set books. */
  joinLaneNetPct?: number
  confirmLaneNetPct?: number
  /** Market-price take-profit in percent of a config with a fixed target: its own stage floor ladder. */
  takeProfit?: number
}
interface OpenPosition {
  symbol: string
  type: string
  direction: string
  rule: string
  entryTime: number
  exitTime: number
  netPct: number
  booked: false
  validAt: number | null
}

/** Mark (net %) when each position first became valid, keyed by trade identity. */
const validMarks = new Map<string, number>()
const tradeId = (t: { symbol: string; type: string; direction: string; rule: string; entryTime: number }) =>
  `${t.symbol}|${t.type}|${t.direction}|${t.rule}|${t.entryTime}`

/** First bar time after entry, up to `last`, where the open mark is above 1 (net of cost). Null: never. */
function firstValidAt(bars: Bar[], bar: number, last: number, direction: "long" | "short", id?: string): number | null {
  const entry = bars[bar]?.c
  if (!(entry > 0)) return null
  const sign = direction === "long" ? 1 : -1
  for (let index = bar + 1; index <= last && index < bars.length; index++) {
    const mark = (bars[index].c - entry) / entry * 100 * sign - COST
    if (movePctToMainTradePfRatio(mark, POSITION_COST) > 1) {
      if (id) validMarks.set(id, mark)
      return bars[index].t
    }
  }
  return null
}

/** Bar index of the first valid mark after entry, up to `last`. -1: never. */
function firstValidIndex(bars: Bar[], bar: number, last: number, direction: "long" | "short"): number {
  const entry = bars[bar]?.c
  if (!(entry > 0)) return -1
  const sign = direction === "long" ? 1 : -1
  for (let index = bar + 1; index <= last && index < bars.length; index++) {
    if (movePctToMainTradePfRatio((bars[index].c - entry) / entry * 100 * sign - COST, POSITION_COST) > 1) return index
  }
  return -1
}

function unrealizedPct(closes: number[], bar: number, direction: "long" | "short"): number | null {
  if (bar >= closes.length - 1) return null
  const entry = closes[bar]
  const last = closes[closes.length - 1]
  if (!(entry > 0) || !(last > 0)) return null
  const sign = direction === "long" ? 1 : -1
  return ((last - entry) / entry * 100 * sign) - COST
}

function num(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

async function fetchPage(symbol: string, interval: string, start: number, end: number): Promise<Bar[]> {
  const url = `https://open-api.bingx.com/openApi/swap/v3/quote/klines?symbol=${encodeURIComponent(symbol)}&interval=${interval}&startTime=${start}&endTime=${end}&limit=1000`
  let last = "failed"
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 700 * attempt))
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(20_000) })
      if (!response.ok) { last = `HTTP ${response.status}`; continue }
      const json = await response.json() as { code?: number; msg?: string; data?: unknown }
      if (json.code !== 0) { last = `${json.code} ${json.msg || ""}`; continue }
      const rows = Array.isArray(json.data) ? json.data : []
      const bars: Bar[] = []
      for (const row of rows) {
        const item = row as Record<string, unknown>
        const c = num(item.close ?? item.c)
        const bar = { t: num(item.time ?? item.t), c, o: num(item.open ?? item.o) || c, h: num(item.high ?? item.h) || c, l: num(item.low ?? item.l) || c, v: num(item.volume ?? item.v) }
        if (bar.t >= start && bar.t < end && bar.c > 0) bars.push(bar)
      }
      return bars
    } catch (error) {
      last = error instanceof Error ? error.message : String(error)
    }
  }
  throw new Error(last)
}

/** Every bar of the window, in pages of 1000. */
async function fetchBars(symbol: string, interval: string, start: number, end: number): Promise<Bar[]> {
  const step = INTERVAL_MS[interval]
  if (!step) throw new Error(`unknown interval ${interval}`)
  const byTime = new Map<number, Bar>()
  for (let from = start; from < end; from += step * 1000) {
    const to = Math.min(end, from + step * 1000)
    for (const bar of await fetchPage(symbol, interval, from, to)) byTime.set(bar.t, bar)
  }
  return [...byTime.values()].sort((a, b) => a.t - b.t)
}

function bookStats(trades: { netPct: number }[]) {
  let win = 0
  let loss = 0
  let net = 0
  let peak = 0
  let equity = 0
  let drawdown = 0
  let wins = 0
  for (const trade of trades) {
    if (trade.netPct > 0) { win += trade.netPct; wins++ }
    else loss += -trade.netPct
    net += trade.netPct
    equity += trade.netPct
    peak = Math.max(peak, equity)
    drawdown = Math.max(drawdown, peak - equity)
  }
  return {
    trades: trades.length,
    net: +net.toFixed(2),
    profitFactor: loss > 0 ? +(win / loss).toFixed(3) : win > 0 ? 999 : 0,
    drawdown: +drawdown.toFixed(2),
    winRate: trades.length ? +(wins / trades.length * 100).toFixed(1) : 0,
  }
}

function pfLabel(value: { value: number | null; infinite: boolean } | undefined): string {
  if (!value) return "–"
  if (value.infinite) return "∞"
  return value.value == null ? "–" : value.value.toFixed(3)
}

function color(value: number): string {
  if (!Number.isFinite(value) || value === 0) return "#2a3142"
  if (value >= 1.5) return "#1f8a4c"
  if (value >= 1.05) return "#3d7a44"
  if (value >= 0.95) return "#8a6a2f"
  return "#8a3340"
}

function heatmap(title: string, rows: string[], cols: string[], value: (row: string, col: string) => number, format: (n: number) => string, paint: (n: number) => string = color): string {
  const head = cols.map((col) => `<th>${col}</th>`).join("")
  const body = rows.map((row) => `<tr><th>${row}</th>${cols.map((col) => {
    const n = value(row, col)
    return `<td style="background:${paint(n)}">${format(n)}</td>`
  }).join("")}</tr>`).join("")
  return `<section><h2>${title}</h2><div class="scroll"><table class="heat"><thead><tr><th></th>${head}</tr></thead><tbody>${body}</tbody></table></div></section>`
}

function barsSvg(title: string, labels: string[], values: number[]): string {
  const width = 920
  const height = 28 * Math.max(1, labels.length) + 24
  const max = Math.max(1, ...values.map((value) => Math.abs(value)))
  const rows = labels.map((label, index) => {
    const value = values[index] || 0
    const w = Math.abs(value) / max * (width - 280)
    const y = 16 + index * 28
    return `<text x="0" y="${y + 12}" fill="#c9d4e5" font-size="12">${label}</text>
      <rect x="170" y="${y}" width="${w.toFixed(1)}" height="16" fill="${value >= 0 ? "#3ddc97" : "#ff6b6b"}" rx="3"></rect>
      <text x="${180 + w}" y="${y + 12}" fill="#c9d4e5" font-size="12">${value.toFixed(2)}</text>`
  }).join("")
  return `<section><h2>${title}</h2><svg viewBox="0 0 ${width} ${height}" width="100%">${rows}</svg></section>`
}

function lineSvg(title: string, series: { name: string; color: string; points: number[] }[]): string {
  const width = 920
  const height = 280
  const flat = series.flatMap((item) => item.points)
  const min = Math.min(0, ...flat, 0)
  const max = Math.max(1, ...flat, 0)
  const span = max - min || 1
  const path = (points: number[]) => points.map((point, index) => {
    const x = 40 + (index / Math.max(1, points.length - 1)) * (width - 60)
    const y = 20 + (1 - (point - min) / span) * (height - 50)
    return `${index === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`
  }).join(" ")
  const lines = series.map((item) => `<path d="${path(item.points)}" fill="none" stroke="${item.color}" stroke-width="2"></path>`).join("")
  const legend = series.map((item, index) => `<text x="${40 + index * 160}" y="${height - 8}" fill="${item.color}" font-size="12">${item.name}</text>`).join("")
  return `<section><h2>${title}</h2><svg viewBox="0 0 ${width} ${height}" width="100%">${lines}${legend}</svg></section>`
}

function equityOf(trades: LastNAdmittedTrade[]): number[] {
  const ordered = trades.slice().sort((a, b) => a.exitTime - b.exitTime || a.entryTime - b.entryTime)
  const points = [0]
  let running = 0
  for (const trade of ordered) {
    running += trade.netPct
    points.push(+running.toFixed(2))
  }
  const step = Math.ceil(points.length / 180)
  return points.filter((_, index) => index % step === 0 || index === points.length - 1)
}

/** SIM_BARS=<dir> keeps fetched bars there and reuses them, so two runs compare on the same data. */
/** Finished replays kept beside the bars (SIM_BARS), so a rebuilt book does not repeat them. */
async function cachedReplay<T>(name: string, run: () => Promise<T>): Promise<T> {
  const dir = process.env.SIM_BARS
  if (!dir) return run()
  const file = `${dir}/replay-${name}.json`
  if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8")) as T
  const result = await run()
  writeFileSync(file, JSON.stringify(result))
  return result
}

async function cachedBars(symbol: string, interval: string, start: number, end: number): Promise<Bar[]> {
  const dir = process.env.SIM_BARS
  if (!dir) return fetchBars(symbol, interval, start, end)
  const file = `${dir}/${symbol}-${interval}-${start}-${end}-ohlc.json`
  if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8")) as Bar[]
  const bars = await fetchBars(symbol, interval, start, end)
  mkdirSync(dir, { recursive: true })
  if (bars.length > 0) writeFileSync(file, JSON.stringify(bars))
  return bars
}

// SIM_STUDY=signal: replay the engine Signal grid on every symbol's 1-minute tape only, select settings on the
// first half (PF, drawdown, orders) and report them on the second half. No stage pipeline.
const STUDY = process.env.SIM_STUDY || ""

function writeSignalStudy(closes: ReturnType<typeof replaySignalConfigs>, start: number, end: number) {
  const mid = start + (end - start) / 2
  const days = (end - start) / 86_400_000
  const book = () => ({ n: 0, gp: 0, gl: 0, eq: 0, peak: 0, dd: 0 })
  type B = ReturnType<typeof book>
  const byConfig = new Map<string, { a: B; b: B }>()
  for (const close of [...closes].sort((x, y) => x.exitTime - y.exitTime)) {
    let row = byConfig.get(close.config)
    if (!row) byConfig.set(close.config, row = { a: book(), b: book() })
    const b = close.entryTime < mid ? row.a : row.b
    b.n++
    if (close.netPct > 0) b.gp += close.netPct
    else b.gl -= close.netPct
    b.eq += close.netPct
    b.peak = Math.max(b.peak, b.eq)
    b.dd = Math.max(b.dd, b.peak - b.eq)
  }
  const out = (b: B) => ({ orders: b.n, perDay: +(b.n / (days / 2)).toFixed(1), pf: +(b.gl > 0 ? b.gp / b.gl : b.gp > 0 ? 999 : 0).toFixed(3), net: +(b.gp - b.gl).toFixed(2), drawdown: +b.dd.toFixed(2) })
  const rows = [...byConfig].map(([config, row]) => ({ config, select: out(row.a), validate: out(row.b) }))
  const minOrders = Number(process.env.STUDY_MIN_ORDERS ?? 200)
  // Score: PF, with drawdown relative to net as a penalty; enough orders required.
  const score = (r: { pf: number; net: number; drawdown: number; orders: number }) => r.orders < minOrders ? -Infinity : r.pf - 0.25 * (r.drawdown / Math.max(1, Math.abs(r.net)))
  rows.sort((x, y) => score(y.select) - score(x.select))
  const report = {
    window: { start: new Date(start).toISOString(), mid: new Date(mid).toISOString(), end: new Date(end).toISOString() },
    configs: rows.length,
    default: rows.find((r) => r.config === `a${DEFAULT_SIGNAL_INDICATION_SETTINGS.stopLossAtrMultiplier}_rr${DEFAULT_SIGNAL_INDICATION_SETTINGS.takeProfitRewardRisk}_s${DEFAULT_SIGNAL_INDICATION_SETTINGS.minimumStrength}_c${DEFAULT_SIGNAL_INDICATION_SETTINGS.minimumConfidence}_trailing`),
    pfAbove1BothHalves: rows.filter((r) => r.select.pf > 1 && r.validate.pf > 1 && r.select.orders >= minOrders).length,
    topBySelect: rows.slice(0, 15),
    topByValidate: [...rows].filter((r) => r.validate.orders >= minOrders / 2).sort((x, y) => y.validate.pf - x.validate.pf).slice(0, 5),
  }
  const outDir = process.env.SIM_OUT || "/workspace/artifacts"
  mkdirSync(outDir, { recursive: true })
  writeFileSync(`${outDir}/signal-study.json`, JSON.stringify({ ...report, rows }))
  console.log(JSON.stringify(report, null, 1))
}

/** Per source x config x direction: PF, drawdown and orders on each half. Flat [entry, exit, net] triples. */
function writeSignalMatrixStudy(study: Map<string, number[]>, start: number, end: number) {
  const mid = start + (end - start) / 2
  const halfDays = (end - start) / 86_400_000 / 2
  const stats = (rows: number[][]) => {
    rows.sort((a, b) => a[1] - b[1])
    let gp = 0, gl = 0, eq = 0, peak = 0, dd = 0
    for (const [, , net] of rows) { if (net > 0) gp += net; else gl -= net; eq += net; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq) }
    return { orders: rows.length, perDay: +(rows.length / halfDays).toFixed(1), pf: +(gl > 0 ? gp / gl : gp > 0 ? 999 : 0).toFixed(3), net: +(gp - gl).toFixed(2), drawdown: +dd.toFixed(2) }
  }
  const rows: { key: string; source: string; config: string; direction: string; select: ReturnType<typeof stats>; validate: ReturnType<typeof stats> }[] = []
  for (const [key, flat] of study) {
    const a: number[][] = [], b: number[][] = []
    for (let i = 0; i < flat.length; i += 3) (flat[i] < mid ? a : b).push([flat[i], flat[i + 1], flat[i + 2]])
    const [source, config, direction] = key.split("|")
    rows.push({ key, source, config, direction, select: stats(a), validate: stats(b) })
  }
  const minOrders = Number(process.env.STUDY_MIN_ORDERS ?? 100)
  const pooled = (pick: (r: typeof rows[number]) => string) => {
    const by = new Map<string, { a: [number, number, number]; b: [number, number, number] }>()
    for (const r of rows) {
      const k = pick(r)
      const g = by.get(k) ?? { a: [0, 0, 0], b: [0, 0, 0] }
      for (const [half, s] of [[g.a, r.select], [g.b, r.validate]] as const) {
        half[0] += s.orders
        half[1] += s.net > 0 ? s.net : 0
        half[2] += s.net
      }
      by.set(k, g)
    }
    return [...by].map(([k, g]) => ({ key: k, selectOrders: g.a[0], selectNet: +g.a[2].toFixed(2), validateOrders: g.b[0], validateNet: +g.b[2].toFixed(2) }))
  }
  const performing = rows.filter((r) => r.select.orders >= minOrders && r.select.pf > 1)
  const report = {
    window: { start: new Date(start).toISOString(), mid: new Date(mid).toISOString(), end: new Date(end).toISOString() },
    lanes: rows.length,
    selectedOnFirstHalf: performing.length,
    selectedStillAbove1OnSecondHalf: performing.filter((r) => r.validate.pf > 1).length,
    bySource: pooled((r) => r.source),
    byTakeProfit: pooled((r) => r.config.split(":")[0]),
    byStopRatio: pooled((r) => r.config.split(":")[1]),
    byExit: pooled((r) => r.config.split(":")[2]),
    byDirection: pooled((r) => r.direction),
    topBySelect: [...rows].filter((r) => r.select.orders >= minOrders).sort((x, y) => y.select.pf - x.select.pf).slice(0, 15),
  }
  const outDir = process.env.SIM_OUT || "/workspace/artifacts"
  mkdirSync(outDir, { recursive: true })
  writeFileSync(`${outDir}/signal-matrix-study.json`, JSON.stringify({ ...report, rows }))
  console.log(JSON.stringify(report, null, 1))
}

async function main() {
  // SIM_END pins the window so two runs (before and after a change) see the same bars.
  const end = Number(process.env.SIM_END) || Date.now()
  const tradeStart = end - DAYS * 24 * 60 * 60_000
  const start = tradeStart - WARMUP_DAYS * 24 * 60 * 60_000
  const settings = normalizeFamilySettings({})
  const signalConfigs = buildSignalRangeConfigs()
  const blocks = ensureProcessingStageLastN({}, 4, "full")
  const policiesByStage = Object.fromEntries(LAST_N_STAGES.map((stage) => [stage, stageLastNChoices(blocks, stage)])) as Record<LastNStage, ReturnType<typeof stageLastNChoices>>
  const trades: RawTrade[] = []
  const opens: OpenPosition[] = []
  const missed: string[] = []
  const loaded: { symbol: string; bars: number }[] = []
  // The 1-minute tape with the direct replay's warm-up, loaded once per symbol.
  const minuteTapes = new Map<string, Promise<Bar[]>>()
  const minuteBars = (symbol: string): Promise<Bar[]> => {
    let tape = minuteTapes.get(symbol)
    if (!tape) minuteTapes.set(symbol, tape = loadDirectIndicationSettings("sim-25x3d-lastn")
      .then((direct) => cachedBars(symbol, "1m", start - typeReplayWarmupMinutes(direct) * 60_000, end)))
    return tape
  }

  for (const interval of STUDY.startsWith("signal") ? [] : INTERVALS) for (let index = 0; index < SYMBOLS.length; index += 5) {
    const batch = SYMBOLS.slice(index, index + 5)
    const pages = await Promise.all(batch.map(async (symbol) => {
      try {
        return { symbol, bars: await cachedBars(symbol, interval, start, end), error: "" }
      } catch (error) {
        return { symbol, bars: [] as Bar[], error: error instanceof Error ? error.message : String(error) }
      }
    }))
    for (const page of pages) {
      if (page.bars.length < 80) {
        missed.push(`${page.symbol} ${interval}: ${page.error || `${page.bars.length} bars`}`)
        continue
      }
      loaded.push({ symbol: `${page.symbol} ${interval}`, bars: page.bars.length })
      const bars = page.bars
      const closes = bars.map((bar) => bar.c)
      // Micro / Minimum / Short bands run on the engine's band bar only (RANGE_BAND_BAR_MINUTES).
      const intervalSettings = INTERVAL_MS[interval] === RANGE_BAND_BAR_MINUTES * 60_000 ? settings : { ...settings, range: false }
      // The engine closes every position at its system hold limit, whatever the config's own hold is.
      // Bars are stamped at their open, but a close-based decision exists only when the bar has closed.
      // The engine cycles every minute or faster: whatever the signal's interval, marks, joins and exits follow the
      // 1-minute closes. A 1h position joins minutes after it turns valid, not a bar later.
      const barMs = INTERVAL_MS[interval]
      const minutes = interval === "1m" ? bars : await minuteBars(page.symbol)
      const minuteCloses = minutes.map((bar) => bar.c)
      const minuteAt = new Map(minutes.map((bar, index) => [bar.t + 60_000, index]))
      const timeOf = (index: number) => minutes[index].t + 60_000
      const shifted = (openTime: number | null) => openTime === null ? null : openTime + 60_000
      const holdMinutes = (holdBars: number) => Math.min(holdBars * barMs, DEFAULT_POSITION_HOLD_MS) / 60_000
      const busy = new Map<string, number>()
      for (let bar = 40; bar < bars.length - 8; bar++) {
        const start = minuteAt.get(bars[bar].t + barMs)
        if (start === undefined) continue
        for (const [key, until] of busy) if (until <= start) busy.delete(key)
        // One entry per indication config. Its PnL under each strategy is computed from the same bars.
        const entries: { family: string; name: string; direction: "long" | "short"; hold: number; normal: Exit | null; normalAt: (start: number) => Exit | null; takeProfit?: number }[] = []
        const history = closes.slice(HISTORY_BARS > 0 ? Math.max(0, bar + 1 - HISTORY_BARS) : 0, bar + 1)
        for (const signal of evaluateIndicationFamilies(history, intervalSettings)) {
          const hold = holdMinutes(signalHoldBars(signal))
          // A Micro/Minimum/Short Set trades with its own stop and target (the engine sends them in the config),
          // at the real position cost. Every other family holds for its bars.
          const profile = signal.family === "range"
            ? RANGE_INDICATION_PROFILES.find((row) => signal.name === `${row.band}_${row.density}`)
            : undefined
          const exitAt = profile
            ? (at: number) => rangeTradeExit(minuteCloses, at, signal.direction, { ...profile, holdBars: hold }, 1, COST)
            : (at: number) => {
                const pnl = holdReturnPct(minuteCloses, at, signal.direction, hold, COST)
                return pnl === null ? null : { pnl, exitIndex: at + hold }
              }
          entries.push({ family: signal.family, name: signal.name, direction: signal.direction, hold, normal: exitAt(start), normalAt: exitAt })
        }
        // The dominated-direction range configs, each with its own exit (stop, target, trailing).
        for (const config of signalConfigs) {
          const direction = dominatedDirection(closes, bar, config.sourcesRequired)
          if (!direction) continue
          const capped = { ...config, holdBars: holdMinutes(Math.min(config.holdBars, 48)) }
          const exitAt = (at: number) => {
            const exit = signalRangeExit(minuteCloses, at, direction, capped)
            // Marked at the last close: still open, not an exit.
            return exit && (exit.exitIndex < minutes.length - 1 || at + capped.holdBars <= minutes.length - 1) ? exit : null
          }
          entries.push({ family: "signal_range", name: config.id, direction, hold: capped.holdBars, normal: exitAt(start), normalAt: exitAt, takeProfit: config.takeProfitPct })
        }
        for (const entry of entries) {
          for (const strategy of STRATEGIES) {
            const rule = `${interval}|${entry.name}|${strategy}`
            // One open position per Set. The Set is free again when its own position ends.
            const key = `${entry.family}|${rule}|${entry.direction}`
            if (busy.has(key)) continue
            const exitOf = (at: number): Exit | null => strategy === "normal"
              ? entry.normalAt(at)
              : strategyPnl(minutes, at, entry.direction, entry.hold, strategy)
            const exit = strategy === "normal" ? entry.normal : exitOf(start)
            if (!exit || !Number.isFinite(exit.pnl)) {
              const mark = unrealizedPct(minuteCloses, start, entry.direction)
              busy.set(key, minutes.length)
              if (mark === null) continue
              opens.push({
                symbol: page.symbol, type: entry.family, direction: entry.direction, rule,
                entryTime: timeOf(start), exitTime: timeOf(minutes.length - 1), netPct: mark, booked: false,
                validAt: shifted(firstValidAt(minutes, start, minutes.length - 1, entry.direction)),
              })
              continue
            }
            const pnl = exit.pnl
            const exitBar = exit.exitIndex
            busy.set(key, exitBar)
            // Join replay: Live opens a new order when the position joins, with its own exits from that price.
            const joinBar = firstValidIndex(minutes, start, exitBar - 1, entry.direction)
            const joined = joinBar > 0 ? exitOf(joinBar) : null
            const joinNetPct = joined?.pnl
            const confirmBar = joinBar > 0 ? confirmedIndex(minutes, start, exitBar, entry.direction, confirmBars(60_000)) : -1
            const confirmed = confirmBar > 0 ? exitOf(confirmBar) : null
            const confirmNetPct = confirmed?.pnl
            const lane = (at: number) => strategy === "dca" || strategy === "block" || at <= 0 ? undefined
              : laneNet(minuteCloses[start], minuteCloses[at], entry.direction, pnl)
            // Other confirm times, for tuning (minutes -> join time, fresh order, its exit, lane result).
            const confirms: NonNullable<RawTrade["confirms"]> = {}
            for (const wait of CONFIRM_STUDY_MINUTES) {
              const at = joinBar > 0 ? confirmedIndex(minutes, start, exitBar, entry.direction, wait) : -1
              const order = at > 0 ? exitOf(at) : null
              if (order) confirms[wait] = [timeOf(at), order.pnl, timeOf(order.exitIndex), lane(at) ?? order.pnl]
            }
            trades.push({
              ...(CONFIRM_STUDY_MINUTES.length > 0 ? { confirms } : {}),
              ...(joinNetPct !== undefined ? { joinNetPct } : {}),
              ...(joined ? { joinExitTime: timeOf(joined.exitIndex) } : {}),
              ...(confirmed ? { confirmExitTime: timeOf(confirmed.exitIndex) } : {}),
              ...(lane(joinBar) !== undefined ? { joinLaneNetPct: lane(joinBar) } : {}),
              ...(lane(confirmBar) !== undefined ? { confirmLaneNetPct: lane(confirmBar) } : {}),
              ...(joinBar > 0 ? { joinBars: joinBar - start } : {}),
              confirmAt: confirmBar > 0 ? timeOf(confirmBar) : null,
              ...(confirmNetPct !== undefined ? { confirmNetPct } : {}),
              symbol: page.symbol, type: entry.family, direction: entry.direction, rule,
              ...(entry.takeProfit ? { takeProfit: entry.takeProfit } : {}),
              entryTime: timeOf(start), exitTime: timeOf(exitBar), netPct: pnl, booked: true,
              // Before the exit bar: a position is filled while it is still open.
              validAt: shifted(firstValidAt(minutes, start, exitBar - 1, entry.direction,
                tradeId({ symbol: page.symbol, type: entry.family, direction: entry.direction, rule, entryTime: timeOf(start) }))),
            })
          }
        }
      }
    }
    process.stdout.write(`loaded ${interval} ${Math.min(index + 5, SYMBOLS.length)}/${SYMBOLS.length} trades ${trades.length}\n`)
  }

  // The engine's direct indication types (direction, move, active, optimal, auto, trend, common, ...) replayed by
  // the engine itself on 1-minute bars, with the engine's TP/SL and max hold. SIM_DIRECT=0 turns it off.
  const signalStudy: ReturnType<typeof replaySignalConfigs> = []
  const matrixStudy = new Map<string, number[]>()
  if (process.env.SIM_DIRECT !== "0" || STUDY.startsWith("signal")) {
    const directSettings = await loadDirectIndicationSettings("sim-25x3d-lastn")
    const positionCostPct = Number(directSettings?.positionCost) > 0 ? Number(directSettings.positionCost) : POSITION_COST
    const warmup = typeReplayWarmupMinutes(directSettings)
    const direct: Record<string, number> = {}
    for (let index = 0; index < SYMBOLS.length; index += 5) {
      await Promise.all(SYMBOLS.slice(index, index + 5).map(async (symbol) => {
        let bars: Bar[] = []
        try { bars = await cachedBars(symbol, "1m", start - warmup * 60_000, end) } catch (error) {
          missed.push(`${symbol} 1m direct: ${error instanceof Error ? error.message : String(error)}`)
          return
        }
        if (bars.length < 200) { missed.push(`${symbol} 1m direct: ${bars.length} bars`); return }
        const candles = bars.map((bar) => ({ timestamp: bar.t, open: bar.o, high: bar.h, low: bar.l, close: bar.c, volume: bar.v ?? 0 }))
        if (STUDY === "signal-matrix") {
          for (const close of replaySignalMatrix({ candles, configs: buildSignalTradeConfigurations(), bracketOf: signalBracket, sources: distinctSignalSources(), positionCostPct, costPct: COST, rangeStartMs: start })) {
            const key = `${close.source}|${close.config}|${close.direction}`
            let list = matrixStudy.get(key)
            if (!list) matrixStudy.set(key, list = [])
            list.push(close.entryTime, close.exitTime, close.netPct)
          }
          loaded.push({ symbol: `${symbol} 1m signal matrix`, bars: bars.length })
          return
        }
        if (STUDY === "signal") {
          for (const close of replaySignalConfigs({ candles, configs: signalReplayGrid(), positionCostPct, costPct: COST, rangeStartMs: start })) signalStudy.push(close)
          loaded.push({ symbol: `${symbol} 1m signal study`, bars: bars.length })
          return
        }
        const result = await cachedReplay(`direct-${symbol}-${start}-${end}`, async () => { const replay = await replayDirectIndicationTypes({
          symbol: symbol.replace("-", ""),
          bars: candles,
          rangeStartMs: start,
          rangeEndMs: end,
          positionCostPct,
          indicationSettings: directSettings,
          protectionFor: ({ type, profitFactor, row }) => deriveDirectTypeProtection(type) ?? (type === "trend"
            ? deriveAdaptiveTrendProtection(row?.metadata?.adaptiveTpRange?.factors, positionCostPct)
            : null) ?? deriveProtectionFromProfitFactor(profitFactor, positionCostPct),
          stepIndicatorSeries: (history, timeframes) => StepBasedIndicators.createSummarySeries(
            history, timeframes, directSettings?.commonIndicatorTypes, directSettings?.commonSettings,
          ),
        }); return { closes: replay.closes, open: replay.open } })
        const barAt = new Map(bars.map((bar, index) => [bar.t, index]))
        // Direct and Signal positions join like any other. Their order from the join ends with the position itself.
        const directJoin = (close: { entryTime: number; exitTime: number; direction: string; netPct: number }) => {
          const from = barAt.get(close.entryTime)
          const to = barAt.get(close.exitTime)
          if (from === undefined || to === undefined) return { validAt: null, confirmAt: null }
          const at = (index: number) => laneNet(bars[from].c, bars[index].c, close.direction, close.netPct)
          const first = confirmedIndex(bars, from, to, close.direction, 0)
          const confirm = confirmedIndex(bars, from, to, close.direction, confirmBars(60_000))
          const confirms: NonNullable<RawTrade["confirms"]> = {}
          for (const wait of CONFIRM_STUDY_MINUTES) {
            const index = confirmedIndex(bars, from, to, close.direction, wait)
            const net = index > 0 ? at(index) : undefined
            if (net !== undefined) confirms[wait] = [bars[index].t, net, close.exitTime, net]
          }
          return {
            ...(CONFIRM_STUDY_MINUTES.length > 0 ? { confirms } : {}),
            validAt: first > 0 ? bars[first].t : null,
            confirmAt: confirm > 0 ? bars[confirm].t : null,
            ...(first > 0 ? { joinNetPct: at(first), joinLaneNetPct: at(first), joinExitTime: close.exitTime, joinBars: first - from } : {}),
            ...(confirm > 0 ? { confirmNetPct: at(confirm), confirmLaneNetPct: at(confirm), confirmExitTime: close.exitTime } : {}),
          }
        }
        for (const close of result.closes) {
          const rule = `1m|${close.type}:${close.rule}|normal`
          direct[close.type] = (direct[close.type] || 0) + 1
          trades.push({
            symbol, type: close.type, direction: close.direction, rule,
            entryTime: close.entryTime, exitTime: close.exitTime, netPct: close.netPct, booked: true, ...directJoin(close),
          })
        }
        // The engine's Signal indication on the same 1-minute tape, every config of the grid as its own Set.
        if (process.env.SIM_SIGNAL !== "0") {
          for (const close of replaySignalConfigs({ candles, configs: process.env.SIM_SIGNAL_GRID === "full" ? signalReplayGrid() : [defaultSignalReplayConfig()], positionCostPct, costPct: COST, rangeStartMs: start })) {
            direct.signal = (direct.signal || 0) + 1
            trades.push({
              symbol, type: "signal", direction: close.direction, rule: `1m|signal:${close.config}|normal`,
              entryTime: close.entryTime, exitTime: close.exitTime, netPct: close.netPct, booked: true, ...directJoin(close),
            })
          }
        }
        const lastClose = bars[bars.length - 1].c
        for (const position of result.open) {
          const sign = position.direction === "long" ? 1 : -1
          opens.push({
            symbol, type: position.type, direction: position.direction, rule: `1m|${position.type}:${position.rule}|normal`,
            entryTime: position.entryTime, exitTime: bars[bars.length - 1].t,
            netPct: (lastClose - position.entryPrice) / position.entryPrice * 100 * sign - COST, booked: false, validAt: position.entryTime,
          })
        }
        loaded.push({ symbol: `${symbol} 1m direct`, bars: bars.length })
      }))
      process.stdout.write(`direct ${Math.min(index + 5, SYMBOLS.length)}/${SYMBOLS.length} ${JSON.stringify(direct)}\n`)
    }
  }

  if (STUDY === "signal") {
    writeSignalStudy(signalStudy, start, end)
    return
  }
  if (STUDY === "signal-matrix") {
    writeSignalMatrixStudy(matrixStudy, start, end)
    return
  }

  // SIM_TRADES_OUT: the generated book for scripts/sim-tactics.mts, which replays tactics without the bars.
  if (process.env.SIM_TRADES_OUT) {
    writeFileSync(process.env.SIM_TRADES_OUT, JSON.stringify({ tradeStart, start, end, cost: COST, positionCost: POSITION_COST, stake: STAKE, trades, opens }))
    process.stdout.write(`wrote ${trades.length} trades, ${opens.length} opens to ${process.env.SIM_TRADES_OUT}\n`)
    if (process.env.SIM_TRADES_ONLY === "1") process.exit(0)
  }

  // Prehistoric warm-up: evaluated history, never booked.
  if (WARMUP_DAYS > 0) {
    let warm = 0
    for (const trade of trades) if (trade.entryTime < tradeStart && trade.booked) { trade.booked = false; warm++ }
    process.stdout.write(`warm-up ${WARMUP_DAYS}d: ${warm} history closes before ${new Date(tradeStart).toISOString()}\n`)
  }

  const seen = new Set<string>()
  const book = trades.filter((trade) => {
    // Per configuration: two configs are two Sets. Per family (SIM_COORD=family): identical fills count once.
    const key = process.env.SIM_COORD === "family"
      ? `${trade.symbol}|${trade.type}|${trade.direction}|${trade.entryTime}|${trade.netPct.toFixed(4)}`
      : `${trade.symbol}|${trade.type}|${trade.rule}|${trade.direction}|${trade.entryTime}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })

  // One Base Set per configuration (symbol, timeframe, indication config, strategy, direction), as live keeps them.
  // SIM_COORD=family groups a family's configs into one Set, the earlier sim.
  const perConfig = process.env.SIM_COORD !== "family"
  // A position joins a lane's Set once it is open and valid (its mark above 1), as the engine fills lane Sets.
  // SIM_JOIN=entry makes a lane take positions at entry instead.
  const joinAtEntry = process.env.SIM_JOIN === "entry"
  if (joinAtEntry) validMarks.clear()
  const withCoordinate = <T extends { symbol: string; type: string; rule: string; direction: string; entryTime: number; validAt: number | null }>(rows: T[]) =>
    rows.map((row) => ({
      ...row,
      ...(perConfig ? { coordinate: `${row.symbol}|${row.type}|${row.rule}|${row.direction}` } : {}),
      ...(joinAtEntry ? { validAt: row.entryTime } : {}),
    }))
  const progress = progressLastNLanes({
    trades: withCoordinate(book),
    openPositions: withCoordinate(opens),
    policiesByStage,
    stages: LAST_N_STAGES,
    stagePf: MAIN_TRADE_STAGE_PF_DEFAULTS,
    positionCostPct: POSITION_COST,
    stakeUsd: STAKE,
    splitAt: tradeStart + (end - tradeStart) / 2,
    longModeByStage: Object.fromEntries(LAST_N_STAGES.map((stage) => [stage, stageLongMode(blocks, stage)])),
    variants: {
      ...(VARIANTS.has("axis") ? { axis: { performingOnly: process.env.SIM_AXIS_FULL !== "1", axisMinProfitFactor: AXIS_MIN_PROFIT_FACTOR_DEFAULT } } : {}),
      ...(VARIANTS.has("block") ? { block: {
        maxStack: Number(process.env.SIM_BLOCK_STEPS_MAX ?? 6),
        volumeRatio: Number(process.env.SIM_BLOCK_RATIO ?? 0.2),
        incrementSteps: Number(process.env.SIM_BLOCK_STEPS ?? 3),
        pauseRatio: Number(process.env.SIM_BLOCK_PAUSE ?? 1),
        // Engine default (blockBestCountOnly): one Block count per Real Set, at the stage floor.
        bestOnly: process.env.SIM_BLOCK_BEST !== "0",
        floorGate: process.env.SIM_BLOCK_BEST !== "0",
      } } : {}),
    },
  })
  const raw = bookStats(book)
  const families = [...new Set(book.map((trade) => trade.type))].sort()
  const symbols = loaded.map((item) => item.symbol)
  const stageNames = LAST_N_STAGES.map((stage) => stage)
  // Per-policy PF at every stage, selection half and validation half.
  {
    const pf = (b: { gp: number; gl: number }) => b.gl > 0 ? +(b.gp / b.gl).toFixed(3) : b.gp > 0 ? 999 : 0
    const policyReport = Object.fromEntries(progress.stages.map((row) => [row.stage, Object.fromEntries(Object.entries(row.byPolicy ?? {})
      .map(([name, book]) => [name, { first: [book.first.n, pf(book.first)], second: [book.second.n, pf(book.second)] }]))]))
    const outDir = process.env.SIM_OUT || "/workspace/artifacts"
    mkdirSync(outDir, { recursive: true })
    writeFileSync(`${outDir}/policy-stages.json`, JSON.stringify(policyReport, null, 1))
  }
  // SIM_DUMP writes every admitted trade (stage, config, entry/exit, net) for offline Block/Axis studies.
  if (process.env.SIM_DUMP) writeFileSync(process.env.SIM_DUMP, JSON.stringify(progress.admitted.map((trade) => [trade.stage, `${trade.symbol}|${trade.type}|${trade.rule}|${trade.direction}`, trade.entryTime, trade.exitTime, Number(trade.netPct.toFixed(5))])))
  const admittedOf = (stage: string) => progress.admitted.filter((trade) => trade.stage === stage)
  const stageBook = Object.fromEntries(stageNames.map((stage) => [stage, bookStats(admittedOf(stage))]))
  // The ledger books a position from its entry. A new order opened when the position joined the Set (mark above 1)
  // would only earn the rest of the move and pay the cost again: net - mark at join - cost.
  const joinBook = Object.fromEntries(stageNames.map((stage) => [stage, bookStats(admittedOf(stage).map((trade) => ({
    netPct: trade.netPct - (validMarks.get(tradeId(trade)) ?? 0) - (validMarks.has(tradeId(trade)) ? COST : 0),
  })))]))
  const familyStage = (family: string, stage: string) => bookStats(admittedOf(stage).filter((trade) => trade.type === family))
  const symbolStage = (symbol: string, stage: string) => bookStats(admittedOf(stage).filter((trade) => trade.symbol === symbol))
  const days = [...new Set(book.map((trade) => new Date(trade.entryTime).toISOString().slice(0, 10)))].sort()
  const colors = ["#7eb6ff", "#3dcc9a", "#f0c14a", "#d18bff"]
  const report = {
    generatedAt: new Date().toISOString(),
    window: { start: new Date(start).toISOString(), end: new Date(end).toISOString(), interval: INTERVAL },
    model: progress.model,
    stagePf: MAIN_TRADE_STAGE_PF_DEFAULTS,
    policies: Object.fromEntries(stageNames.map((stage) => [stage, policiesByStage[stage].length])),
    symbols: loaded,
    missed,
    raw: { ...raw, stacked: trades.length },
    coordinates: progress.coordinates,
    stages: progress.stages,
    stageBook,
    joinBook,
    entryDiff: progress.stages.map((row) => {
      return {
        stage: row.stage,
        setsCreatedEmpty: row.setsCreatedEmpty ?? 0,
        stillEmpty: row.setsStillEmpty ?? 0,
        filledOpen: row.entriesFilledOpen ?? 0,
        oldCopiedCloses: row.entriesCopiedBefore ?? 0,
        laneEntries: row.laneEntries,
        lanes: row.laneSets,
        closedOrders: row.uniqueBookedTrades,
        closedProfitFactor: row.bookedProfitFactor,
        closedNet: row.bookedNetUsd,
        openOrders: row.openOrders ?? 0,
        openProfitFactor: row.openProfitFactor ?? null,
        openNetPct: row.openNetPct ?? 0,
        droppedLowPf: row.opensDroppedLowPf ?? 0,
        openMinRatio: row.openMinRatio ?? null,
        windowPf: row.evalMinRatio,
      }
    }),
    openPositions: opens.length,
    sampleLanes: progress.sampleLanes.map((lane) => ({ ...lane, window: lane.window.map((net) => +net.toFixed(3)) })),
    laneDiffs: progress.laneDiffs ?? [],
  }
  const outDir = process.env.SIM_OUT || "/workspace/artifacts"
  mkdirSync(outDir, { recursive: true })
  writeFileSync(`${outDir}/trade-sim-25x3d-lastn.json`, JSON.stringify(report))
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>25 symbols, 3 days, Last-N live progress</title>
<style>
  body{margin:0;background:#10141c;color:#e7eef8;font:14px/1.45 ui-sans-serif,system-ui}
  main{max-width:1100px;margin:auto;padding:28px}
  h1{font-size:28px;margin:0 0 8px} h2{font-size:18px;margin:0 0 10px}
  .cards{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin:18px 0}
  section{background:#191f2b;border:1px solid #2c3548;border-radius:12px;padding:14px;margin:12px 0}
  .num{font-size:22px;font-weight:700} .muted{color:#93a0b5}
  table{border-collapse:collapse;width:100%} td,th{padding:6px 8px;text-align:right;font-size:12px}
  th:first-child,td:first-child{text-align:left}
  .heat td,.heat th{min-width:72px;color:#fff;text-align:center}
  .scroll{overflow:auto} code{font-size:11px;color:#d5e2f5}
</style></head><body><main>
<h1>Last-N live progress, 25 symbols, 3 days</h1>
<p class="muted">${loaded.length} symbols, ${INTERVAL} BingX public bars, ${new Date(start).toISOString().slice(0, 16)} to ${new Date(end).toISOString().slice(0, 16)} UTC. Cost ${COST}% round trip. Every indication is processed. Configs that take the same bar the same way count once, so a Last-N window is not copies of one fill. A policy that validates becomes its own Set; the next stage sees only that Set's entries. Stage floors ${stageNames.map((stage) => `${stage} ${MAIN_TRADE_STAGE_PF_DEFAULTS[stage]}`).join(", ")}. Policies ${stageNames.map((stage) => `${stage} ${policiesByStage[stage].length}`).join(", ")}.</p>
<div class="cards">
  ${[
    ["Symbols", String(loaded.length)],
    ["Raw trades", String(raw.trades)],
    ["Raw profit factor", String(raw.profitFactor)],
    ["Raw net %", String(raw.net)],
    ...stageNames.map((stage) => [`${stage} lane sets`, String(progress.stages.find((row) => row.stage === stage)?.laneSets ?? 0)] as [string, string]),
  ].map(([label, value]) => `<section><div class="muted">${label}</div><div class="num">${value}</div></section>`).join("")}
</div>
${lineSvg("Unique continued trades, cumulative net percent", stageNames.map((stage, index) => ({ name: stage, color: colors[index], points: equityOf(admittedOf(stage)) })))}
${barsSvg("Net percent of unique trades that a validated lane continued", stageNames, stageNames.map((stage) => stageBook[stage].net))}
${heatmap("Profit factor of continued trades: indication × stage", families, stageNames, (family, stage) => familyStage(family, stage).profitFactor, (n) => n ? n.toFixed(2) : "–")}
${heatmap("Lane admissions: indication × stage", families, stageNames, (family, stage) => admittedOf(stage).filter((trade) => trade.type === family).reduce((sum, trade) => sum + trade.lanes, 0), (n) => n ? String(n) : "0", (n) => n <= 0 ? "#2a3142" : `rgba(61,204,154,${Math.min(0.95, 0.18 + Math.log10(n + 1) / 4)})`)}
${heatmap("Trades continued: indication × day (base)", families, days, (family, day) => admittedOf("base").filter((trade) => trade.type === family && new Date(trade.entryTime).toISOString().slice(0, 10) === day).length, (n) => String(n), (n) => n <= 0 ? "#2a3142" : `rgba(126,182,255,${Math.min(0.95, 0.2 + n / 40)})`)}
${barsSvg("Base continued net percent by symbol", symbols, symbols.map((symbol) => symbolStage(symbol, "base").net))}
<section><h2>Stage computation</h2><div class="scroll"><table>
<thead><tr><th>Stage</th><th>Parents</th><th>Policies</th><th>Lane sets</th><th>Lane entries</th><th>Unique trades</th><th>Net %</th><th>PF</th><th>Win %</th><th>DD</th><th>Qualified evals</th><th>Failed</th><th>Short window</th><th>Bootstrapped</th><th>Also clear ratio</th></tr></thead>
<tbody>
${progress.stages.map((row) => {
    const book = stageBook[row.stage]
    return `<tr><th>${row.stage}</th><td>${row.parents}</td><td>${row.policies}</td><td>${row.laneSets}</td><td>${row.laneEntries}</td><td>${row.uniqueBookedTrades}</td><td>${book.net}</td><td>${book.profitFactor}</td><td>${book.winRate}</td><td>${book.drawdown}</td><td>${row.qualifiedEvaluations}</td><td>${row.failedEvaluations}</td><td>${row.insufficientEvaluations}</td><td>${row.bootstrappedEvaluations}</td><td>${row.lanesClearingPositionCost}</td></tr>`
  }).join("")}
</tbody></table></div>
</section>
<p class="muted">A new lane Set is created with no entries. It is filled only with the entries its lane took while valid: those that closed later (closed orders, booked once per stage) and those still open at the end whose mark is already above 1 (open orders). The closed window that used to be copied in is not in the Set. The next stage evaluates the Set from new on its own closes. Window PF is the lowest PositionCost ratio that cleared the stage floor. Open PF is the mark-to-market of the distinct open orders.</p>
<section><h2>Orders and profit factor</h2><div class="scroll"><table>
<thead><tr><th>Stage</th><th>Closed orders</th><th>Closed PF</th><th>Closed net USD</th><th>Open orders</th><th>Open PF</th><th>Open net %</th><th>Dropped PF ≤ 1</th><th>Open min ratio</th><th>Window PF</th><th>Floor</th></tr></thead>
<tbody>
${progress.stages.map((row) => {
    return `<tr><th>${row.stage}</th><td>${row.uniqueBookedTrades}</td><td>${pfLabel(row.bookedProfitFactor)}</td><td>${row.bookedNetUsd}</td><td>${row.openOrders ?? 0}</td><td>${pfLabel(row.openProfitFactor)}</td><td>${row.openNetPct ?? 0}</td><td>${row.opensDroppedLowPf ?? 0}</td><td>${row.openMinRatio ?? "–"}</td><td>${row.evalMinRatio ?? "–"}</td><td>${row.appliedFloorMin ?? "–"}</td></tr>`
  }).join("")}
</tbody></table></div>
<p class="muted">Raw book ${raw.trades} closed orders, profit factor ${raw.profitFactor}, net ${raw.net}%. ${opens.length} positions were still open. A lane takes an open position only if it was valid at that entry and the mark is above 1. Open orders are counted once per stage, not once per lane.</p>
</section>
<section><h2>Set diffs</h2><div class="scroll"><table>
<thead><tr><th>Stage</th><th>Set</th><th>Before closed</th><th>Created</th><th>Dropped PF ≤ 1</th><th>Filled</th><th>Filled ratios</th></tr></thead>
<tbody>
${(progress.laneDiffs ?? []).map((row) => `<tr><th>${row.stage}</th><td><code>${row.setKey}</code></td><td>${row.beforeClosed}</td><td>${row.createdEntries}</td><td>${row.droppedLowPf}</td><td>${row.filled}</td><td>${row.filledRatios.join(", ") || "–"}</td></tr>`).join("")}
</tbody></table></div></section>
<section><h2>Sample lane sets and the window that validated them</h2><div class="scroll"><table>
<thead><tr><th>Stage</th><th>Set</th><th>Entries</th><th>Net %</th><th>PF</th><th>Ratio</th><th>Newest-first window</th></tr></thead>
<tbody>
${progress.sampleLanes.map((lane) => `<tr><th>${lane.stage}</th><td><code>${lane.setKey}</code></td><td>${lane.entries}</td><td>${lane.bookedNetPct}</td><td>${lane.bookedProfitFactor.infinite ? "∞" : lane.bookedProfitFactor.value ?? "–"}</td><td>${lane.positionCostRatio}</td><td><code>${lane.window.map((net) => net.toFixed(2)).join(", ")}</code></td></tr>`).join("") || `<tr><td colspan="7">No lane admitted a booked trade.</td></tr>`}
</tbody></table></div></section>
<section><h2>Raw book before Last-N, by indication</h2><div class="scroll"><table>
<thead><tr><th>Indication</th><th>Trades</th><th>PF</th><th>Net %</th><th>DD</th></tr></thead>
<tbody>
${families.map((family) => {
    const row = bookStats(book.filter((trade) => trade.type === family))
    return `<tr><th>${family}</th><td>${row.trades}</td><td>${row.profitFactor}</td><td>${row.net}</td><td>${row.drawdown}</td></tr>`
  }).join("")}
</tbody></table></div></section>
<section><h2>Symbols without a usable book</h2><p class="muted">${missed.length ? missed.join(" · ") : "None"}</p></section>
</main></body></html>`
  writeFileSync(`${outDir}/trade-sim-25x3d-lastn.html`, html)
  console.log(JSON.stringify({
    loaded: loaded.length,
    missed,
    raw: { ...raw, stacked: trades.length },
    families: Object.fromEntries(families.map((family) => [family, bookStats(book.filter((trade) => trade.type === family))])),
    variants: Object.fromEntries(["parent", "block", "axis", "other"].map((variant) => {
      const of = (trade: { rule: string }) => trade.rule.includes("#block:") ? "block" : trade.rule.includes("#axis:") ? "axis" : trade.rule.endsWith("|normal") ? "parent" : "other"
      return [variant, {
        raw: bookStats(book.filter((trade) => of(trade) === variant)),
        ...Object.fromEntries(stageNames.map((stage) => [stage, bookStats(admittedOf(stage).filter((trade) => of(trade) === variant))])),
      }]
    })),
    continued: Object.fromEntries(stageNames.map((stage) => [stage, Object.fromEntries(families.map((family) => [family, familyStage(family, stage)]))])),
    coordinates: progress.coordinates,
    stages: progress.stages.map((row) => ({
      stage: row.stage,
      parents: row.parents,
      laneSets: row.laneSets,
      unique: row.uniqueBookedTrades,
      net: stageBook[row.stage].net,
      pf: stageBook[row.stage].profitFactor,
      qualified: row.qualifiedEvaluations,
      failed: row.failedEvaluations,
      insufficient: row.insufficientEvaluations,
    })),
    openPositions: opens.length,
    entryDiff: progress.stages.map((row) => {
      return {
        stage: row.stage,
        createdEmpty: row.setsCreatedEmpty ?? 0,
        stillEmpty: row.setsStillEmpty ?? 0,
        filledOpen: row.entriesFilledOpen ?? 0,
        oldCopied: row.entriesCopiedBefore ?? 0,
        entries: row.laneEntries,
        lanes: row.laneSets,
        closedOrders: row.uniqueBookedTrades,
        closedPf: pfLabel(row.bookedProfitFactor),
        closedNet: row.bookedNetUsd,
        openOrders: row.openOrders ?? 0,
        openPf: pfLabel(row.openProfitFactor),
        openNet: row.openNetPct ?? 0,
        droppedLowPf: row.opensDroppedLowPf ?? 0,
        openMinRatio: row.openMinRatio,
        windowPf: row.evalMinRatio,
        floor: row.appliedFloorMin,
      }
    }),
  }, null, 2))
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
