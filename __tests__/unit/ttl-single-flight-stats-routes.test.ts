/**
 * Statistics routes that find their data with a SCAN over the whole keyspace must not repeat that walk on every
 * poll. At 231k keys a single walk is thousands of round trips; a dashboard, a verifier and a few browser tabs
 * polling every few seconds kept Redis busy for more than half of its time (measured in the 12-symbol soak).
 *
 * - `createTtlSingleFlight`: concurrent callers share one load, callers within the TTL reuse its result, a failed
 *   load is retried, the map is bounded.
 * - `/api/trading/engine-stats`: its strategy-Set fallback walks the keyspace once per TTL, with the same counts; after
 *   the TTL the previous counts are served at once while one background walk refreshes them.
 * - `/api/main/strategies-evaluation`: the same, with the same aggregates.
 */
import { matchesRedisGlob } from "@/lib/redis-scan"
import { createTtlSingleFlight } from "@/lib/ttl-single-flight"

const hashes = new Map<string, Record<string, string>>()
const documents = new Map<string, string>()
const keyspace: string[] = []
let scanCalls = 0

jest.mock("next/server", () => ({
  NextResponse: { json: (body: unknown, init?: ResponseInit) => new Response(JSON.stringify(body), init) },
}))
jest.mock("@/lib/redis-db", () => ({
  initRedis: jest.fn(async () => undefined),
  getAllConnections: jest.fn(async () => []),
  getConnection: jest.fn(async () => ({ id: "conn-scan", force_symbols: JSON.stringify(["BTCUSDT"]) })),
  getRedisClient: () => ({
    hgetall: async (key: string) => hashes.get(key) || {},
    hset: jest.fn(async () => 1),
    smembers: async () => [],
    get: async (key: string) => documents.get(key) ?? null,
    scan: async (cursor: string, _match: string, pattern: string, _count: string, count: number) => {
      scanCalls++
      const start = Number(cursor)
      const end = start + Number(count)
      return [end >= keyspace.length ? "0" : String(end), keyspace.slice(start, end).filter((key) => matchesRedisGlob(key, pattern))]
    },
  }),
}))

const engineStats = require("@/app/api/trading/engine-stats/route")
const strategiesEvaluation = require("@/app/api/main/strategies-evaluation/route")

const clock = { now: 1_800_000_000_000 }
/** Lets a background refresh (a few awaited mock calls) finish. */
const settle = async () => { for (let turn = 0; turn < 30; turn++) await new Promise((resolve) => setImmediate(resolve)) }
beforeEach(() => {
  jest.spyOn(Date, "now").mockImplementation(() => clock.now)
  scanCalls = 0
})
afterEach(() => jest.restoreAllMocks())

describe("createTtlSingleFlight", () => {
  test("concurrent callers share one load; the result is reused within the TTL and reloaded after it", async () => {
    const cache = createTtlSingleFlight<number>(1_000, 8)
    let loads = 0
    const load = async () => { loads++; await new Promise((resolve) => setImmediate(resolve)); return loads }
    const [a, b, c] = await Promise.all([cache.get("k", load), cache.get("k", load), cache.get("k", load)])
    expect([a, b, c]).toEqual([1, 1, 1])
    expect(loads).toBe(1)
    clock.now += 999
    expect(await cache.get("k", load)).toBe(1)
    expect(loads).toBe(1)
    clock.now += 2
    expect(await cache.get("k", load)).toBe(2)
    expect(loads).toBe(2)
  })

  test("keys are independent, a failed load is not kept, clear forgets, and the map is bounded", async () => {
    const cache = createTtlSingleFlight<string>(1_000, 3)
    expect(await cache.get("a", async () => "A")).toBe("A")
    expect(await cache.get("b", async () => "B")).toBe("B")
    let attempts = 0
    await expect(cache.get("bad", async () => { attempts++; throw new Error("boom") })).rejects.toThrow("boom")
    expect(await cache.get("bad", async () => { attempts++; return "recovered" })).toBe("recovered")
    expect(attempts).toBe(2)

    // A fourth key with capacity three: the oldest ("a") leaves, "b" is still served from the cache.
    expect(await cache.get("c", async () => "C")).toBe("C")
    expect(cache.size).toBe(3)
    let reloaded = 0
    expect(await cache.get("b", async () => { reloaded++; return "again" })).toBe("B")
    expect(reloaded).toBe(0)
    expect(await cache.get("a", async () => { reloaded++; return "A2" })).toBe("A2")
    expect(reloaded).toBe(1)
    cache.clear("c")
    expect(await cache.get("c", async () => "C2")).toBe("C2")
    cache.clear()
    expect(cache.size).toBe(0)
  })
})

describe("createTtlSingleFlight stale-while-revalidate", () => {
  /** A load the test finishes by hand, so "in flight" is observable. */
  function manualLoads() {
    const pending: Array<{ resolve: (value: number) => void; reject: (error: Error) => void }> = []
    let started = 0
    const load = () => {
      started++
      return new Promise<number>((resolve, reject) => pending.push({ resolve, reject }))
    }
    return { load, pending, get started() { return started } }
  }
  const flush = async () => { for (let turn = 0; turn < 5; turn++) await Promise.resolve() }

  test("after the TTL the previous result is served at once while ONE background load refreshes it", async () => {
    const cache = createTtlSingleFlight<number>(1_000, 8, 5_000)
    const loads = manualLoads()
    const first = cache.get("k", loads.load)
    loads.pending[0].resolve(1)
    expect(await first).toBe(1)

    clock.now += 1_500 // past the TTL, inside the stale window
    expect(await cache.get("k", loads.load)).toBe(1)
    expect(await cache.get("k", loads.load)).toBe(1)
    expect(loads.started).toBe(2) // two polls, one refresh

    loads.pending[1].resolve(2)
    await flush()
    expect(await cache.get("k", loads.load)).toBe(2) // the refreshed entry is fresh again
    expect(loads.started).toBe(2)
  })

  test("a failed refresh keeps serving the previous result, retries after a pause, and stops serving it when the window closes", async () => {
    const cache = createTtlSingleFlight<number>(1_000, 8, 5_000)
    const loads = manualLoads()
    const first = cache.get("k", loads.load)
    loads.pending[0].resolve(1)
    await first

    clock.now += 1_500
    expect(await cache.get("k", loads.load)).toBe(1)
    loads.pending[1].reject(new Error("redis down"))
    await flush()

    clock.now += 100 // inside the retry pause: no new load
    expect(await cache.get("k", loads.load)).toBe(1)
    expect(loads.started).toBe(2)

    clock.now += 2_500 // pause over, still inside the window (4,100 of 6,000 ms): one more refresh
    expect(await cache.get("k", loads.load)).toBe(1)
    expect(loads.started).toBe(3)
    loads.pending[2].resolve(3)
    await flush()
    expect(await cache.get("k", loads.load)).toBe(3)

    clock.now += 7_000 // beyond TTL + window: the caller waits for a new load
    const waiting = cache.get("k", loads.load)
    expect(loads.started).toBe(4)
    loads.pending[3].resolve(4)
    expect(await waiting).toBe(4)
  })

  test("without a window (the default) nothing stale is ever served", async () => {
    const cache = createTtlSingleFlight<number>(1_000, 8)
    const loads = manualLoads()
    const first = cache.get("k", loads.load)
    loads.pending[0].resolve(1)
    await first
    clock.now += 1_500
    const second = cache.get("k", loads.load)
    expect(loads.started).toBe(2)
    loads.pending[1].resolve(2)
    expect(await second).toBe(2)
  })
})

describe("engine-stats strategy-Set fallback", () => {
  test("walks the keyspace once per TTL; counts are the largest per-symbol Set count of each stage", async () => {
    keyspace.length = 0
    for (let index = 0; index < 4_000; index++) keyspace.push(`filler:${index}`)
    keyspace.push("settings:strategies:conn-fb-1:BTCUSDT:base:sets", "settings:strategies:conn-fb-1:ETHUSDT:base:sets")
    keyspace.push("settings:strategies:conn-fb-1:BTCUSDT:main:sets", "settings:strategies:conn-fb-1:BTCUSDT:real:sets")
    keyspace.push("settings:strategies:other-conn:BTCUSDT:base:sets")
    hashes.set("settings:strategies:conn-fb-1:BTCUSDT:base:sets", { count: "7" })
    hashes.set("settings:strategies:conn-fb-1:ETHUSDT:base:sets", { count: "9" })
    hashes.set("settings:strategies:conn-fb-1:BTCUSDT:main:sets", { count: "3" })
    hashes.set("settings:strategies:conn-fb-1:BTCUSDT:real:sets", { count: "2" })
    hashes.set("settings:strategies:other-conn:BTCUSDT:base:sets", { count: "99" })
    const url = "http://localhost/api/trading/engine-stats?connection_id=conn-fb-1"

    const first = await (await engineStats.GET({ url })).json()
    expect(first.baseStrategyCount).toBe(9)
    expect(first.mainStrategyCount).toBe(3)
    expect(first.realStrategyCount).toBe(2)
    // 4005 keys at COUNT 1000: one walk of five pages, not one page per 100 keys.
    expect(scanCalls).toBe(5)

    // Polls inside the TTL, concurrent or not, do not walk again and report the same numbers.
    const [second, third] = await Promise.all([engineStats.GET({ url }), engineStats.GET({ url })])
    expect((await second.json()).baseStrategyCount).toBe(9)
    expect((await third.json()).mainStrategyCount).toBe(3)
    expect(scanCalls).toBe(5)

    // After the TTL the previous counts are served at once and ONE background walk picks up the change.
    hashes.set("settings:strategies:conn-fb-1:ETHUSDT:base:sets", { count: "12" })
    clock.now += 11_000
    const [stale, alsoStale] = await Promise.all([engineStats.GET({ url }), engineStats.GET({ url })])
    expect((await stale.json()).baseStrategyCount).toBe(9)
    expect((await alsoStale.json()).baseStrategyCount).toBe(9)
    await settle()
    expect(scanCalls).toBe(10)
    expect((await (await engineStats.GET({ url })).json()).baseStrategyCount).toBe(12)
    expect(scanCalls).toBe(10)

    // Beyond the stale window a poll waits for a new walk.
    hashes.set("settings:strategies:conn-fb-1:ETHUSDT:base:sets", { count: "15" })
    clock.now += 10_000 + 60_000 + 1
    expect((await (await engineStats.GET({ url })).json()).baseStrategyCount).toBe(15)
    expect(scanCalls).toBe(15)
  })

  test("a progression hash that has Set counts never triggers the walk", async () => {
    hashes.set("progression:conn-fb-2", { strategies_base_total: "5", strategies_main_total: "4", strategies_real_total: "3" })
    const body = await (await engineStats.GET({ url: "http://localhost/api/trading/engine-stats?connection_id=conn-fb-2" })).json()
    expect(body.baseStrategyCount).toBe(5)
    expect(scanCalls).toBe(0)
  })
})

describe("strategies-evaluation", () => {
  test("aggregates the JSON strategy documents with one keyspace walk per TTL", async () => {
    keyspace.length = 0
    for (let index = 0; index < 2_500; index++) keyspace.push(`filler:${index}`)
    keyspace.push("strategies:conn-ev:BTCUSDT", "strategies:conn-ev:ETHUSDT", "strategies:conn-ev:indices", "strategies:conn-ev:SOLUSDT")
    documents.set("strategies:conn-ev:BTCUSDT", JSON.stringify({ mainType: "base", avg_profit_factor: 2, stats: { win_rate: 50, drawdown_percentage: 4, drawdown_hours: 2 } }))
    documents.set("strategies:conn-ev:ETHUSDT", JSON.stringify({ mainType: "base", avg_profit_factor: 4, stats: { win_rate: 70, drawdown_percentage: 6, drawdown_hours: 4 } }))
    documents.set("strategies:conn-ev:indices", "not-json")
    documents.set("strategies:conn-ev:SOLUSDT", JSON.stringify({ mainType: "real", avg_profit_factor: 1.5, stats: { win_rate: 40 } }))

    const first = await (await strategiesEvaluation.GET()).json()
    expect(first.success).toBe(true)
    expect(first.strategies.base.count).toBe(2)
    expect(first.strategies.base.winRate).toBe(60)
    expect(first.strategies.base.profitFactor250).toBe(3)
    expect(first.strategies.base.profitFactor50).toBeCloseTo(3.3, 10)
    expect(first.strategies.real.count).toBe(1)
    expect(first.strategies.main.count).toBe(0)
    expect(first.strategies.base.strategies).toBeUndefined()
    // 2504 keys at COUNT 1000: three pages.
    expect(scanCalls).toBe(3)

    const second = await (await strategiesEvaluation.GET()).json()
    expect(second).toEqual(first)
    expect(scanCalls).toBe(3)

    documents.set("strategies:conn-ev:BTCUSDT", JSON.stringify({ mainType: "main", avg_profit_factor: 2, stats: {} }))
    clock.now += 16_000
    // The previous aggregate is served at once; one background walk refreshes it.
    const third = await (await strategiesEvaluation.GET()).json()
    expect(third).toEqual(first)
    await settle()
    expect(scanCalls).toBe(6)
    const fourth = await (await strategiesEvaluation.GET()).json()
    expect(fourth.strategies.base.count).toBe(1)
    expect(fourth.strategies.main.count).toBe(1)
    expect(scanCalls).toBe(6)
  })
})
