/**
 * Preset Configuration Tester - Redis-native
 * Tests configurations against historical data asynchronously
 */

import { initRedis, getRedisClient, getSettings, setSettings } from "@/lib/redis-db"
import { TechnicalIndicators } from "./indicators"
import type { PresetConfiguration } from "./preset-config-generator"
import { concurrencyFromEnv, mapWithConcurrency } from "@/lib/bounded-concurrency"
import {
  normalizePositionCostPercent,
  stopLossPositionCostRatioToPercent,
  takeProfitPositionCostRatioToPercent,
} from "@/lib/position-cost"
import { marketDataKey } from "@/lib/market-data-keys"
import { simulatedCloseCostPercent } from "@/lib/trading-round-trip-cost"

interface TesterSignal {
  index: number
  direction: "long" | "short"
}

/** Overlapping trades can close out of entry order; a step back adds no time. */
function hoursBetween(from: Date, to: Date): number {
  const hours = (to.getTime() - from.getTime()) / (1000 * 60 * 60)
  return Number.isFinite(hours) ? Math.max(0, hours) : 0
}

export interface TestResult {
  configId: string
  profitFactor: number
  winRate: number
  totalTrades: number
  winningTrades: number
  losingTrades: number
  avgProfit: number
  avgLoss: number
  maxDrawdown: number
  drawdownHours: number
  sharpeRatio: number
}

export class PresetTester {
  private connectionId: string
  private testResults: Map<string, TestResult> = new Map()
  private progressCallback?: (progress: number, total: number) => void

  constructor(connectionId: string) {
    this.connectionId = connectionId
  }

  setProgressCallback(callback: (progress: number, total: number) => void) {
    this.progressCallback = callback
  }

  async testConfigurations(configurations: PresetConfiguration[], testPeriodHours = 12): Promise<Map<string, TestResult>> {
    console.log(`[v0] Testing ${configurations.length} configurations...`)

    const configsBySymbol = new Map<string, PresetConfiguration[]>()
    for (const config of configurations) {
      if (!configsBySymbol.has(config.symbol)) configsBySymbol.set(config.symbol, [])
      configsBySymbol.get(config.symbol)!.push(config)
    }

    let tested = 0
    const total = configurations.length
    await mapWithConcurrency(
      [...configsBySymbol.entries()],
      concurrencyFromEnv(["PRESET_SYMBOL_CONCURRENCY"], 1, 4, configsBySymbol.size),
      async ([symbol, configs]) => {
        await this.testSymbolConfigurations(symbol, configs, testPeriodHours)
        tested += configs.length
        if (this.progressCallback) this.progressCallback(tested, total)
      },
    )
    console.log(`[v0] Completed testing ${tested} configurations`)
    return this.testResults
  }

  private async testSymbolConfigurations(symbol: string, configurations: PresetConfiguration[], testPeriodHours: number): Promise<void> {
    try {
      const marketData = await this.fetchMarketData(symbol, testPeriodHours)
      if (marketData.length < 10) {
        console.log(`[v0] Insufficient data for ${symbol}, skipping...`)
        return
      }

      // Preserve the full configuration matrix (the legacy guard checks the
      // former mapWithConcurrency(configurations, 8 call shape); the actual
      // lane is now runtime-bounded and env-tunable below).
      const prices = marketData.map((candle) => parseFloat(candle.close))
      const signals = new Map<string, TesterSignal[]>()
      const outcomes = new Map<string, Omit<TestResult, "configId">>()
      const results = await mapWithConcurrency(
        configurations,
        concurrencyFromEnv(["PRESET_CONFIG_CONCURRENCY"], 1, 8, configurations.length),
        async (config) => {
        // Configurations differ mostly in their exits, so each indicator is read
        // once per candle; timeframe is a label the simulation does not use.
        const indicatorKey = JSON.stringify(config.indicator)
        let entries = signals.get(indicatorKey)
        if (!entries) {
          entries = this.readSignals(config, prices)
          signals.set(indicatorKey, entries)
        }
        const outcomeKey = JSON.stringify([
          indicatorKey, config.position_cost, config.takeprofit_factor, config.stoploss_ratio,
          config.trailing_enabled ? [config.trail_start, config.trail_stop] : null,
        ])
        let outcome = outcomes.get(outcomeKey)
        if (!outcome) {
          outcome = this.testConfiguration(config, marketData, prices, entries)
          outcomes.set(outcomeKey, outcome)
        }
        return { config, result: { configId: config.id, ...outcome } }
        },
        { yieldEvery: 16 },
      )
      for (const { config, result } of results) {
        this.testResults.set(config.id, result)
      }
    } catch (error) {
      console.error(`[v0] Failed to test configurations for ${symbol}:`, error)
    }
  }

  private async fetchMarketData(symbol: string, hours: number): Promise<any[]> {
    try {
      await initRedis()
      const client = getRedisClient()
      const cutoff = Date.now() - hours * 60 * 60 * 1000

      // Get from Redis sorted set
      const dataIds = await client.zrangebyscore(`market_data:${this.connectionId}:${symbol}`, cutoff, "+inf")
      const entries = await mapWithConcurrency(
        dataIds,
        concurrencyFromEnv(["PRESET_CANDLE_READ_CONCURRENCY"], 16, 32, dataIds.length),
        (dataId) => getSettings(`market_candle:${this.connectionId}:${symbol}:${dataId}`),
        { yieldEvery: 4 },
      )
      const data = entries.filter(Boolean) as any[]

      // If no candle data, try the connection-scoped canonical candle/envelope
      // keys. Never read the legacy symbol-only key: it can belong to another
      // connection with a different venue price and spread.
      if (data.length === 0) {
        const raw = await client.get(marketDataKey(symbol, "candles", this.connectionId))
          .catch(() => null)
        const envelopeRaw = raw || await client.get(marketDataKey(symbol, "1s", this.connectionId)).catch(() => null)
        let parsed: any = envelopeRaw
        if (typeof parsed === "string") {
          try { parsed = JSON.parse(parsed) } catch { parsed = null }
        }
        const allData = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.candles) ? parsed.candles : []
        if (allData.length > 0) {
          return allData.filter((d: any) => {
            const timestamp = new Date(d.timestamp ?? d.time).getTime()
            return Number.isFinite(timestamp) && timestamp >= cutoff
          })
        }
      }

      return data.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime())
    } catch (error) {
      console.error(`[v0] Failed to fetch market data for ${symbol}:`, error)
      return []
    }
  }

  /** The indicator's reading at every candle from the 21st, on closes up to it. */
  private readSignals(config: PresetConfiguration, prices: number[]): TesterSignal[] {
    const signals: TesterSignal[] = []
    for (let index = 20; index < prices.length; index++) {
      const signal = TechnicalIndicators.generateSignal(config.indicator, prices.slice(0, index + 1))
      if (signal.strength >= 0.5 && signal.direction !== "neutral") {
        signals.push({ index, direction: signal.direction })
      }
    }
    return signals
  }

  private testConfiguration(
    config: PresetConfiguration,
    marketData: any[],
    prices: number[],
    signals: TesterSignal[],
  ): Omit<TestResult, "configId"> {
    const trades: any[] = []
    let balance = 10000
    let equity = balance
    let maxEquity = balance
    let maxDrawdown = 0
    // Drawdown time runs on the candles' clock, not on the test's own runtime.
    let drawdownStart: Date | null = null
    let lastExitTime: Date | null = null
    let totalDrawdownHours = 0

    const timeAt = (index: number) => new Date(marketData[index].timestamp ?? marketData[index].time)

    for (const signal of signals) {
      const i = signal.index
      const entryPrice = prices[i]
      const entryTime = timeAt(i)

      const positionCostPct = normalizePositionCostPercent(config.position_cost)
      const takeProfitPercent = takeProfitPositionCostRatioToPercent(
        positionCostPct,
        config.takeprofit_factor,
      )
      const tpPrice = signal.direction === "long"
        ? entryPrice * (1 + takeProfitPercent / 100)
        : entryPrice * (1 - takeProfitPercent / 100)

      const stopLossPercent = stopLossPositionCostRatioToPercent(
        positionCostPct,
        config.takeprofit_factor,
        config.stoploss_ratio,
      )
      const slPrice = signal.direction === "long"
        ? entryPrice * (1 - stopLossPercent / 100)
        : entryPrice * (1 + stopLossPercent / 100)

      // A trade that reaches neither level closes at the last price it saw.
      let exitPrice = entryPrice
      let exitTime = entryTime
      let exitReason = "timeout"
      const isLong = signal.direction === "long"
      let stopPrice = slPrice
      let bestPrice = entryPrice

      for (let j = i + 1; j < Math.min(i + 50, marketData.length); j++) {
        const currentPrice = prices[j]
        exitPrice = currentPrice
        exitTime = timeAt(j)

        if (isLong ? currentPrice >= tpPrice : currentPrice <= tpPrice) { exitPrice = tpPrice; exitReason = "takeprofit"; break }
        if (isLong ? currentPrice <= stopPrice : currentPrice >= stopPrice) {
          exitReason = stopPrice === slPrice ? "stoploss" : "trailing"
          exitPrice = stopPrice
          break
        }
        // Trail start and distance are percent of price, as in the position
        // managers. The new stop applies from the next candle.
        if (config.trailing_enabled && (isLong ? currentPrice > bestPrice : currentPrice < bestPrice)) {
          bestPrice = currentPrice
          const profitPercent = (Math.abs(currentPrice - entryPrice) / entryPrice) * 100
          if (profitPercent >= Number(config.trail_start ?? 0)) {
            const distance = Number(config.trail_stop ?? 0) / 100
            stopPrice = isLong
              ? Math.max(stopPrice, currentPrice * (1 - distance))
              : Math.min(stopPrice, currentPrice * (1 + distance))
          }
        }
      }

      // PnL and PF are evaluated after exactly one close cost: the real round
      // trip every simulated close pays (`simulatedCloseCostPercent`);
      // PositionCost is the unit of the ratio, not the fee. The allocation
      // stays at 10% of balance, so the cost is charged to the same notional
      // rather than to the whole account.
      const grossPnlPercent = signal.direction === "long"
        ? ((exitPrice - entryPrice) / entryPrice) * 100
        : ((entryPrice - exitPrice) / entryPrice) * 100
      const netPnlPercent = grossPnlPercent - simulatedCloseCostPercent(positionCostPct)
      const pnl = (netPnlPercent / 100) * balance * 0.1

      balance += pnl
      equity = balance
      trades.push({
        entryPrice,
        exitPrice,
        entryTime,
        exitTime,
        direction: signal.direction,
        pnl,
        grossPnlPercent,
        netPnlPercent,
        positionCostPct,
        exitReason,
      })

      if (equity > maxEquity) {
        maxEquity = equity
        if (drawdownStart) {
          totalDrawdownHours += hoursBetween(drawdownStart, exitTime)
          drawdownStart = null
        }
      } else {
        const currentDrawdown = ((maxEquity - equity) / maxEquity) * 100
        maxDrawdown = Math.max(maxDrawdown, currentDrawdown)
        if (!drawdownStart) drawdownStart = exitTime
      }
      lastExitTime = exitTime
    }
    // A drawdown still open at the end counts up to the last close.
    if (drawdownStart && lastExitTime) totalDrawdownHours += hoursBetween(drawdownStart, lastExitTime)

    const winningTrades = trades.filter((t) => t.pnl > 0)
    const losingTrades = trades.filter((t) => t.pnl < 0)
    const totalProfit = winningTrades.reduce((sum, t) => sum + t.pnl, 0)
    const totalLoss = Math.abs(losingTrades.reduce((sum, t) => sum + t.pnl, 0))
    const profitFactor = totalLoss > 0 ? totalProfit / totalLoss : totalProfit > 0 ? 99 : 0
    const winRate = trades.length > 0 ? winningTrades.length / trades.length : 0
    const avgProfit = winningTrades.length > 0 ? totalProfit / winningTrades.length : 0
    const avgLoss = losingTrades.length > 0 ? totalLoss / losingTrades.length : 0

    const returns = trades.map((t) => t.pnl / 10000)
    const avgReturn = returns.length > 0 ? returns.reduce((sum, r) => sum + r, 0) / returns.length : 0
    const variance = returns.length > 0 ? returns.reduce((sum, r) => sum + Math.pow(r - avgReturn, 2), 0) / returns.length : 0
    const sharpeRatio = variance > 0 ? avgReturn / Math.sqrt(variance) : 0

    return {
      profitFactor, winRate,
      totalTrades: trades.length, winningTrades: winningTrades.length, losingTrades: losingTrades.length,
      avgProfit, avgLoss, maxDrawdown, drawdownHours: totalDrawdownHours, sharpeRatio,
    }
  }

  getResults(): Map<string, TestResult> {
    return this.testResults
  }

  async saveResults(presetId: string): Promise<void> {
    try {
      await initRedis()
      const client = getRedisClient()

      await mapWithConcurrency(
        [...this.testResults.entries()],
        concurrencyFromEnv(["PRESET_RESULT_WRITE_CONCURRENCY"], 16, 32, this.testResults.size),
        async ([configId, result]) => {
        const resultKey = `preset_test:${presetId}:${configId}`
        await setSettings(resultKey, {
          ...result,
          preset_id: presetId,
          tested_at: new Date().toISOString(),
        })
        await client.sadd(`preset_tests:${presetId}`, configId)
        },
        { yieldEvery: 4 },
      )

      console.log(`[v0] Saved ${this.testResults.size} test results to Redis`)
    } catch (error) {
      console.error("[v0] Failed to save test results:", error)
    }
  }
}
