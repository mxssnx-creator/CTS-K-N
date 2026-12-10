import type { StrategySetEntry } from "@/lib/strategy-coordinator"
import { strategyOutcomeRecord } from "@/lib/pos-history"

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
): LaneEntryDiff {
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
    if (!(Number(position.profitFactor) > 1)) {
      dropped.push({ id: position.id, reason: "profit factor is not above 1" })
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
  const kept = openPositionsForLane(set, positions)
  const after = entriesFromOpenPositions(kept)
  set.entries = after
  set.entryCount = after.length
  return { before, after, kept: after.map((entry) => entry.id), dropped }
}

/**
 * The next stage's tape. It is these entries, not the window that qualified the parent.
 * A profit factor of 1 is neutral, so the stored net is the distance above 1.
 */
export function recordsFromValidEntries(
  entries: readonly { profitFactor?: number; positionState?: string; drawdownTime?: number }[],
  positionCostPct = 0.1,
): string[] {
  const cost = positionCostPct > 0 ? positionCostPct : 0.1
  const records: string[] = []
  for (const entry of entries) {
    const ratio = Number(entry.profitFactor)
    const state = String(entry.positionState || "").trim().toLowerCase()
    if (!(ratio > 1)) continue
    if (state !== "open" && state !== "active" && state !== "running") continue
    const net = ((ratio - 1) / 0.1) * cost
    const record = strategyOutcomeRecord({
      pnl: net,
      pnlPct: net,
      positionCostPct: cost,
      drawdownMinutes: Number(entry.drawdownTime) > 0 ? Number(entry.drawdownTime) : 0,
    })
    if (record) records.push(record)
  }
  return records
}
