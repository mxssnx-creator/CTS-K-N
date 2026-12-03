/**
 * Per-config Signal performance decisions are cached for a short time and dropped when this process records an outcome.
 * Before, every symbol re-read two hashes for every (source, symbol, direction, config) on every cycle (about 28,000
 * HGETALLs a second at 30 symbols) for data that changes only when a Signal position closes.
 */
import { getRedisClient, initRedis } from "@/lib/redis-db"

// Counted on the in-memory adapter, whose pipeline runs every queued hgetall as a call on the client.
// (A network Redis executes the same pipeline server-side, so the counts do not apply there.)
const inMemory = !process.env.REDIS_URL
const maybe = inMemory ? test : test.skip
let sequence = 0
let connection = ""
let hgetallSpy: jest.SpyInstance
const redis = () => getRedisClient() as any
const reads = () => hgetallSpy.mock.calls.length

import { clearSignalPerformanceCache, getSignalConfigurationPerformanceBatch } from "@/lib/signal-indication"

const request = (configId: string) => ({ sourceId: "bitstamp", symbol: "BTCUSDT", direction: "long" as const, configId })
const keyOf = (id: string, configId: string, live = false) =>
  `signal:performance:v2:${id}:${live ? "live_config" : "config"}:bitstamp:BTCUSDT:long:${configId}`

beforeAll(async () => { await initRedis(); hgetallSpy = jest.spyOn(redis(), "hgetall") })
afterAll(async () => { await redis().close?.() })
beforeEach(() => {
  hgetallSpy.mockClear()
  connection = `perf-cache-${Date.now()}-${++sequence}`
  clearSignalPerformanceCache()
})

describe("Signal performance decision cache", () => {
  maybe("a second call within the window reads Redis for nothing it already knows", async () => {
    await redis().hset(keyOf(connection, "tp1"), { count: "30", averagePnl: "0.4" })
    const first = await getSignalConfigurationPerformanceBatch(connection, [request("tp1"), request("tp2")])
    expect(reads()).toBe(4) // two configs x (config, live_config)
    const second = await getSignalConfigurationPerformanceBatch(connection, [request("tp1"), request("tp2")])
    expect(reads()).toBe(4)
    expect([...second.entries()]).toEqual([...first.entries()])
    // A new config is read, the known ones are not.
    await getSignalConfigurationPerformanceBatch(connection, [request("tp1"), request("tp3")])
    expect(reads()).toBe(6)
  })

  test("the same decision as an uncached read, including the disabled flag", async () => {
    await redis().hset(keyOf(connection, "tp1"), { count: "30", averagePnl: "0.4" })
    await redis().hset(keyOf(connection, "tp2", true), { permanentlyDisabled: "1" })
    const cold = await getSignalConfigurationPerformanceBatch(connection, [request("tp1"), request("tp2")])
    const warm = await getSignalConfigurationPerformanceBatch(connection, [request("tp1"), request("tp2")])
    expect([...warm.entries()]).toEqual([...cold.entries()])
    const decisions = [...cold.values()]
    expect(decisions.some((decision) => decision.permanentlyDisabled && !decision.allowed)).toBe(true)
  })

  maybe("a connection never reads another connection's decisions", async () => {
    await redis().hset(keyOf(connection, "tp1"), { count: "30", averagePnl: "0.4" })
    await getSignalConfigurationPerformanceBatch(connection, [request("tp1")])
    const readsBefore = reads()
    await getSignalConfigurationPerformanceBatch(`${connection}-other`, [request("tp1")])
    expect(reads()).toBe(readsBefore + 2)
  })

  maybe("an entry older than the window is read again", async () => {
    const now = Date.now()
    const spy = jest.spyOn(Date, "now").mockReturnValue(now)
    try {
      await getSignalConfigurationPerformanceBatch(connection, [request("tp1")])
      expect(reads()).toBe(2)
      spy.mockReturnValue(now + 14_000)
      await getSignalConfigurationPerformanceBatch(connection, [request("tp1")])
      expect(reads()).toBe(2)
      spy.mockReturnValue(now + 16_000)
      await getSignalConfigurationPerformanceBatch(connection, [request("tp1")])
      expect(reads()).toBe(4)
    } finally {
      spy.mockRestore()
    }
  })

  maybe("recording an outcome drops the connection's cached decisions at once", async () => {
    const { recordSignalPerformanceOutcome } = await import("@/lib/signal-indication")
    const before = await getSignalConfigurationPerformanceBatch(connection, [request("tp1")])
    expect([...before.values()][0].samples).toBe(0)
    await recordSignalPerformanceOutcome({
      connectionId: connection, positionId: "p1", symbol: "BTCUSDT", direction: "long", pnl: 1, pnlPct: 0.4,
      sourceIds: ["bitstamp"], signalLanes: [{ sourceId: "bitstamp", configId: "tp1" }],
    } as any)
    const readsBefore = reads()
    const after = await getSignalConfigurationPerformanceBatch(connection, [request("tp1")])
    expect(reads()).toBe(readsBefore + 2) // not served from the stale entry
    expect([...after.values()][0].samples).toBeGreaterThan(0)
  })
})
