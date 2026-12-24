export const HOLD_MINUTE_MS = 60_000
export const DEFAULT_POSITION_HOLD_MS = 240 * HOLD_MINUTE_MS
export const DEFAULT_DIRECT_HOLD_MINUTES = 120
export const MAX_POSITION_HOLD_MS = 7 * 24 * 60 * HOLD_MINUTE_MS
export const HOLD_TIME_RANGES = ["main", "low-range", "micro", "minimal", "short", "normal", "wide", "long", "preset", "signals", "direct"] as const
export type HoldTimeRange = typeof HOLD_TIME_RANGES[number]
export type HoldTimeByRange = Partial<Record<HoldTimeRange, number>>

export interface PositionHoldTimeSettings {
  maxPositionHoldMs: number
  autoHoldTimeEnabled: boolean
  positionHoldByRange: HoldTimeByRange
  /** Main and Signal positions hold by their target (`targetHoldMs`). Off by default: it helps the pool of
   * entries, but the Live stage lost PF and drew down more with it (docs/PROJECT-CONTINUATION.md, 2026-12-24). */
  holdByTargetEnabled?: boolean
}

/** Off unless it was switched on explicitly. */
export function normalizeHoldByTarget(raw: unknown): boolean {
  return raw === true || ["1", "true", "on"].includes(String(raw ?? "").trim().toLowerCase())
}

/**
 * Maximum hold of a position by its target: 4 h up to 0.7 % (take-profit step 7), 12 h up to 1.2 % (step 12), 24 h
 * above. A target that far away is rarely reached in 4 h, and a time exit pays the round trip for a small move. Undefined
 * without a target.
 */
export function targetHoldMs(takeProfitPct: unknown): number | undefined {
  const target = Math.round(Number(takeProfitPct) * 1e6) / 1e6
  if (!(target > 0)) return undefined
  return (target <= 0.7 ? 4 : target <= 1.2 ? 12 : 24) * 60 * HOLD_MINUTE_MS
}

export function normalizePositionHoldMs(raw: unknown, fallback = DEFAULT_POSITION_HOLD_MS): number {
  if (typeof raw !== "number" && (typeof raw !== "string" || raw.trim() === "")) return fallback
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? Math.min(MAX_POSITION_HOLD_MS, Math.round(value)) : fallback
}

export function normalizeAutoHoldTimeEnabled(raw: unknown): boolean {
  return raw === true || raw === 1 || ["1", "true", "on"].includes(String(raw).trim().toLowerCase())
}

export function normalizeDirectHoldMinutes(raw: unknown): number {
  const value = normalizePositionHoldMs(raw, DEFAULT_DIRECT_HOLD_MINUTES)
  return value > 0 ? Math.min(value, MAX_POSITION_HOLD_MS / HOLD_MINUTE_MS) : DEFAULT_DIRECT_HOLD_MINUTES
}

/** An omitted range inherits the system limit. Explicit caps use whole minutes. */
export function normalizeHoldTimeByRange(raw: unknown): HoldTimeByRange {
  if (typeof raw === "string") {
    try { raw = JSON.parse(raw) } catch { return {} }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {}
  const ranges: HoldTimeByRange = {}
  for (const key of HOLD_TIME_RANGES) {
    const minutes = normalizePositionHoldMs((raw as Record<string, unknown>)[key], 0)
    if (minutes >= 1 && minutes <= MAX_POSITION_HOLD_MS / HOLD_MINUTE_MS) ranges[key] = minutes
  }
  return ranges
}

/** Range names that reach the hold settings under another key: the "minimum" range band is the "minimal" hold range. */
const HOLD_RANGE_ALIASES: Readonly<Record<string, HoldTimeRange>> = { minimum: "minimal" }

export function holdTimeRangeKey(range: string): HoldTimeRange | string {
  return HOLD_RANGE_ALIASES[range] ?? range
}

/**
 * The hold cap of a range. A saved range value or a changed system maximum always decides. With hold by target
 * switched on and both at their defaults, a Main or Signal position with a known target holds by that target; a saved Main or Signal value may then be
 * longer than the default system maximum as well. Range bands, Low-Range, presets and Direct Trade keep their own limits.
 */
export function positionHoldCapMs(settings: PositionHoldTimeSettings, range?: string, takeProfitPct?: unknown): number {
  const key = range ? holdTimeRangeKey(range) : undefined
  const rangeMinutes = settings.positionHoldByRange?.[key as HoldTimeRange]
  const byTarget = settings.holdByTargetEnabled === true && settings.maxPositionHoldMs === DEFAULT_POSITION_HOLD_MS &&
    /^(main|signals|signal-(short|medium|long))$/.test(key ?? "")
  if (rangeMinutes) return Math.min(byTarget ? MAX_POSITION_HOLD_MS : settings.maxPositionHoldMs, rangeMinutes * HOLD_MINUTE_MS)
  return (byTarget ? targetHoldMs(takeProfitPct) : undefined) ?? settings.maxPositionHoldMs
}

export function holdLimitsSignature(settings: PositionHoldTimeSettings): string {
  return ["hold-v2", settings.holdByTargetEnabled === true ? 1 : 0, settings.maxPositionHoldMs, ...HOLD_TIME_RANGES.map(range => positionHoldCapMs(settings, range))].join(":")
}

/** Open timestamps may be ISO strings, epoch milliseconds or legacy epoch seconds. */
export function positionTimestampMs(raw: unknown): number {
  if (typeof raw !== "number" && typeof raw !== "string") return 0
  if (typeof raw === "string" && !raw.trim()) return 0
  const numeric = Number(raw)
  const parsed = Number.isFinite(numeric) ? (numeric >= 1e9 && numeric < 1e11 ? numeric * 1000 : numeric) : Date.parse(String(raw))
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

export function positionHoldExpiry(input: {
  openedAt: number
  currentCapMs: number
  committedCapMs?: unknown
  now: number
}): { heldMs: number; maxHoldMs: number } | null {
  const maxHoldMs = effectiveHoldLimitMs(input.currentCapMs, input.committedCapMs)
  const heldMs = input.now - input.openedAt
  return input.openedAt > 0 && maxHoldMs > 0 && heldMs >= maxHoldMs ? { heldMs, maxHoldMs } : null
}

export function effectiveHoldLimitMs(currentCapMs: number, committedCapMs?: unknown): number {
  const committed = normalizePositionHoldMs(committedCapMs, 0)
  return committed > 0 ? Math.min(currentCapMs, committed) : currentCapMs
}

/** Direct-Trade keeps its own maximum when the general engine timer is switched off. */
export function directTradeHoldLimitMs(settings: PositionHoldTimeSettings, requestedMs: unknown): number {
  const cap = positionHoldCapMs(settings, "direct")
  return cap > 0 ? effectiveHoldLimitMs(cap, requestedMs) : normalizePositionHoldMs(requestedMs, 0)
}

export const AUTO_HOLD_MINUTES = [5, 15, 30, 60, 90, 120, 240, 480, 720] as const
export const AUTO_HOLD_PROOF_WINDOW = 24
/** Smaller window used when 24 closes are not in yet. Both halves still have to agree. */
export const AUTO_HOLD_EARLY_WINDOW = 12
/** Closes to collect after a decision before that Set's hold is recalculated. */
export const AUTO_HOLD_RECALC_PAUSE = 12
export const AUTO_HOLD_EVIDENCE_TTL_MS = 14 * 24 * 60 * HOLD_MINUTE_MS
export const AUTO_HOLD_QUOTE_GRACE_MS = HOLD_MINUTE_MS

export interface HoldTimeTrial {
  closedAt: number
  baselineNetPct: number
  timedNetPct: Partial<Record<number, number>>
  /** Result with no time stop. Present only when that path was measured. */
  uncappedNetPct?: number
}

function holdTrialStats(values: readonly number[], stressCostPct: number) {
  let wins = 0
  let losses = 0
  let net = 0
  let peak = 0
  let drawdown = 0
  for (const value of values) {
    const pnl = value - stressCostPct
    wins += Math.max(0, pnl)
    losses += Math.max(0, -pnl)
    net += pnl
    peak = Math.max(peak, net)
    drawdown = Math.max(drawdown, peak - net)
  }
  return { net, profitFactor: losses > 0 ? wins / losses : wins > 0 ? Infinity : 0, drawdown }
}

/** Both chronological halves must independently improve on the very same baseline trades. */
export function chooseAutomaticHoldMs(
  trials: readonly HoldTimeTrial[],
  capMs: number,
  now: number,
  sampleWindow = AUTO_HOLD_PROOF_WINDOW,
): number | undefined {
  if (sampleWindow < 8 || sampleWindow % 2 !== 0) return undefined
  const measured = trials.filter(trial => trial.closedAt > now - AUTO_HOLD_EVIDENCE_TTL_MS && trial.closedAt < now &&
    Number.isFinite(trial.baselineNetPct)).sort((a, b) => a.closedAt - b.closedAt).slice(-sampleWindow)
  if (measured.length < sampleWindow) return undefined

  const half = sampleWindow / 2
  const cohorts = [measured.slice(0, half), measured.slice(half)]
  const costs = [0, 0.11] // percentage-point cost stress above the normal after-cost paper result
  const baseline = cohorts.map(group => costs.map(cost => holdTrialStats(group.map(trial => trial.baselineNetPct), cost)))
  const uncappedReady = measured.every(trial => typeof trial.uncappedNetPct === "number" && Number.isFinite(trial.uncappedNetPct))
  const uncapped = uncappedReady
    ? cohorts.map(group => costs.map(cost => holdTrialStats(group.map(trial => trial.uncappedNetPct as number), cost)))
    : undefined
  let winner: { minutes: number; drawdown: number; profitFactor: number } | undefined
  for (const minutes of AUTO_HOLD_MINUTES) {
    if (minutes * HOLD_MINUTE_MS >= capMs) break
    const timed = measured.map(trial => trial.timedNetPct[minutes])
    if (!timed.every((value): value is number => typeof value === "number" && Number.isFinite(value))) continue
    const options = [timed.slice(0, half), timed.slice(half)].map(group => costs.map(cost => holdTrialStats(group, cost)))
    let eligible = true
    let worstDrawdown = 0
    let weakestPf = Infinity
    options.forEach((group, index) => group.forEach((option, costIndex) => {
      const control = baseline[index][costIndex]
      const open = uncapped?.[index][costIndex]
      if (option.profitFactor < 1.10 || !(option.net > Math.max(0, control.net)) || option.drawdown > control.drawdown) eligible = false
      if (open && (!(option.net > open.net) || option.drawdown > open.drawdown)) eligible = false
      worstDrawdown = Math.max(worstDrawdown, option.drawdown)
      weakestPf = Math.min(weakestPf, option.profitFactor)
    }))
    if (!eligible) continue
    if (!winner || worstDrawdown < winner.drawdown || (worstDrawdown === winner.drawdown && weakestPf > winner.profitFactor)) {
      winner = { minutes, drawdown: worstDrawdown, profitFactor: weakestPf }
    }
  }
  if (winner) return winner.minutes * HOLD_MINUTE_MS
  if (!uncapped) return undefined
  const openWins = uncapped.every((group, index) => group.every((option, costIndex) => {
    const control = baseline[index][costIndex]
    return option.profitFactor >= 1 && option.net > control.net && option.drawdown <= control.drawdown
  }))
  return openWins ? 0 : undefined
}

/**
 * Full window when it already has an answer, otherwise the early window.
 * 0 means the no-hold path beat the default cap. Undefined means keep the default cap.
 */
export function selectOptimalHoldMs(trials: readonly HoldTimeTrial[], capMs: number, now: number): number | undefined {
  const full = chooseAutomaticHoldMs(trials, capMs, now, AUTO_HOLD_PROOF_WINDOW)
  if (full !== undefined) return full
  return chooseAutomaticHoldMs(trials, capMs, now, AUTO_HOLD_EARLY_WINDOW)
}

/** True once enough new closes have arrived to spend another calculation. */
export function shouldRecalculateHold(samplesSinceDecision: number, pause = AUTO_HOLD_RECALC_PAUSE): boolean {
  return samplesSinceDecision >= pause
}
