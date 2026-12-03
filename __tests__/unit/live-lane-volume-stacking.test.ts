const mockRedis = {
  hgetall: jest.fn(async (_key: string): Promise<Record<string, unknown>> => ({})),
  expire: jest.fn(async () => 1),
}
const mockConnection: Record<string, unknown> = {
  id: "bingx-x02",
  exchange: "bingx",
  environment: "prod-vst",
  base_url: "https://open-api-vst.bingx.com",
  is_testnet: true,
  is_live_trade: true,
  live_volume_factor: 0.1,
  average_count: 1,
  positionCost: 0.1,
  api_key: "x".repeat(24),
  api_secret: "secret",
}
const mockAppSettings: Record<string, unknown> = {}
let mockBalance = "100000"

jest.mock("@/lib/redis-db", () => ({
  initRedis: jest.fn(async () => undefined),
  getRedisClient: () => mockRedis,
  getAppSettings: jest.fn(async () => mockAppSettings),
  getSettings: jest.fn(async (key: string) => key.startsWith("connection_balance:")
    ? { balance: mockBalance, is_fallback: "0" }
    : null),
  setSettings: jest.fn(async () => undefined),
  getConnection: jest.fn(async () => mockConnection),
}))

import { minimumVolumeEnforced, VolumeCalculator } from "@/lib/volume-calculator"

import { applyLiveExposureCaps, DEFAULT_LIVE_EXPOSURE_CAPS, liveExposureConfigKey } from "@/lib/live-exposure-caps"

/**
 * Stacking. Operator default (2026-12-03): no ceilings. Every Last-N lane is its own Set and opens its own order, one
 * active position per exact symbol + direction + indication + type + configuration + Set. So a symbol's exposure is
 * (qualified lanes) x (one order), where one order is the venue minimum for a factor up to 1 (the default 0.1
 * included) and factor x minimum above it, never more than 10 x the minimum. The order of a lane never depends on how
 * many lanes exist: lanes do not split or inflate each other's volume.
 */
const ETH_RULES = { quantityStep: "0.01", quantityPrecision: "2", minQuantity: "0.05", minNotionalUsdt: "5" }
const PRICE = 2000
const MIN_NOTIONAL = 0.05 * PRICE

function laneSets(count: number) {
  const rows: Array<{ setKey: string; direction: "long" | "short"; indicationType: string; avgProfitFactor: number; rowEvaluationWindow: number }> = []
  for (let index = 0; index < count; index++) {
    const config = `ETHUSDT:${["trend", "move", "auto"][index % 3]}:${index % 2 ? "long" : "short"}:c${index % 7}`
    rows.push({
      setKey: `${config}#lastn-base:l${10 + (index % 5) * 10}:s${4 * (1 + (index % 3))}p:m1p:a0`,
      direction: index % 2 ? "long" : "short",
      indicationType: ["trend", "move", "auto"][index % 3],
      avgProfitFactor: 1.1 + (index % 11) / 10,
      rowEvaluationWindow: 5 + index,
    })
  }
  return rows
}

describe("live volume stacking across last-N lanes", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockBalance = "100000"
    mockRedis.hgetall.mockImplementation(async (key: string) => key.startsWith("settings:trading_pair:") ? { ...ETH_RULES } : {})
  })

  test.each([0.1, 0.5, 1, 2, 5, 10])("factor %s: 60 lanes of one symbol each take one position of one order; the total is lanes x order", async (factor) => {
    mockConnection.live_volume_factor = factor
    const lanes = laneSets(60)
    const { kept, deferred } = applyLiveExposureCaps(lanes, DEFAULT_LIVE_EXPOSURE_CAPS)
    expect(kept).toHaveLength(60) // every lane processes and opens its own order
    expect(deferred).toHaveLength(0)
    expect(new Set(kept.map((lane) => lane.setKey)).size).toBe(60) // one position per Set, no key twice

    const order = await VolumeCalculator.calculateVolumeForConnection("bingx-x02", "ETHUSDT", PRICE, { tradeMode: "main" })
    const notional = order.finalVolume * PRICE
    expect(notional).toBeGreaterThanOrEqual(MIN_NOTIONAL - 1e-9)
    expect(notional).toBeLessThanOrEqual(MIN_NOTIONAL * 10 + 1e-9)
    if (factor <= 1) expect(order.finalVolume).toBe(0.05) // at or below 1: exactly the minimum
    else expect(notional).toBeCloseTo(MIN_NOTIONAL * factor, 6)

    // Stack = sum of the lane orders; bounded by lanes x the per-order ceiling.
    const stack = kept.length * notional
    expect(stack).toBeCloseTo(60 * notional, 6)
    expect(stack).toBeLessThanOrEqual(60 * MIN_NOTIONAL * 10 + 1e-9)
  })

  test("an operator-set per-configuration cap of 1 makes the lanes of one configuration share a position", () => {
    const lanes = laneSets(60)
    const configurations = new Set(lanes.map((lane) => liveExposureConfigKey(lane.setKey)))
    const { kept } = applyLiveExposureCaps(lanes, { ...DEFAULT_LIVE_EXPOSURE_CAPS, perConfig: 1 })
    expect(kept.length).toBe(configurations.size)
    expect(kept.length).toBeLessThan(lanes.length)
  })

  test("the order does not depend on how many lanes exist", async () => {
    mockConnection.live_volume_factor = 0.1
    const first = await VolumeCalculator.calculateVolumeForConnection("bingx-x02", "ETHUSDT", PRICE, { tradeMode: "main" })
    for (const lanes of [1, 10, 400]) {
      applyLiveExposureCaps(laneSets(lanes), DEFAULT_LIVE_EXPOSURE_CAPS)
      const again = await VolumeCalculator.calculateVolumeForConnection("bingx-x02", "ETHUSDT", PRICE, { tradeMode: "main" })
      expect(again.finalVolume).toBe(first.finalVolume)
    }
  })
})
