import type { StrategySetEntry } from "@/lib/strategy-coordinator"

/** A position the exchange or the paper book currently holds. Closed history is not an entry. */
export interface LaneOpenPosition {
  id: string
  setKey?: string
  parentSetKey?: string
  symbol?: string
  direction?: "long" | "short"
  indicationType?: string
  /** When the position opened (ms). A lane takes it only if the lane was already valid then. */
  openedAt?: number
  profitFactor?: number
  /** "open" is active. "closed", "new" and axis rows are not open positions. */
  status?: string
  positionState?: string
  sizeMultiplier?: number
  leverage?: number
  drawdownTime?: number
  confidence?: number
}

function stateOf(position: LaneOpenPosition): string {
  return String(position.status || position.positionState || "").trim().toLowerCase()
}

/**
 * Open (active). A closed fill or a catalog slot is not this. A lane takes a position at its entry, while the lane
 * is valid; it does not wait for the mark to rise above 1 first (no "join" filter).
 */
export function isActiveValidOpen(position: LaneOpenPosition): boolean {
  const state = stateOf(position)
  return state === "open" || state === "active" || state === "running"
}

/** Opened while the lane was valid. An unknown open time is accepted. */
export function openedWhileValid(position: LaneOpenPosition, validSince: number | undefined): boolean {
  if (validSince === undefined || !Number.isFinite(validSince)) return true
  const openedAt = Number(position.openedAt)
  return !Number.isFinite(openedAt) || openedAt <= 0 || openedAt >= validSince
}

/**
 * Positions that belong to this new lane: the ones open on the lane itself,
 * or still open on the parent Set this lane was created from. Another lane's
 * open position stays on that lane.
 */
export function openPositionsForLane(
  lane: { setKey: string; parentSetKey?: string },
  positions: readonly LaneOpenPosition[],
): LaneOpenPosition[] {
  const parent = String(lane.parentSetKey || "").trim()
  const own = String(lane.setKey || "").trim()
  const kept: LaneOpenPosition[] = []
  for (const position of positions) {
    if (!isActiveValidOpen(position)) continue
    const key = String(position.setKey || "").trim()
    const parentKey = String(position.parentSetKey || "").trim()
    const onThisLane = key === own || parentKey === own
    const onParent = Boolean(parent) && (key === parent || parentKey === parent && !key)
    if (!onThisLane && !onParent) continue
    kept.push(position)
  }
  return kept
}

/**
 * Opens the next stage may add. The live book is still keyed to the Set that
 * opened the position, so an open already accepted on the parent is tagged to
 * that parent. Catalog rows (not open, or not above 1) are not carried.
 */
export function opensForNextStage(
  parent: {
    setKey: string
    entries?: readonly { id?: string; profitFactor?: number; positionState?: string; sizeMultiplier?: number; leverage?: number; drawdownTime?: number; confidence?: number }[]
  },
  book: readonly LaneOpenPosition[],
): LaneOpenPosition[] {
  const accepted = new Set<string>()
  for (const entry of parent.entries ?? []) {
    const id = String(entry.id || "").trim()
    if (!id) continue
    if (!isActiveValidOpen({ id, profitFactor: entry.profitFactor, positionState: entry.positionState })) continue
    accepted.add(id)
  }
  const out: LaneOpenPosition[] = []
  const seen = new Set<string>()
  for (const position of book) {
    const id = String(position.id || "").trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push(accepted.has(id) ? { ...position, setKey: parent.setKey } : position)
  }
  for (const entry of parent.entries ?? []) {
    const id = String(entry.id || "").trim()
    if (!accepted.has(id) || seen.has(id)) continue
    seen.add(id)
    out.push({
      id,
      setKey: parent.setKey,
      profitFactor: Number(entry.profitFactor),
      status: "open",
      sizeMultiplier: entry.sizeMultiplier,
      leverage: entry.leverage,
      drawdownTime: entry.drawdownTime,
      confidence: entry.confidence,
    })
  }
  return out
}

/** Fresh entry rows. The Set does not keep the position object. */
export function entriesFromOpenPositions(positions: readonly LaneOpenPosition[]): StrategySetEntry[] {
  return positions.map((position) => ({
    id: position.id,
    sizeMultiplier: Number(position.sizeMultiplier) > 0 ? Number(position.sizeMultiplier) : 1,
    leverage: Number(position.leverage) > 0 ? Number(position.leverage) : 1,
    positionState: "open",
    profitFactor: Number(position.profitFactor),
    drawdownTime: Number(position.drawdownTime) > 0 ? Number(position.drawdownTime) : 0,
    confidence: Number.isFinite(Number(position.confidence)) ? Number(position.confidence) : 1,
  }))
}

export interface LaneEntryDiff {
  before: StrategySetEntry[]
  after: StrategySetEntry[]
  kept: string[]
  dropped: Array<{ id: string; reason: string }>
}

/**
 * A new stage Set is created empty. This fills it with the open positions that
 * are valid for this lane and reports what was kept and what was left out.
 */
export function fillEmptyLaneSet<T extends { setKey: string; parentSetKey?: string; entries: StrategySetEntry[]; entryCount: number }>(
  set: T,
  positions: readonly LaneOpenPosition[],
  options: {
    /** When this lane became valid. A parent position opened before then is not this lane's entry. */
    validSince?: number
    /** Positions already in this lane's Set. They stay, whenever they opened. */
    isMember?: (id: string) => boolean
  } = {},
): LaneEntryDiff {
  const timely = (position: LaneOpenPosition) =>
    options.isMember?.(position.id) === true || openedWhileValid(position, options.validSince)
  const before = set.entries.slice()
  const dropped: LaneEntryDiff["dropped"] = []
  const parent = String(set.parentSetKey || "").trim()
  const own = String(set.setKey || "").trim()
  for (const position of positions) {
    const state = stateOf(position)
    if (state !== "open" && state !== "active" && state !== "running") {
      dropped.push({ id: position.id, reason: state ? `not open (${state})` : "not open" })
      continue
    }
    if (!timely(position)) {
      dropped.push({ id: position.id, reason: "opened before the lane was valid" })
      continue
    }
    const key = String(position.setKey || "").trim()
    const parentKey = String(position.parentSetKey || "").trim()
    const onThisLane = key === own || parentKey === own
    const onParent = Boolean(parent) && (key === parent || parentKey === parent && !key)
    if (!onThisLane && !onParent) {
      dropped.push({ id: position.id, reason: "open on another set" })
      continue
    }
  }
  const kept = openPositionsForLane(set, positions.filter(timely))
  const fresh = entriesFromOpenPositions(kept)
  const freshIds = new Set(fresh.map((entry) => entry.id))
  // Keep only opens already added that are still valid, then add the new ones.
  // A base-set entry that is not an active open is never kept.
  const still = set.entries.filter((entry) => freshIds.has(entry.id))
  const have = new Set(still.map((entry) => entry.id))
  const after = still.concat(fresh.filter((entry) => !have.has(entry.id)))
  set.entries = after
  set.entryCount = after.length
  return { before, after, kept: after.map((entry) => entry.id), dropped }
}
