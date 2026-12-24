import { NextRequest } from "next/server"
import { GET } from "@/app/api/statistics/tp-steps/route"
import { DEFAULT_ENGINE_TIMINGS } from "@/lib/engine-timings"
import { recordLiveRegimeOutcome } from "@/lib/live-regime-guard"
import { stageThresholdsFromTakeProfit } from "@/lib/main-trade-profit-factor"
import { createConnection, getRedisClient, initRedis } from "@/lib/redis-db"
import { readTpStepReport } from "@/lib/tp-step-status"

const read = (connectionId: string, settings: Record<string, unknown> = {}) =>
  readTpStepReport({ connectionId, settings, positionCostPct: 0.1, timings: DEFAULT_ENGINE_TIMINGS })

async function close(connectionId: string, lane: string, nets: number[]) {
  for (const [index, net] of nets.entries()) await recordLiveRegimeOutcome(connectionId, `${lane}-${index}`, net, { lane })
}

beforeAll(async () => { await initRedis() })

test("every step 1-18 has rising floors above 1, its hold and shorter pauses for small targets", async () => {
  const report = await read(`tps-${Date.now()}-a`)
  expect(report.rows.map((row) => row.step)).toEqual(Array.from({ length: 18 }, (_, index) => index + 1))
  for (const row of report.rows) {
    expect(row.floors).toEqual(stageThresholdsFromTakeProfit(row.takeProfitPct))
    expect(row.floors.base).toBeGreaterThan(1)
    expect(row.floors.live).toBeGreaterThan(row.floors.base)
    expect(row.pauseLost.seconds).toBeGreaterThan(row.pauseWon.seconds)
  }
  const at = (step: number) => report.rows[step - 1]
  expect([1, 2, 3, 6, 13].map((step) => at(step).range)).toEqual(["micro", "minimum", "short", "general", "long"])
  expect([7, 8, 12, 13].map((step) => at(step).holdMinutes)).toEqual([240, 240, 240, 240])
  const held = await readTpStepReport({ connectionId: "tps-hold", settings: {}, timings: { ...DEFAULT_ENGINE_TIMINGS, holdByTargetEnabled: true } })
  expect([7, 8, 12, 13].map((step) => held.rows[step - 1].holdMinutes)).toEqual([240, 720, 720, 1440])
  expect(at(1).pauseWon.seconds).toBeLessThan(at(5).pauseWon.seconds)
  expect(report).toMatchObject({ autoPfRatio: 4, maxRaise: 0.2, proofGateEnabled: true, minPf: 1 })
})

test("the gate state is the engine's: per step and side, on real closes, and closed for targets under the cost", async () => {
  const id = `tps-${Date.now()}-b`
  const good = Array.from({ length: 30 }, (_, index) => (index % 3 === 0 ? -0.5 : 0.6))
  await close(id, "long:12", good)
  await close(id, "short:12", good.map((net) => -net))
  await close(id, "long:1", good)
  await close(id, "long:38", good)
  const report = await read(id)
  const at = (step: number) => report.rows.find((row) => row.step === step)!
  expect(at(12).long).toMatchObject({ open: true, closes: 30, profitFactor: 2.4 })
  expect(at(12).short).toMatchObject({ open: false, closes: 30 })
  expect(at(12).short.profitFactor).toBeLessThan(1)
  expect(at(11).long).toMatchObject({ open: false, closes: 0, profitFactor: null })
  expect(at(1).coversCost).toBe(false)
  expect(at(1).long).toMatchObject({ open: false, closes: 30 })
  expect(at(1).long.reason).toContain("does not cover")
  // A wider Signal target shows up once it has closes.
  expect(report.rows.map((row) => row.step).slice(18)).toEqual([38])
  // Switched off, the record stays visible.
  const off = await read(id, { liveProofGateEnabled: false })
  expect(off.rows[11].short).toMatchObject({ open: true, closes: 30 })
  expect(off.rows[0].long.open).toBe(false)
})

test("the route reports one connection without its credentials", async () => {
  const id = `tps-${Date.now()}-c`
  await createConnection({ id, name: "TP steps", exchange: "bingx", api_key: "key-value-1234567", api_secret: "secret-value-1234567" } as any)
  // Saved the way the settings dialog does; the stages read the same overlay.
  await getRedisClient().hset(`connection_settings:${id}`, { strategyAutoPfRatio: "10" })
  const response = await GET(new NextRequest(`http://localhost/api/statistics/tp-steps?connection_id=${id}`))
  const text = await response.text()
  expect(response.status).toBe(200)
  expect(text).not.toContain("value-1234567")
  const { reports } = JSON.parse(text)
  expect(reports).toHaveLength(1)
  expect(reports[0]).toMatchObject({ connectionId: id, autoPfRatio: 10, maxRaise: 0.5 })
})
