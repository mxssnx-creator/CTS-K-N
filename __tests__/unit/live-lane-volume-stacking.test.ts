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
 * Stacking bound. Many last-N lanes of one symbol and several configurations compete for the same live slot.
 * Operator default (2026-12-03): no limit per symbol, direction or indication, ONE active position for each exact
 * symbol + direction + indication + type + configuration. Lanes of a configuration share that one position, so a
 * symbol holds at most one order per DISTINCT configuration, never one per lane. Every order is the venue minimum
 * for a factor up to 1 (the default 0.1 included) and at most 10 x the minimum above it.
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

  test.each([0.1, 0.5, 1, 2, 5, 10])("factor %s: 60 lanes on one symbol stack to one order per distinct configuration, order within [min, 10 x min]", async (factor) => {
    mockConnection.live_volume_factor = factor
    const lanes = laneSets(60)
    const configurations = new Set(lanes.map((lane) => liveExposureConfigKey(lane.setKey)))
    const { kept } = applyLiveExposureCaps(lanes, DEFAULT_LIVE_EXPOSURE_CAPS)
    expect(kept.length).toBe(configurations.size) // unrestricted per symbol: every configuration takes its one position
    expect(kept.length).toBeLessThan(lanes.length) // ...and lanes of one configuration never add a second
    expect(new Set(kept.map((lane) => liveExposureConfigKey(lane.setKey))).size).toBe(kept.length)

    const order = await VolumeCalculator.calculateVolumeForConnection("bingx-x02", "ETHUSDT", PRICE, { tradeMode: "main" })
    const notional = order.finalVolume * PRICE
    expect(notional).toBeGreaterThanOrEqual(MIN_NOTIONAL - 1e-9)
    expect(notional).toBeLessThanOrEqual(MIN_NOTIONAL * 10 + 1e-9)
    if (factor <= 1) expect(order.finalVolume).toBe(0.05) // at or below 1: exactly the minimum, whatever the lane count
    else expect(notional).toBeCloseTo(MIN_NOTIONAL * factor, 6)

    // Total exposure of the symbol = configurations x one order; it does not grow with the number of lanes.
    expect(kept.length * notional).toBeLessThanOrEqual(configurations.size * MIN_NOTIONAL * Math.max(1, factor) + 1e-9)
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
