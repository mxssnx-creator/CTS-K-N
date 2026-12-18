/** One completed trial with the loss step and proposed size captured before entry. */
export type RelateTrial = [closedAt: number, step: number, netReturn: number | null, size: number]

export const DEFAULT_RELATE_RECOVERY_TRADES = 12
export const DEFAULT_RELATE_RECOVERY_DRAWDOWN = .5

export function consecutiveLosses(newestFirst: readonly (number | undefined)[], maxStep: number): number {
  let losses = 0
  while (losses < maxStep) {
    const value = newestFirst[losses]
    if (value === undefined || !Number.isFinite(value) || value >= 0) break
    losses++
  }
  return losses
}

interface RelateTotals {
  gain: number
  loss: number
  sizedGain: number
  sizedLoss: number
  peak: number
  drawdown: number
  net: number
}

/** Both chronological cohorts must support the exact step at positive net PF. */
export function recoveryQualified(trials: readonly RelateTrial[], step: number, before: number, since: number,
  minTrades: number, minPF: number, maxDrawdownRatio: number): boolean {
  if (!Number.isFinite(before) || step < 1 || trials.length < minTrades) return false
  let count = 0
  for (const [at, trialStep] of trials) {
    if (!Number.isFinite(at) || at >= before || at < since || trialStep !== step) continue
    count++
  }
  if (count < minTrades) return false

  const totals = (): RelateTotals => ({gain: 0, loss: 0, sizedGain: 0, sizedLoss: 0, peak: 0, drawdown: 0, net: 0})
  const earlier = totals()
  const later = totals()
  const split = Math.floor(count / 2)
  let index = 0
  for (let row = trials.length - 1; row >= 0; row--) {
    const [at, trialStep, value, size] = trials[row]
    if (!Number.isFinite(at) || at >= before || at < since || trialStep !== step) continue
    if (value === null || !Number.isFinite(value) || !Number.isFinite(size) || size < 1) return false
    const cohort = index++ < split ? earlier : later
    const sized = value * size
    if (!Number.isFinite(sized)) return false
    cohort.gain += Math.max(0, value)
    cohort.loss += Math.max(0, -value)
    cohort.sizedGain += Math.max(0, sized)
    cohort.sizedLoss += Math.max(0, -sized)
    cohort.net += sized
    cohort.peak = Math.max(cohort.peak, cohort.net)
    cohort.drawdown = Math.max(cohort.drawdown, cohort.peak - cohort.net)
  }
  return [earlier, later].every(cohort => Number.isFinite(cohort.gain + cohort.loss + cohort.sizedGain + cohort.sizedLoss) &&
    cohort.gain > cohort.loss && cohort.gain >= cohort.loss * minPF &&
    cohort.sizedGain > cohort.sizedLoss && cohort.sizedGain >= cohort.sizedLoss * minPF &&
    cohort.drawdown <= cohort.sizedGain * maxDrawdownRatio)
}

/** Independently cap the requested addition from the exact set's own
 * newest-first return tape. Never authorizes an entry or bypasses recovery. */
export function autoRelateLimit(recent: readonly (number | undefined)[],
  policy: { steps: number; activeStep?: number; ratio: number; maxMultiplier: number; minTrades: number; lastN: number }) {
  const count = Math.min(recent.length, policy.lastN)
  const base = { ratio: 0, skip: 0, multiplier: 1 }
  if (count < policy.minTrades || count < 12) return base
  // Exclude the current loss run from calibration so its plan stays fixed.
  let run = 0
  while (run < count && (recent[run] ?? NaN) <= 0) run++
  if (!run || count - run < 12) return base
  const rows: {step: number; value: number}[] = []
  let step = 0
  for (let i = count - 1; i >= run; i--) {
    const value = recent[i]
    if (value === undefined || !Number.isFinite(value)) return base
    rows.push({step,value})
    step = value > 0 ? 0 : value < 0 ? Math.min(policy.steps, step + 1) : step
  }
  // A verified recovery series may predate this narrower return window.
  // With no comparable runs, retain the lower legacy increment after the caller's exact recovery gate.
  if (!rows.some(row => row.step > 0)) {
    const ratio = Math.min(.2,policy.ratio)
    return {ratio, skip:0, multiplier:Math.min(policy.maxMultiplier,(1 + ratio) ** consecutiveLosses(recent,policy.steps))}
  }
  let best = base, bestScore = 0
  const losses = consecutiveLosses(recent, policy.steps)
  for (let skip = Math.max(0, (policy.activeStep ?? 0) - 1); skip <= Math.min(6, policy.steps - 1); skip++) {
    for (const ratio of [.05,.1,.2,.4,.6]) {
      if (ratio > policy.ratio) continue
      let extra = 0, first = 0, downside = 0, observations = 0
      for (let i = 0; i < rows.length; i++) {
        const {step,value} = rows[i]
        const added = Math.min(policy.maxMultiplier - 1, ratio * Math.max(0, step - skip))
        const pnl = value * added
        extra += pnl
        if (pnl < 0) downside += pnl * pnl
        if (added > 0) observations++
        if (i + 1 === Math.floor(rows.length / 2)) { first = extra; extra = 0 }
      }
      if (observations < 6 || first <= 0 || extra <= 0) continue
      const score = Math.min(first, extra) - Math.sqrt(downside)
      if (score > bestScore && Number.isFinite(score)) {
        bestScore = score
        best = {skip,ratio,multiplier:Math.min(policy.maxMultiplier,1 + ratio * Math.max(0, losses - skip))}
      }
    }
  }
  return best
}
