import { AUTO_PF_CALIBRATION } from "@/shared/cts-lastn/blocks"

/**
 * Auto PF calibration, per Set and independent of every other Set.
 *
 * A Set's auto floor is worked out once, as soon as its ring holds the minimal samples the calibration
 * needs (required + AUTO_PF_CALIBRATION closes). It is then held for `recalcEvery` further closes, and
 * only then recalculated. Between recalculations the block decision still uses the Set's live ring; only
 * the floor is held. Pausing by closes rather than by time keeps the cost proportional to new results.
 */

/** Closes a Set must add before its floor is recalculated: half the calibration span by default. */
export const DEFAULT_AUTO_PF_RECALC_SAMPLES = AUTO_PF_CALIBRATION / 2
export const AUTO_PF_RECALC_SAMPLES_MIN = 1
export const AUTO_PF_RECALC_SAMPLES_MAX = 500

/** Bounds the table; a full table is simply rebuilt as Sets next calibrate. */
const MAX_HELD_CALIBRATIONS = 200_000

export function normalizeAutoPfRecalcSamples(value: unknown): number {
  const parsed = Math.floor(Number(value))
  if (!Number.isFinite(parsed)) return DEFAULT_AUTO_PF_RECALC_SAMPLES
  return Math.min(AUTO_PF_RECALC_SAMPLES_MAX, Math.max(AUTO_PF_RECALC_SAMPLES_MIN, parsed))
}

interface HeldCalibration {
  /** Ring size when the floor was calculated. */
  samples: number
  floor: number
}

const held = new Map<string, HeldCalibration>()
let recalcEvery = DEFAULT_AUTO_PF_RECALC_SAMPLES

/** Applied from the coordination settings (`autoPfRecalcSamples`). */
export function setAutoPfRecalcSamples(value: unknown): void {
  const next = normalizeAutoPfRecalcSamples(value)
  if (next !== recalcEvery) {
    recalcEvery = next
    held.clear()
  }
}

export function autoPfRecalcSamples(): number {
  return recalcEvery
}

export function clearAutoPfCalibrations(): void {
  held.clear()
}

/**
 * The floor for one Set and policy. `samples` is the Set's current ring size and `minimumSamples` the
 * calibration minimum: below it no calibration exists, so `compute` runs and nothing is held.
 * A held floor is returned while the ring has grown by less than `recalcEvery` since it was calculated.
 * A ring that shrank (reset or trimmed) recalculates at once.
 */
export function autoPfFloorFor(
  key: string,
  samples: number,
  minimumSamples: number,
  compute: () => number,
): number {
  if (samples < minimumSamples) return compute()
  const current = held.get(key)
  if (current && samples >= current.samples && samples - current.samples < recalcEvery) return current.floor
  const floor = compute()
  if (held.size >= MAX_HELD_CALIBRATIONS) held.clear()
  held.set(key, { samples, floor })
  return floor
}
