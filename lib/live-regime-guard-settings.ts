/**
 * Live regime guard: settings and the pure decision. No storage, so client components (the Strategy tab) can import it.
 * The ring of Live closes and its reads live in `lib/live-regime-guard.ts`.
 */
export const LIVE_REGIME_GUARD_ENABLED_DEFAULT = true
export const LIVE_REGIME_GUARD_WINDOW_DEFAULT = 200
export const LIVE_REGIME_GUARD_MIN_PF_DEFAULT = 1
export const LIVE_REGIME_GUARD_MIN_SAMPLES_DEFAULT = 20
export const LIVE_REGIME_GUARD_RING_CAP = 1000
export const LIVE_PROOF_GATE_ENABLED_DEFAULT = true

export interface LiveRegimeGuardSettings {
  enabled: boolean
  window: number
  minPf: number
  minSamples: number
}

export interface LiveRegimeGuardDecision {
  paused: boolean
  /** PF of the last `window` closes, null when no loss and no gain yet. */
  profitFactor: number | null
  samples: number
  reason: string
}


function bounded(value: unknown, fallback: number, min: number, max: number, integer = false): number {
  const n = Number(value)
  if (value === undefined || value === null || value === "" || !Number.isFinite(n)) return fallback
  const clamped = Math.min(max, Math.max(min, n))
  return integer ? Math.round(clamped) : clamped
}

export function normalizeLiveRegimeGuardSettings(source: Record<string, unknown> | null | undefined): LiveRegimeGuardSettings {
  const raw = source || {}
  const enabledRaw = raw.liveRegimeGuardEnabled ?? raw.live_regime_guard_enabled
  const enabled = enabledRaw === undefined || enabledRaw === null || enabledRaw === ""
    ? LIVE_REGIME_GUARD_ENABLED_DEFAULT
    : !(enabledRaw === false || enabledRaw === "false" || enabledRaw === "0" || enabledRaw === 0)
  return {
    enabled,
    window: bounded(raw.liveRegimeGuardWindow ?? raw.live_regime_guard_window, LIVE_REGIME_GUARD_WINDOW_DEFAULT, 10, LIVE_REGIME_GUARD_RING_CAP, true),
    minPf: bounded(raw.liveRegimeGuardMinPf ?? raw.live_regime_guard_min_pf, LIVE_REGIME_GUARD_MIN_PF_DEFAULT, 0, 10),
    minSamples: bounded(raw.liveRegimeGuardMinSamples ?? raw.live_regime_guard_min_samples, LIVE_REGIME_GUARD_MIN_SAMPLES_DEFAULT, 0, LIVE_REGIME_GUARD_RING_CAP, true),
  }
}

/** Whether real orders also need their own TP step and side to be proven. Window, minimum PF and samples are the guard's. */
export function normalizeLiveProofGateEnabled(source: Record<string, unknown> | null | undefined): boolean {
  const raw = source?.liveProofGateEnabled ?? source?.live_proof_gate_enabled
  if (raw === undefined || raw === null || raw === "") return LIVE_PROOF_GATE_ENABLED_DEFAULT
  return !(raw === false || raw === "false" || raw === "0" || raw === 0)
}

/** One TP step is 0.1 % of the market price. */
const TP_STEP_PCT = 0.1

/** The proof lane of an order: its side and its nearest TP step. Null when either is unknown. */
export function liveProofLane(direction: unknown, takeProfitPct: unknown): string | null {
  const side = String(direction ?? "").trim().toLowerCase()
  const step = Math.round(Number(takeProfitPct) / TP_STEP_PCT)
  if ((side !== "long" && side !== "short") || !Number.isFinite(step) || step < 1) return null
  return `${side}:${step}`
}

/** The decision on the newest-first net results. Pure; the sim uses the same rule. */
export function liveRegimeGuardDecision(newestFirst: readonly number[], settings: LiveRegimeGuardSettings): LiveRegimeGuardDecision {
  if (!settings.enabled) return { paused: false, profitFactor: null, samples: newestFirst.length, reason: "guard off" }
  const recent = newestFirst.slice(0, settings.window)
  let gain = 0
  let loss = 0
  for (const net of recent) {
    if (!Number.isFinite(net)) continue
    if (net > 0) gain += net
    else loss -= net
  }
  const profitFactor = loss > 0 ? gain / loss : gain > 0 ? Number.POSITIVE_INFINITY : null
  const needed = Math.min(settings.window, settings.minSamples)
  if (recent.length < needed) {
    return { paused: true, profitFactor, samples: recent.length, reason: `${recent.length} of ${needed} Live closes known` }
  }
  const pf = profitFactor ?? 0
  if (pf < settings.minPf) {
    return { paused: true, profitFactor, samples: recent.length, reason: `last ${recent.length} Live closes PF ${pf.toFixed(3)} < ${settings.minPf}` }
  }
  return { paused: false, profitFactor, samples: recent.length, reason: `last ${recent.length} Live closes PF ${Number.isFinite(pf) ? pf.toFixed(3) : "inf"}` }
}
