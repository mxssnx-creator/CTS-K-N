import { executeEmergencyStop } from "@/lib/emergency-stop"
import { directTradeKeyspace, DIRECT_TRADE_CONNECTION_INDEX_KEY } from "@/lib/direct-trade-keyspace"
import * as redisDb from "@/lib/redis-db"

const seed = async (id: string, patch: Record<string, string>) => {
  const client = redisDb.getRedisClient() as any
  await client.hset(`connection:${id}`, { id, name: id, exchange: "bingx", ...patch })
  await client.sadd("connections", id)
}

describe("emergency stop", () => {
  const OLD_ENV = process.env
  beforeAll(async () => {
    process.env = { ...OLD_ENV }
    await redisDb.initRedis()
  })
  afterAll(() => { process.env = OLD_ENV })
  afterEach(() => jest.restoreAllMocks())

  test("switches off every trading lane of every connection and keeps it off for the next start", async () => {
    await seed("es-live", { is_live_trade: "1", live_trade_enabled: "1", live_trade_requested: "1" })
    await seed("es-preset", { is_preset_trade: "1", preset_trade_requested: "1" })
    await seed("es-signal", { is_signal_trade: "1", signal_trade_requested: "1" })
    await seed("es-requested", { is_live_trade: "0", live_trade_requested: "1", paused_by_global: "1" })
    await seed("es-idle", { is_live_trade: "0" })
    const client = redisDb.getRedisClient() as any
    await client.set("trade_engine:paused_connections", JSON.stringify(["es-requested"]))
    const dt = directTradeKeyspace("es-live").state
    await client.sadd(DIRECT_TRADE_CONNECTION_INDEX_KEY, "es-live")
    await client.set(dt, JSON.stringify({ enabled: true, liveMode: true, connectionId: "es-live", positions: [{ id: "p1" }] }))
    const stopAllEngines = jest.fn(async () => {
      // The switches are already off when the engines begin to unwind.
      expect((await redisDb.getConnection("es-live")).is_live_trade).not.toBe("1")
    })

    const report = await executeEmergencyStop({ stopAllEngines })

    expect(report.failures).toEqual([])
    expect(stopAllEngines).toHaveBeenCalledTimes(1)
    expect(report.connectionsDisabled).toEqual(expect.arrayContaining(["es-live", "es-preset", "es-signal", "es-requested"]))
    expect(report.connectionsDisabled).not.toContain("es-idle")
    for (const id of ["es-live", "es-preset", "es-signal", "es-requested"]) {
      const row = await client.hgetall(`connection:${id}`)
      for (const field of [
        "is_live_trade", "live_trade_requested", "is_preset_trade", "preset_trade_requested",
        "is_signal_trade", "signal_trade_requested", "paused_by_global",
      ]) expect(`${id}.${field}=${row[field]}`).toBe(`${id}.${field}=0`)
    }
    expect(await client.get("trade_engine:paused_connections")).toBeNull()
    expect(JSON.parse(await client.get(dt))).toMatchObject({ enabled: false, liveMode: true, positions: [{ id: "p1" }] })
    expect(await client.hgetall("trade_engine:global")).toMatchObject({
      status: "stopped", operator_intent: "stopped", operator_stopped: "1",
    })
  })

  test("reports a failing step and still carries out the others", async () => {
    await seed("es-live", { is_live_trade: "1", live_trade_requested: "1" })
    const report = await executeEmergencyStop({
      stopAllEngines: async () => { throw new Error("engine hung") },
    })
    expect(report.enginesStopped).toBe(false)
    expect(report.failures).toEqual(["trade engines: engine hung"])
    expect((await (redisDb.getRedisClient() as any).hgetall("connection:es-live")).is_live_trade).toBe("0")
  })
})
