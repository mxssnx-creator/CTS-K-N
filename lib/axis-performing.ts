/**
 * The performing Axis lanes and the Axis minimum PF.
 *
 * Study (scripts/block-axis-study.mts, 25 symbols, 5m/15m/1h, 10 days, selected on the first five days and
 * validated on the last five): on the Real stage Sets, the lane that takes an entry when the newest 4 closes of
 * its parent clear a PositionCost ratio of 1.2 and the newest close lost gave PF 1.65 on the selection half
 * (1,485 orders) and 1.28 on the validation half (866 orders). The same lane after a win lost (PF 0.57 / 0.48).
 * It was the only Axis lane above PF 1 on both halves, so it is the default.
 *
 * An Axis lane is still only a candidate. It trades only while its own auto-PF evaluation and its stage's
 * Last-N minimum-PF evaluations pass, like every other Set.
 */
export type AxisOutcome = "pos" | "neg"

export interface AxisLaneSpec {
  prev: number
  last: number
  outcome: AxisOutcome
}

export const AXIS_PERFORMING_LANES: readonly AxisLaneSpec[] = Object.freeze([{ prev: 4, last: 1, outcome: "neg" }])

export const AXIS_PERFORMING_ONLY_DEFAULT = true
export const AXIS_MIN_PROFIT_FACTOR_DEFAULT = 1.2
export const AXIS_MIN_PROFIT_FACTOR_MIN = 1
export const AXIS_MIN_PROFIT_FACTOR_MAX = 3
export const AXIS_MIN_PROFIT_FACTOR_STEP = 0.05

export function normalizeAxisMinProfitFactor(value: unknown): number {
  const parsed = Number(value)
  if (value === null || value === undefined || value === "" || !Number.isFinite(parsed)) return AXIS_MIN_PROFIT_FACTOR_DEFAULT
  const clamped = Math.min(AXIS_MIN_PROFIT_FACTOR_MAX, Math.max(AXIS_MIN_PROFIT_FACTOR_MIN, parsed))
  const steps = Math.round((clamped - AXIS_MIN_PROFIT_FACTOR_MIN) / AXIS_MIN_PROFIT_FACTOR_STEP)
  return Number((AXIS_MIN_PROFIT_FACTOR_MIN + steps * AXIS_MIN_PROFIT_FACTOR_STEP).toFixed(2))
}

export function normalizeAxisPerformingOnly(value: unknown): boolean {
  if (value === false || value === "false" || value === 0 || value === "0") return false
  if (value === true || value === "true" || value === 1 || value === "1") return true
  return AXIS_PERFORMING_ONLY_DEFAULT
}

/** With `performingOnly`, only the performing lanes are expanded, without a continuation count. */
export function axisLaneAllowed(performingOnly: boolean, prev: number, last: number, outcome: AxisOutcome, cont = 0): boolean {
  if (!performingOnly) return true
  if (cont !== 0) return false
  return AXIS_PERFORMING_LANES.some((lane) => lane.prev === prev && lane.last === last && lane.outcome === outcome)
}
