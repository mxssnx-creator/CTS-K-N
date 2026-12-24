const lists = new Map<string, string[]>()
const ids = new Map<string, Set<string>>()
let readable = true
const mockClient = {
  sadd: async (key: string, id: string) => { const set = ids.get(key) || new Set<string>(); ids.set(key, set); const had = set.has(id); set.add(id); return had ? 0 : 1 },
  lrange: async (key: string) => { if (!readable) throw new Error("redis down"); return lists.get(key) || [] },
  multi: () => {
    const work: Array<() => void> = []
    return {
      lpush: (key: string, value: string) => work.push(() => lists.set(key, [value, ...(lists.get(key) || [])])),
      ltrim: (key: string, from: number, to: number) => work.push(() => lists.set(key, (lists.get(key) || []).slice(from, to + 1))),
      expire: () => undefined,
      exec: async () => { work.forEach((run) => run()) },
    }
  },
}
jest.mock("@/lib/redis-db", () => ({ getRedisClient: () => mockClient }))

const load = async () => await import("@/lib/live-regime-guard")
let next = 0
const book = async (lane: string, nets: number[], connectionBook = true) => {
  const { recordLiveRegimeOutcome } = await load()
  for (const net of nets) await recordLiveRegimeOutcome("c", `p${++next}`, net, { lane, connectionBook })
}
const decide = async (lane: string | null, enabled = true) => {
  const { getLiveProofGateDecision, normalizeLiveRegimeGuardSettings } = await load()
  return getLiveProofGateDecision("c", lane, normalizeLiveRegimeGuardSettings({}), enabled)
}
const wins = (n: number) => Array<number>(n).fill(1)
const losses = (n: number) => Array<number>(n).fill(-1)

beforeEach(() => { lists.clear(); ids.clear(); readable = true; jest.resetModules() })

test("an unproven, a losing and an unknown lane stay on paper; a proven one opens", async () => {
  expect((await decide("long:12")).paused).toBe(true)
  await book("long:12", [...wins(12), ...losses(8)])
  expect((await decide("long:12")).paused).toBe(false)
  await book("long:12", losses(8))
  const losing = await decide("long:12")
  expect(losing.paused).toBe(true)
  expect(losing.reason).toMatch(/TP step 12 long: last 28 Live closes PF 0\.750/)
  expect((await decide(null)).paused).toBe(true)
  expect((await decide(null, false)).paused).toBe(false)
})

test("a losing lane opens again once its paper closes recover", async () => {
  await book("short:18", losses(20))
  expect((await decide("short:18")).paused).toBe(true)
  await book("short:18", wins(21))
  expect((await decide("short:18")).paused).toBe(false)
})

test("a proven lane opens no other step and no other side", async () => {
  await book("long:12", wins(30))
  expect((await decide("long:12")).paused).toBe(false)
  for (const other of ["short:12", "long:11", "long:13", "long:1"]) expect((await decide(other)).paused).toBe(true)
})

test("the record survives a restart, and one position counts once", async () => {
  await book("long:8", wins(20))
  jest.resetModules()
  expect((await decide("long:8")).samples).toBe(20)
  const { recordLiveRegimeOutcome } = await load()
  await recordLiveRegimeOutcome("c", "same", 1, { lane: "long:8" })
  await recordLiveRegimeOutcome("c", "same", 1, { lane: "long:8" })
  expect((await decide("long:8")).samples).toBe(21)
})

test("Block, DCA and combined closes prove their lane without entering the connection's book", async () => {
  await book("long:8", wins(20), false)
  expect((await decide("long:8")).paused).toBe(false)
  const { getLiveRegimeGuardDecision, normalizeLiveRegimeGuardSettings } = await load()
  expect((await getLiveRegimeGuardDecision("c", normalizeLiveRegimeGuardSettings({}))).samples).toBe(0)
})

test("an unreadable record keeps the lane on paper", async () => {
  await book("long:8", wins(20))
  readable = false
  expect((await decide("long:8")).paused).toBe(true)
})
