import { NextRequest } from "next/server"

const restart = jest.fn(async (_request: Request) => new Response(JSON.stringify({ success: true, coordinatorState: "running" }), { status: 200 }))
jest.mock("@/app/api/trade-engine/restart/route", () => ({ POST: (request: Request) => restart(request) }))

import { POST as CLEANUP } from "@/app/api/database/cleanup-historical/route"
import { GET as EXPORT } from "@/app/api/monitoring/logs/export/route"
import { GET as CONNECTION_LOGS } from "@/app/api/settings/connections/[id]/logs/route"
import { POST as CAPABILITIES } from "@/app/api/settings/connections/[id]/capabilities/route"
import { POST as RESTART } from "@/app/api/system/restart-service/route"
import { config, middleware } from "@/middleware"
import { getConnection, getRedisClient, initRedis } from "@/lib/redis-db"
import { replayAxis } from "@/lib/historic-test-family-replay"
import { SystemLogger } from "@/lib/system-logger"

const url = "http://localhost/api"
const post = (body: unknown, headers: Record<string, string> = {}) =>
  new NextRequest(url, { method: "POST", body: JSON.stringify(body), headers })
const client = () => getRedisClient() as any

beforeAll(() => initRedis())

describe("historical cleanup", () => {
  test("refuses input that would delete current data or other connections", async () => {
    for (const body of [
      { connectionId: "c1", hoursToKeep: -5 }, { connectionId: "c1", hoursToKeep: 0 }, { connectionId: "c1", hoursToKeep: "x" },
      { connectionId: "*", hoursToKeep: 5 }, { hoursToKeep: 5 },
    ]) expect((await CLEANUP(post(body))).status).toBe(400)
  })

  test("archives every old record on its own and leaves candle series in place", async () => {
    const old = new Date(Date.now() - 48 * 3600_000).toISOString()
    await client().hset("market_data:clean:BTC:1", { symbol: "BTC", timestamp: old, price: "1" })
    await client().hset("market_data:clean:BTC:2", { symbol: "BTC", timestamp: old, price: "2" })
    await client().hset("market_data:clean:BTC:3", { symbol: "BTC", timestamp: new Date().toISOString(), price: "3" })
    await client().set("market_data:clean:BTC:candles", "[]")
    const response = await CLEANUP(post({ connectionId: "clean", hoursToKeep: 24 }))
    expect(await response.json()).toMatchObject({ success: true, deletedCount: 2, archivedCount: 2, keptCount: 2 })
    const archived = await client().keys("archived_market_data:clean:*")
    const prices = await Promise.all(archived.map((key: string) => client().hget(key, "price")))
    expect(prices.sort()).toEqual(["1", "2"])
    expect(await client().get("market_data:clean:BTC:candles")).toBe("[]")
  })
})

describe("service restart", () => {
  const previous = process.env.ADMIN_SECRET
  afterAll(() => {
    if (previous === undefined) delete process.env.ADMIN_SECRET
    else process.env.ADMIN_SECRET = previous
  })

  test("needs an administrator, keeps the stored state and returns the engine's own result", async () => {
    process.env.ADMIN_SECRET = "a-long-enough-admin-secret"
    await client().hset("indication:keep", { id: "keep" })
    expect((await RESTART(post({ service: "all-services" }))).status).toBeGreaterThanOrEqual(401)
    expect(restart).not.toHaveBeenCalled()

    const admin = { authorization: `Bearer ${process.env.ADMIN_SECRET}` }
    expect(await (await RESTART(post({ service: "all-services" }, admin))).json()).toMatchObject({ coordinatorState: "running" })
    expect(restart).toHaveBeenCalledTimes(1)
    expect((await RESTART(post({ service: "indications-engine" }, admin))).status).toBe(400)
    expect(await client().hget("indication:keep", "id")).toBe("keep")
  })
})

describe("stored logs", () => {
  beforeAll(async () => {
    await SystemLogger.logConnection("=HYPERLINK(\"x\")", "log-conn", "error")
    await SystemLogger.logConnection("other", "another", "info")
    await SystemLogger.flushQueuedLogs()
  })

  test("a connection sees its own entries", async () => {
    const response = await CONNECTION_LOGS(new NextRequest(url), { params: Promise.resolve({ id: "log-conn" }) })
    expect((await response.json()).logs).toEqual([expect.objectContaining({ level: "error", message: "=HYPERLINK(\"x\")" })])
  })

  test("the export filters, and a CSV cell is never a formula", async () => {
    const json = await (await EXPORT(new Request(`${url}?level=error`))).json()
    expect(json.logs.some((log: any) => log.message.startsWith("=HYPERLINK"))).toBe(true)
    expect(json.logs.every((log: any) => log.level === "error")).toBe(true)
    const csv = await (await EXPORT(new Request(`${url}?format=csv&level=error`))).text()
    expect(csv).toContain(`"'=HYPERLINK(""x"")"`)
    expect((await EXPORT(new Request(`${url}?startDate=never`))).status).toBe(400)
  })
})

test("capabilities are stored on the real connection record", async () => {
  await client().hset("connection:cap-conn", { id: "cap-conn", name: "Cap", exchange: "bybit" })
  await client().sadd("connections", "cap-conn")
  const context = (id: string) => ({ params: Promise.resolve({ id }) })
  expect((await CAPABILITIES(post({}), context("cap-conn"))).status).toBe(200)
  expect((await getConnection("cap-conn"))?.api_capabilities).toEqual(expect.arrayContaining(["hedge_mode"]))
  expect((await CAPABILITIES(post({}), context("missing"))).status).toBe(404)
})

test("only cross-site writes are refused", () => {
  expect(config.matcher[0].has).toEqual([{ type: "header", key: "sec-fetch-site", value: "cross-site" }])
  expect(middleware(new NextRequest(url, { method: "POST" })).status).toBe(403)
  expect(middleware(new NextRequest(url)).status).toBe(200)
})

test("the axis replay asks for one positive result when no minimum is given", () => {
  const trades = [-1, -1, -1, 5].map((pnl, index) => ({
    entryTime: index * 10, exitTime: index * 10 + 5, pnlPctOfInitialNotional: pnl,
  })) as any
  const run = (axisMinPositive?: number) => replayAxis(trades, { axisWindow: 2, positionCostPercent: 0.1, axisMinPositive } as any).length
  expect(run()).toBe(2)
  expect(run(1)).toBe(2)
  expect(run(0)).toBe(4)
})
