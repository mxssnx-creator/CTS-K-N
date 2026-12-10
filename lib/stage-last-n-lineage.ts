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
import { derivePosWindowStats, measuredLastNNetPercent, type PosWindowStats } from "@/lib/pos-history"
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
) {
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
          records.length,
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

const EMPTY_LANE_ENTRIES: never[] = []

/**
 * Positions a new stage Set carries.
 *
 * A Base Set holds every config slot (`positionState: "new"`) and the axis
 * projections. Those stay on the Base Set. A lane Set gets only the positions
 * that are already active on the previous Set. Copying the catalog onto every
 * lane made Main, Real and Live reprocess every Base entry as their own.
 */
export function stageLanePositionEntries<T extends { positionState?: string }>(
  entries: readonly T[] | undefined,
): T[] {
  if (!entries || entries.length === 0) return EMPTY_LANE_ENTRIES as T[]
  const active: T[] = []
  for (const entry of entries) {
    const state = String(entry.positionState || "")
    if (!state || state === "new" || state.startsWith("axis:")) continue
    active.push(entry)
  }
  return active.length > 0 ? active : EMPTY_LANE_ENTRIES as T[]
}

/**
 * What the new lane Set stores. `entryCount` is the active positions, or the
 * validating window when none are open yet. `lastNBootstrap` is that window
 * only (newest first), never the rest of the Base ring. Lanes that share a
 * window share this array; callers must not mutate it.
 */
export function stageLaneCarry<T extends { positionState?: string }>(
  sourceEntries: readonly T[] | undefined,
  windowRecords: readonly string[] | undefined,
): { entries: T[]; entryCount: number; lastNBootstrap?: string[] } {
  const entries = stageLanePositionEntries(sourceEntries)
  const lastNBootstrap = windowRecords && windowRecords.length > 0 ? windowRecords as string[] : undefined
  return {
    entries,
    entryCount: entries.length > 0 ? entries.length : (lastNBootstrap?.length ?? 0),
    ...(lastNBootstrap ? { lastNBootstrap } : {}),
  }
}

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
