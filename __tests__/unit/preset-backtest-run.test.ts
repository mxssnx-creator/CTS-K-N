import { NextRequest } from "next/server"

let mockId = 0
jest.mock("nanoid", () => ({ nanoid: () => `bt-${++mockId}` }))

import { GET as RESULTS } from "@/app/api/backtest-results/route"
import { GET as ACTIVE_CONFIGS } from "@/app/api/presets/[id]/active-configs/route"
import { POST as RUN } from "@/app/api/presets/[id]/backtest/route"
import { POST as TEST } from "@/app/api/presets/[id]/test/route"
import { POST as CREATE } from "@/app/api/presets/route"
import { BacktestEngine } from "@/lib/backtest-engine"
import { marketDataKey } from "@/lib/market-data-keys"
import { PresetConfigGenerator } from "@/lib/preset-config-generator"
import { PresetTester } from "@/lib/preset-tester"
import { getRedisClient, initRedis } from "@/lib/redis-db"

const connectionId = "backtest-conn"
const minute = 60_000
const post = (body: unknown) => new NextRequest("http://localhost/api", { method: "POST", body: JSON.stringify(body) })
const params = (id: string) => ({ params: Promise.resolve({ id }) })

async function finished(presetId: string): Promise<any> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const rows = await (await RESULTS(new NextRequest(`http://localhost/api?presetId=${presetId}`))).json()
    if (rows[0] && rows[0].status !== "running") return rows[0]
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error("backtest did not finish")
}

async function storeCandles(symbol: string, count = 600) {
  const start = Date.now() - count * minute
  const candles = Array.from({ length: count }, (_, index) => ({
    timestamp: start + index * minute,
    close: 100 + 4 * Math.sin(index / 8) + index * 0.002,
  }))
  await (getRedisClient() as any).set(marketDataKey(symbol, "candles", connectionId), JSON.stringify(candles))
}

describe("preset backtest and test", () => {
  let presetId = ""
  beforeAll(async () => {
    await initRedis()
    jest.spyOn(console, "log").mockImplementation(() => undefined)
    jest.spyOn(console, "error").mockImplementation(() => undefined)
    const client = getRedisClient() as any
    await client.hset(`connection:${connectionId}`, {
      id: connectionId, name: "BT", exchange: "bingx", active_symbols: JSON.stringify(["BTCUSDT"]),
    })
    await client.sadd("connections", connectionId)
    presetId = (await (await CREATE(post({
      name: "BT", takeprofit_steps: [5, 10], stoploss_ratios: [0.5, 1], trail_starts: [0.3], trail_stops: [0.1],
    }))).json()).id
  })
  afterAll(() => jest.restoreAllMocks())

  test("fails with a reason when there are no candles, instead of staying in progress", async () => {
    const response = await RUN(post({ connection_id: connectionId, period_days: 1 }), params(presetId))
    expect(response.status).toBe(201)
    expect(await finished(presetId)).toMatchObject({ status: "failed", error_message: expect.stringContaining("No stored candles") })
  })

  test("runs on the connection's candles and stores typed results", async () => {
    await storeCandles("BTCUSDT")
    await new Promise((resolve) => setTimeout(resolve, 5))
    const { backtest_id } = await (await RUN(post({ connection_id: connectionId, period_days: 1 }), params(presetId))).json()
    const result = await finished(presetId)
    expect(result).toMatchObject({ id: backtest_id, status: "completed", symbols: ["BTCUSDT"], tested_symbols: ["BTCUSDT"] })
    expect(result.total_trades).toBeGreaterThan(0)
    expect(result.winning_trades + result.losing_trades).toBeLessThanOrEqual(result.total_trades)
    for (const field of ["win_rate", "net_profit", "max_drawdown", "avg_trade_duration_minutes", "sharpe_ratio"]) {
      expect(typeof result[field]).toBe("number")
    }
  })

  test("rejects an unknown connection and an impossible period", async () => {
    expect((await RUN(post({ connection_id: "nope" }), params(presetId))).status).toBe(400)
    expect((await RUN(post({ connection_id: connectionId, period_days: -3 }), params(presetId))).status).toBe(400)
  })

  test("a trailing stop starts and follows in percent of price", () => {
    const engine = new BacktestEngine("p", "c", new Date(0), new Date(1), [])
    const prices = [100, 100.5, 101, 100.7]
    const trade = (engine as any).simulateTrade(
      "BTCUSDT",
      prices.map((price, index) => ({ price, timestamp: index * minute })),
      0,
      { takeprofit_factor: 100, stoploss_ratio: 1, trailing_enabled: true, trail_start: 0.3, trail_stop: 0.2, position_timeout_hours: 1 },
    )
    expect(trade.exit_price).toBeCloseTo(101 * 0.998, 10)
  })

  test("the preset test keeps its valid configurations readable", async () => {
    const generate = jest.spyOn(PresetConfigGenerator, "generateIndicatorConfigs")
      .mockReturnValue([{ type: "rsi", params: { period: 7, oversold: 30, overbought: 70 } } as any])
    const filter = jest.spyOn(PresetConfigGenerator, "filterValidConfigurations")
      .mockImplementationOnce((configurations) => configurations.slice(0, 2))
      .mockImplementationOnce((configurations) => configurations.slice(1, 2))
    const run = () => TEST(new Request("http://localhost", {
      method: "POST", body: JSON.stringify({ connectionId, symbols: ["BTCUSDT"] }),
    }), params(presetId))
    const active = async () => (await ACTIVE_CONFIGS(new Request(`http://localhost/api?connectionId=${connectionId}`), params(presetId))).json()

    expect(await (await run()).json()).toMatchObject({ success: true, validConfigurations: 2 })
    expect(await active()).toEqual(expect.arrayContaining([
      expect.objectContaining({ config_id: "config_0", is_active: true, indicator_params: { period: 7, oversold: 30, overbought: 70 } }),
      expect.objectContaining({ config_id: "config_1", trailing_enabled: true, trail_start: 0.3 }),
    ]))
    await run()
    expect((await active()).map((config: any) => config.config_id)).toEqual(["config_1"])
    generate.mockRestore()
    filter.mockRestore()
  })
})

describe("preset tester", () => {
  const base = { id: "a", symbol: "S", timeframe: "4h", takeprofit_factor: 20, stoploss_ratio: 1, trailing_enabled: false, position_cost: 0.1, indicator: { type: "rsi", params: {} } } as any
  const candles = (closes: number[]) => closes.map((close, index) => ({ close, timestamp: index * 60 * minute }))
  const run = (config: any, closes: number[], signals: any[]) =>
    (new PresetTester("c") as any).testConfiguration(config, candles(closes), closes, signals)

  test("a timed-out trade closes at the last price and drawdown runs on candle time", () => {
    const closes = [100, 100.5, 100.5, 99.5, 99.5]
    const [win] = [run(base, closes.slice(0, 3), [{ index: 0, direction: "long" }])]
    expect(win).toMatchObject({ winningTrades: 1, totalTrades: 1 })
    const loss = run(base, closes, [{ index: 2, direction: "long" }, { index: 3, direction: "long" }])
    expect(loss.losingTrades).toBe(2)
    // Hourly candles: the first loss closes at hour 1, the second at hour 3.
    const underwater = run(base, [100, 97, 97, 94], [{ index: 0, direction: "long" }, { index: 2, direction: "long" }])
    expect(underwater.drawdownHours).toBe(2)
  })

  test("trailing changes the outcome of a trade that turns back", () => {
    const closes = [100, 101, 101.5, 100.9, 100.2, 99.9]
    const signals = [{ index: 0, direction: "long" }]
    const plain = run(base, closes, signals)
    const trailing = run({ ...base, trailing_enabled: true, trail_start: 0.6, trail_stop: 0.3 }, closes, signals)
    expect(plain.losingTrades).toBe(1)
    expect(trailing.winningTrades).toBe(1)
  })
})
