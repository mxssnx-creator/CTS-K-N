import type { StrategySetEntry } from "@/lib/strategy-coordinator"

/** A position the exchange or the paper book currently holds. Closed history is not an entry. */
export interface LaneOpenPosition {
  id: string
  setKey?: string
  parentSetKey?: string
  profitFactor?: number
  /** "open" is active. "closed", "new" and axis rows are not open positions. */
  status?: string
  positionState?: string
  sizeMultiplier?: number
  leverage?: number
  drawdownTime?: number
  confidence?: number
  /** Needed to register the position as a member of the new lane Set, so its close is booked there. */
  symbol?: string
  direction?: "long" | "short"
  indicationType?: string
}

function stateOf(position: LaneOpenPosition): string {
  return String(position.status || position.positionState || "").trim().toLowerCase()
}

/** Open, and already above 1. A closed fill or a catalog slot is not this. */
export function isActiveValidOpen(position: LaneOpenPosition): boolean {
  const state = stateOf(position)
  if (state !== "open" && state !== "active" && state !== "running") return false
  return Number(position.profitFactor) > 1
}

/**
 * Where a lane may take positions from. A lane under a Base Set takes positions open on that Base Set. A lane
 * under an earlier lane Set (Main, Real) takes only that Set's current active entries: positions keep their Base
 * key when they open, so a lane Set is never found by key. Positions opened on the lane itself always belong.
 */
export interface LaneFillSource {
  /** Ids of the parent lane Set's current active entries. Absent when the parent is a Base Set. */
  parentEntryIds?: ReadonlySet<string>
}

function belongsToLane(
  position: LaneOpenPosition,
  own: string,
  parent: string,
  source: LaneFillSource,
): boolean {
  const key = String(position.setKey || "").trim()
  const parentKey = String(position.parentSetKey || "").trim()
  if (key === own || parentKey === own) return true
  if (source.parentEntryIds) return source.parentEntryIds.has(position.id)
  return Boolean(parent) && (key === parent || (!key && parentKey === parent))
}

/**
 * Positions that belong to this new lane: open, already above 1, and either open on the lane itself or one of
 * its parent's active positions. Another lane's open position stays on that lane.
 */
export function openPositionsForLane(
  lane: { setKey: string; parentSetKey?: string },
  positions: readonly LaneOpenPosition[],
  source: LaneFillSource = {},
): LaneOpenPosition[] {
  const parent = String(lane.parentSetKey || "").trim()
  const own = String(lane.setKey || "").trim()
  return positions.filter((position) => isActiveValidOpen(position) && belongsToLane(position, own, parent, source))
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
  source: LaneFillSource = {},
): LaneEntryDiff {
  const before = set.entries.slice()
  const dropped: LaneEntryDiff["dropped"] = []
  const parent = String(set.parentSetKey || "").trim()
  const own = String(set.setKey || "").trim()
  for (const position of positions) {
    if (!belongsToLane(position, own, parent, source)) {
      dropped.push({ id: position.id, reason: "open on another set" })
      continue
    }
    const state = stateOf(position)
    if (state !== "open" && state !== "active" && state !== "running") {
      dropped.push({ id: position.id, reason: state ? `not open (${state})` : "not open" })
      continue
    }
    if (!(Number(position.profitFactor) > 1)) {
      dropped.push({ id: position.id, reason: "profit factor is not above 1" })
    }
  }
  const kept = openPositionsForLane(set, positions, source)
  const after = entriesFromOpenPositions(kept)
  set.entries = after
  set.entryCount = after.length
  return { before, after, kept: after.map((entry) => entry.id), dropped }
}
