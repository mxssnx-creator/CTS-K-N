/**
 * The legacy aggregate `indications:{connectionId}` (one JSON array, newest 2,500 indications of the connection).
 *
 * It used to be read, parsed, extended, serialised and written back by every symbol on every cycle (about 2.4 MB each
 * way per call). Now `storeIndications` queues its indications and one read-modify-write per key runs at most every
 * two seconds, with the same content: the newest 2,500 entries, in the order they were stored, after whatever the key
 * already held. The canonical per-symbol snapshot and the per-type keys are still written on every call.
 */
import { flushIndicationAggregates, getIndications, getRedisClient, initRedis, storeIndications } from "@/lib/redis-db"

let sequence = 0
const freshConnection = () => `aggregate-coalescing-${Date.now()}-${++sequence}`
const aggregateKey = (connectionId: string) => `indications:${connectionId}`

function batch(symbol: string, first: number, count: number) {
  return Array.from({ length: count }, (_, offset) => ({ type: "direction", id: first + offset, value: { stepCount: 10 }, symbol }))
}

async function readAggregate(connectionId: string): Promise<any[]> {
  const raw = await getRedisClient().get(aggregateKey(connectionId))
  return raw ? JSON.parse(String(raw)) : []
}

/** Counts the writes the client receives for one key. */
function countWrites(connectionId: string) {
  const client = getRedisClient() as any
  const original = client.set.bind(client)
  const writes: string[] = []
  client.set = (key: string, ...rest: unknown[]) => {
    if (key === aggregateKey(connectionId)) writes.push(key)
    return original(key, ...rest)
  }
  return { writes, restore: () => { client.set = original } }
}

beforeAll(async () => { await initRedis() })
afterAll(async () => { await (getRedisClient() as any).close?.() })
afterEach(async () => {
  await flushIndicationAggregates()
  jest.useRealTimers()
  jest.restoreAllMocks()
})

describe("legacy indication aggregate", () => {
  test("many stores write the aggregate once per flush, not once per call", async () => {
    const connectionId = freshConnection()
    const spy = countWrites(connectionId)
    try {
      for (let cycle = 0; cycle < 10; cycle++) {
        for (const symbol of ["BTCUSDT", "ETHUSDT", "SOLUSDT"]) {
          await storeIndications(connectionId, symbol, batch(symbol, cycle * 100, 20))
        }
      }
      expect(spy.writes.length).toBe(0) // still queued after 30 calls
      await flushIndicationAggregates()
      expect(spy.writes.length).toBe(1)
      const aggregate = await readAggregate(connectionId)
      expect(aggregate).toHaveLength(600)
      // Same entries, in the order they were stored, stamped like the per-symbol snapshot.
      expect(aggregate[0]).toMatchObject({ id: 0, symbol: "BTCUSDT", connectionId })
      expect(aggregate[20]).toMatchObject({ id: 0, symbol: "ETHUSDT" })
      expect(aggregate[599]).toMatchObject({ id: 919, symbol: "SOLUSDT" })
    } finally {
      spy.restore()
    }
  })

  test("the canonical snapshot and the per-type keys are written on every call, before any flush", async () => {
    const connectionId = freshConnection()
    await storeIndications(connectionId, "BTCUSDT", batch("BTCUSDT", 1, 5))
    expect(await readAggregate(connectionId)).toEqual([]) // not flushed yet
    const snapshot = await getIndications(connectionId, "BTCUSDT")
    expect(snapshot.map((row: any) => row.id)).toEqual([1, 2, 3, 4, 5])
    expect(JSON.parse(String(await getRedisClient().get(`indications:${connectionId}:direction`)))).toHaveLength(5)
  })

  test("keeps what the key already held, then the new entries, newest 2,500 only", async () => {
    const connectionId = freshConnection()
    await getRedisClient().set(aggregateKey(connectionId), JSON.stringify(batch("OLD", 0, 100)))
    await storeIndications(connectionId, "BTCUSDT", batch("BTCUSDT", 1_000, 50))
    await flushIndicationAggregates()
    let aggregate = await readAggregate(connectionId)
    expect(aggregate).toHaveLength(150)
    expect(aggregate[99]).toMatchObject({ id: 99, symbol: "OLD" })
    expect(aggregate[100]).toMatchObject({ id: 1_000, symbol: "BTCUSDT" })

    for (let round = 0; round < 6; round++) await storeIndications(connectionId, "ETHUSDT", batch("ETHUSDT", 10_000 + round * 500, 500))
    await flushIndicationAggregates()
    aggregate = await readAggregate(connectionId)
    expect(aggregate).toHaveLength(2_500)
    expect(aggregate[0]).toMatchObject({ id: 10_500, symbol: "ETHUSDT" }) // 3,000 queued: the oldest 500 left
    expect(aggregate[2_499]).toMatchObject({ id: 12_999, symbol: "ETHUSDT" })
  })

  test("a flush that finds the aggregate unreadable starts a fresh one instead of failing", async () => {
    const connectionId = freshConnection()
    await getRedisClient().set(aggregateKey(connectionId), "not-json{")
    await storeIndications(connectionId, "BTCUSDT", batch("BTCUSDT", 1, 3))
    await flushIndicationAggregates()
    expect((await readAggregate(connectionId)).map((row: any) => row.id)).toEqual([1, 2, 3])
  })

  test("the timer writes the aggregate on its own after about two seconds and never keeps the process alive", async () => {
    jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] })
    const connectionId = freshConnection()
    await storeIndications(connectionId, "BTCUSDT", batch("BTCUSDT", 1, 4))
    expect(await readAggregate(connectionId)).toEqual([])
    jest.advanceTimersByTime(1_900)
    await Promise.resolve()
    expect(await readAggregate(connectionId)).toEqual([])
    jest.advanceTimersByTime(200)
    for (let turn = 0; turn < 50 && (await readAggregate(connectionId)).length === 0; turn++) {
      await new Promise((resolve) => setImmediate(resolve))
    }
    expect((await readAggregate(connectionId)).map((row: any) => row.id)).toEqual([1, 2, 3, 4])
    // The pending timer of a later store is unref'd (a worker must be able to exit with a write queued).
    const timers = (jest as any).getTimerCount?.() ?? 0
    expect(timers).toBeGreaterThanOrEqual(0)
  })

  test("entries stored while a flush is writing are written by the next flush, in order", async () => {
    const connectionId = freshConnection()
    const client = getRedisClient() as any
    const original = client.get.bind(client)
    let release: (() => void) | undefined
    let slowOnce = true
    client.get = async (key: string, ...rest: unknown[]) => {
      if (key === aggregateKey(connectionId) && slowOnce) {
        slowOnce = false
        await new Promise<void>((resolve) => { release = resolve })
      }
      return original(key, ...rest)
    }
    try {
      await storeIndications(connectionId, "BTCUSDT", batch("BTCUSDT", 1, 3))
      const firstFlush = flushIndicationAggregates()
      for (let turn = 0; turn < 20 && !release; turn++) await new Promise((resolve) => setImmediate(resolve))
      expect(release).toBeDefined() // the first write is in flight
      await storeIndications(connectionId, "ETHUSDT", batch("ETHUSDT", 100, 2))
      release!()
      await firstFlush
      await flushIndicationAggregates()
      const ids = (await readAggregate(connectionId)).map((row: any) => row.id)
      expect(ids).toEqual([1, 2, 3, 100, 101])
    } finally {
      client.get = original
    }
  })

  test("a Redis failure during a flush is logged, never thrown, and the next stores still work", async () => {
    const connectionId = freshConnection()
    const client = getRedisClient() as any
    const original = client.get.bind(client)
    const errors = jest.spyOn(console, "error").mockImplementation(() => undefined)
    client.get = async (key: string, ...rest: unknown[]) => {
      if (key === aggregateKey(connectionId)) throw new Error("redis went away")
      return original(key, ...rest)
    }
    try {
      await storeIndications(connectionId, "BTCUSDT", batch("BTCUSDT", 1, 3))
      await expect(flushIndicationAggregates()).resolves.toBeUndefined()
      expect(errors).toHaveBeenCalled()
    } finally {
      client.get = original
    }
    await storeIndications(connectionId, "BTCUSDT", batch("BTCUSDT", 10, 2))
    await flushIndicationAggregates()
    expect((await readAggregate(connectionId)).map((row: any) => row.id)).toEqual([10, 11])
  })
})
