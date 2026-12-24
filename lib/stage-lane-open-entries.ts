import type { StrategySetEntry } from "@/lib/strategy-coordinator"
import { movePctToMainTradePfRatio } from "@/lib/main-trade-profit-factor"
import { calculatePseudoClosePnl } from "@/lib/pseudo-position-costs"
import { normalizeTradeDirection } from "@/lib/trade-direction"

/** A position the exchange or the paper book currently holds. Closed history is not an entry. */
export interface LaneOpenPosition {
  id: string
  setKey?: string
  parentSetKey?: string
  symbol?: string
  direction?: "long" | "short"
  indicationType?: string
  /** PositionCost ratio of the current mark, net of the round trip. Above 1 the position is ahead. */
  profitFactor?: number
  /** The market price behind that ratio: where a lane that takes the position now joins it. */
  markPrice?: number
  /** "open" is active. "closed", "new" and axis rows are not open positions. */
  status?: string
  positionState?: string
  sizeMultiplier?: number
  leverage?: number
  drawdownTime?: number
  confidence?: number
  /**
   * Confirmed join: false while the mark has been above 1 for less than the confirm time
   * (`laneJoinConfirmSeconds`). Such a position does not join a lane Set yet. Absent: no confirmation in use.
   */
  confirmed?: boolean
}

/**
 * Default confirm time: 300 s, one bar of the shortest stage interval (5m): a position joins a lane Set only if its
 * mark is still above 1 on the next bar. The PF gains first quoted for it came from a simulation that used results
 * before they were known. Replayed on 1-minute prices, fresh orders over 25 symbols at 1 / 5 / 15 / 60 minutes:
 * Dec 1-6 1.00 / 0.93 / 0.96 / 0.96, Dec 6-11 0.83 / 0.81 / 0.81 / 0.63, Dec 10-13 0.76 / 0.71 / 0.67 / 0.51.
 * Confirming lowers the order count, it does not raise PF. 0 joins at the first valid mark.
 */
export const LANE_JOIN_CONFIRM_SECONDS_DEFAULT = 300
export const LANE_JOIN_CONFIRM_SECONDS_MAX = 86_400

export function normalizeLaneJoinConfirmSeconds(value: unknown): number {
  if (value === undefined || value === null || value === "") return LANE_JOIN_CONFIRM_SECONDS_DEFAULT
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return LANE_JOIN_CONFIRM_SECONDS_DEFAULT
  return Math.min(LANE_JOIN_CONFIRM_SECONDS_MAX, Math.round(n))
}

/**
 * Track how long each open position has been valid (mark above 1) without a break, and stamp `confirmed`.
 * `validSince` is the caller's map, kept across passes; a position that drops to 1 or below, or closes, starts over.
 * 0 seconds: every valid position is confirmed at once (the first-valid join).
 */
export function stampConfirmedJoins(
  positions: LaneOpenPosition[],
  validSince: Map<string, number>,
  now: number,
  confirmSeconds: number,
): LaneOpenPosition[] {
  const seen = new Set<string>()
  for (const position of positions) {
    seen.add(position.id)
    const state = stateOf(position)
    const valid = (state === "open" || state === "active" || state === "running") && Number(position.profitFactor) > 1
    if (!valid) {
      validSince.delete(position.id)
      continue
    }
    const since = validSince.get(position.id) ?? now
    validSince.set(position.id, since)
    position.confirmed = confirmSeconds <= 0 || now - since >= confirmSeconds * 1000
  }
  for (const id of validSince.keys()) if (!seen.has(id)) validSince.delete(id)
  return positions
}

/** The current mark of a stored open position. Undefined without a usable entry, price or side. */
export function openPositionMark(position: Record<string, unknown>): { ratio: number; price: number } | undefined {
  const entryPrice = Number(position.entry_price ?? position.entryPrice)
  const price = Number(position.current_price ?? position.currentPrice)
  const side = normalizeTradeDirection(position.direction ?? position.side)
  if (!(entryPrice > 0) || !(price > 0) || !side) return undefined
  const { netPnlPct, positionCostPct } = calculatePseudoClosePnl({
    entryPrice,
    currentPrice: price,
    quantity: 1,
    side,
    positionCostPct: Number(position.position_cost_pct ?? position.positionCostPct) || undefined,
  })
  return { ratio: movePctToMainTradePfRatio(netPnlPct, positionCostPct), price }
}

function stateOf(position: LaneOpenPosition): string {
  return String(position.status || position.positionState || "").trim().toLowerCase()
}

/** Open, and already above 1. A closed fill or a catalog slot is not this. */
export function isActiveValidOpen(position: LaneOpenPosition): boolean {
  const state = stateOf(position)
  if (state !== "open" && state !== "active" && state !== "running") return false
  if (position.confirmed === false) return false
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
    if (position.confirmed === false) {
      dropped.push({ id: position.id, reason: "valid, not yet confirmed" })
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
