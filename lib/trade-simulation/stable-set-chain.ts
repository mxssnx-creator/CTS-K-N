/**
 * Causal port of the 2026-09-19 stable set chain.
 *
 * Every indication config (range × drawdown × last-part × factor, windows
 * through MAX_INDICATION_WINDOW) is processed. A set qualifies only on its
 * own prehistoric closes (last 50, PositionCost ratio ≥ the stage floor).
 * The trade window is what gets booked. A close that has not exited is not
 * an outcome. Entry is the next bar's open. On a bar that prints both the
 * stop and the target, the stop is taken. Prehistoric closes are never booked.
 *
 * Last-N on this grid is the final tape of each set (newest closes, including
 * the Auto-PF tail). A per-trade replay of every config is millions of rows
 * and does not fit the process heap; the direct-indication sim still replays
 * every catalog policy on every trade of its own tapes.
 */
import { evaluateIndependentDirections } from "@/lib/directional-evaluation"
import {
  enumerateIndicationConfigs,
  indicationConfigKey,
  type IndicationConfig,
} from "@/lib/historic-test-config-signals"
import {
  DEFAULT_AXIS_DERIVATION,
  deriveBlockTrades,
  type AxisDerivationParams,
} from "@/lib/historic-test-family-derivations"
import { movePctToMainTradePfRatio } from "@/lib/main-trade-profit-factor"
import { DEFAULT_AUTO_PF_RATIO, ensureProcessingStageLastN, stageLastNChoices } from "@/lib/disjoint-last-n"
import {
  AUTO_PF_CALIBRATION,
  blockPrefix,
  blockRequired,
  evaluateBlocks,
  settledBlockProfitFactorFloor,
  type BlockPolicy,
} from "@/shared/cts-lastn/blocks"

export const STABLE_AXIS: AxisDerivationParams = { prev: 6, last: 2, cont: 1, pause: 8 }
export const STABLE_EVAL_CLOSES = 50
export const STABLE_HOLD_MINUTES = 240

export interface StableCandle {
  time: number
  open: number
  high: number
  low: number
  close: number
}

export interface StableTrade {
  openedAt: number
  closedAt: number
  netPct: number
  signedResultR: number
  direction: "long" | "short"
  symbol: string
}

export interface StableBookStats {
  trades: number
  wins: number
  losses: number
  netPctSum: number
  classicProfitFactor: number | null
  positionCostRatio: number | null
}

export interface StableChainReport {
  model: string
  costPct: number
  takeProfitPct: number
  stopLossPct: number
  holdMinutes: number
  stagePf: number
  evalCloses: number
  sets: {
    evaluated: number
    noSignals: number
    insufficientPrehistory: number
    rejectedByFloor: number
    validated: number
    configWideValidated: number
    vetoedConfigs: number
    fixedGridValidated: number
    ranges: { from: number; to: number; count: number }
    drawdownRatios: number[]
    lastPartRatios: number[]
    factorMultipliers: number[]
  }
  books: {
    validatedForward: StableBookStats
    axisStable: StableBookStats
    axisActual: StableBookStats
    blockOnStableAxis: StableBookStats
    /** Same books with one open position per symbol. Same-bar duplicates are not stacked. */
    deduped: {
      validatedForward: StableBookStats
      axisStable: StableBookStats
      axisActual: StableBookStats
      blockOnStableAxis: StableBookStats
    }
    /** Stable fixed grid only: ranges 5–48, drawdown 1, last-part 0.5, factor 1. */
    fixedGrid: {
      axisStable: StableBookStats
      dedupedAxis: StableBookStats
    }
    /**
     * Same floor on the set's own newest prehistoric closes pooled across
     * symbols. One weak symbol does not drop the set.
     */
    configWide: {
      validatedForward: StableBookStats
      axisStable: StableBookStats
      dedupedAxis: StableBookStats
      liveCap: StableChainReport["liveCap"]
    }
    /** A config is dropped everywhere when any one symbol misses the floor. */
    oneSymbolVeto: {
      axisStable: StableBookStats
      dedupedAxis: StableBookStats
    }
  }
  liveCap: {
    maxPositions: number
    riskPerPosition: number
    startBalance: number
    endBalance: number
    taken: number
    rejectedByCap: number
    classicProfitFactor: number | null
    positionCostRatio: number | null
    maxDrawdownPct: number
  }
  lastN: {
    choicesPerStage: number
    coordinates: number
    coordinatesReachingMinWindow: number
    coordinatesReachingMaxWindow: number
    minWindow: number
    maxWindow: number
    stages: Array<{
      stage: string
      choices: number
      policiesQualifiedAtLeastOnce: number
      insufficientEvaluations: number
      bookedPassed: number
      bookedProfitFactor: number | null
    }>
    longCounts: number[]
    shortCounts: number[]
    lastCounts: number[]
  } | null
  /** Independent lanes: indication × symbol × direction × config, max 1 and max 2 open. */
  lanes: Array<{
    maxOpen: number
    skippedOverlaps: number
    base: { validated: number; insufficient: number; rejected: number; book: StableBookStats }
    main: { validated: number; insufficient: number; rejected: number; book: StableBookStats }
    realCount1: { validated: number; insufficient: number; rejected: number; book: StableBookStats }
    realCount2: { validated: number; insufficient: number; rejected: number; book: StableBookStats }
  }>
  /** Same 1.10 floor on the live window (last 25, at least 5). Fifty independent closes do not fit in 24h. */
  reachable: Array<{
    maxOpen: number
    minCount: number
    window: number
    baseValidated: number
    baseRejected: number
    baseShort: number
    mainValidated: number
    mainBook: StableBookStats
    baseBook: StableBookStats
  }>
  scoreMs: number
}

function finite(value: number): boolean {
  return Number.isFinite(value)
}

function strength(closes: Float64Array, start: number, end: number): number {
  if (end - start < 2) return 0
  const first = closes[start]
  const last = closes[end - 1]
  if (!finite(first) || !finite(last) || first <= 0 || first === last) return 0
  const sign = last > first ? 1 : -1
  let aligned = 0
  let directional = 0
  for (let index = start + 1; index < end; index++) {
    const movement = closes[index] - closes[index - 1]
    if (movement === 0) continue
    directional++
    if ((sign > 0 && movement > 0) || (sign < 0 && movement < 0)) aligned++
  }
  if (directional === 0) return 0
  return sign * Math.abs((last - first) / first) * (aligned / directional)
}

interface RawSignal {
  index: number
  direction: "long" | "short"
  reversalStrength: number
}

export function rawRangeSignals(closes: Float64Array, range: number): RawSignal[] {
  const window = range * 2
  const out: RawSignal[] = []
  if (closes.length <= window + 1) return out
  const moves: number[] = []
  for (let end = window; end < closes.length - 1; end++) {
    const firstDir = strength(closes, end - window, end - range)
    const secondDir = strength(closes, end - range, end)
    if (!(firstDir !== 0 && secondDir !== 0 && Math.sign(firstDir) !== Math.sign(secondDir))) continue
    const direction: "long" | "short" = secondDir > 0 ? "long" : "short"
    moves.length = 0
    for (let index = end - range + 1; index < end; index++) {
      const previous = closes[index - 1]
      moves.push(previous > 0 ? (closes[index] - previous) / previous : 0)
    }
    if (evaluateIndependentDirections(moves).selectedDirection !== direction) continue
    out.push({ index: end, direction, reversalStrength: Math.abs(secondDir - firstDir) })
  }
  return out
}

export function configKeepsSignal(config: IndicationConfig, reversalStrength: number, minSignalScore = 1): boolean {
  const drawdownPenalty = reversalStrength / Math.max(config.drawdownRatio * 10, 1)
  const tailWeight = 1 + config.lastPartRatio
  const signalScore = 1 + reversalStrength * config.factorMultiplier * tailWeight - drawdownPenalty
  return signalScore >= minSignalScore
}

function resolveTrade(
  bars: readonly StableCandle[],
  index: number,
  direction: "long" | "short",
  takeProfitPct: number,
  stopLossPct: number,
  costPct: number,
  holdMinutes: number,
  positionCostPct: number,
  symbol: string,
): StableTrade | null {
  const entryIndex = index + 1
  const entry = bars[entryIndex]
  if (!entry || !(entry.open > 0)) return null
  const entryPrice = entry.open
  const long = direction === "long"
  const favorable = (price: number) => (long ? price - entryPrice : entryPrice - price) / entryPrice * 100
  const last = Math.min(bars.length - 1, entryIndex + holdMinutes)
  for (let cursor = entryIndex; cursor <= last; cursor++) {
    const bar = bars[cursor]
    if (favorable(long ? bar.low : bar.high) <= -stopLossPct) {
      const netPct = -stopLossPct - costPct
      return { openedAt: entry.time, closedAt: bar.time, netPct, signedResultR: netPct / positionCostPct, direction, symbol }
    }
    if (favorable(long ? bar.high : bar.low) >= takeProfitPct) {
      const netPct = takeProfitPct - costPct
      return { openedAt: entry.time, closedAt: bar.time, netPct, signedResultR: netPct / positionCostPct, direction, symbol }
    }
  }
  const exit = bars[last]
  const netPct = favorable(exit.close) - costPct
  return { openedAt: entry.time, closedAt: exit.time, netPct, signedResultR: netPct / positionCostPct, direction, symbol }
}

export function positionCostRatio(trades: readonly { signedResultR: number }[]): number | null {
  if (trades.length === 0) return null
  let sum = 0
  for (const trade of trades) sum += trade.signedResultR
  return 1 + (sum / trades.length) * 0.1
}

export function bookStats(trades: readonly StableTrade[], positionCostPct: number): StableBookStats {
  const accum = emptyBook()
  for (const trade of trades) addBook(accum, trade, positionCostPct)
  return finishBook(accum)
}

interface BookAccum {
  trades: number
  wins: number
  losses: number
  net: number
  grossProfit: number
  grossLoss: number
  ratioSum: number
}

function emptyBook(): BookAccum {
  return { trades: 0, wins: 0, losses: 0, net: 0, grossProfit: 0, grossLoss: 0, ratioSum: 0 }
}

function addBook(accum: BookAccum, trade: StableTrade, positionCostPct: number): void {
  accum.trades++
  accum.net += trade.netPct
  accum.ratioSum += movePctToMainTradePfRatio(trade.netPct, positionCostPct)
  if (trade.netPct > 0) { accum.wins++; accum.grossProfit += trade.netPct }
  else if (trade.netPct < 0) { accum.losses++; accum.grossLoss += -trade.netPct }
}

function finishBook(accum: BookAccum): StableBookStats {
  return {
    trades: accum.trades,
    wins: accum.wins,
    losses: accum.losses,
    netPctSum: accum.net,
    classicProfitFactor: accum.grossLoss > 0 ? accum.grossProfit / accum.grossLoss : accum.grossProfit > 0 ? null : accum.trades ? 0 : null,
    positionCostRatio: accum.trades ? accum.ratioSum / accum.trades : null,
  }
}

function isStableFixedGrid(config: IndicationConfig): boolean {
  return config.range >= 5 && config.drawdownRatio === 1 && config.lastPartRatio === 0.5 && config.factorMultiplier === 1
}

export function causalAxisAdmit(trades: readonly StableTrade[], params: AxisDerivationParams): StableTrade[] {
  const sorted = trades.slice().sort((a, b) => a.openedAt - b.openedAt || a.closedAt - b.closedAt)
  const queue: Array<{ closedAt: number; r: number }> = []
  const known: number[] = []
  let cursor = 0
  let consecutiveNonPositive = 0
  let pauseRemaining = 0
  const prev = Math.max(1, Math.floor(params.prev))
  const last = Math.max(0, Math.floor(params.last))
  const cont = Math.max(1, Math.floor(params.cont))
  const pause = Math.max(0, Math.floor(params.pause))
  const admitted: StableTrade[] = []
  for (const trade of sorted) {
    while (cursor < queue.length && queue[cursor].closedAt <= trade.openedAt) {
      const result = queue[cursor].r
      known.push(result)
      if (result > 0) consecutiveNonPositive = 0
      else {
        consecutiveNonPositive++
        if (consecutiveNonPositive >= cont) {
          pauseRemaining = pause
          consecutiveNonPositive = 0
        }
      }
      cursor++
    }
    let admit = true
    if (pauseRemaining > 0) {
      admit = false
      pauseRemaining--
    } else if (known.length >= prev) {
      let positives = 0
      for (let index = known.length - prev; index < known.length; index++) if (known[index] > 0) positives++
      admit = positives >= last
    }
    if (admit) admitted.push(trade)
    const item = { closedAt: trade.closedAt, r: trade.signedResultR }
    let at = queue.length
    while (at > cursor && queue[at - 1].closedAt > item.closedAt) at--
    queue.splice(at, 0, item)
  }
  return admitted
}

function dedupeBySymbol(trades: readonly StableTrade[]): StableTrade[] {
  const sorted = trades.slice().sort((a, b) => a.openedAt - b.openedAt || a.closedAt - b.closedAt)
  const openUntil = new Map<string, number>()
  const out: StableTrade[] = []
  for (const trade of sorted) {
    const until = openUntil.get(trade.symbol) ?? -1
    // One open position per symbol. A second set firing on the same bar is
    // the same fill, not another trade.
    if (trade.openedAt <= until) continue
    out.push(trade)
    openUntil.set(trade.symbol, trade.closedAt)
  }
  return out
}

/**
 * At most `maxOpen` orders (1 or 2) running on one indication lane.
 * The lane is indication × symbol × direction × config. Directions do not
 * share the cap. A new order is skipped while that lane is already full.
 */
export function capOpenOrders(trades: readonly StableTrade[], maxOpen: number): StableTrade[] {
  const limit = Math.max(1, Math.min(2, Math.floor(maxOpen) || 1))
  const sorted = trades.slice().sort((a, b) => a.openedAt - b.openedAt || a.closedAt - b.closedAt)
  const open = new Map<string, number[]>()
  const out: StableTrade[] = []
  for (const trade of sorted) {
    const key = `${trade.symbol}|${trade.direction}`
    const slots = open.get(key) ?? []
    const active: number[] = []
    for (const until of slots) if (trade.openedAt <= until) active.push(until)
    if (active.length >= limit) {
      open.set(key, active)
      continue
    }
    out.push(trade)
    active.push(trade.closedAt)
    open.set(key, active)
  }
  return out
}

function stageDecision(
  trades: readonly StableTrade[],
  tradeStartMs: number,
  floor: number,
  minCount = STABLE_EVAL_CLOSES,
  window = minCount,
): { enough: boolean; pass: boolean; ratio: number | null } {
  const history: StableTrade[] = []
  for (const trade of trades) if (trade.closedAt < tradeStartMs) history.push(trade)
  const sample = history.slice(-Math.max(1, window))
  const ratio = positionCostRatio(sample)
  const enough = sample.length >= minCount
  return { enough, ratio, pass: enough && ratio !== null && ratio + 1e-9 >= floor }
}

function sizeBlock(admitted: readonly StableTrade[], count: number, positionCostPct: number): StableTrade[] {
  const derived = deriveBlockTrades(admitted.map((trade) => ({
    signedResultR: trade.signedResultR,
    openedAt: trade.openedAt,
    closedAt: trade.closedAt,
  })), { volumeRatio: 0.2, maxStack: 6, fixedCount: count, incrementSteps: 3, sharedRatio: 0.8 })
  const out: StableTrade[] = []
  const limit = Math.min(admitted.length, derived.length)
  for (let index = 0; index < limit; index++) {
    const signedResultR = Number(derived[index].signedResultR) || 0
    out.push({ ...admitted[index], signedResultR, netPct: signedResultR * positionCostPct })
  }
  return out
}

function inTradeWindow(trade: StableTrade, tradeStartMs: number, tradeEndMs: number): boolean {
  return trade.openedAt >= tradeStartMs && trade.openedAt < tradeEndMs
}

function blockBook(
  admitted: readonly StableTrade[],
  positionCostPct: number,
  tradeStartMs: number,
  tradeEndMs: number,
): StableTrade[] {
  const out: StableTrade[] = []
  for (const count of [1, 2]) {
    const derived = deriveBlockTrades(admitted.map((trade) => ({
      signedResultR: trade.signedResultR,
      openedAt: trade.openedAt,
      closedAt: trade.closedAt,
    })), { volumeRatio: 0.2, maxStack: 6, fixedCount: count, incrementSteps: 3, sharedRatio: 0.8 })
    const limit = Math.min(admitted.length, derived.length)
    for (let index = 0; index < limit; index++) {
      const source = admitted[index]
      if (!inTradeWindow(source, tradeStartMs, tradeEndMs)) continue
      const signedResultR = Number(derived[index].signedResultR) || 0
      out.push({ ...source, signedResultR, netPct: signedResultR * positionCostPct })
    }
  }
  return out
}

function liveCapBook(
  trades: readonly StableTrade[],
  positionCostPct: number,
  stopLossPct: number,
  costPct: number,
  maxPositions = 100,
): StableChainReport["liveCap"] {
  const startBalance = 10
  const riskPerPosition = 0.003
  const stopR = Math.abs((-stopLossPct - costPct) / positionCostPct)
  const sorted = trades.slice().sort((a, b) => a.openedAt - b.openedAt || a.closedAt - b.closedAt)
  let balance = startBalance
  let peak = startBalance
  let maxDrawdownPct = 0
  let rejected = 0
  const open: Array<{ closedAt: number; pnl: number; r: number }> = []
  const takenR: number[] = []
  let grossProfit = 0
  let grossLoss = 0
  const realize = (until: number) => {
    for (let index = open.length - 1; index >= 0; index--) {
      if (open[index].closedAt > until) continue
      const position = open[index]
      open.splice(index, 1)
      balance = Math.max(0, balance + position.pnl)
      if (position.pnl > 0) grossProfit += position.pnl
      else if (position.pnl < 0) grossLoss += -position.pnl
      takenR.push(position.r)
      if (balance > peak) peak = balance
      const drawdown = peak > 0 ? (peak - balance) / peak * 100 : 0
      if (drawdown > maxDrawdownPct) maxDrawdownPct = drawdown
    }
  }
  for (const trade of sorted) {
    realize(trade.openedAt)
    if (balance <= 0) { rejected++; continue }
    if (open.length >= maxPositions) { rejected++; continue }
    const unit = (riskPerPosition * balance) / stopR
    open.push({ closedAt: trade.closedAt, pnl: trade.signedResultR * unit, r: trade.signedResultR })
  }
  realize(Number.POSITIVE_INFINITY)
  return {
    maxPositions,
    riskPerPosition,
    startBalance,
    endBalance: balance,
    taken: takenR.length,
    rejectedByCap: rejected,
    classicProfitFactor: grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? null : takenR.length ? 0 : null,
    positionCostRatio: takenR.length ? 1 + takenR.reduce((sum, value) => sum + value, 0) / takenR.length * 0.1 : null,
    maxDrawdownPct,
  }
}

/** Every catalog policy, once, on the newest closes of one set. */
export function tallyFinalTape(
  chronological: readonly StableTrade[],
  policies: readonly BlockPolicy[],
  stagePf: number,
  ever: Uint8Array,
): { minReached: boolean; maxReached: boolean; insufficient: number; minWindow: number; maxWindow: number } {
  let maxWindow = 0
  let minWindow = Number.POSITIVE_INFINITY
  for (const policy of policies) {
    const required = blockRequired(policy)
    if (required > maxWindow) maxWindow = required
    if (required < minWindow) minWindow = required
  }
  const newest: number[] = []
  const cap = maxWindow + AUTO_PF_CALIBRATION
  for (let index = chronological.length - 1; index >= 0 && newest.length < cap; index--) {
    newest.push(chronological[index].netPct)
  }
  const prefix = blockPrefix(newest, newest.length)
  let insufficient = 0
  for (let index = 0; index < policies.length; index++) {
    const policy = policies[index]
    const floor = Math.max(settledBlockProfitFactorFloor(prefix, policy), stagePf)
    const decision = evaluateBlocks(prefix, policy, floor)
    if (decision.state === "qualified") ever[index] = 1
    else if (decision.state === "insufficient") insufficient++
  }
  return {
    minReached: chronological.length >= minWindow,
    maxReached: chronological.length >= maxWindow,
    insufficient,
    minWindow,
    maxWindow,
  }
}

export function scoreStableSetChain(input: {
  candlesBySymbol: ReadonlyMap<string, readonly StableCandle[]>
  tradeStartMs: number
  tradeEndMs: number
  positionCostPct: number
  roundTripCostPct: number
  stagePf?: number
  scoreLastN?: boolean
}): StableChainReport {
  const started = Date.now()
  const stagePf = input.stagePf ?? 1.1
  const positionCostPct = input.positionCostPct
  const costPct = input.roundTripCostPct
  const takeProfitPct = positionCostPct * 5
  const stopLossPct = positionCostPct * 20
  const configs = enumerateIndicationConfigs()
  const ranges = [...new Set(configs.map((config) => config.range))].sort((a, b) => a - b)
  const policies = input.scoreLastN === false
    ? []
    : stageLastNChoices(ensureProcessingStageLastN({}, DEFAULT_AUTO_PF_RATIO), "base")
  const ever = new Uint8Array(policies.length)
  let minWindow = 0
  let maxWindow = 0
  let reachingMin = 0
  let reachingMax = 0
  let lastNInsufficient = 0
  let lastNCoordinates = 0
  let evaluated = 0
  let noSignals = 0
  let insufficient = 0
  let rejected = 0
  let validated = 0
  let fixedGridValidated = 0
  const wideSlots: Array<Array<{ closedAt: number; r: number }>> = configs.map(() => [])
  const symbolFailed = new Uint8Array(configs.length)
  const actualAxis = emptyBook()
  const fixedMain = emptyBook()
  const mainOrders: StableTrade[] = []
  const reachable = [1, 2].flatMap((maxOpen) => [5, 25].map((minCount) => ({
    maxOpen,
    minCount,
    window: 25,
    baseValidated: 0,
    baseRejected: 0,
    baseShort: 0,
    mainValidated: 0,
    main: emptyBook(),
    base: emptyBook(),
  })))
  const laneRuns = [1, 2].map((maxOpen) => ({
    maxOpen,
    skippedOverlaps: 0,
    base: { validated: 0, insufficient: 0, rejected: 0, book: emptyBook() },
    main: { validated: 0, insufficient: 0, rejected: 0, book: emptyBook() },
    realCount1: { validated: 0, insufficient: 0, rejected: 0, book: emptyBook() },
    realCount2: { validated: 0, insufficient: 0, rejected: 0, book: emptyBook() },
  }))

  const noteNewest = (slots: Array<{ closedAt: number; r: number }>, closedAt: number, r: number) => {
    if (slots.length < STABLE_EVAL_CLOSES) {
      slots.push({ closedAt, r })
      return
    }
    let oldest = 0
    for (let index = 1; index < slots.length; index++) {
      if (slots[index].closedAt < slots[oldest].closedAt) oldest = index
    }
    if (closedAt <= slots[oldest].closedAt) return
    slots[oldest] = { closedAt, r }
  }

  const bookWindow = (book: BookAccum, trades: readonly StableTrade[]) => {
    for (const trade of trades) {
      if (inTradeWindow(trade, input.tradeStartMs, input.tradeEndMs)) addBook(book, trade, positionCostPct)
    }
  }

  for (const [symbol, bars] of input.candlesBySymbol) {
    const closes = new Float64Array(bars.length)
    for (let index = 0; index < bars.length; index++) closes[index] = bars[index].close
    const byRange = new Map<number, Array<RawSignal & { trade: StableTrade | null }>>()
    for (const range of ranges) {
      byRange.set(range, rawRangeSignals(closes, range).map((signal) => ({
        ...signal,
        trade: resolveTrade(bars, signal.index, signal.direction, takeProfitPct, stopLossPct, costPct, STABLE_HOLD_MINUTES, positionCostPct, symbol),
      })))
    }
    configs.forEach((config, configIndex) => {
      const lane: StableTrade[] = []
      for (const signal of byRange.get(config.range) ?? []) {
        if (!signal.trade || !configKeepsSignal(config, signal.reversalStrength)) continue
        lane.push(signal.trade)
      }
      if (lane.length === 0) { noSignals++; return }
      const fixed = isStableFixedGrid(config)
      for (const run of laneRuns) {
        for (const direction of ["long", "short"] as const) {
          const side: StableTrade[] = []
          for (const trade of lane) if (trade.direction === direction) side.push(trade)
          if (side.length === 0) continue
          const orders = capOpenOrders(side, run.maxOpen)
          run.skippedOverlaps += Math.max(0, side.length - orders.length)
          if (run.maxOpen === 1) {
            evaluated++
            if (policies.length > 0) {
              const tape = tallyFinalTape(orders, policies, stagePf, ever)
              minWindow = tape.minWindow
              maxWindow = tape.maxWindow
              if (tape.minReached) reachingMin++
              if (tape.maxReached) reachingMax++
              lastNInsufficient += tape.insufficient
              lastNCoordinates++
            }
            for (const trade of orders) {
              if (trade.closedAt < input.tradeStartMs) noteNewest(wideSlots[configIndex], trade.closedAt, trade.signedResultR)
            }
          }
          const admitted = causalAxisAdmit(orders, STABLE_AXIS)
          for (const slot of reachable) {
            if (slot.maxOpen !== run.maxOpen) continue
            const baseAlt = stageDecision(orders, input.tradeStartMs, stagePf, slot.minCount, slot.window)
            if (!baseAlt.enough) { slot.baseShort++; continue }
            if (!baseAlt.pass) { slot.baseRejected++; continue }
            slot.baseValidated++
            bookWindow(slot.base, orders)
            const altFloor = Math.max(stagePf, baseAlt.ratio ?? stagePf)
            const mainAlt = stageDecision(admitted, input.tradeStartMs, altFloor, slot.minCount, slot.window)
            if (!mainAlt.pass) continue
            slot.mainValidated++
            bookWindow(slot.main, admitted)
          }
          const baseGate = stageDecision(orders, input.tradeStartMs, stagePf)
          if (!baseGate.enough) {
            run.base.insufficient++
            if (run.maxOpen === 1) insufficient++
            continue
          }
          if (!baseGate.pass) {
            run.base.rejected++
            if (run.maxOpen === 1) {
              rejected++
              symbolFailed[configIndex] = 1
            }
            continue
          }
          run.base.validated++
          if (run.maxOpen === 1) {
            validated++
            if (fixed) fixedGridValidated++
          }
          bookWindow(run.base.book, orders)
          const mainFloor = Math.max(stagePf, baseGate.ratio ?? stagePf)
          const mainGate = stageDecision(admitted, input.tradeStartMs, mainFloor)
          if (run.maxOpen === 1) {
            const other = causalAxisAdmit(orders, DEFAULT_AXIS_DERIVATION)
            const otherGate = stageDecision(other, input.tradeStartMs, mainFloor)
            if (otherGate.pass) bookWindow(actualAxis, other)
          }
          if (!mainGate.enough) { run.main.insufficient++; continue }
          if (!mainGate.pass) { run.main.rejected++; continue }
          run.main.validated++
          bookWindow(run.main.book, admitted)
          if (run.maxOpen === 1) {
            for (const trade of admitted) {
              if (!inTradeWindow(trade, input.tradeStartMs, input.tradeEndMs)) continue
              mainOrders.push(trade)
              if (fixed) addBook(fixedMain, trade, positionCostPct)
            }
          }
          const realFloor = Math.max(mainFloor, mainGate.ratio ?? mainFloor)
          for (const count of [1, 2] as const) {
            const bucket = count === 1 ? run.realCount1 : run.realCount2
            const sized = sizeBlock(admitted, count, positionCostPct)
            const realGate = stageDecision(sized, input.tradeStartMs, realFloor)
            if (!realGate.enough) { bucket.insufficient++; continue }
            if (!realGate.pass) { bucket.rejected++; continue }
            bucket.validated++
            bookWindow(bucket.book, sized)
          }
        }
      }
    })
  }

  let configWideValidated = 0
  for (let index = 0; index < configs.length; index++) {
    const slots = wideSlots[index]
    if (slots.length < STABLE_EVAL_CLOSES) continue
    const ratio = positionCostRatio(slots)
    if (ratio !== null && ratio + 1e-9 >= stagePf) configWideValidated++
  }
  let vetoedConfigs = 0
  for (const failed of symbolFailed) vetoedConfigs += failed

  let qualifiedPolicies = 0
  for (const flag of ever) qualifiedPolicies += flag
  const longCounts = [...new Set(policies.map((policy) => policy.long))].sort((a, b) => a - b)
  const shortCounts = [...new Set(policies.map((policy) => policy.short))].sort((a, b) => a - b)
  const lastCounts = [...new Set(policies.map((policy) => policy.minimal))].sort((a, b) => a - b)
  const primary = laneRuns[0]
  const secondary = laneRuns[1]
  const emptyLive = liveCapBook([], positionCostPct, stopLossPct, costPct, 2)
  const publish = (run: typeof primary) => ({
    maxOpen: run.maxOpen,
    skippedOverlaps: run.skippedOverlaps,
    base: { validated: run.base.validated, insufficient: run.base.insufficient, rejected: run.base.rejected, book: finishBook(run.base.book) },
    main: { validated: run.main.validated, insufficient: run.main.insufficient, rejected: run.main.rejected, book: finishBook(run.main.book) },
    realCount1: { validated: run.realCount1.validated, insufficient: run.realCount1.insufficient, rejected: run.realCount1.rejected, book: finishBook(run.realCount1.book) },
    realCount2: { validated: run.realCount2.validated, insufficient: run.realCount2.insufficient, rejected: run.realCount2.rejected, book: finishBook(run.realCount2.book) },
  })
  const baseBook = finishBook(primary.base.book)
  const mainBook = finishBook(primary.main.book)
  const realBook = finishBook(primary.realCount1.book)
  return {
    model: "Each indication × symbol × direction × config is its own lane. At most 1 or 2 orders are open on that lane; other lanes are independent. Base books a lane only after its own prehistoric last-50 PositionCost ratio clears 1.10. Main (stable axis 6/2/1/8) and Real (block count 1 and count 2, each direction sized on its own closed orders) keep that floor and do not drop below the parent ratio already cleared. Entry is the next bar open, stop before target, cost once. Prehistoric closes are not booked.",
    costPct,
    takeProfitPct,
    stopLossPct,
    holdMinutes: STABLE_HOLD_MINUTES,
    stagePf,
    evalCloses: STABLE_EVAL_CLOSES,
    sets: {
      evaluated,
      noSignals,
      insufficientPrehistory: insufficient,
      rejectedByFloor: rejected,
      validated,
      configWideValidated,
      vetoedConfigs,
      fixedGridValidated,
      ranges: { from: ranges[0] ?? 0, to: ranges[ranges.length - 1] ?? 0, count: ranges.length },
      drawdownRatios: [...new Set(configs.map((config) => config.drawdownRatio))],
      lastPartRatios: [...new Set(configs.map((config) => config.lastPartRatio))],
      factorMultipliers: [...new Set(configs.map((config) => config.factorMultiplier))],
    },
    books: {
      validatedForward: baseBook,
      axisStable: mainBook,
      axisActual: finishBook(actualAxis),
      blockOnStableAxis: realBook,
      deduped: {
        validatedForward: baseBook,
        axisStable: mainBook,
        axisActual: finishBook(actualAxis),
        blockOnStableAxis: realBook,
      },
      fixedGrid: {
        axisStable: finishBook(fixedMain),
        dedupedAxis: finishBook(fixedMain),
      },
      configWide: {
        validatedForward: finishBook(emptyBook()),
        axisStable: finishBook(emptyBook()),
        dedupedAxis: finishBook(emptyBook()),
        liveCap: emptyLive,
      },
      oneSymbolVeto: {
        axisStable: finishBook(emptyBook()),
        dedupedAxis: finishBook(emptyBook()),
      },
    },
    liveCap: liveCapBook(mainOrders, positionCostPct, stopLossPct, costPct, 1_000_000),
    lastN: policies.length === 0 ? null : {
      choicesPerStage: policies.length,
      coordinates: lastNCoordinates,
      coordinatesReachingMinWindow: reachingMin,
      coordinatesReachingMaxWindow: reachingMax,
      minWindow,
      maxWindow,
      stages: [{
        stage: "final-tape",
        choices: policies.length,
        policiesQualifiedAtLeastOnce: qualifiedPolicies,
        insufficientEvaluations: lastNInsufficient,
        bookedPassed: 0,
        bookedProfitFactor: null,
      }],
      longCounts,
      shortCounts,
      lastCounts,
    },
    lanes: [publish(primary), publish(secondary)],
    reachable: reachable.map((slot) => ({
      maxOpen: slot.maxOpen,
      minCount: slot.minCount,
      window: slot.window,
      baseValidated: slot.baseValidated,
      baseRejected: slot.baseRejected,
      baseShort: slot.baseShort,
      mainValidated: slot.mainValidated,
      mainBook: finishBook(slot.main),
      baseBook: finishBook(slot.base),
    })),
    scoreMs: Date.now() - started,
  }
}
