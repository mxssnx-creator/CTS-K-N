import {
  MAIN_TRADE_STAGE_PF_DEFAULTS,
  movePctToMainTradePfRatio,
  type MainTradeStage,
} from "@/lib/main-trade-profit-factor"

/** Base → Main → Real → Live. A later stage is never looser than the one before it. */
export const STAGE_SET_ORDER = ["base", "main", "real", "live"] as const

export interface StageSetInput {
  setKey: string
  entryTime: number
  exitTime: number
  netPct: number
}

export interface StageSetResult<T extends StageSetInput> {
  byStage: Record<MainTradeStage, T[]>
  /** Trades that cleared every stage on that set's own measured window. */
  live: T[]
}

/**
 * Ongoing min-PF for one evaluated set.
 *
 * History is that set's own closes only (symbol × type × direction × rule, or
 * the family's own key). A sibling set cannot qualify it. Each stage requires
 * the PositionCost ratio of the last `window` closes to reach the stage
 * minimum and the best ratio that already qualified the previous stage, so
 * the required PF never falls. A short window does not pass. No orders.
 */
export function evaluateStageSets<T extends StageSetInput>(
  trades: readonly T[],
  options: {
    positionCostPct: number
    minCount?: number
    window?: number
    stagePf?: Readonly<Record<MainTradeStage, number>>
  },
): StageSetResult<T> {
  const minCount = options.minCount ?? 5
  const window = Math.max(1, options.window ?? 25)
  const stagePf = options.stagePf ?? MAIN_TRADE_STAGE_PF_DEFAULTS
  const groups = new Map<string, T[]>()
  for (const trade of trades) {
    const list = groups.get(trade.setKey)
    if (list) list.push(trade)
    else groups.set(trade.setKey, [trade])
  }
  const byStage: Record<MainTradeStage, T[]> = { base: [], main: [], real: [], live: [] }
  for (const list of groups.values()) {
    list.sort((a, b) => a.entryTime - b.entryTime || a.exitTime - b.exitTime)
    const closes: Array<{ exitTime: number; netPct: number }> = []
    const qualified = [0, 0, 0, 0]
    for (const trade of list) {
      let count = 0
      let sum = 0
      for (let index = closes.length - 1; index >= 0 && count < window; index--) {
        if (closes[index].exitTime > trade.entryTime) continue
        sum += movePctToMainTradePfRatio(closes[index].netPct, options.positionCostPct)
        count++
      }
      const enough = count >= minCount
      const ratio = enough ? sum / count : 0
      let open = enough
      for (let stageIndex = 0; stageIndex < STAGE_SET_ORDER.length; stageIndex++) {
        const stage = STAGE_SET_ORDER[stageIndex]
        if (!open) continue
        const floor = Math.max(stagePf[stage], stageIndex === 0 ? 0 : qualified[stageIndex - 1])
        if (!(ratio + 1e-9 >= floor)) {
          open = false
          continue
        }
        byStage[stage].push(trade)
        if (ratio > qualified[stageIndex]) qualified[stageIndex] = ratio
      }
      closes.push({ exitTime: trade.exitTime, netPct: trade.netPct })
    }
  }
  return { byStage, live: byStage.live }
}
