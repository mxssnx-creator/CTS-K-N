import type { TrailingProfile } from "@/lib/signal-trailing"
import { getActiveProtectionFloors, type ProtectionFloors } from "@/lib/protection-floors"
import { rangeClass } from "@/lib/short-range-exits"
import {
  MAX_STOP_LOSS_TO_TAKE_PROFIT_RATIO,
  normalizeProtectionPercentages,
} from "@/lib/trade-protection-contract"

export const SIGNAL_TAKE_PROFIT_MIN_PCT = 1
export const SIGNAL_TAKE_PROFIT_MAX_PCT = 5
export const SIGNAL_TAKE_PROFIT_STEP_PCT = 0.5
export const SIGNAL_STOP_LOSS_TO_TP_MIN_RATIO = 0.5
export const SIGNAL_STOP_LOSS_TO_TP_MAX_RATIO = MAX_STOP_LOSS_TO_TAKE_PROFIT_RATIO
export const SIGNAL_STOP_LOSS_TO_TP_STEP_RATIO = 0.5
export const SIGNAL_TRAILING_STOP_MIN_PCT = 0.8
// 1.6-2.4% trails lost more per order than both the standard exit and the 0.8/1.2% trails on both halves
// of the 2026-12-11 signal matrix study (25 symbols, 10 days, 8 sources), so the matrix stops at 1.2%.
export const SIGNAL_TRAILING_STOP_MAX_PCT = 1.2
export const SIGNAL_TRAILING_STOP_STEP_PCT = 0.4

/** One take-profit step is 0.1 % of price: step 1 = 0.1 %, step 18 = 1.8 %. */
export const SIGNAL_TAKE_PROFIT_STEP_LANES = Object.freeze(Array.from({ length: 18 }, (_, index) => index + 1))
/** Up to this step the normal minimum stop is wider than 1.5 x the target, so these lanes use the lowest distances. */
export const SIGNAL_LOW_DISTANCE_MAX_STEP = 3
/** The strategy range whose stop and trailing minimums are the lowest distances (lib/protection-floors.ts). */
export const SIGNAL_LOW_DISTANCE_RANGE = "low-range"

export type SignalStepRange = ReturnType<typeof rangeClass>
/** Micro 1, Minimal 2, Short 3-5, General 6-12, Long 13-18. */
export function signalStepRange(step: number): SignalStepRange {
  return rangeClass(step / 10, 0.1)
}

/** Whole steps 1-18, each once, ascending. Accepts a list or a comma separated text; anything else is dropped. */
export function normalizeSignalTakeProfitSteps(value: unknown): number[] {
  const items = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : []
  const steps = items.filter((item) => String(item ?? "").trim() !== "").map(Number)
  return [...new Set(steps)].filter((step) => SIGNAL_TAKE_PROFIT_STEP_LANES.includes(step)).sort((a, b) => a - b)
}

/** The step of a step lane's configuration id, null for every other Signal configuration. */
export function signalStepOfConfig(configId: unknown): number | null {
  const step = Number(/^step(\d{1,2}):/.exec(String(configId ?? ""))?.[1])
  return SIGNAL_TAKE_PROFIT_STEP_LANES.includes(step) ? step : null
}

/** The range a step lane trades in, or undefined for the normal Signal range. */
export function signalStepStrategyRange(configId: unknown): string | undefined {
  const step = signalStepOfConfig(configId)
  return step !== null && step <= SIGNAL_LOW_DISTANCE_MAX_STEP ? SIGNAL_LOW_DISTANCE_RANGE : undefined
}

export interface SignalTradeConfiguration {
  id: string
  takeProfitPct: number
  stopLossToTakeProfitRatio: number
  stopLossPct: number
  trailingStopPct: number | null
  trailing: boolean
}

function inclusiveRange(min: number, max: number, step: number): number[] {
  const values: number[] = []
  for (let value = min; value <= max + Number.EPSILON; value += step) {
    values.push(Number(value.toFixed(8)))
  }
  return values
}

export const SIGNAL_TAKE_PROFIT_VALUES = Object.freeze(inclusiveRange(
  SIGNAL_TAKE_PROFIT_MIN_PCT,
  SIGNAL_TAKE_PROFIT_MAX_PCT,
  SIGNAL_TAKE_PROFIT_STEP_PCT,
))
export const SIGNAL_STOP_LOSS_TO_TP_VALUES = Object.freeze(inclusiveRange(
  SIGNAL_STOP_LOSS_TO_TP_MIN_RATIO,
  SIGNAL_STOP_LOSS_TO_TP_MAX_RATIO,
  SIGNAL_STOP_LOSS_TO_TP_STEP_RATIO,
))
export const SIGNAL_TRAILING_STOP_VALUES = Object.freeze(inclusiveRange(
  SIGNAL_TRAILING_STOP_MIN_PCT,
  SIGNAL_TRAILING_STOP_MAX_PCT,
  SIGNAL_TRAILING_STOP_STEP_PCT,
))

function token(value: number): string {
  return value.toFixed(2).replace(".", "_")
}

/**
 * Full Signal matrix: every TP × SL relation gets one standard Set and one
 * independent Set for every configured trailing-stop distance.
 */
export function buildSignalTradeConfigurations(input?: {
  takeProfitValues?: readonly number[]
  stopLossToTakeProfitValues?: readonly number[]
  trailingStopValues?: readonly number[]
  trailingEnabled?: boolean
  trailingOnly?: boolean
  /** Take-profit steps (0.1 % each) that run as their own lanes next to the matrix. */
  takeProfitSteps?: readonly number[]
  floors?: ProtectionFloors
}): SignalTradeConfiguration[] {
  const takeProfits = input?.takeProfitValues || SIGNAL_TAKE_PROFIT_VALUES
  const stopLossRatios = Array.from(new Set(
    (input?.stopLossToTakeProfitValues || SIGNAL_STOP_LOSS_TO_TP_VALUES)
      .map((value) => Number(value))
      .filter((value) => Number.isFinite(value) && value > 0)
      .map((value) => Math.min(SIGNAL_STOP_LOSS_TO_TP_MAX_RATIO, value)),
  ))
  const trailingStops = input?.trailingStopValues || SIGNAL_TRAILING_STOP_VALUES
  const trailingEnabled = input?.trailingEnabled !== false
  const trailingOnly = input?.trailingOnly === true
  const result: SignalTradeConfiguration[] = []
  for (const takeProfitPct of takeProfits) {
    for (const stopLossToTakeProfitRatio of stopLossRatios) {
      const protection = normalizeProtectionPercentages({
        takeProfitPct,
        stopLossPct: takeProfitPct * stopLossToTakeProfitRatio,
        minimumTakeProfitPct: SIGNAL_TAKE_PROFIT_MIN_PCT,
        minimumStopLossPct: 0.01,
        maxStopLossToTakeProfitRatio: SIGNAL_STOP_LOSS_TO_TP_MAX_RATIO,
      })
      const effectiveTakeProfitPct = Number(protection.takeProfitPct.toFixed(8))
      const effectiveStopLossPct = Number(protection.stopLossPct.toFixed(8))
      const effectiveStopLossToTakeProfitRatio = Number(
        protection.stopLossToTakeProfitRatio.toFixed(8),
      )
      if (!trailingOnly) {
        result.push({
          id: `tp${token(effectiveTakeProfitPct)}:slr${token(effectiveStopLossToTakeProfitRatio)}:standard`,
          takeProfitPct: effectiveTakeProfitPct,
          stopLossToTakeProfitRatio: effectiveStopLossToTakeProfitRatio,
          stopLossPct: effectiveStopLossPct,
          trailingStopPct: null,
          trailing: false,
        })
      }
      if (trailingEnabled) {
        for (const trailingStopPct of trailingStops) {
          result.push({
            id:
              `tp${token(effectiveTakeProfitPct)}:slr${token(effectiveStopLossToTakeProfitRatio)}` +
              `:trail${token(trailingStopPct)}`,
            takeProfitPct: effectiveTakeProfitPct,
            stopLossToTakeProfitRatio: effectiveStopLossToTakeProfitRatio,
            stopLossPct: effectiveStopLossPct,
            trailingStopPct,
            trailing: true,
          })
        }
      }
    }
  }
  const floors = input?.floors ?? getActiveProtectionFloors()
  for (const step of normalizeSignalTakeProfitSteps(input?.takeProfitSteps)) {
    const takeProfitPct = step / 10
    const floor = step <= SIGNAL_LOW_DISTANCE_MAX_STEP ? floors.microMinSlDistancePct : floors.minStopLossPct
    const limit = Number((takeProfitPct * SIGNAL_STOP_LOSS_TO_TP_MAX_RATIO).toFixed(8))
    // The target of a step lane is exact. A minimum stop above 1.5 x the target would have to move it, so no lane then.
    if (floor > limit) continue
    const stops = [...new Set(stopLossRatios.map((ratio) => Number(Math.max(floor, takeProfitPct * ratio).toFixed(8))))]
    for (const stopLossPct of stops) {
      const base = {
        takeProfitPct,
        stopLossPct,
        stopLossToTakeProfitRatio: Number((stopLossPct / takeProfitPct).toFixed(8)),
      }
      const id = `step${step}:sl${token(stopLossPct)}`
      if (!trailingOnly) result.push({ ...base, id: `${id}:standard`, trailingStopPct: null, trailing: false })
      if (!trailingEnabled) continue
      for (const trailingStopPct of trailingStops) {
        // A trail wider than the target can never lock in a gain before the target is reached.
        if (trailingStopPct >= takeProfitPct) continue
        result.push({ ...base, id: `${id}:trail${token(trailingStopPct)}`, trailingStopPct, trailing: true })
      }
    }
  }
  return result
}

export function signalConfigurationTrailingProfile(
  config: SignalTradeConfiguration,
  input?: {
    startPct?: number
    positiveMoveRatio?: number
    updateStopRangeRatio?: number
  },
): TrailingProfile | undefined {
  if (!config.trailing || !(Number(config.trailingStopPct) > 0)) return undefined
  const minStopRatio = Number(config.trailingStopPct) / 100
  const updateStopRangeRatio = Math.max(
    0.1,
    Math.min(1, Number(input?.updateStopRangeRatio) || 0.5),
  )
  return {
    mode: "signal_dynamic",
    startRatio: Math.max(0, Number(input?.startPct) || 0) / 100,
    stopRatio: minStopRatio,
    stepRatio: minStopRatio * updateStopRangeRatio,
    minStopRatio,
    positiveMoveRatio: Math.max(
      0.05,
      Math.min(1, Number(input?.positiveMoveRatio) || 0.4),
    ),
    updateStopRangeRatio,
  }
}
