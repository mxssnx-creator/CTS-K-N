/**
 * `scriptedLaneClosedCounts`: the server builds `${parent}${suffix}` and answers only the lanes that hold closes.
 *
 * - Without scripting (the in-memory adapter) it answers null, so callers read the built keys the ordinary way.
 * - With scripting (run with `REDIS_URL=redis://127.0.0.1:<port>`) it must equal an HMGET of the built keys on every
 *   input, including suffix lists longer than one server-side chunk (500), awkward characters in the parent keys,
 *   counts of 0, and a count that is not a non-negative integer (the whole answer is refused, never guessed).
 */
import { getRedisClient, initRedis } from "@/lib/redis-db"
import { scriptedLaneClosedCounts } from "@/lib/lane-closed-counts"
import { getLiveLaneClosedCounts } from "@/lib/live-set-outcomes"
import { getStrategyLaneClosedCounts } from "@/lib/pos-history"

afterAll(async () => { await getRedisClient().close?.() })

function mulberry32(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const HASH = "lane-closed-counts-test"

async function client() {
  await initRedis()
  return getRedisClient() as any
}

const hasScripting = async () => typeof (await client()).eval === "function"

describe("scriptedLaneClosedCounts", () => {
  test("without scripting it answers null (the caller reads the built keys), and empty inputs are an empty answer", async () => {
    const redis = await client()
    if (typeof redis.eval === "function") return
    expect(await scriptedLaneClosedCounts(redis, HASH, ["p"], ["#a"])).toBeNull()
    expect(await getStrategyLaneClosedCounts("conn", ["p"], ["#a"])).toBeNull()
    expect(await getLiveLaneClosedCounts("conn", ["p"], ["#a"])).toBeNull()
    expect((await scriptedLaneClosedCounts(redis, HASH, [], ["#a"]))?.size).toBe(0)
    expect((await scriptedLaneClosedCounts(redis, HASH, ["p"], []))?.size).toBe(0)
  })

  test("equals an HMGET of the built keys on random sparse data, long suffix lists and awkward parent keys", async () => {
    if (!(await hasScripting())) return
    const redis = await client()
    await redis.del(HASH)
    const random = mulberry32(2024)
    const parents = [
      "BTCUSDT:direction:long:cfg:cfg%3Atp1_00%3Aslr1_50#lastn-base:l10:s12p:m1p:a4",
      "ETH/USDT:signal:short:cfg:üñî#lastn-base:l20:s4n:m0p:a0",
      "quote'\"and\\slash:parent#axis:p0_l0",
      "plain",
      "with space and #hash#hash",
    ]
    // 1200 suffixes: more than two server-side chunks of 500.
    const suffixes = Array.from({ length: 1200 }, (_, index) => `#lastn-main:l${index % 50}:s${index}p:m${index % 7}n:a${index % 11}`)
    const expected = new Map<string, number>()
    const fields: Record<string, string> = {}
    for (const parent of parents) {
      for (const suffix of suffixes) {
        if (random() < 0.02) {
          const closes = 1 + Math.floor(random() * 90)
          fields[parent + suffix] = String(closes)
          expected.set(parent + suffix, closes)
        } else if (random() < 0.002) {
          fields[parent + suffix] = "0"
        }
      }
      // A decoy that is not a lane of this parent must never be reported.
      fields[`${parent}#lastn-main:decoy`] = "7"
    }
    await redis.hset(HASH, fields)

    const hits = await scriptedLaneClosedCounts(redis, HASH, parents, suffixes)
    expect(hits).not.toBeNull()
    const seen = new Map<string, number>()
    for (const [parent, lanes] of hits!) for (const { lane, closes } of lanes) seen.set(parents[parent] + suffixes[lane], closes)
    expect([...seen].sort()).toEqual([...expected].sort())
    expect(expected.size).toBeGreaterThan(50)
    // A parent with no lane closes is absent, not an empty list.
    for (const lanes of hits!.values()) expect(lanes.length).toBeGreaterThan(0)

    // Same answer as the packed HMGET the fallback uses, on every key.
    const built = parents.flatMap(parent => suffixes.map(suffix => parent + suffix))
    const raw = await redis.hmget(HASH, ...built.slice(0, 500))
    raw.forEach((value: string | null, index: number) => {
      expect(Number(value) || 0).toBe(seen.get(built[index]) ?? 0)
    })
    await redis.del(HASH)
  })

  test("a sparse ledger (walk the fields) and a dense one (probe every lane) give the same answer, in (parent, lane) order", async () => {
    if (!(await hasScripting())) return
    const redis = await client()
    const random = mulberry32(77)
    const parents = [
      "BTCUSDT:trend:long:cfg:a#lastn-base:l10:s4p:m1p:a0",
      "BTCUSDT:trend:long:cfg:a#lastn-base:l10:s4p:m1p:a0", // duplicate parent: answered once per occurrence, like probing
      "ETHUSDT:move:short:cfg:b",
      "unrelated",
    ]
    const suffixes = Array.from({ length: 400 }, (_, index) => `#lastn-main:l${index % 50}:s${index}p:m${index % 7}n:a${index % 11}`)
    suffixes.push(suffixes[3]) // duplicate suffix
    const fields: Record<string, string> = {}
    for (const parent of parents) for (const suffix of suffixes) if (random() < 0.01) fields[parent + suffix] = String(1 + Math.floor(random() * 50))
    fields[`${parents[0]}#lastn-main:decoy`] = "9"
    fields["BTCUSDT:trend:long:cfg:a#lastn-base:l10:s4p:m1p:a0#lastn-main:l1:s1p:m1n:a1"] = "5" // nested lane booked under its ancestors too
    const run = async (padding: number) => {
      await redis.del(HASH)
      await redis.hset(HASH, { ...fields })
      if (padding) await redis.hset(HASH, Object.fromEntries(Array.from({ length: padding }, (_, index) => [`pad-${index}`, "1"])))
      const hits = await scriptedLaneClosedCounts(redis, HASH, parents, suffixes)
      return hits && [...hits.entries()].map(([parent, lanes]) => [parent, lanes.map(l => `${l.lane}:${l.closes}`)])
    }
    const sparse = await run(0)               // ~30 fields against 4 x 401 probes: walks the fields
    const dense = await run(parents.length * suffixes.length) // padded beyond the break-even: probes every lane
    expect(sparse).not.toBeNull()
    expect(sparse).toEqual(dense)
    // (parent, lane) order inside every parent
    for (const [, lanes] of sparse!) {
      const order = (lanes as string[]).map(entry => Number(entry.split(":")[0]))
      expect(order).toEqual([...order].sort((a, b) => a - b))
    }
    // The nested field is a lane of the nested parent only when that parent is asked about.
    await redis.del(HASH)
    await redis.hset(HASH, { "X#lastn-base:a#lastn-main:b": "5" })
    expect((await scriptedLaneClosedCounts(redis, HASH, ["X#lastn-base:a"], ["#lastn-main:b", "#lastn-main:c", "#lastn-main:d", "#lastn-main:e", "#lastn-main:f"]))?.get(0)).toEqual([{ lane: 0, closes: 5 }])
    expect((await scriptedLaneClosedCounts(redis, HASH, ["X", "Y", "Z"], ["#lastn-base:a#lastn-main:b", "#lastn-q:1", "#lastn-q:2", "#lastn-q:3", "#lastn-q:4", "#lastn-q:5", "#lastn-q:6", "#lastn-q:7", "#lastn-q:8"]))?.get(0)).toEqual([{ lane: 0, closes: 5 }])
    await redis.del(HASH)
  })

  test("an empty ledger answers at once with no lanes", async () => {
    if (!(await hasScripting())) return
    const redis = await client()
    await redis.del(HASH)
    const hits = await scriptedLaneClosedCounts(redis, HASH, ["p", "q"], ["#lastn-a", "#lastn-b"])
    expect(hits?.size).toBe(0)
  })

  test("a count that is not a non-negative integer refuses the whole answer", async () => {
    if (!(await hasScripting())) return
    const redis = await client()
    for (const bad of ["-3", "1.5", "abc", "1e3x"]) {
      await redis.del(HASH)
      await redis.hset(HASH, { "p#a": "4", "p#b": bad })
      expect(await scriptedLaneClosedCounts(redis, HASH, ["p"], ["#a", "#b"])).toBeNull()
    }
    await redis.del(HASH)
    await redis.hset(HASH, { "p#a": "4", "p#b": "0" })
    const hits = await scriptedLaneClosedCounts(redis, HASH, ["p", "q"], ["#a", "#b"])
    expect([...hits!.entries()]).toEqual([[0, [{ lane: 0, closes: 4 }]]])
    await redis.del(HASH)
  })

  test("the connection-scoped readers use the paper and the exchange ledger hashes", async () => {
    if (!(await hasScripting())) return
    const redis = await client()
    await redis.del("strategy_set_closed_counts:conn-lane", "strategy_set_live_closed_counts:conn-lane")
    await redis.hset("strategy_set_closed_counts:conn-lane", { "root#lastn-base:l1:s1p:m0p:a0": "5" })
    await redis.hset("strategy_set_live_closed_counts:conn-lane", { "root#lastn-base:l1:s1p:m0p:a0": "2", "root#lastn-base:l2:s1p:m0p:a0": "3" })
    const suffixes = ["#lastn-base:l1:s1p:m0p:a0", "#lastn-base:l2:s1p:m0p:a0"]
    expect((await getStrategyLaneClosedCounts("conn-lane", ["root"], suffixes))?.get(0)).toEqual([{ lane: 0, closes: 5 }])
    expect((await getLiveLaneClosedCounts("conn-lane", ["root"], suffixes))?.get(0)).toEqual([
      { lane: 0, closes: 2 },
      { lane: 1, closes: 3 },
    ])
    await redis.del("strategy_set_closed_counts:conn-lane", "strategy_set_live_closed_counts:conn-lane")
  })
})
