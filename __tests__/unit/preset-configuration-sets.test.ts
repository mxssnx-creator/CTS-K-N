import { NextRequest } from "next/server"

let mockId = 0
jest.mock("nanoid", () => ({ nanoid: () => `set-${++mockId}` }))

import { GET as LIST, POST } from "@/app/api/preset-sets/route"
import { DELETE, GET, PUT } from "@/app/api/preset-sets/[id]/route"
import { GET as GET_PRESET, PUT as PUT_PRESET, DELETE as DELETE_PRESET } from "@/app/api/presets/[id]/route"
import { POST as POST_PRESET } from "@/app/api/presets/route"
import { getSetEvaluator } from "@/lib/preset-set-evaluator"
import { getRedisClient, initRedis, setSettings } from "@/lib/redis-db"

const request = (method: string, body?: unknown) =>
  new NextRequest("http://localhost/api", { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
const params = (id: string) => ({ params: Promise.resolve({ id }) })
const create = async (body: Record<string, unknown>) => (await POST(request("POST", { indication_type: "rsi", ...body }))).json()

describe("preset configuration sets", () => {
  beforeAll(() => initRedis())
  beforeEach(() => { jest.spyOn(console, "log").mockImplementation(() => undefined) })
  afterEach(() => jest.restoreAllMocks())

  test("a set keeps its types through create, edit and list", async () => {
    const created = await create({ name: "RSI", symbols: ["BTCUSDT"], indication_params: { period: 14 }, takeprofit_max: 12, is_active: false })
    expect(created).toMatchObject({
      name: "RSI", symbols: ["BTCUSDT"], indication_params: { period: 14 }, takeprofit_max: 12, stoploss_min: 0.3,
      trail_starts: [0.5, 1, 1.5], trailing_enabled: true, is_active: false,
    })

    // The page sends the whole loaded set back.
    const edited = await PUT(request("PUT", { ...created, name: "RSI 2", stoploss_min: 0, trailing_enabled: false }), params(created.id))
    expect(edited.status).toBe(200)
    expect(await edited.json()).toMatchObject({ name: "RSI 2", stoploss_min: 0, trailing_enabled: false, indication_params: { period: 14 } })

    const partial = await PUT(request("PUT", { is_active: true }), params(created.id))
    expect(await partial.json()).toMatchObject({ name: "RSI 2", is_active: true, symbols: ["BTCUSDT"] })
    expect(await (await LIST()).json()).toEqual([expect.objectContaining({ id: created.id, name: "RSI 2" })])
  })

  test("unknown sets and invalid input are reported, delete removes the set", async () => {
    expect((await POST(request("POST", { indication_type: "rsi" }))).status).toBe(400)
    expect((await POST(request("POST", { name: "x", indication_type: "rsi", range_days: "abc" }))).status).toBe(400)
    expect((await PUT(request("PUT", { name: "x" }), params("missing"))).status).toBe(404)
    expect((await DELETE(request("DELETE"), params("missing"))).status).toBe(404)

    const created = await create({ name: "gone" })
    expect((await DELETE(request("DELETE"), params(created.id))).status).toBe(200)
    expect((await GET(request("GET"), params(created.id))).status).toBe(404)
  })

  test("the evaluator reads and switches off the sets the page manages", async () => {
    const set = await create({ name: "weak", evaluation_positions_count1: 2, profit_factor_min: 1.2 })
    expect(await getSetEvaluator().evaluateSetById(set.id)).toMatchObject({ shouldDisableSet: false })
    expect(await (await GET(request("GET"), params(set.id))).json()).toMatchObject({ is_active: true })

    const client = getRedisClient() as any
    for (const id of ["p1", "p2"]) {
      await client.sadd(`pseudo_positions:set:${set.id}`, `${set.id}-${id}`)
      await setSettings(`pseudo_position:${set.id}-${id}`, { symbol: "BTCUSDT", indication_type: "rsi", profit_factor: 0.8, created_at: "2026-12-01T00:00:00Z" })
    }
    expect(await getSetEvaluator().evaluateSetById(set.id)).toMatchObject({ shouldDisableSet: true })
    expect(await (await GET(request("GET"), params(set.id))).json()).toMatchObject({
      is_active: false, auto_disabled_reason: expect.stringContaining("Profit factor"), name: "weak",
    })
  })
})

test("a preset edit changes the submitted fields only and delete removes it", async () => {
  const created = await (await POST_PRESET(request("POST", { name: "P", takeprofit_steps: [3, 4], min_win_rate: 0.4 }))).json()
  expect(created).toMatchObject({ takeprofit_steps: [3, 4], trailing_enabled: true, min_win_rate: 0.4 })
  const edited = await PUT_PRESET(request("PUT", { name: "P2", trailing_enabled: false, volume_factors: [50] }), params(created.id))
  expect(await edited.json()).toMatchObject({ name: "P2", takeprofit_steps: [3, 4], trailing_enabled: false, volume_factors: [10], min_win_rate: 0.4 })
  expect((await PUT_PRESET(request("PUT", { name: " " }), params(created.id))).status).toBe(400)
  expect((await DELETE_PRESET(request("DELETE"), params(created.id))).status).toBe(200)
  expect((await GET_PRESET(request("GET"), params(created.id))).status).toBe(404)
  expect((await PUT_PRESET(request("PUT", { name: "x" }), params(created.id))).status).toBe(404)
})
