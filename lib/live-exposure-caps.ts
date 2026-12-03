/**
 * Live exposure caps.
 *
 * A ceiling on how many Sets may hold or take a fresh Live entry on one symbol,
 * counted four ways: per symbol, per symbol+direction, per symbol+direction+
 * indication and per base configuration (the Set key before its first "#", so
 * last-N lanes and variants of one configuration share it). Each cap is 0 (no
 * limit) or a whole number from 1 to 2.
 *
 * Default since 3 December 2026 (operator): the symbol, direction and indication
 * counts run unrestricted (0) and the one limit is ONE active position for each
 * exact symbol + direction + indication + type + configuration (perConfig 1; the
 * base configuration key carries all of them) and, because a Set that already
 * holds a position is never a fresh entry, one for each strategy Set.
 *
 * The cap only ever REMOVES fresh entries; it never adds exposure and never
 * touches a Set that already holds a position. Held Sets count first, so a
 * symbol that is already at its cap takes no fresh entry. Block and DCA rows
 * adjust a parent position and are not positions of their own: they follow
 * their parent (kept when the parent is kept or held, deferred when it is not).
 *
 * Pure function, no I/O. The coordinator supplies the held Set keys.
 */

export interface LiveExposureCaps {
  /** Most Sets on one symbol, both directions together. */
  perSymbol: number
  /** Most Sets on one symbol and direction. */
  perDirection: number
  /** Most Sets of one indication type on one symbol and direction. */
  perIndication: number
  /** Most Sets of one base configuration (its Set key before the first "#"). */
  perConfig: number
}

/** 0 = no limit. */
export const LIVE_EXPOSURE_CAP_RANGE = { min: 0, max: 2 } as const

/** No limit per symbol, direction or indication; one active position per exact configuration. */
export const DEFAULT_LIVE_EXPOSURE_CAPS: Readonly<LiveExposureCaps> = Object.freeze({
  perSymbol: 0,
  perDirection: 0,
  perIndication: 0,
  perConfig: 1,
})

export type LiveExposureCapReason = "symbol_cap" | "direction_cap" | "indication_cap" | "config_cap" | "parent_deferred"

export interface CapCandidate {
  setKey: string
  direction: "long" | "short"
  indicationType: string
  variant?: string
  parentSetKey?: string
  avgProfitFactor?: number
  /** Closes in the Set's exact evaluation window (the evidence behind its profit factor). */
  rowEvaluationWindow?: number
  entryCount?: number
  _hasLivePositions?: boolean
}

export interface LiveExposureCapResult<T> {
  kept: T[]
  deferred: Array<{ set: T; reason: LiveExposureCapReason }>
}

/** The flat settings keys that carry each cap (camelCase; snake_case and a nested object are read too). */
export const LIVE_EXPOSURE_CAP_SETTING_KEYS: Readonly<Record<keyof LiveExposureCaps, string>> = Object.freeze({
  perSymbol: "liveMaxPositionsPerSymbol",
  perDirection: "liveMaxPositionsPerDirection",
  perIndication: "liveMaxPositionsPerIndication",
  perConfig: "liveMaxPositionsPerConfig",
})

/** Clamp one stored cap into 0..2 (0 = no limit); anything that is not a number, or is negative, falls back to `fallback`. */
export function clampLiveExposureCap(value: unknown, fallback: number): number {
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return fallback
  return Math.max(LIVE_EXPOSURE_CAP_RANGE.min, Math.min(LIVE_EXPOSURE_CAP_RANGE.max, Math.floor(n)))
}

function pick(source: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) {
    const value = source[key]
    if (value !== undefined && value !== null && value !== "") return value
  }
  return undefined
}

/**
 * Read the caps from a settings document (camelCase, snake_case or a nested
 * `liveExposureCaps` object). Anything missing or out of range falls back to
 * the default or is clamped into 0..2 (0 = no limit).
 */
export function normalizeLiveExposureCaps(raw: unknown): LiveExposureCaps {
  const source = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>
  const nestedRaw = pick(source, "liveExposureCaps", "live_exposure_caps")
  const nested = (nestedRaw && typeof nestedRaw === "object" ? nestedRaw : {}) as Record<string, unknown>
  const d = DEFAULT_LIVE_EXPOSURE_CAPS
  return {
    perSymbol: clampLiveExposureCap(pick(nested, "perSymbol", "per_symbol") ?? pick(source, "liveMaxPositionsPerSymbol", "live_max_positions_per_symbol"), d.perSymbol),
    perDirection: clampLiveExposureCap(pick(nested, "perDirection", "per_direction") ?? pick(source, "liveMaxPositionsPerDirection", "live_max_positions_per_direction"), d.perDirection),
    perIndication: clampLiveExposureCap(pick(nested, "perIndication", "per_indication") ?? pick(source, "liveMaxPositionsPerIndication", "live_max_positions_per_indication"), d.perIndication),
    perConfig: clampLiveExposureCap(pick(nested, "perConfig", "per_config") ?? pick(source, "liveMaxPositionsPerConfig", "live_max_positions_per_config"), d.perConfig),
  }
}

/** The base configuration of a Set key: everything before the first "#". */
export function liveExposureConfigKey(setKey: string): string {
  return String(setKey).split("#")[0]
}

function isAdjustment(set: CapCandidate): boolean {
  return set.variant === "block" || set.variant === "dca"
}

function evidenceOf(set: CapCandidate): number {
  const window = Number(set.rowEvaluationWindow)
  if (Number.isFinite(window) && window > 0) return window
  const entries = Number(set.entryCount)
  return Number.isFinite(entries) && entries > 0 ? entries : 0
}

/**
 * Apply the caps to one symbol's Live dispatch candidates.
 *
 * `heldSetKeys` are the Set keys that already hold a live position. A candidate
 * is also held when it carries `_hasLivePositions`. Held parents are never
 * deferred; they use up capacity first. Fresh parents then take the remaining
 * capacity ranked like CTS-C's single funded sibling: the largest complete
 * evidence window first (a short window's profit factor is the easiest to get
 * by luck), then the higher profit factor, then the Set key, so the result is
 * deterministic.
 */
export function applyLiveExposureCaps<T extends CapCandidate>(
  candidates: readonly T[],
  caps: LiveExposureCaps,
  heldSetKeys: ReadonlySet<string> = new Set(),
): LiveExposureCapResult<T> {
  const parents = candidates.filter((set) => !isAdjustment(set))
  const adjustments = candidates.filter(isAdjustment)

  const used = {
    symbol: 0,
    direction: new Map<string, number>(),
    indication: new Map<string, number>(),
    config: new Map<string, number>(),
  }
  const bump = (map: Map<string, number>, key: string) => map.set(key, (map.get(key) || 0) + 1)
  const take = (set: T) => {
    used.symbol++
    bump(used.direction, set.direction)
    bump(used.indication, `${set.direction}|${String(set.indicationType || "").toLowerCase()}`)
    bump(used.config, liveExposureConfigKey(set.setKey))
  }
  const isHeld = (set: T) => set._hasLivePositions === true || heldSetKeys.has(set.setKey)

  // Kept parents are tracked by identity, so two rows that share a Set key are decided one at a time:
  // a deferred row can never be let through because a same-key row was kept.
  const keptParents = new Set<T>()
  const keptKeys = new Set<string>()
  const deferred: Array<{ set: T; reason: LiveExposureCapReason }> = []

  for (const set of parents) {
    if (!isHeld(set)) continue
    take(set)
    keptParents.add(set)
    keptKeys.add(set.setKey)
  }

  const fresh = parents
    .filter((set) => !isHeld(set))
    .sort((a, b) =>
      evidenceOf(b) - evidenceOf(a) ||
      (Number(b.avgProfitFactor) || 0) - (Number(a.avgProfitFactor) || 0) ||
      (a.setKey < b.setKey ? -1 : a.setKey > b.setKey ? 1 : 0))

  for (const set of fresh) {
    const indicationKey = `${set.direction}|${String(set.indicationType || "").toLowerCase()}`
    const configKey = liveExposureConfigKey(set.setKey)
    let reason: LiveExposureCapReason | null = null
    // A cap of 0 is "no limit": that count never defers an entry.
    if (caps.perSymbol > 0 && used.symbol >= caps.perSymbol) reason = "symbol_cap"
    else if (caps.perDirection > 0 && (used.direction.get(set.direction) || 0) >= caps.perDirection) reason = "direction_cap"
    else if (caps.perIndication > 0 && (used.indication.get(indicationKey) || 0) >= caps.perIndication) reason = "indication_cap"
    else if (caps.perConfig > 0 && (used.config.get(configKey) || 0) >= caps.perConfig) reason = "config_cap"
    if (reason) {
      deferred.push({ set, reason })
      continue
    }
    take(set)
    keptParents.add(set)
    keptKeys.add(set.setKey)
  }

  // Adjustments follow their parent. A parent that is not among this symbol's
  // candidates is an already-held position; its adjustments are not a new entry.
  const parentKeys = new Set(parents.map((set) => set.setKey))
  const keptAdjustments: T[] = []
  for (const set of adjustments) {
    const parentKey = set.parentSetKey || liveExposureConfigKey(set.setKey)
    if (!parentKeys.has(parentKey) || keptKeys.has(parentKey) || isHeld(set)) keptAdjustments.push(set)
    else deferred.push({ set, reason: "parent_deferred" })
  }

  // Preserve the caller's order for everything kept.
  const keptSet = new Set<T>([...keptParents, ...keptAdjustments])
  return { kept: candidates.filter((set) => keptSet.has(set)), deferred }
}
