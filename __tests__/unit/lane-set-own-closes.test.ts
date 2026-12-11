import { getRedisClient } from "@/lib/redis-db"
import { getStrategySetWindowBatch, markStrategyPositionInactive, recordStrategyPositionEntry } from "@/lib/pos-history"

/**
 * A new lane Set starts empty. An open position filled into it is registered as a member of that Set, so its close
 * is booked to the lane Set's own ring and the next stage evaluates the Set on its own closed orders.
 */
describe("a new lane Set gets its own closed orders", () => {
  const connectionId = `lane-own-closes-${Date.now()}`
  const parent = "BTCUSDT|pattern|long"
  const lane = `${parent}#lastn-main:l0:s4p:m1p:a4`
  const sibling = `${parent}#lastn-main:l10:s6p:m2n:a4`

  afterAll(async () => {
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
    await recordStrategyPositionEntry({
      connectionId, positionId: "p1", entryId: `p1:member:${lane}`, setKey: lane, parentSetKey: parent,
      symbol: "BTCUSDT", indicationType: "pattern", direction: "long", countGlobalPosition: false,
    })
    await markStrategyPositionInactive(connectionId, "p1", { pnl: 2, drawdownMinutes: 1 })

    windows = await getStrategySetWindowBatch(connectionId, [lane, sibling, parent], 10)
    expect(windows.get(lane)?.count).toBe(1)
    expect(windows.get(lane)?.recentPnls).toEqual([2])
    expect(windows.get(sibling)?.count ?? 0).toBe(0)
    // The parent keeps both of its own closes.
    expect(windows.get(parent)?.count).toBe(2)
  })
})
