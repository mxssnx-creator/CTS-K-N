/**
 * Backtesting Engine
 * Evaluates preset strategies using historical data with profit factor and drawdown metrics
 */

import { getConnection, getRedisClient, initRedis } from "@/lib/redis-db"
import { sql } from "@/lib/db"
import { resolveCanonicalSymbols } from "@/lib/connection-symbols"
import { marketDataKey } from "@/lib/market-data-keys"
import { parsePresetRow } from "@/lib/preset-rows"
import { calculateSignedResultR } from "@/lib/profit-factor"
import { simulatedCloseCostPercent } from "@/lib/trading-round-trip-cost"
import {
  normalizePositionCostPercent,
  stopLossPositionCostRatioToPercent,
  takeProfitPositionCostRatioToPercent,
} from "@/lib/position-cost"

interface BacktestCandle {
  symbol: string
  price: number
  timestamp: number
}

const MINUTE_MS = 60_000
/** The stored result, one hash per run; `/api/backtest-results` lists them. */
const resultKey = (backtestId: string) => `backtest_result:${backtestId}`
const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve))

export class BacktestInputError extends Error {}

interface BacktestTrade {
  symbol: string
  side: "long" | "short"
  entry_price: number
  exit_price: number
  entry_time: Date
  exit_time: Date
  profit_loss: number
  gross_profit_loss: number
  /** PositionCost in price units: the R unit and per-trade risk budget. */
  position_cost: number
  /** What the close paid (the real round trip) in price units; profit_loss is net of it. */
  close_cost?: number
  signedResultR: number
  profit_factor: number
  signed_result_r: number
  profit_factor_kind: "signed_result_r"
  strategy_config: any
}

interface DrawdownPeriod {
  start: Date
  end: Date
  duration_hours: number
  max_drawdown_percent: number
}

export class BacktestEngine {
  private presetId: string
  private connectionId: string
  private startDate: Date
  private endDate: Date
  private symbols: string[]

  constructor(presetId: string, connectionId: string, startDate: Date, endDate: Date, symbols: string[]) {
    this.presetId = presetId
    this.connectionId = connectionId
    this.startDate = startDate
    this.endDate = endDate
    this.symbols = symbols
  }

  /**
   * Run backtest for preset
   */
  async runBacktest(): Promise<string> {
    const backtestId = `${this.presetId}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`
    await this.writeResult(backtestId, {
      id: backtestId,
      preset_id: this.presetId,
      connection_id: this.connectionId,
      start_date: this.startDate.toISOString(),
      end_date: this.endDate.toISOString(),
      symbols: this.symbols,
      status: "running",
      created_at: new Date().toISOString(),
    })

    // The caller polls the stored result, so the run continues after this returns.
    this.executeBacktest(backtestId).catch(async (error) => {
      console.error(`[v0] Backtest ${backtestId} failed:`, error)
      await this.writeResult(backtestId, {
        status: "failed",
        error_message: error instanceof Error ? error.message : String(error),
        completed_at: new Date().toISOString(),
      }).catch((writeError) => console.error("[v0] Failed to store the backtest failure:", writeError))
    })

    return backtestId
  }

  private async writeResult(backtestId: string, values: Record<string, unknown>): Promise<void> {
    const row = Object.fromEntries(Object.entries({ ...values, updated_at: new Date().toISOString() })
      .map(([field, value]) => [field, typeof value === "object" ? JSON.stringify(value) : String(value)]))
    await (getRedisClient() as any).hset(resultKey(backtestId), row)
  }

  /**
   * Execute backtest
   */
  private async executeBacktest(backtestId: string): Promise<void> {
    const [row] = await sql`
      SELECT * FROM presets WHERE id = ${this.presetId}
    `
    if (!row) throw new Error("Preset not found")

    const marketData = await this.getHistoricalMarketData()
    if (marketData.size === 0) {
      throw new Error("No stored candles for this connection's symbols in the requested period")
    }

    const trades = await this.simulateTrades(parsePresetRow(row), marketData)
    const metrics = this.calculateMetrics(trades)

    await this.writeResult(backtestId, {
      total_trades: metrics.totalTrades,
      winning_trades: metrics.winningTrades,
      losing_trades: metrics.losingTrades,
      win_rate: metrics.winRate,
      total_profit: metrics.totalProfit,
      total_loss: metrics.totalLoss,
      net_profit: metrics.netProfit,
      profit_factor: metrics.profitFactor,
      max_drawdown: metrics.maxDrawdown,
      max_drawdown_duration_hours: metrics.maxDrawdownDuration,
      avg_drawdown: metrics.avgDrawdown,
      avg_win: metrics.avgWin,
      avg_loss: metrics.avgLoss,
      largest_win: metrics.largestWin,
      largest_loss: metrics.largestLoss,
      avg_trade_duration_minutes: metrics.avgTradeDuration,
      sharpe_ratio: metrics.sharpeRatio,
      sortino_ratio: metrics.sortinoRatio,
      tested_symbols: [...marketData.keys()],
      tested_from: new Date(Math.min(...[...marketData.values()].map((candles) => candles[0].timestamp))).toISOString(),
      status: "completed",
      completed_at: new Date().toISOString(),
    })
    console.log(`[v0] Backtest ${backtestId} completed with ${metrics.totalTrades} trades`)
  }

  /**
   * The connection's stored candles in the requested period, as the last price
   * of each minute (the simulation counts one data point per minute). Symbols
   * without candles are left out.
   */
  private async getHistoricalMarketData(): Promise<Map<string, BacktestCandle[]>> {
    const client = getRedisClient()
    const from = this.startDate.getTime()
    const to = this.endDate.getTime()
    const bySymbol = new Map<string, BacktestCandle[]>()

    for (const symbol of this.symbols) {
      const raw = await client.get(marketDataKey(symbol, "candles", this.connectionId))
      if (!raw) continue
      const candles: unknown = JSON.parse(raw)
      if (!Array.isArray(candles)) continue

      const minutes = new Map<number, BacktestCandle>()
      for (const candle of candles) {
        const time = Number(candle?.timestamp ?? candle?.time)
        const timestamp = time > 0 && time < 100_000_000_000 ? time * 1000 : time
        const price = Number(candle?.close ?? candle?.price)
        if (!(timestamp >= from && timestamp <= to) || !(price > 0)) continue
        const minute = Math.floor(timestamp / MINUTE_MS)
        const previous = minutes.get(minute)
        if (!previous || timestamp >= previous.timestamp) minutes.set(minute, { symbol, price, timestamp })
      }
      if (minutes.size > 0) {
        bySymbol.set(symbol, [...minutes.values()].sort((left, right) => left.timestamp - right.timestamp))
      }
    }
    return bySymbol
  }

  /**
   * Simulate trades based on preset strategies
   */
  private async simulateTrades(preset: any, marketData: Map<string, BacktestCandle[]>): Promise<BacktestTrade[]> {
    const trades: BacktestTrade[] = []
    const strategies = this.generateStrategyCombinations(preset)

    for (const [symbol, candles] of marketData) {
      // The entry rule reads prices only, so every strategy shares it.
      const entries = candles.map((_, index) => this.checkEntrySignal(candles, index))
      let sinceYield = 0
      for (const strategy of strategies) {
        for (let i = 0; i < candles.length - 1; i++) {
          if (!entries[i]) continue
          const trade = this.simulateTrade(symbol, candles, i, strategy)
          if (trade) trades.push(trade)
          // Skip ahead to avoid overlapping trades
          i += Math.floor(strategy.position_timeout_hours * 60)
        }
        if (++sinceYield % 16 === 0) await yieldToEventLoop()
      }
    }

    return trades
  }

  /**
   * Generate strategy combinations from preset
   */
  private generateStrategyCombinations(preset: any): any[] {
    const strategies: any[] = []

    // Generate combinations of TP/SL/Trailing
    for (const tpStep of preset.takeprofit_steps) {
      for (const slRatio of preset.stoploss_ratios) {
        // Without trailing
        strategies.push({
          takeprofit_factor: tpStep,
          stoploss_ratio: slRatio,
          trailing_enabled: false,
          position_timeout_hours: 2,
        })

        // With trailing (if enabled)
        if (preset.trailing_enabled) {
          for (const trailStart of preset.trail_starts) {
            for (const trailStop of preset.trail_stops) {
              strategies.push({
                takeprofit_factor: tpStep,
                stoploss_ratio: slRatio,
                trailing_enabled: true,
                trail_start: trailStart,
                trail_stop: trailStop,
                position_timeout_hours: 2,
              })
            }
          }
        }
      }
    }

    return strategies
  }

  /**
   * Check for entry signal (simplified)
   */
  private checkEntrySignal(marketData: any[], index: number): boolean {
    // Simplified entry logic - in production, use actual indication calculations
    if (index < 10) return false

    const recentPrices = marketData.slice(index - 10, index).map((d) => d.price)
    const currentPrice = marketData[index].price

    // Simple momentum check
    const avgPrice = recentPrices.reduce((sum, p) => sum + p, 0) / recentPrices.length
    const priceChange = (currentPrice - avgPrice) / avgPrice

    // A historical test must be reproducible: sampling entries with
    // Math.random made the same candles produce a different PF, drawdown and
    // valid-set count every run.  The momentum threshold itself is the entry
    // rule, while the loop's timeout skip bounds resulting work.
    return Math.abs(priceChange) > 0.01
  }

  private inferEntrySide(marketData: any[], entryIndex: number): "long" | "short" {
    const current = Number(marketData[entryIndex]?.price)
    const previous = Number(marketData[Math.max(0, entryIndex - 1)]?.price)
    // An up-momentum signal enters long and a down-momentum signal enters
    // short. Equal/invalid samples use long deterministically rather than a
    // random coin flip.
    return Number.isFinite(current) && Number.isFinite(previous) && current < previous
      ? "short"
      : "long"
  }

  /**
   * Simulate a single trade
   */
  private simulateTrade(symbol: string, marketData: any[], entryIndex: number, strategy: any): BacktestTrade | null {
    const entryPrice = marketData[entryIndex].price
    const entryTime = new Date(marketData[entryIndex].timestamp)
    const side = this.inferEntrySide(marketData, entryIndex)
    const positionCostPct = this.getPositionCostPct(strategy)

    // Config-set TP/SL values are PositionCost-relative axes.  Do not treat a
    // fresh factor of 5 as a literal 5% move: at the default 0.10% cost it is
    // a 0.50% gross TP and its configured SL is scaled from the same basis.
    const takeProfitPercent = takeProfitPositionCostRatioToPercent(
      positionCostPct,
      strategy.takeprofit_factor,
    )
    const tpPrice =
      side === "long"
        ? entryPrice * (1 + takeProfitPercent / 100)
        : entryPrice * (1 - takeProfitPercent / 100)

    const stopLossPercent = stopLossPositionCostRatioToPercent(
      positionCostPct,
      strategy.takeprofit_factor,
      strategy.stoploss_ratio,
    )
    const slPrice =
      side === "long"
        ? entryPrice * (1 - stopLossPercent / 100)
        : entryPrice * (1 + stopLossPercent / 100)

    // Simulate price movement until TP, SL, or timeout
    let exitPrice = entryPrice
    let exitTime = entryTime
    let exitReason = "timeout"
    let highestPrice = entryPrice
    let trailingStopPrice = slPrice

    const maxDuration = strategy.position_timeout_hours * 60 // minutes
    let duration = 0

    for (let i = entryIndex + 1; i < marketData.length && duration < maxDuration; i++) {
      const currentPrice = marketData[i].price
      const currentTime = new Date(marketData[i].timestamp)
      duration = (currentTime.getTime() - entryTime.getTime()) / (1000 * 60)

      // Update trailing stop if enabled (start and distance are percent of
      // price, as in the preset and exchange position managers).
      if (strategy.trailing_enabled) {
        if (side === "long" && currentPrice > highestPrice) {
          highestPrice = currentPrice
          const profitPercent = ((currentPrice - entryPrice) / entryPrice) * 100
          if (profitPercent >= strategy.trail_start) {
            trailingStopPrice = Math.max(slPrice, currentPrice * (1 - strategy.trail_stop / 100))
          }
        } else if (side === "short" && currentPrice < highestPrice) {
          highestPrice = currentPrice
          const profitPercent = ((entryPrice - currentPrice) / entryPrice) * 100
          if (profitPercent >= strategy.trail_start) {
            trailingStopPrice = Math.min(slPrice, currentPrice * (1 + strategy.trail_stop / 100))
          }
        }
      }

      // Check exit conditions
      if (side === "long") {
        if (currentPrice >= tpPrice) {
          exitPrice = tpPrice
          exitTime = currentTime
          exitReason = "takeprofit"
          break
        }
        if (currentPrice <= (strategy.trailing_enabled ? trailingStopPrice : slPrice)) {
          exitPrice = strategy.trailing_enabled ? trailingStopPrice : slPrice
          exitTime = currentTime
          exitReason = "stoploss"
          break
        }
      } else {
        if (currentPrice <= tpPrice) {
          exitPrice = tpPrice
          exitTime = currentTime
          exitReason = "takeprofit"
          break
        }
        if (currentPrice >= (strategy.trailing_enabled ? trailingStopPrice : slPrice)) {
          exitPrice = strategy.trailing_enabled ? trailingStopPrice : slPrice
          exitTime = currentTime
          exitReason = "stoploss"
          break
        }
      }

      // Update exit price for timeout
      exitPrice = currentPrice
      exitTime = currentTime
    }

    // Calculate a closed, net result.  The close pays the real round trip
    // (`simulatedCloseCostPercent`, the one cost every simulated close in the
    // engine is charged) exactly once before every PF/DDT/Sharpe input; the
    // gross number remains auditable. PositionCost stays the R unit and the
    // per-trade risk budget (`position_cost`), it is not the fee.
    const grossProfitLoss = side === "long" ? exitPrice - entryPrice : entryPrice - exitPrice
    const positionCost = entryPrice * (positionCostPct / 100)
    const chargedCostPct = simulatedCloseCostPercent(positionCostPct)
    const closeCost = entryPrice * (chargedCostPct / 100)
    const profitLoss = grossProfitLoss - closeCost
    const signedResultR = calculateSignedResultR(entryPrice, exitPrice, side, positionCostPct, chargedCostPct)

    return {
      symbol,
      side,
      entry_price: entryPrice,
      exit_price: exitPrice,
      entry_time: entryTime,
      exit_time: exitTime,
      profit_loss: profitLoss,
      gross_profit_loss: grossProfitLoss,
      position_cost: positionCost,
      close_cost: closeCost,
      signedResultR,
      // Compatibility field intentionally remains signed Result-R. Clamping
      // below-zero values erased losses and falsely reported them as neutral.
      profit_factor: signedResultR,
      signed_result_r: signedResultR,
      profit_factor_kind: "signed_result_r",
      strategy_config: strategy,
    }
  }

  private getPositionCostPct(strategy: any): number {
    const rawPositionCostPct = Number(
      strategy?.positionCostPct ??
        strategy?.position_cost_pct ??
        strategy?.position_cost ??
        strategy?.positionCost ??
        0.1,
    )

    return normalizePositionCostPercent(rawPositionCostPct)
  }

  /**
   * Calculate backtest metrics
   */
  private calculateMetrics(trades: BacktestTrade[]) {
    const totalTrades = trades.length
    const winningTrades = trades.filter((t) => t.profit_loss > 0).length
    const losingTrades = trades.filter((t) => t.profit_loss < 0).length
    const flatTrades = totalTrades - winningTrades - losingTrades
    const decidedTrades = winningTrades + losingTrades
    const winRate = decidedTrades > 0 ? (winningTrades / decidedTrades) * 100 : 0

    const totalProfit = trades.filter((t) => t.signedResultR > 0).reduce((sum, t) => sum + t.signedResultR, 0)
    const totalLoss = Math.abs(trades.filter((t) => t.signedResultR < 0).reduce((sum, t) => sum + t.signedResultR, 0))
    const netProfit = totalProfit - totalLoss
    
    // Both positive and negative R results are already net of one close cost;
    // adding costs again here would double-charge every closed position.
    const profitFactor = totalLoss > 0 ? totalProfit / totalLoss : totalProfit > 0 ? 999 : 0

    const avgWin = winningTrades > 0 ? totalProfit / winningTrades : 0
    const avgLoss = losingTrades > 0 ? totalLoss / losingTrades : 0
    const largestWin = trades.length > 0 ? trades.reduce((largest, t) => Math.max(largest, t.profit_loss), Number.NEGATIVE_INFINITY) : 0
    const largestLoss = trades.length > 0 ? trades.reduce((lowest, t) => Math.min(lowest, t.profit_loss), Number.POSITIVE_INFINITY) : 0

    const avgTradeDuration =
      trades.length > 0
        ? trades.reduce((sum, t) => sum + (t.exit_time.getTime() - t.entry_time.getTime()), 0) /
          trades.length /
          (1000 * 60)
        : 0

    // Calculate drawdown
    const drawdownMetrics = this.calculateDrawdown(trades)

    // Calculate Sharpe and Sortino ratios
    const returns = trades.map((t) => t.signedResultR)
    const avgReturn = returns.length > 0
      ? returns.reduce((sum, r) => sum + r, 0) / returns.length
      : 0
    const stdDev = returns.length > 0
      ? Math.sqrt(returns.reduce((sum, r) => sum + Math.pow(r - avgReturn, 2), 0) / returns.length)
      : 0
    const sharpeRatio = stdDev > 0 ? avgReturn / stdDev : 0

    const negativeReturns = returns.filter((r) => r < 0)
    const downstdDev =
      negativeReturns.length > 0
        ? Math.sqrt(negativeReturns.reduce((sum, r) => sum + Math.pow(r - avgReturn, 2), 0) / negativeReturns.length)
        : 0
    const sortinoRatio = downstdDev > 0 ? avgReturn / downstdDev : 0

    return {
      totalTrades,
      winningTrades,
      losingTrades,
      flatTrades,
      winRate,
      totalProfit,
      totalLoss,
      netProfit,
      profitFactor,
      maxDrawdown: drawdownMetrics.maxDrawdown,
      maxDrawdownDuration: drawdownMetrics.maxDrawdownDuration,
      avgDrawdown: drawdownMetrics.avgDrawdown,
      avgWin,
      avgLoss,
      largestWin,
      largestLoss,
      avgTradeDuration,
      sharpeRatio,
      sortinoRatio,
    }
  }

  /**
   * Calculate drawdown metrics
   */
  private calculateDrawdown(trades: BacktestTrade[]) {
    // Sort trades by exit time
    const sortedTrades = [...trades].sort((a, b) => a.exit_time.getTime() - b.exit_time.getTime())

    let cumulativePnL = 0
    let peak = 0
    let cumulativeRiskBudget = 0
    let maxDrawdown = 0
    let currentDrawdownStart: Date | null = null
    let maxDrawdownDuration = 0
    const drawdownPeriods: DrawdownPeriod[] = []
    let activeDrawdownMax = 0

    for (const trade of sortedTrades) {
      cumulativePnL += trade.profit_loss
      cumulativeRiskBudget += Math.max(Math.abs(trade.position_cost), Number.EPSILON)

      if (cumulativePnL >= peak) {
        // New peak - end any current drawdown
        if (currentDrawdownStart) {
          const duration = (trade.exit_time.getTime() - currentDrawdownStart.getTime()) / (1000 * 60 * 60)
          drawdownPeriods.push({
            start: currentDrawdownStart,
            end: trade.exit_time,
            duration_hours: duration,
            max_drawdown_percent: activeDrawdownMax,
          })
          currentDrawdownStart = null
          activeDrawdownMax = 0
        }
        peak = cumulativePnL
      } else if (cumulativePnL < peak) {
        // In drawdown
        if (!currentDrawdownStart) {
          currentDrawdownStart = trade.exit_time
        }

        // A backtest begins at zero equity. Divide early drawdowns by the
        // accumulated PositionCost budget rather than zero so the metric is
        // finite and remains interpretable in cost units.
        const denominator = Math.max(Math.abs(peak), cumulativeRiskBudget, Number.EPSILON)
        const currentDrawdown = ((peak - cumulativePnL) / denominator) * 100
        if (currentDrawdown > maxDrawdown) {
          maxDrawdown = currentDrawdown
        }
        activeDrawdownMax = Math.max(activeDrawdownMax, currentDrawdown)
      }
    }

    if (currentDrawdownStart && sortedTrades.length > 0) {
      const end = sortedTrades[sortedTrades.length - 1].exit_time
      drawdownPeriods.push({
        start: currentDrawdownStart,
        end,
        duration_hours: Math.max(0, (end.getTime() - currentDrawdownStart.getTime()) / (1000 * 60 * 60)),
        max_drawdown_percent: activeDrawdownMax,
      })
    }

    // Calculate max drawdown duration
    if (drawdownPeriods.length > 0) {
      maxDrawdownDuration = drawdownPeriods.reduce((longest, d) => Math.max(longest, d.duration_hours), 0)
    }

    // Calculate average drawdown
    const avgDrawdown =
      drawdownPeriods.length > 0
        ? drawdownPeriods.reduce((sum, d) => sum + d.max_drawdown_percent, 0) / drawdownPeriods.length
        : 0

    return {
      maxDrawdown,
      maxDrawdownDuration,
      avgDrawdown,
    }
  }
}

export const BACKTEST_PERIOD_DAYS = { min: 1, max: 365, default: 30 } as const

export async function runPresetBacktest(
  presetId: string,
  connectionId: string,
  periodDays: number = BACKTEST_PERIOD_DAYS.default,
): Promise<string> {
  if (!Number.isFinite(periodDays) || periodDays < BACKTEST_PERIOD_DAYS.min || periodDays > BACKTEST_PERIOD_DAYS.max) {
    throw new BacktestInputError(`period_days must be ${BACKTEST_PERIOD_DAYS.min} to ${BACKTEST_PERIOD_DAYS.max}`)
  }
  await initRedis()
  const connection = await getConnection(connectionId)
  if (!connection) throw new BacktestInputError("Connection not found")

  const endDate = new Date()
  const startDate = new Date(endDate.getTime() - periodDays * 24 * 60 * 60 * 1000)
  const { symbols } = resolveCanonicalSymbols(connection)
  if (symbols.length === 0) throw new BacktestInputError("The connection has no selected symbols")

  return new BacktestEngine(presetId, connectionId, startDate, endDate, symbols).runBacktest()
}
