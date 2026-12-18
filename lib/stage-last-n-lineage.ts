import {
  ensureProcessingStageLastN,
  normalizeStageAutoPfRatio,
  stageBlockPolicies,
  stageLastNChoices,
  usesIndependentLastNLanes,
  type LastNStage,
  type StageBlockPolicies,
} from "@/lib/disjoint-last-n"
import { passesDrawdownRatio } from "@/lib/drawdown-ratio"
import { derivePosWindowStats, measuredLastNNetPercent, positiveRangeClassicPf, type PosWindowStats } from "@/lib/pos-history"
import { autoPfFloorFor } from "@/lib/auto-pf-cache"
import {
  AUTO_PF_CALIBRATION,
  blockPolicyKey,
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

/**
 * Closes the Base parent tape must hold so every Base lane can be judged.
 * Zero when Last-N lanes are off. A bad saved grid falls back to the full default.
 */
export function baseLastNHistoryDepth(rawPolicies: unknown, autoPfRatio?: unknown): number {
  let policies: StageBlockPolicies
  try {
    const parsed = stageBlockPolicies(rawPolicies)
    policies = usesIndependentLastNLanes(parsed)
      ? parsed
      : ensureProcessingStageLastN(parsed, normalizeStageAutoPfRatio(autoPfRatio))
  } catch {
    policies = ensureProcessingStageLastN({}, normalizeStageAutoPfRatio(autoPfRatio))
  }
  if (!usesIndependentLastNLanes(policies)) return 0
  return stageLastNRetention(stageLastNChoices(policies, "base"))
}

/** Parse each exact tape once. Sign alternatives share aggregate window reads. */
export function prepareStageLastNTape(
  records: string[],
  stageMinimum?: number | ((prefix: BlockPrefix, policy: BlockPolicy) => number),
  calibrationKey?: string,
  /**
   * The Set's lifetime closed count. The tape holds only the newest `retention` closes, so its length stops
   * growing; the held auto-PF floor is recalculated by this count, as new closes arrive.
   */
  totalSamples?: number,
) {
  const samples = Math.max(records.length, Number.isFinite(totalSamples) ? Number(totalSamples) : 0)
  const values = records.map(measuredLastNNetPercent)
  const prefix = blockPrefix(values, values.length)
  const aggregates = new Map<number, PosWindowStats>()
  type Decision = { state: "qualified" | "failed" | "insufficient" | "unknown"; stats?: PosWindowStats }
  const evaluate = (policy: BlockPolicy, numericFloor: number | undefined): Decision => {
    const required = blockRequired(policy)
    const calibrate = () => {
      if (typeof stageMinimum === "function" && numericFloor === undefined) return stageMinimum(prefix, policy)
      const baked = typeof stageMinimum === "number" ? stageMinimum : undefined
      return settledBlockProfitFactorFloor(prefix, policy, numericFloor ?? baked)
    }
    const floorToken = numericFloor ?? (typeof stageMinimum === "number" ? stageMinimum : "")
    const minPf = calibrationKey !== undefined && policy.autoPfRatio !== undefined
      ? autoPfFloorFor(
          `${calibrationKey}|${required}:${policy.autoPfRatio}|${floorToken}`,
          samples,
          required + AUTO_PF_CALIBRATION,
          calibrate,
        )
      : calibrate()
    const decision = evaluateBlocks(prefix, policy, minPf)
    if (decision.state !== "qualified") return { state: decision.state }
    let aggregate = aggregates.get(required)
    if (!aggregate) {
      aggregate = derivePosWindowStats(records, required)
      aggregates.set(required, aggregate)
    }
    // The stage minimum is the PositionCost ratio, and a set whose window is under that minimum does not continue.
    // A valid window is shown with its PF, so the classic PF of its positive ranges must reach the floor too; a
    // negative range is judged on its sign only (the same rule as derivePosWindowStats, lib/pos-history.ts).
    if (aggregate.positionCostRatioCount !== required || !Number.isFinite(aggregate.positionCostRatio)) return { state: "unknown" }
    if (aggregate.positionCostRatio + 1e-9 < minPf || !(positiveRangeClassicPf(records, policy) + 1e-9 >= minPf)) return { state: "failed" }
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
  // Decisions are cached per policy and floor. Sets that share a history ring
  // can carry different take-profits, so one baked floor must not judge them all.
  const decisions = new Map<string, Decision>()
  return (policy: BlockPolicy, stageMinimumOverride?: number): Decision => {
    const numericFloor = Number.isFinite(stageMinimumOverride) ? Number(stageMinimumOverride) : undefined
    const cacheKey = `${blockPolicyKey(policy)}|${numericFloor ?? (typeof stageMinimum === "number" ? stageMinimum : "fn")}`
    const cached = decisions.get(cacheKey)
    if (cached) return cached
    const decision = evaluate(policy, numericFloor)
    decisions.set(cacheKey, decision)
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
    const { state, stats } = tape(policy, metrics.minProfitFactor)
    if (state === "insufficient") continue
    if (!stats || stats.positionCostRatio + 1e-9 < metrics.minProfitFactor ||
      stats.avgDDT > metrics.maxDrawdownTime || !passesDrawdownRatio(stats.drawdownRatio ?? 0, metrics.maxDrawdownRatio ?? 0)) {
      return undefined
    }
    return { historySetKey, stats }
  }
  return undefined
}
