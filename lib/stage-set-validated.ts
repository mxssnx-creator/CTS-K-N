/**
 * A Set validates for its stage only when its evaluation PF (the PositionCost ratio of the window that passed) is
 * above 1 and, when the Set carries its stage minimum, at least that minimum. A Set that does not validate never
 * becomes a Set of the stage, so the PF shown for every stage (the mean over its validated Sets) is above 1.
 */
export function stageSetValidated(set: { avgProfitFactor?: unknown; stageMinProfitFactor?: unknown } | null | undefined): boolean {
  const pf = Number(set?.avgProfitFactor)
  if (!(pf > 1)) return false
  const minimum = Number(set?.stageMinProfitFactor)
  return !(Number.isFinite(minimum) && minimum > 0 && pf + 1e-9 < minimum)
}
