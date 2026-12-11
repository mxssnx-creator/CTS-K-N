/**
 * Block and Axis lanes for the trade simulation, built from one parent configuration's trades.
 *
 * The rules mirror the engine:
 *  - Block (lib/block-volume-ratio.cjs): Count C trades the parent's entries at
 *    base x (1 + C x ratio x step). A positive close resets the step to 1 and pauses
 *    the Count for C x pauseRatio parent entries. C non-positive closes in a row raise
 *    the step by one, up to `steps`.
 *  - Axis (StrategyCoordinator.expandAxisSets): lane (prev p, last l, outcome o) takes a
 *    parent entry when the mean PositionCost ratio of the parent's newest p closes clears
 *    `minPf`, and the sign of the mean of its newest l closes is o.
 *
 * Every decision uses only the closes known at the entry (exitTime <= entryTime), so the
 * lanes are causal. Each lane is its own configuration: its coordinate is the parent's plus
 * the lane suffix, so Last-N stages judge it on its own Set.
 */
import { movePctToMainTradePfRatio } from "../main-trade-profit-factor"
import { axisLaneAllowed } from "../axis-performing"
import {
  BLOCK_COUNT_MAX,
  BLOCK_INCREMENT_STEPS_DEFAULT,
  BLOCK_PROFIT_FACTOR_RATIO_DEFAULT,
  calculateBlockMinimumProfitFactor,
  calculateBlockVolumeIncrementRatio,
  calculateBlockVolumeMultiplier,
  normalizeBlockProfitFactorRatio,
  resolveBlockProfitFactorDecision,
} from "../block-count-state"
import { BLOCK_VOLUME_RATIO_DEFAULT } from "../block-volume-ratio-bounds"
import { POS_COUNT_VOLUME_RATIO_DEFAULT, posCountVolumeRatioToSetMultiplier } from "../pos-count-volume-ratio"

export interface VariantParentTrade {
  rule: string
  coordinate?: string
  entryTime: number
  exitTime: number
  netPct: number
}

export interface BlockLaneOptions {
  counts?: readonly number[]
  ratio?: number
  steps?: number
  pauseRatio?: number
  /**
   * "recovery" is the engine rule. "momentum" is a study-only mirror: a non-positive close resets
   * the step and pauses, C positive closes raise the step. It is not engine behaviour.
   */
  mode?: "recovery" | "momentum"
}

export interface AxisLaneOptions {
  prev?: readonly number[]
  last?: readonly number[]
  minPf?: number
  positionCostPct: number
}

export type VariantTrade<T extends VariantParentTrade> = T & { variant: "block" | "axis"; lane: string; volumeMultiplier: number }

function suffixed<T extends VariantParentTrade>(trade: T, lane: string, netPct: number, variant: "block" | "axis", volumeMultiplier: number): VariantTrade<T> {
  return {
    ...trade,
    rule: `${trade.rule}#${lane}`,
    ...(trade.coordinate !== undefined ? { coordinate: `${trade.coordinate}#${lane}` } : {}),
    netPct,
    variant,
    lane,
    volumeMultiplier,
  }
}

/** Block Count lanes of one parent. `parent` must be one configuration's trades. */
export function blockLaneTrades<T extends VariantParentTrade>(parent: readonly T[], options: BlockLaneOptions = {}): VariantTrade<T>[] {
  const counts = options.counts ?? [1, 2, 3, 4, 5, 6]
  const ratio = options.ratio ?? 0.2
  const steps = Math.max(1, Math.floor(options.steps ?? 3))
  const pauseRatio = Math.max(1, options.pauseRatio ?? 1)
  const momentum = options.mode === "momentum"
  const ordered = [...parent].sort((a, b) => a.entryTime - b.entryTime || a.exitTime - b.exitTime)
  const out: VariantTrade<T>[] = []
  for (const rawCount of counts) {
    const count = Math.max(1, Math.floor(rawCount))
    let step = 1
    let nonPositive = 0
    let remaining = 0
    const open: { exitTime: number; netPct: number }[] = []
    const settle = (until: number) => {
      open.sort((a, b) => a.exitTime - b.exitTime)
      while (open.length > 0 && open[0].exitTime <= until) {
        const closed = open.shift()!
        if ((closed.netPct > 0) !== momentum) {
          step = 1
          nonPositive = 0
          remaining = Math.max(1, Math.round(count * pauseRatio))
        } else {
          nonPositive += 1
          if (nonPositive >= count && step < steps) {
            step += 1
            nonPositive = 0
          } else {
            nonPositive = Math.min(count, nonPositive)
          }
        }
      }
    }
    for (const trade of ordered) {
      settle(trade.entryTime)
      if (remaining > 0) {
        remaining -= 1
        continue
      }
      const multiplier = Number((1 + count * ratio * step).toFixed(12))
      const netPct = trade.netPct * multiplier
      open.push({ exitTime: trade.exitTime, netPct })
      out.push(suffixed(trade, `block:${count}`, netPct, "block", multiplier))
    }
  }
  return out
}

/** Axis lanes of one parent. `parent` must be one configuration's trades. */
export function axisLaneTrades<T extends VariantParentTrade>(parent: readonly T[], options: AxisLaneOptions): VariantTrade<T>[] {
  const prevValues = options.prev ?? [0, 4, 8, 12]
  const lastValues = options.last ?? [0, 1, 2, 4]
  const minPf = options.minPf ?? 1.1
  const cost = options.positionCostPct
  const ordered = [...parent].sort((a, b) => a.entryTime - b.entryTime || a.exitTime - b.exitTime)
  const byExit = [...ordered].sort((a, b) => a.exitTime - b.exitTime)
  // Closes known so far, newest first, with their PositionCost ratios.
  const known: { pnl: number; ratio: number }[] = []
  let cursor = 0
  const out: VariantTrade<T>[] = []
  for (const trade of ordered) {
    while (cursor < byExit.length && byExit[cursor].exitTime <= trade.entryTime) {
      const closed = byExit[cursor++]
      known.unshift({ pnl: closed.netPct, ratio: movePctToMainTradePfRatio(closed.netPct, cost) })
    }
    for (const prev of prevValues) {
      if (prev > 0) {
        if (known.length < prev) continue
        let sum = 0
        for (let i = 0; i < prev; i++) sum += known[i].ratio
        if (sum / prev < minPf) continue
      }
      for (const last of lastValues) {
        if (prev === 0 && last === 0) continue // that lane is the parent itself
        let outcome = "pos"
        if (last > 0) {
          if (known.length < last) continue
          let sum = 0
          for (let i = 0; i < last; i++) sum += known[i].pnl
          outcome = sum / last >= 0 ? "pos" : "neg"
        }
        out.push(suffixed(trade, `axis:p${prev}_l${last}_o${outcome}`, trade.netPct, "axis", 1))
      }
    }
  }
  return out
}

// ── Engine-placed variant Sets (the live stage graph) ─────────────────────────────────────────────

export interface EngineVariantTrade {
  entryTime: number
  exitTime: number
  netPct: number
}

export interface EngineBlockSetOptions {
  /** The Real Set's stage minimum (the Block default minimum). */
  stageMinimum: number
  /** The Real Set's own PF (its validated window ratio): the cold-start Block PF. */
  normalProfitFactor: number
  positionCostPct: number
  maxStack?: number
  volumeRatio?: number
  incrementSteps?: number
  pauseRatio?: number
  profitFactorRatio?: number
  minimumSampleCount?: number
  resultWindow?: number
}

export interface EngineBlockSet<T> {
  count: number
  /** The Set's last observed PF (its own window once it has enough closes, else the normal PF). */
  profitFactor: number
  trades: Array<{ trade: T; volume: number; step: number }>
}

/**
 * Block count Sets of one Real Set, as `buildIndependentBlockCountOverlaysForReal` builds them: count C takes the
 * parent's entries with the engine lifecycle (a win resets the step and pauses C x pauseRatio entries; C
 * non-positive closes raise the step), each emitted only while `resolveBlockProfitFactorDecision` passes on the
 * Set's own newest closes (cold start: the parent's PF against the stage minimum). Volume is
 * `calculateBlockVolumeMultiplier(C, ratio, steps, step)`.
 */
export function engineBlockSets<T extends EngineVariantTrade>(parent: readonly T[], options: EngineBlockSetOptions): EngineBlockSet<T>[] {
  const maxStack = Math.max(1, Math.min(BLOCK_COUNT_MAX, Math.floor(options.maxStack ?? 6)))
  const volumeRatio = options.volumeRatio ?? BLOCK_VOLUME_RATIO_DEFAULT
  const steps = options.incrementSteps ?? BLOCK_INCREMENT_STEPS_DEFAULT
  const pauseRatio = options.pauseRatio ?? 1
  const pfRatio = normalizeBlockProfitFactorRatio(options.profitFactorRatio ?? BLOCK_PROFIT_FACTOR_RATIO_DEFAULT)
  const minimumSampleCount = Math.max(1, Math.floor(options.minimumSampleCount ?? 5))
  const resultWindow = Math.max(1, Math.floor(options.resultWindow ?? 25))
  const ordered = [...parent].sort((a, b) => a.entryTime - b.entryTime || a.exitTime - b.exitTime)
  const sets: EngineBlockSet<T>[] = []
  for (let count = 1; count <= maxStack; count++) {
    let step = 1
    let nonPositive = 0
    let remaining = 0
    let profitFactor = options.normalProfitFactor
    const open: { exitTime: number; netPct: number }[] = []
    const own: number[] = [] // the Set's own closed ratios, oldest first
    const trades: EngineBlockSet<T>["trades"] = []
    const settle = (until: number) => {
      open.sort((a, b) => a.exitTime - b.exitTime)
      while (open.length > 0 && open[0].exitTime <= until) {
        const closed = open.shift()!
        own.push(movePctToMainTradePfRatio(closed.netPct, options.positionCostPct))
        if (closed.netPct > 0) {
          step = 1
          nonPositive = 0
          remaining = Math.max(1, Math.min(32, Math.round(count * pauseRatio)))
        } else if (++nonPositive >= count && step < steps) {
          step++
          nonPositive = 0
        }
      }
    }
    for (const trade of ordered) {
      settle(trade.entryTime)
      if (remaining > 0) { remaining--; continue }
      const window = own.slice(-resultWindow)
      const observed = window.length > 0 ? window.reduce((sum, value) => sum + value, 0) / window.length : undefined
      const increment = calculateBlockVolumeIncrementRatio(count, volumeRatio, steps, step)
      const decision = resolveBlockProfitFactorDecision({
        defaultMinimumProfitFactor: options.stageMinimum,
        configuredMinimumProfitFactor: calculateBlockMinimumProfitFactor(options.stageMinimum, pfRatio, increment),
        normalProfitFactor: options.normalProfitFactor,
        observedProfitFactor: observed,
        sampleCount: window.length,
        minimumSampleCount,
      })
      profitFactor = decision.observedProfitFactor
      if (!decision.passesProfitFactor) continue
      const volume = calculateBlockVolumeMultiplier(count, volumeRatio, steps, step)
      open.push({ exitTime: trade.exitTime, netPct: trade.netPct })
      trades.push({ trade, volume, step })
    }
    if (trades.length > 0) sets.push({ count, profitFactor, trades })
  }
  return sets
}

export interface EngineAxisSetOptions {
  /** The Main Set's own PF (its validated ratio): the inherited PF of the 0 windows. */
  inheritedProfitFactor: number
  /** max(stage floor, Axis min PF), as expandAxisSets uses it. */
  axisMinProfitFactor: number
  performingOnly: boolean
  positionCostPct: number
  direction: string
  prev?: readonly number[]
  last?: readonly number[]
}

/**
 * Axis Sets of one Main Set, as `expandAxisSets` builds them: for each entry, the parent tape the Main Set was
 * judged on (newest first, known at the entry) gives the prev window's mean PositionCost ratio (must reach the Axis
 * minimum) and the last window's outcome (sign of its mean net), filtered by `axisLaneAllowed`. Volume is the
 * Pos-Count Set multiplier.
 */
export function engineAxisSets<T extends EngineVariantTrade>(
  entries: ReadonlyArray<{ trade: T; parentNewestFirst: readonly number[] }>,
  options: EngineAxisSetOptions,
): Map<string, { trades: T[]; volume: number }> {
  const prevValues = [0, ...(options.prev ?? [4, 6, 8, 10, 12])]
  const lastValues = [0, ...(options.last ?? [1, 2, 3, 4])]
  const volume = posCountVolumeRatioToSetMultiplier(POS_COUNT_VOLUME_RATIO_DEFAULT)
  const out = new Map<string, { trades: T[]; volume: number }>()
  for (const { trade, parentNewestFirst: tape } of entries) {
    for (const prev of prevValues) {
      let prevPf: number | null = options.inheritedProfitFactor
      if (prev > 0) {
        if (tape.length < prev) prevPf = null
        else {
          let sum = 0
          for (let i = 0; i < prev; i++) sum += movePctToMainTradePfRatio(tape[i], options.positionCostPct)
          prevPf = sum / prev
        }
      }
      if (prevPf === null || prevPf < options.axisMinProfitFactor) continue
      for (const last of lastValues) {
        let average: number | null = options.inheritedProfitFactor
        if (last > 0) {
          if (tape.length < last) average = null
          else {
            let sum = 0
            for (let i = 0; i < last; i++) sum += tape[i]
            average = sum / last
          }
        }
        if (average === null) continue
        const outcome = average >= 0 ? "pos" : "neg"
        if (!axisLaneAllowed(options.performingOnly, prev, last, outcome, 0)) continue
        const key = `axis:p${prev}_l${last}_c0_o${outcome}_d${options.direction}_u0`
        const set = out.get(key) ?? { trades: [], volume }
        set.trades.push(trade)
        out.set(key, set)
      }
    }
  }
  return out
}
