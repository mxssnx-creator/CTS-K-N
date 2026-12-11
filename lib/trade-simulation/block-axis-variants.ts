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
