import type { LastNStage } from "@/lib/disjoint-last-n"
import { passesDrawdownRatio } from "@/lib/drawdown-ratio"
import { derivePosWindowStats, measuredLastNNetPercent, type PosWindowStats } from "@/lib/pos-history"
import { autoPfFloorFor } from "@/lib/auto-pf-cache"
import {
  AUTO_PF_CALIBRATION,
  blockPrefix,
  blockRequired,
  settledBlockProfitFactorFloor,
  evaluateBlocks,
  type BlockPolicy,
  type BlockPrefix,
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
    `:m${policy.minimal}${sign(policy.minimalPolarity)}:a${policy.autoPfRatio ?? 0}` +
    (policy.shortMinWins ? `:w${policy.shortMinWins}` : "")
}

export function stageLastNRetention(choices: readonly BlockPolicy[]): number {
  let retention = 0
  for (const choice of choices) {
    retention = Math.max(retention, blockRequired(choice) + (choice.autoPfRatio === undefined ? 0 : AUTO_PF_CALIBRATION))
  }
  return retention
}

/** Parse each exact tape once. Sign alternatives share aggregate window reads. */
export function prepareStageLastNTape(
  records: string[],
  stageMinimum?: number | ((prefix: BlockPrefix, policy: BlockPolicy) => number),
  calibrationKey?: string,
) {
  const floorOf = typeof stageMinimum === "function"
    ? stageMinimum
    : (prefix: BlockPrefix, policy: BlockPolicy) => settledBlockProfitFactorFloor(prefix, policy, stageMinimum)
  const values = records.map(measuredLastNNetPercent)
  const prefix = blockPrefix(values, values.length)
  const aggregates = new Map<number, PosWindowStats>()
  const floors = new Map<number, number>()
  type Decision = { state: "qualified" | "failed" | "insufficient" | "unknown"; stats?: PosWindowStats }
  const evaluate = (policy: BlockPolicy): Decision => {
    const required = blockRequired(policy)
    const floorKey = required * 11 + (policy.autoPfRatio ?? 0) * 17 + (policy.shortMinWins ?? 0) * 101 +
      (policy.shortPolarity === "negative" ? 3 : 0) + (policy.minimalPolarity === "negative" ? 5 : 0)
    let minPf = floors.get(floorKey)
    if (minPf === undefined) {
      const calibrate = () => floorOf(prefix, policy)
      // Auto PF is held per Set and stage floor, independent of every other Set (lib/auto-pf-cache).
      minPf = calibrationKey !== undefined && policy.autoPfRatio !== undefined
        ? autoPfFloorFor(
            `${calibrationKey}|${required}:${policy.autoPfRatio}|${typeof stageMinimum === "number" ? stageMinimum : ""}`,
            records.length,
            required + AUTO_PF_CALIBRATION,
            calibrate,
          )
        : calibrate()
      floors.set(floorKey, minPf)
    }
    const decision = evaluateBlocks(prefix, policy, minPf)
    if (decision.state !== "qualified") return { state: decision.state }
    let aggregate = aggregates.get(required)
    if (!aggregate) {
      aggregate = derivePosWindowStats(records, required)
      aggregates.set(required, aggregate)
    }
    // A negative Last stays a loss window and is not folded into a second classic
    // profit factor. The stage minimum is the PositionCost ratio, and a set whose
    // window is under that minimum does not continue.
    if (aggregate.positionCostRatioCount !== required || !Number.isFinite(aggregate.positionCostRatio)) return { state: "unknown" }
    if (aggregate.positionCostRatio + 1e-9 < minPf) return { state: "failed" }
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

/** One measured parent tape can bootstrap a lane until its exact window matures. */
export function selectStageLastNWindow(
  historyKeys: readonly string[],
  tapes: ReadonlyMap<string, StageLastNTape>,
  policy: BlockPolicy,
  metrics: { minProfitFactor: number; maxDrawdownTime: number; maxDrawdownRatio?: number },
): { historySetKey: string; stats: PosWindowStats } | undefined {
  for (const historySetKey of historyKeys) {
    const tape = tapes.get(historySetKey)
    if (!tape) continue
    const { state, stats } = tape(policy)
    if (state === "insufficient") continue
    if (!stats || stats.positionCostRatio + 1e-9 < metrics.minProfitFactor ||
      stats.avgDDT > metrics.maxDrawdownTime || !passesDrawdownRatio(stats.drawdownRatio ?? 0, metrics.maxDrawdownRatio ?? 0)) {
      return undefined
    }
    return { historySetKey, stats }
  }
  return undefined
}
