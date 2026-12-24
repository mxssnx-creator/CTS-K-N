import {
  changedPauseLanes, clearOptimalPauses, indicationPauseDecision, indicationPauseState, normalizeOptimalPauseSettings,
  noteIndicationResolved, noteIndicationValidated,
} from "@/lib/indication-optimal-pause"
import { PAUSE_RETENTION_SECONDS, PAUSE_SAVE_INTERVAL_MS, loadPausesOnce, pauseStoreKey, resetPauseStore, savePauses } from "@/lib/indication-pause-store"

const settings = normalizeOptimalPauseSettings({ optimalPauseRecalcSamples: 8 })
const T0 = Date.UTC(2026, 11, 20)
const scope = { connectionId: "c1", symbol: "BTCUSDT" }

function memoryClient() {
  const hashes = new Map<string, Record<string, string>>()
  return {
    hashes,
    failWrites: false,
    failReads: false,
    async hgetall(key: string) { if (this.failReads) throw new Error("down"); return hashes.get(key) ?? null },
    async hset(key: string, values: Record<string, string>) { if (this.failWrites) throw new Error("down"); hashes.set(key, { ...hashes.get(key), ...values }) },
    async hdel(key: string, ...fields: string[]) { const row = hashes.get(key); for (const field of fields) delete row?.[field] },
    async expire() { return 1 },
  }
}

const restart = () => { clearOptimalPauses(); resetPauseStore() }
const validate = (lane: string, at: number, price: number) => noteIndicationValidated({ lane, scope, setKey: `${lane}-set`, at, price, settings })
const resolve = (lane: string, at: number, won: boolean) => noteIndicationResolved({ setKey: `${lane}-set`, won, at, settings })

beforeEach(restart)

test("a restart keeps the running pause, the learned choice and the open result, apart per side", async () => {
  const client = memoryClient()
  // Losing re-entries after short gaps teach the long lane a longer pause.
  for (let i = 0; i < 12; i++) { validate("long", T0 + i * 60_000, 100 + i); resolve("long", T0 + i * 60_000 + 1_000, i % 3 === 0) }
  validate("short", T0, 100)
  const at = T0 + 12 * 60_000
  const before = indicationPauseDecision({ lane: "long", now: at, price: 111.01, settings })
  const learned = indicationPauseState("long")
  expect(await savePauses(client, "c1", "BTCUSDT", at)).toBe(2)
  restart()
  expect(indicationPauseDecision({ lane: "long", now: at, price: 111.01, settings }).reason).toBe("first")
  await loadPausesOnce(client, "c1", "BTCUSDT", at)
  expect(indicationPauseDecision({ lane: "long", now: at, price: 111.01, settings })).toEqual(before)
  expect(indicationPauseState("long")).toEqual(learned)
  // The result of a validation that was open at the restart still reaches its lane.
  resolve("short", at, false)
  expect(indicationPauseState("short")?.outcome).toBe("loss")
  expect(indicationPauseState("long")).toEqual(learned)
})

test("only changed lanes are written, at most once per interval, and a failed write is repeated", async () => {
  const client = memoryClient()
  validate("a", T0, 100)
  client.failWrites = true
  expect(await savePauses(client, "c1", "BTCUSDT", T0)).toBe(0)
  client.failWrites = false
  expect(await savePauses(client, "c1", "BTCUSDT", T0 + 1_000)).toBe(0)
  expect(await savePauses(client, "c1", "BTCUSDT", T0 + PAUSE_SAVE_INTERVAL_MS)).toBe(1)
  expect(changedPauseLanes("c1", "BTCUSDT").size).toBe(0)
  validate("b", T0 + 20_000, 100)
  expect(await savePauses(client, "c1", "ETHUSDT", T0 + 60_000)).toBe(0)
  expect(await savePauses(client, "c1", "BTCUSDT", T0 + 60_000)).toBe(1)
})

test("memory wins over the saved row, old and unreadable rows are removed, a failed read is retried", async () => {
  const client = memoryClient()
  validate("lane", T0, 100)
  validate("old", T0 - PAUSE_RETENTION_SECONDS * 1000 - 1, 100)
  await savePauses(client, "c1", "BTCUSDT", T0)
  const row = client.hashes.get(pauseStoreKey("c1", "BTCUSDT"))!
  row.broken = "{"
  row.wrong = "[1,\"x\"]"
  restart()
  validate("lane", T0 + 5_000, 120)
  client.failReads = true
  await loadPausesOnce(client, "c1", "BTCUSDT", T0)
  client.failReads = false
  await loadPausesOnce(client, "c1", "BTCUSDT", T0)
  expect(indicationPauseDecision({ lane: "lane", now: T0 + 6_000, price: 120, settings }).waitMs).toBe(1_000)
  expect(Object.keys(row)).toEqual(["lane"])
})
