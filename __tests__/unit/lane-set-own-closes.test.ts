import { getRedisClient } from "@/lib/redis-db"
import { getStrategySetWindowBatch, laneMemberEntryId, markStrategyPositionInactive, laneScoreFromJoin, readMeasuredStrategySetOutcomes, recordLaneJoinMark, recordStrategyPositionEntry, setLaneScoreFromJoin } from "@/lib/pos-history"
import { openPositionMark } from "@/lib/stage-lane-open-entries"

/**
 * A new lane Set starts empty. An open position filled into it is registered as a member of that Set, so its close
 * is booked to the lane Set's own ring and the next stage evaluates the Set on its own closed orders.
 */
describe("a new lane Set gets its own closed orders", () => {
  const connectionId = `lane-own-closes-${Date.now()}`
  const parent = "BTCUSDT|pattern|long"
  const lane = `${parent}#lastn-main:l0:s4p:m1p:a4`
  const sibling = `${parent}#lastn-main:l10:s6p:m2n:a4`

  beforeEach(() => setLaneScoreFromJoin(connectionId, true))
  afterAll(async () => {
    setLaneScoreFromJoin(connectionId, false)
    const client = getRedisClient()
    const keys = await client.keys(`*${connectionId}*`).catch(() => [] as string[])
    if (keys.length > 0) await client.del(...keys)
  })

  test("the lane ring is empty until a member position closes, and then holds only that close", async () => {
    await recordStrategyPositionEntry({
      connectionId, positionId: "p1", entryId: "p1:initial", setKey: parent, parentSetKey: parent,
      symbol: "BTCUSDT", indicationType: "pattern", direction: "long",
    })
    // A close on the parent before the lane existed: never the lane's.
    await recordStrategyPositionEntry({
      connectionId, positionId: "p0", entryId: "p0:initial", setKey: parent, parentSetKey: parent,
      symbol: "BTCUSDT", indicationType: "pattern", direction: "long",
    })
    await markStrategyPositionInactive(connectionId, "p0", { pnl: -3, drawdownMinutes: 1 })

    // The lane is created empty, then the open valid p1 is filled in and joins it.
    let windows = await getStrategySetWindowBatch(connectionId, [lane, sibling], 10)
    expect(windows.get(lane)?.count ?? 0).toBe(0)
    await recordLaneJoinMark(connectionId, "p1", lane, 100, Date.now())
    await recordStrategyPositionEntry({
      connectionId, positionId: "p1", entryId: `p1:member:${lane}`, setKey: lane, parentSetKey: parent,
      symbol: "BTCUSDT", indicationType: "pattern", direction: "long", countGlobalPosition: false,
    })
    await markStrategyPositionInactive(connectionId, "p1", { pnl: 2, drawdownMinutes: 1, direction: "long", exitPrice: 102, costPct: 0, notional: 100 })

    windows = await getStrategySetWindowBatch(connectionId, [lane, sibling, parent], 10)
    expect(windows.get(lane)?.count).toBe(1)
    expect(windows.get(lane)?.recentPnls).toEqual([2])
    expect(windows.get(sibling)?.count ?? 0).toBe(0)
    // The parent keeps both of its own closes.
    expect(windows.get(parent)?.count).toBe(2)
  })

  const open = (positionId: string, direction: "long" | "short" = "long") => recordStrategyPositionEntry({
    connectionId, positionId, entryId: `${positionId}:initial`, setKey: parent, parentSetKey: parent,
    symbol: "BTCUSDT", indicationType: "pattern", direction,
  })
  const join = (positionId: string, setKey: string, direction: "long" | "short" = "long") => recordStrategyPositionEntry({
    connectionId, positionId, entryId: laneMemberEntryId(positionId, setKey), setKey, parentSetKey: parent,
    symbol: "BTCUSDT", indicationType: "pattern", direction, countGlobalPosition: false,
  })
  const pct = async (setKey: string) =>
    ((await readMeasuredStrategySetOutcomes(connectionId, [setKey], 25)).get(setKey) ?? []).map((row) => Number(row.split("|")[3]))

  test.each([
    ["long", 100, 102, 101, 0.9, -1.0804],
    ["short", 100, 98, 99, 0.9, -1.1204],
  ] as const)("a %s that gained before it joined and lost after it: a win for its own Set, a loss for the lane", async (direction, _entry, joinPrice, exitPrice, whole, own) => {
    const id = `lookahead-${direction}`
    const set = `${parent}#lastn-main:${id}`
    const joinedAt = Date.now() - 30 * 60_000
    await open(id, direction)
    expect(await recordLaneJoinMark(connectionId, id, set, joinPrice, joinedAt)).toBe(true)
    await join(id, set, direction)
    // A restart or a retry joins again at another price: the first join is kept.
    await recordLaneJoinMark(connectionId, id, set, 50, Date.now())
    await join(id, set, direction)
    const outcome = { pnl: whole, pnlPct: whole, positionCostPct: 0.1, drawdownMinutes: 90, direction, exitPrice, costPct: 0.1, notional: 100, closedAt: joinedAt + 30 * 60_000 }
    await markStrategyPositionInactive(connectionId, id, outcome)
    await markStrategyPositionInactive(connectionId, id, outcome)

    expect((await pct(parent))[0]).toBeCloseTo(whole, 4)
    const lanePct = await pct(set)
    expect(lanePct).toHaveLength(1)
    expect(lanePct[0]).toBeCloseTo(own, 3)
    const [record] = (await readMeasuredStrategySetOutcomes(connectionId, [set], 25)).get(set) ?? []
    // Held since the join, not since the entry.
    expect(Number(record.split("|")[2])).toBeCloseTo(30, 2)
  })

  test("a member without a join price is not booked to the lane, its own Set still is", async () => {
    const set = `${parent}#lastn-main:legacy`
    await open("legacy")
    await join("legacy", set)
    await markStrategyPositionInactive(connectionId, "legacy", { pnl: 5, pnlPct: 5, positionCostPct: 0.1, direction: "long", exitPrice: 105, costPct: 0.1 })
    expect(await pct(set)).toEqual([])
    expect((await pct(parent))[0]).toBeCloseTo(5, 4)
  })

  test("off by default: a lane books the whole result, and switching on or off loses no closes", async () => {
    expect(laneScoreFromJoin("never-configured")).toBe(false)
    const set = `${parent}#lastn-main:switch`
    const outcome = { pnl: 0.9, pnlPct: 0.9, positionCostPct: 0.1, direction: "long" as const, exitPrice: 101, costPct: 0.1 }
    setLaneScoreFromJoin(connectionId, false)
    await open("off")
    await join("off", set)
    await markStrategyPositionInactive(connectionId, "off", outcome)
    expect(await pct(set)).toEqual([0.9])

    setLaneScoreFromJoin(connectionId, true)
    expect(await pct(set)).toEqual([])
    await open("on")
    await recordLaneJoinMark(connectionId, "on", set, 102, Date.now())
    await join("on", set)
    await markStrategyPositionInactive(connectionId, "on", outcome)
    expect(await pct(set)).toHaveLength(1)
    expect((await pct(set))[0]).toBeCloseTo(-1.0804, 3)

    setLaneScoreFromJoin(connectionId, false)
    expect(await pct(set)).toEqual([0.9, 0.9])
  })

  test("a position opened on the lane itself is booked whole", async () => {
    const set = `${parent}#lastn-real:own`
    await recordStrategyPositionEntry({
      connectionId, positionId: "own", entryId: "own:initial", setKey: set, parentSetKey: parent,
      symbol: "BTCUSDT", indicationType: "pattern", direction: "long",
    })
    await markStrategyPositionInactive(connectionId, "own", { pnl: 1.5, pnlPct: 1.5, positionCostPct: 0.1 })
    expect((await pct(set))[0]).toBeCloseTo(1.5, 4)
  })

  test("the mark follows the market, not the Set score stored when the position was opened", () => {
    const stored = { entry_price: "100", direction: "long", position_cost_pct: "0.1", profit_factor: "1.9" }
    expect(openPositionMark({ ...stored, current_price: "99" })!.ratio).toBeLessThan(1)
    // Ahead by less than the round trip is not ahead.
    expect(openPositionMark({ ...stored, current_price: "100.01" })!.ratio).toBeLessThan(1)
    expect(openPositionMark({ ...stored, current_price: "101" })).toEqual({ ratio: expect.any(Number), price: 101 })
    expect(openPositionMark({ ...stored, current_price: "101" })!.ratio).toBeGreaterThan(1)
    expect(openPositionMark({ ...stored, direction: "short", current_price: "101" })!.ratio).toBeLessThan(1)
    expect(openPositionMark({ ...stored, current_price: "" })).toBeUndefined()
  })
})
