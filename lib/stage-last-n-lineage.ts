import type { LastNStage } from "@/lib/disjoint-last-n"
import { passesDrawdownRatio } from "@/lib/drawdown-ratio"
import { derivePosWindowStats, measuredLastNNetPercent, type PosWindowStats } from "@/lib/pos-history"
import {
  AUTO_PF_CALIBRATION,
  blockPrefix,
  blockRequired,
  settledBlockProfitFactorFloor,
  evaluateBlocks,
  type BlockPolicy,
} from "@/shared/cts-lastn/blocks"

export interface StageLastNLane {
  stage: LastNStage
  policyKey: string
  parentSetKey: string
  historySetKey: string
}

export function stageLastNLaneKey(source: string, stage: LastNStage, policy: BlockPolicy): string {
  const sign = (value: "positive" | "negative") => value === "positive" ? "p" : "n"
  return `${source}#lastn-${stage}:l${policy.long}:s${policy.short}${sign(policy.shortPolarity)}` +
    `:m${policy.minimal}${sign(policy.minimalPolarity)}:a${policy.autoPfRatio ?? 0}`
}

export function stageLastNRetention(choices: readonly BlockPolicy[]): number {
  let retention = 0
  for (const choice of choices) {
    retention = Math.max(retention, blockRequired(choice) + (choice.autoPfRatio === undefined ? 0 : AUTO_PF_CALIBRATION))
  }
  return retention
}

/** Parse each exact tape once. Sign alternatives share aggregate window reads. */
export function prepareStageLastNTape(records: string[], profitFactorFloor = settledBlockProfitFactorFloor) {
  const values = records.map(measuredLastNNetPercent)
  const prefix = blockPrefix(values, values.length)
  const aggregates = new Map<number, PosWindowStats>()
  const floors = new Map<number, number>()
  type Decision = { state: "qualified" | "failed" | "insufficient" | "unknown"; stats?: PosWindowStats }
  const evaluate = (policy: BlockPolicy): Decision => {
    const required = blockRequired(policy)
    const floorKey = required * 11 + (policy.autoPfRatio ?? 0)
    let minPf = floors.get(floorKey)
    if (minPf === undefined) {
      minPf = profitFactorFloor(prefix, policy)
      floors.set(floorKey, minPf)
    }
    const decision = evaluateBlocks(prefix, policy, minPf)
    if (decision.state !== "qualified") return { state: decision.state }
    let aggregate = aggregates.get(required)
    if (!aggregate) {
      aggregate = derivePosWindowStats(records, required)
      aggregates.set(required, aggregate)
    }
    if (aggregate.positionCostRatioCount !== required || !Number.isFinite(aggregate.profitFactor)) return { state: "unknown" }
    if (aggregate.profitFactor < minPf) return { state: "failed" }
    return {
      state: "qualified",
      stats: {
        ...aggregate,
        count: decision.count,
        hasSignal: true,
        blockDecision: { key: decision.key, state: "qualified", required, available: decision.count, minPf },
      },
    }
  }
  // All descendants of an exact parent can present it with the same policy.
  // The tape and its memo are dropped with this batch of candidate reads.
  const decisions = new Map<BlockPolicy, Decision>()
  return (policy: BlockPolicy): Decision => {
    const cached = decisions.get(policy)
    if (cached) return cached
    const decision = evaluate(policy)
    decisions.set(policy, decision)
    return decision
  }
}

export type StageLastNTape = ReturnType<typeof prepareStageLastNTape>

/** One measured parent tape can bootstrap a lane until its exact window matures.
 * `minProfitFactor` is the PositionCost ratio floor (stage minimum, or the
 * parent Set's measured ratio when that is higher). `minClassicProfitFactor`
 * is the realised gross/gross floor. It is not the PositionCost ratio: a
 * window can clear ratio 1.5 with a classic factor of 1.2, and using the
 * ratio there rejects the same parent tape that just qualified.
 */
export function selectStageLastNWindow(
  historyKeys: readonly string[],
  tapes: ReadonlyMap<string, StageLastNTape>,
  policy: BlockPolicy,
  metrics: {
    minProfitFactor: number
    minClassicProfitFactor?: number
    /** Measured parent PositionCost ratio. Applied only to the lane's own mature tape, not to a bootstrap of that parent. */
    parentProfitFactor?: number
    maxDrawdownTime: number
    maxDrawdownRatio?: number
  },
): { historySetKey: string; stats: PosWindowStats } | undefined {
  const classicFloor = Number.isFinite(metrics.minClassicProfitFactor) && (metrics.minClassicProfitFactor as number) > 0
    ? metrics.minClassicProfitFactor as number
    : metrics.minProfitFactor
  const ownKey = historyKeys[0]
  for (const historySetKey of historyKeys) {
    const tape = tapes.get(historySetKey)
    if (!tape) continue
    const { state, stats } = tape(policy)
    if (state === "insufficient") continue
    const realized = stats?.profitFactor
    const realizedHolds = realized === undefined || !Number.isFinite(realized) || realized >= classicFloor
    const parentRatio = Number(metrics.parentProfitFactor)
    const dropped = historySetKey === ownKey && Number.isFinite(parentRatio) && parentRatio > metrics.minProfitFactor &&
      (stats?.positionCostRatio ?? 0) + 1e-9 < parentRatio
    if (!stats || stats.positionCostRatio < metrics.minProfitFactor || !realizedHolds || dropped ||
      stats.avgDDT > metrics.maxDrawdownTime || !passesDrawdownRatio(stats.drawdownRatio ?? 0, metrics.maxDrawdownRatio ?? 0)) {
      return undefined
    }
    return { historySetKey, stats }
  }
  return undefined
}
