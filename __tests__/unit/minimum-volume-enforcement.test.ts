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
  live_volume_factor: 10,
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

/**
 * "Enforce min vol quantity and adjust to min min": with Minimum Volume
 * Enforcement on (the default) every live order is sized at the venue's
 * smallest executable quantity; Block/DCA legs keep their ratio to it.
 */
const ETH_RULES = { quantityStep: "0.01", quantityPrecision: "2", minQuantity: "0.05", minNotionalUsdt: "5" }

describe("minimum volume enforcement", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    // 0.1 is the default and the authorised size: the venue minimum. Tests that
    // exercise a raised factor set it themselves.
    mockConnection.live_volume_factor = 0.1
    mockBalance = "100000"
    for (const key of Object.keys(mockAppSettings)) delete mockAppSettings[key]
    mockRedis.hgetall.mockImplementation(async (key: string) => key.startsWith("settings:trading_pair:") ? { ...ETH_RULES } : {})
  })

  test("the setting is on unless explicitly switched off", () => {
    expect(minimumVolumeEnforced({})).toBe(true)
    expect(minimumVolumeEnforced({ min_volume_enforcement: true })).toBe(true)
    expect(minimumVolumeEnforced({ min_volume_enforcement: "true" })).toBe(true)
    expect(minimumVolumeEnforced({ min_volume_enforcement: false })).toBe(false)
    expect(minimumVolumeEnforced({ min_volume_enforcement: "false" })).toBe(false)
  })

  test("a live order is sized at the venue minimum read from the stored contract (camelCase minQuantity)", async () => {
    const result = await VolumeCalculator.calculateVolumeForConnection("bingx-x02", "ETHUSDT", 2000, { tradeMode: "main" })
    // 0.05 ETH (= 100 USD) is the venue minimum quantity; PositionCost sizing alone would be far larger.
    expect(result.finalVolume).toBe(0.05)
    expect(result.exchangeMinQuantity).toBe(0.05)
    expect(result.adjustmentReason).toContain("minimum volume enforcement")
  })

  test("a minimum the venue enforced in a 101400 rejection outranks the contract", async () => {
    mockRedis.hgetall.mockImplementation(async (key: string) => key.startsWith("settings:trading_pair:")
      ? { ...ETH_RULES, minQuantityObserved: "0.08" } : {})
    const result = await VolumeCalculator.calculateVolumeForConnection("bingx-x02", "ETHUSDT", 2000, { tradeMode: "main" })
    expect(result.finalVolume).toBe(0.08)
  })

  test("a minimum notional above the minimum quantity sets the smallest order", async () => {
    mockRedis.hgetall.mockImplementation(async (key: string) => key.startsWith("settings:trading_pair:")
      ? { quantityStep: "1", quantityPrecision: "0", minQuantity: "1", minNotionalUsdt: "5" } : {})
    // 1 DOGE at 0.2 USD is 0.2 USD; the 5 USD minimum notional needs 25 DOGE.
    const result = await VolumeCalculator.calculateVolumeForConnection("bingx-x02", "DOGEUSDT", 0.2, { tradeMode: "main" })
    expect(result.finalVolume).toBe(25)
  })

  test("Block/DCA legs keep their ratio to the minimum", async () => {
    const leg = await VolumeCalculator.calculateVolumeForConnection("bingx-x02", "ETHUSDT", 2000, { tradeMode: "main", sizeMultiplier: 2 })
    expect(leg.finalVolume).toBe(0.1)
    const smallLeg = await VolumeCalculator.calculateVolumeForConnection("bingx-x02", "ETHUSDT", 2000, { tradeMode: "main", sizeMultiplier: 0.5 })
    // Never below the venue minimum.
    expect(smallLeg.finalVolume).toBe(0.05)
  })

  test("switched off, PositionCost sizing applies as before", async () => {
    mockAppSettings.min_volume_enforcement = false
    mockConnection.live_volume_factor = 10
    const result = await VolumeCalculator.calculateVolumeForConnection("bingx-x02", "ETHUSDT", 2000, { tradeMode: "main" })
    // 100,000 x 0.1% x 10 (volume factor) x 1 (system factor) = 1,000 USD = 0.5 ETH.
    // The ordinary ceiling matches the channel-factor maximum, so 10x is not clipped.
    expect(result.finalVolume).toBe(0.5)
  })

  test("strategy (pseudo) sizing without a trade mode is not affected", async () => {
    const result = await VolumeCalculator.calculateVolumeForConnection("bingx-x02", "ETHUSDT", 2000, {})
    expect(result.adjustmentReason ?? "").not.toContain("minimum volume enforcement")
  })
})

/**
 * Operator instruction 2026-12-03: "update x01 live to affect vol factor.. it still set minimal".
 *
 * The lock sized every order at the venue minimum whatever the factor was, and
 * without the lock the factor multiplied the PositionCost budget (balance x
 * PositionCost % / positionsAverage), which is below the venue minimum on a
 * small wallet for every factor in [0.1, 10]. Now the minimum is the BASE order:
 * a factor up to 1 (0.1 is the default) is that order, a higher factor scales it
 * inside the ordinary ceiling.
 */
describe("the live volume factor scales the minimum order", () => {
  const MAINNET = { id: "bingx-x01", environment: "prod-live", base_url: "https://open-api.bingx.com", is_testnet: false }
  const VST = { id: mockConnection.id, environment: mockConnection.environment, base_url: mockConnection.base_url, is_testnet: mockConnection.is_testnet }

  beforeEach(() => {
    jest.clearAllMocks()
    Object.assign(mockConnection, VST, { live_volume_factor: 0.1, average_count: 1, positionCost: 0.1 })
    delete mockConnection.signal_volume_factor
    mockBalance = "100000"
    for (const key of Object.keys(mockAppSettings)) delete mockAppSettings[key]
    mockRedis.hgetall.mockImplementation(async (key: string) => key.startsWith("settings:trading_pair:") ? { ...ETH_RULES } : {})
  })
  afterAll(() => { Object.assign(mockConnection, VST) })

  const size = (options: Record<string, unknown> = {}, symbol = "ETHUSDT", price = 2000) =>
    VolumeCalculator.calculateVolumeForConnection(String(mockConnection.id), symbol, price, { tradeMode: "main", ...options })

  test.each([
    [0.1, 0.05], [0.5, 0.05], [1, 0.05], [2, 0.1], [5, 0.25], [10, 0.5],
  ])("lock on: a live volume factor of %p sizes the order at %p ETH (minimum x factor, never below it)", async (factor, expected) => {
    mockConnection.live_volume_factor = factor
    const result = await size()
    expect(result.finalVolume).toBeCloseTo(expected, 8)
    expect(result.exchangeMinQuantity).toBeCloseTo(0.05, 8)
    if (factor > 1) expect(result.adjustmentReason).toContain(`x${factor.toFixed(2)} volume factor`)
  })

  test("the executed size never falls when the factor rises", async () => {
    const sizes: number[] = []
    for (const factor of [0.1, 0.3, 0.7, 1, 1.5, 2, 3, 5, 7.5, 10]) {
      mockConnection.live_volume_factor = factor
      sizes.push((await size()).finalVolume)
    }
    for (let i = 1; i < sizes.length; i++) expect(sizes[i]).toBeGreaterThanOrEqual(sizes[i - 1])
    expect(sizes[sizes.length - 1]).toBeGreaterThan(sizes[0])
  })

  test("the factor composes with a Block/DCA variant, inside the ordinary 10x ceiling", async () => {
    mockConnection.live_volume_factor = 2
    expect((await size({ sizeMultiplier: 2 })).finalVolume).toBeCloseTo(0.2, 8)
    mockConnection.live_volume_factor = 10
    // 10 x 2 = 20x asked for; the ceiling is 10x the 0.05 ETH minimum.
    const capped = await size({ sizeMultiplier: 2 })
    expect(capped.finalVolume).toBeCloseTo(0.5, 8)
    expect(capped.volumeUsd).toBeLessThanOrEqual((capped.maxExecutionNotionalUsd as number) + 1e-8)
  })

  test("Signal orders compose the Signal factor with the channel factor; other indications ignore it", async () => {
    mockConnection.live_volume_factor = 2
    mockConnection.signal_volume_factor = 3
    expect((await size({ indicationType: "signal" })).finalVolume).toBeCloseTo(0.3, 8)
    expect((await size({ indicationType: "direction" })).finalVolume).toBeCloseTo(0.1, 8)
  })

  test("a strategy ratio is not part of the minimum anchor: the default factor stays the minimum", async () => {
    const result = await size({ relationalVolumeMultiplierOverride: 3 })
    expect(result.finalVolume).toBeCloseTo(0.05, 8)
  })

  test("strategy (pseudo) sizing carries no operator factor", async () => {
    mockConnection.live_volume_factor = 10
    const result = await VolumeCalculator.calculateVolumeForConnection(String(mockConnection.id), "ETHUSDT", 2000, {})
    expect(result.adjustmentReason ?? "").not.toContain("volume factor")
  })

  describe("X01 mainnet, a 32 USDT wallet (PositionCost 0.1 %: the budget is 0.032 USD, far under the 5 USD floor)", () => {
    beforeEach(() => {
      Object.assign(mockConnection, MAINNET)
      mockBalance = "32"
    })

    test.each([
      ["on", true], ["off", false],
    ])("lock %s: the default factor is the minimum order and a raised factor reaches the venue", async (_label, locked) => {
      mockAppSettings.min_volume_enforcement = locked
      mockConnection.live_volume_factor = 0.1
      const minimum = await size()
      expect(minimum.finalVolume).toBeCloseTo(0.05, 8)
      expect(minimum.volumeUsd).toBeCloseTo(100, 6)

      mockConnection.live_volume_factor = 10
      const scaled = await size()
      expect(scaled.finalVolume).toBeCloseTo(0.5, 8)
      expect(scaled.volumeUsd).toBeCloseTo(1000, 6)
      // The ordinary ceiling is the factor maximum times the base order, nothing above it.
      expect(scaled.maxExecutionNotionalUsd).toBeCloseTo(1000, 6)
    })

    test("a wallet that cannot post the margin of even one minimum order stays blocked, whatever the factor", async () => {
      mockBalance = "0.1"
      mockConnection.live_volume_factor = 10
      const result = await size()
      expect(result.finalVolume).toBe(0)
      expect(result.adjustmentReason).toContain("below the executable minimum")
    })
  })

  test("Prod-VST keeps its balance x PositionCost allowance: a small virtual account is blocked, not given a synthetic minimum", async () => {
    mockBalance = "32"
    mockConnection.live_volume_factor = 10
    const result = await size()
    expect(result.finalVolume).toBe(0)
  })
})

describe("a 101400 minimum is kept where it is read", () => {
  const source = require("node:fs").readFileSync(require("node:path").join(process.cwd(), "lib/trade-engine/stages/live-stage.ts"), "utf8") as string

  test("the correction writes the trading-pair hash, not a prefixed settings key", () => {
    expect(source).toContain("await rememberVenueMinimumQuantity(realPosition.symbol, connectionId, minQty)")
    expect(source).not.toContain("setSettings(tradingPairKey(")
    expect(source).toContain("minQuantityObserved: String(minQuantity)")
  })

  test("the live instrument rules and the contract refresh honour the observed minimum", () => {
    expect(source).toContain("const observedMinimum = firstFinitePositive(source.minQuantityObserved)")
    expect(source).toContain("minQuantity: Math.max(fetched.minQuantity, firstFinitePositive(stored.minQuantityObserved) || 0)")
  })
})
