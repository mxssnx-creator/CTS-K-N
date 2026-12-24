/**
 * Optimal pause before the same indication lane may validate again.
 *
 * The lane is connection × symbol × type × name × config × direction. Long and
 * short never share a pause. A win and a loss on the same direction use
 * different time and distance gates. The other direction is not consulted.
 *
 * A re-validation is allowed only when both gates of the last outcome have
 * cleared: enough time, and a large enough price move. Until a lane has enough
 * of its own results, the configured defaults apply. After that, each outcome
 * picks the time/distance pair on the configured grid that would have kept the
 * winning re-entries and skipped the losing ones. The choice is held until
 * `recalcSamples` new results of that outcome arrive.
 */

export const OPTIMAL_PAUSE_WIN_SECONDS_DEFAULT = 30
export const OPTIMAL_PAUSE_LOSS_SECONDS_DEFAULT = 120
export const OPTIMAL_PAUSE_WIN_DISTANCE_DEFAULT = 0.1
export const OPTIMAL_PAUSE_LOSS_DISTANCE_DEFAULT = 0.4
export const OPTIMAL_PAUSE_RECALC_SAMPLES_DEFAULT = 24
export const OPTIMAL_PAUSE_TIME_CHOICES_DEFAULT = [15, 30, 60, 120, 300] as const
export const OPTIMAL_PAUSE_DISTANCE_CHOICES_DEFAULT = [0.05, 0.1, 0.2, 0.4, 0.8] as const
/** How hard local noise must be cleared. 1.5 means a noisier tape than the base model. */
export const OPTIMAL_PAUSE_INTERFERENCE_DEFAULT = 1.5

const MAX_LANES = 100_000
const MAX_SAMPLES = 64
const MIN_SAMPLES = 8

export interface OptimalPauseSettings {
  enabled: boolean
  winSeconds: number
  lossSeconds: number
  winDistancePct: number
  lossDistancePct: number
  recalcSamples: number
  timeChoices: number[]
  distanceChoices: number[]
  /** Raises the volatility multiple. Higher interference demands a cleaner move. */
  interference: number
}

export interface PauseChoice {
  seconds: number
  distancePct: number
}

export interface PauseSample {
  gapMs: number
  distancePct: number
  won: boolean
  /** Outcome of the previous validation on this same direction. */
  after: "win" | "loss"
}

export type PauseOutcome = "win" | "loss" | "open"

export interface PauseDecision {
  allow: boolean
  reason: "disabled" | "first" | "open" | "waiting-time" | "waiting-distance" | "ready"
  outcome: PauseOutcome
  waitMs: number
  distancePct: number
  needSeconds: number
  needDistancePct: number
}

interface LaneState {
  /** Where the lane is saved (`connection|symbol`). Empty: memory only. */
  scope: string
  setKey: string
  at: number
  price: number
  outcome: PauseOutcome
  /** Last resolved result. The open validation does not erase it. */
  lastResolved: "win" | "loss" | null
  pending: { gapMs: number; distancePct: number; after: "win" | "loss" } | null
  win: PauseChoice
  loss: PauseChoice
  sinceWin: number
  sinceLoss: number
  samples: PauseSample[]
}

const lanes = new Map<string, LaneState>()
const bySetKey = new Map<string, string>()
const changedByScope = new Map<string, Set<string>>()

function finite(value: unknown, fallback: number): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function numberList(value: unknown, fallback: readonly number[]): number[] {
  const source = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(",")
      : fallback
  const parsed = source.map(Number).filter((item) => Number.isFinite(item) && item > 0)
  return parsed.length > 0 ? [...new Set(parsed)].sort((left, right) => left - right) : [...fallback]
}

export function normalizeOptimalPauseSettings(raw: Record<string, unknown> | null | undefined): OptimalPauseSettings {
  const source = raw ?? {}
  const enabled = source.optimalPauseEnabled !== false && source.optimalPauseEnabled !== "false"
  return {
    enabled,
    winSeconds: clamp(finite(source.optimalPauseWinSeconds, OPTIMAL_PAUSE_WIN_SECONDS_DEFAULT), 1, 3600),
    lossSeconds: clamp(finite(source.optimalPauseLossSeconds, OPTIMAL_PAUSE_LOSS_SECONDS_DEFAULT), 1, 3600),
    winDistancePct: clamp(finite(source.optimalPauseWinDistancePct, OPTIMAL_PAUSE_WIN_DISTANCE_DEFAULT), 0.01, 20),
    lossDistancePct: clamp(finite(source.optimalPauseLossDistancePct, OPTIMAL_PAUSE_LOSS_DISTANCE_DEFAULT), 0.01, 20),
    recalcSamples: clamp(Math.floor(finite(source.optimalPauseRecalcSamples, OPTIMAL_PAUSE_RECALC_SAMPLES_DEFAULT)), 4, 500),
    timeChoices: numberList(source.optimalPauseTimeChoices, OPTIMAL_PAUSE_TIME_CHOICES_DEFAULT),
    distanceChoices: numberList(source.optimalPauseDistanceChoices, OPTIMAL_PAUSE_DISTANCE_CHOICES_DEFAULT),
    interference: clamp(finite(source.optimalPauseInterference, OPTIMAL_PAUSE_INTERFERENCE_DEFAULT), 0.5, 5),
  }
}

export function defaultPauseChoice(settings: OptimalPauseSettings, outcome: "win" | "loss"): PauseChoice {
  return outcome === "win"
    ? { seconds: settings.winSeconds, distancePct: settings.winDistancePct }
    : { seconds: settings.lossSeconds, distancePct: settings.lossDistancePct }
}

/**
 * Distance the same lane must travel before it may validate again.
 *
 * With no volatility and no take-profit this is the configured percent.
 * Otherwise the move is a multiple of that symbol's volatility, raised by
 * the interference factor, and capped under this config's own take-profit
 * so a small target can still be traded. A loss asks for a larger multiple
 * than a win. The other direction is not an input.
 */
export function resolvePauseDistance(input: {
  baseDistancePct: number
  volatilityPct?: number
  takeProfitPct?: number
  interference?: number
  outcome: "win" | "loss" | "open"
}): number {
  const base = clamp(finite(input.baseDistancePct, OPTIMAL_PAUSE_WIN_DISTANCE_DEFAULT), 0.005, 20)
  const volatility = finite(input.volatilityPct, 0)
  const takeProfit = finite(input.takeProfitPct, 0)
  if (!(volatility > 0) && !(takeProfit > 0)) return base
  const interference = clamp(finite(input.interference, OPTIMAL_PAUSE_INTERFERENCE_DEFAULT), 0.5, 5)
  const loss = input.outcome === "loss"
  const fromVolatility = volatility > 0 ? volatility * (loss ? 1.5 : 0.75) * interference : base
  const cap = takeProfit > 0 ? takeProfit * (loss ? 0.9 : 0.6) : 20
  const floor = volatility > 0 ? volatility * 0.5 * interference : 0
  const blended = Math.min(base, fromVolatility)
  return clamp(Math.min(cap, Math.max(floor, blended)), 0.005, 20)
}

/** A small take-profit must not sit behind a 30s or 120s timer. */
export function resolvePauseSeconds(input: {
  baseSeconds: number
  takeProfitPct?: number
  outcome: "win" | "loss" | "open"
}): number {
  const base = clamp(finite(input.baseSeconds, OPTIMAL_PAUSE_WIN_SECONDS_DEFAULT), 1, 3600)
  const takeProfit = finite(input.takeProfitPct, 0)
  if (!(takeProfit > 0) || takeProfit >= 0.5) return base
  const scale = clamp(takeProfit / 0.5, 0.05, 1)
  const floor = input.outcome === "loss" ? 2 : 1
  return clamp(Math.max(floor, Math.round(base * scale)), floor, 3600)
}

/** Score every time × distance pair on the rows that followed one outcome. */
export function selectOptimalPause(
  samples: readonly PauseSample[],
  settings: OptimalPauseSettings,
  after: "win" | "loss",
): PauseChoice {
  const rows = samples.filter((sample) => sample.after === after)
  const fallback = defaultPauseChoice(settings, after)
  if (rows.length < MIN_SAMPLES) return fallback
  let best = fallback
  let bestScore = -Infinity
  let bestAdmitted = Infinity
  for (const seconds of settings.timeChoices) {
    for (const distancePct of settings.distanceChoices) {
      let score = 0
      let admitted = 0
      for (const row of rows) {
        if (row.gapMs + 1e-9 < seconds * 1000 || row.distancePct + 1e-9 < distancePct) continue
        admitted += 1
        score += row.won ? 1 : -1.25
      }
      if (admitted === 0) score = -rows.length
      const better = score > bestScore
        || (score === bestScore && admitted < bestAdmitted)
        || (score === bestScore && admitted === bestAdmitted && seconds < best.seconds)
      if (better) {
        bestScore = score
        bestAdmitted = admitted
        best = { seconds, distancePct }
      }
    }
  }
  return best
}

function remember(key: string, state: LaneState): void {
  if (lanes.size >= MAX_LANES && !lanes.has(key)) {
    const oldest = lanes.keys().next().value
    if (oldest) {
      const dropped = lanes.get(oldest)
      if (dropped?.setKey) bySetKey.delete(dropped.setKey)
      lanes.delete(oldest)
    }
  }
  lanes.delete(key)
  lanes.set(key, state)
  if (!state.scope) return
  const changed = changedByScope.get(state.scope)
  if (changed) changed.add(key)
  else changedByScope.set(state.scope, new Set([key]))
}

/** Lanes of one connection and symbol that changed and are not saved yet. The caller removes what it saved. */
export function changedPauseLanes(connectionId: string, symbol: string): Set<string> {
  return changedByScope.get(`${connectionId}|${symbol}`) ?? new Set()
}

export function storedPause(lane: string): string | null {
  const s = lanes.get(lane)
  if (!s) return null
  const code = (outcome: "win" | "loss" | "open" | null) => outcome === "win" ? 1 : outcome === "loss" ? 0 : -1
  const round = (value: number) => Math.round(value * 1e4) / 1e4
  return JSON.stringify([1, s.setKey, s.at, s.price, code(s.outcome), code(s.lastResolved),
    s.pending ? [s.pending.gapMs, round(s.pending.distancePct), code(s.pending.after)] : 0,
    [s.win.seconds, s.win.distancePct, s.sinceWin], [s.loss.seconds, s.loss.distancePct, s.sinceLoss],
    s.samples.map((row) => [row.gapMs, round(row.distancePct), row.won ? 1 : 0, code(row.after)])])
}

/** Puts a saved lane back. A lane already in memory is newer and stays. False: unreadable or older than `oldestMs`. */
export function applyStoredPause(lane: string, scope: { connectionId: string; symbol: string }, value: string, oldestMs: number): boolean {
  try {
    const [version, setKey, at, price, outcome, lastResolved, pending, win, loss, samples] = JSON.parse(value)
    if (version !== 1 || typeof setKey !== "string" || !(at >= oldestMs) || !(price >= 0)) return false
    const after = (code: number): "win" | "loss" => code === 0 ? "loss" : "win"
    const choice = (raw: number[]): PauseChoice => ({ seconds: raw[0], distancePct: raw[1] })
    if (![...win, ...loss].every((number) => Number.isFinite(number))) return false
    const state: LaneState = {
      scope: `${scope.connectionId}|${scope.symbol}`,
      setKey, at, price,
      outcome: outcome === -1 ? "open" : after(outcome),
      lastResolved: lastResolved === -1 ? null : after(lastResolved),
      pending: pending ? { gapMs: pending[0], distancePct: pending[1], after: after(pending[2]) } : null,
      win: choice(win), loss: choice(loss), sinceWin: win[2], sinceLoss: loss[2],
      samples: samples.slice(-MAX_SAMPLES).map((row: number[]) => ({ gapMs: row[0], distancePct: row[1], won: row[2] === 1, after: after(row[3]) })),
    }
    if (lanes.has(lane)) return true
    if (lanes.size >= MAX_LANES) return true
    lanes.set(lane, state)
    if (setKey && !bySetKey.has(setKey)) bySetKey.set(setKey, lane)
    return true
  } catch {
    return false
  }
}

export function clearOptimalPauses(): void {
  lanes.clear()
  changedByScope.clear()
  bySetKey.clear()
}

export function indicationPauseDecision(input: {
  lane: string
  now: number
  price: number
  settings: OptimalPauseSettings
  volatilityPct?: number
  takeProfitPct?: number
}): PauseDecision {
  const state = lanes.get(input.lane)
  if (!input.settings.enabled) {
    return { allow: true, reason: "disabled", outcome: state?.outcome ?? "open", waitMs: 0, distancePct: 0, needSeconds: 0, needDistancePct: 0 }
  }
  if (!state) {
    return { allow: true, reason: "first", outcome: "open", waitMs: 0, distancePct: 0, needSeconds: 0, needDistancePct: 0 }
  }
  const outcome = state.lastResolved ?? "open"
  const choice = outcome === "loss" ? state.loss : state.win
  const needDistancePct = resolvePauseDistance({
    baseDistancePct: choice.distancePct,
    volatilityPct: input.volatilityPct,
    takeProfitPct: input.takeProfitPct,
    interference: input.settings.interference,
    outcome,
  })
  const needSeconds = resolvePauseSeconds({
    baseSeconds: choice.seconds,
    takeProfitPct: input.takeProfitPct,
    outcome,
  })
  // An unresolved validation uses the shorter win gate so a still-open idea is
  // not frozen for the loss pause, and it never touches the other direction.
  const waitMs = Math.max(0, input.now - state.at)
  const distancePct = state.price > 0 && input.price > 0
    ? Math.abs(input.price - state.price) / state.price * 100
    : needDistancePct
  const timeReady = waitMs + 1e-9 >= needSeconds * 1000
  const distanceReady = distancePct + 1e-9 >= needDistancePct
  const allow = timeReady && distanceReady
  return {
    allow,
    reason: allow ? "ready" : !timeReady ? "waiting-time" : "waiting-distance",
    outcome,
    waitMs,
    distancePct,
    needSeconds,
    needDistancePct,
  }
}

export function noteIndicationValidated(input: {
  lane: string
  /** Saves the lane across restarts (lib/indication-pause-store.ts). */
  scope?: { connectionId: string; symbol: string }
  setKey: string
  at: number
  price: number
  settings: OptimalPauseSettings
}): void {
  const previous = lanes.get(input.lane)
  const win = previous?.win ?? defaultPauseChoice(input.settings, "win")
  const loss = previous?.loss ?? defaultPauseChoice(input.settings, "loss")
  const distancePct = previous && previous.price > 0 && input.price > 0
    ? Math.abs(input.price - previous.price) / previous.price * 100
    : 0
  const pending = previous
    ? {
        gapMs: Math.max(0, input.at - previous.at),
        distancePct,
        after: previous.lastResolved === "loss" ? "loss" as const : "win" as const,
      }
    : null
  if (previous?.setKey && previous.setKey !== input.setKey) bySetKey.delete(previous.setKey)
  remember(input.lane, {
    scope: input.scope ? `${input.scope.connectionId}|${input.scope.symbol}` : previous?.scope ?? "",
    setKey: input.setKey,
    at: input.at,
    price: input.price > 0 ? input.price : previous?.price ?? 0,
    outcome: "open",
    lastResolved: previous?.lastResolved ?? null,
    pending,
    win,
    loss,
    sinceWin: previous?.sinceWin ?? 0,
    sinceLoss: previous?.sinceLoss ?? 0,
    samples: previous?.samples ?? [],
  })
  if (input.setKey) bySetKey.set(input.setKey, input.lane)
}

export function noteIndicationResolved(input: {
  setKey: string
  won: boolean
  at: number
  price?: number
  settings: OptimalPauseSettings
}): void {
  const lane = bySetKey.get(input.setKey)
  if (!lane) return
  const state = lanes.get(lane)
  if (!state) return
  if (!state.pending) {
    state.outcome = input.won ? "win" : "loss"
    state.lastResolved = state.outcome
    remember(lane, state)
    return
  }
  state.samples.push({ ...state.pending, won: input.won })
  if (state.samples.length > MAX_SAMPLES) state.samples.splice(0, state.samples.length - MAX_SAMPLES)
  state.pending = null
  state.outcome = input.won ? "win" : "loss"
  state.lastResolved = state.outcome
  const bucket = input.won ? "sinceWin" : "sinceLoss"
  state[bucket] += 1
  if (state[bucket] >= input.settings.recalcSamples) {
    const chosen = selectOptimalPause(state.samples, input.settings, input.won ? "win" : "loss")
    if (input.won) state.win = chosen
    else state.loss = chosen
    state[bucket] = 0
  }
  remember(lane, state)
}

export function indicationPauseState(lane: string): { outcome: PauseOutcome; win: PauseChoice; loss: PauseChoice } | null {
  const state = lanes.get(lane)
  if (!state) return null
  return { outcome: state.outcome, win: { ...state.win }, loss: { ...state.loss } }
}
