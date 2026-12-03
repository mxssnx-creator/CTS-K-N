/**
 * Position Flow Coordinator
 * Manages the complete flow: Base Pseudo -> Main Pseudo -> Real Pseudo -> Exchange Positions
 * Handles performance tracking, validation, and mirroring to exchange
 * 
 * Redis-native: All data stored in Redis via redis-db
 */

import { initRedis, getSettings, setSettings, getRedisClient, getAppSettings } from "@/lib/redis-db"
import { BasePseudoPositionManager } from "./base-pseudo-position-manager"
import { ExchangePositionManager } from "./exchange-position-manager"
import { logProgressionEvent } from "./engine-progression-logs"
import { concurrencyFromEnv, forEachWithConcurrency, mapWithConcurrency } from "./bounded-concurrency"
import { scanRedisSetMembers } from "@/lib/redis-scan"
import {
  movePctToMainTradePfRatio,
  netMovePctAfterPositionCost,
  normalizeMainTradeStagePfRatio,
} from "@/lib/main-trade-profit-factor"
import {
  getCanonicalConnectionSettingsOverlay,
  overlayNonEmpty,
} from "@/lib/connection-settings-overlay"
import { resolveConsistentTradeDirection } from "@/lib/trade-direction"
import { simulatedCloseCostPercent } from "@/lib/trading-round-trip-cost"
import {
  normalizePositionCostPercent,
  stopLossPositionCostRatioToPercent,
  takeProfitPositionCostRatioToPercent,
} from "@/lib/position-cost"

export function calculatePositionProtectionPrices(position: any): { takeprofit: number; stoploss: number } {
  const entryPrice = Number(position.entry_price) || 0
  const direction = resolveConsistentTradeDirection(position.direction, position.side)
  if (!direction) throw new TypeError("Position protection requires one valid, consistent direction")
  const explicitTpPrice = Number(position.takeprofit_price ?? position.take_profit)
  const explicitSlPrice = Number(position.stoploss_price ?? position.stop_loss)
  if (
    Number.isFinite(explicitTpPrice) && explicitTpPrice > 0 &&
    Number.isFinite(explicitSlPrice) && explicitSlPrice > 0
  ) {
    return { takeprofit: explicitTpPrice, stoploss: explicitSlPrice }
  }

  const explicitTpPct = Number(position.takeprofit_pct ?? position.takeProfitPct)
  const explicitSlPct = Number(position.stoploss_pct ?? position.stopLossPct)
  const positionCostPct = normalizePositionCostPercent(
    position.position_cost_pct ?? position.positionCostPct,
  )
  const usesPositionCostCoordinate = String(
    position.protection_coordinate ?? position.takeprofit_coordinate ?? "",
  ).toLowerCase() === "position_cost_ratio"
  const takeProfitPct = Number.isFinite(explicitTpPct) && explicitTpPct > 0
    ? explicitTpPct
    : usesPositionCostCoordinate
      ? takeProfitPositionCostRatioToPercent(positionCostPct, position.takeprofit_factor)
      : Math.max(0, Number(position.takeprofit_factor) || 1)
  const stopLossPct = Number.isFinite(explicitSlPct) && explicitSlPct > 0
    ? explicitSlPct
    : usesPositionCostCoordinate
      ? stopLossPositionCostRatioToPercent(
          positionCostPct,
          position.takeprofit_factor,
          position.stoploss_ratio,
        )
      : Math.max(0, Number(position.stoploss_ratio) || 1)
  const isShort = direction === "short"
  return {
    takeprofit: entryPrice * (isShort ? 1 - takeProfitPct / 100 : 1 + takeProfitPct / 100),
    stoploss: entryPrice * (isShort ? 1 + stopLossPct / 100 : 1 - stopLossPct / 100),
  }
}

export function calculatePositionCostRelativeAverageRatio(
  positions: ReadonlyArray<Record<string, unknown>>,
  positionCostPct: number,
): number {
  if (positions.length === 0) return 0
  const totalRatio = positions.reduce((sum, position) => {
    // Closed-position writers store `profit_loss` / `pnlPct` as the net
    // result after one PositionCost. Do not subtract a second time here.
    const pnlPct = Number(
      position.profit_loss ??
      position.profitLoss ??
      position.pnl_pct ??
      position.pnlPct ??
      0,
    )
    return sum + movePctToMainTradePfRatio(pnlPct, positionCostPct)
  }, 0)
  return totalRatio / positions.length
}

export class PositionFlowCoordinator {
  private connectionId: string
  private basePseudoManager: BasePseudoPositionManager
  private exchangePositionManager: ExchangePositionManager

  constructor(connectionId: string) {
    this.connectionId = connectionId
    this.basePseudoManager = new BasePseudoPositionManager(connectionId)
    this.exchangePositionManager = new ExchangePositionManager(connectionId)
  }

  private readConcurrency(itemCount: number): number {
    return concurrencyFromEnv(["POSITION_FLOW_READ_CONCURRENCY"], 12, 32, itemCount)
  }

  private async loadSettingsBatch(keys: readonly string[]): Promise<any[]> {
    return mapWithConcurrency(
      keys,
      this.readConcurrency(keys.length),
      async (key) => getSettings(key),
    )
  }

  private async loadMainTradeStageSettings(): Promise<{
    positionCostPct: number
    baseRatio: number
    mainRatio: number
    realRatio: number
    mainEvalPosCount: number
    realEvalPosCount: number
    realMaxDrawdownHours: number
  }> {
    const globalSettings = await getAppSettings().catch(() => ({} as Record<string, unknown>))
    const connectionSettings = await getCanonicalConnectionSettingsOverlay(this.connectionId)
      .catch(() => ({} as Record<string, string>))
    const settings = overlayNonEmpty(
      { ...(globalSettings as Record<string, unknown>) },
      connectionSettings,
    )
    const positive = (value: unknown, fallback: number): number => {
      const parsed = Number(value)
      return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
    }
    return {
      positionCostPct: positive(
        settings.positionCost ??
        settings.exchangePositionCost ??
        settings.exchange_position_cost,
        0.1,
      ),
      baseRatio: normalizeMainTradeStagePfRatio("base", settings.baseProfitFactor),
      mainRatio: normalizeMainTradeStagePfRatio("main", settings.mainProfitFactor),
      realRatio: normalizeMainTradeStagePfRatio("real", settings.realProfitFactor),
      mainEvalPosCount: Math.max(1, Math.floor(positive(settings.mainEvalPosCount, 25))),
      realEvalPosCount: Math.max(1, Math.floor(positive(settings.realEvalPosCount, 20))),
      realMaxDrawdownHours: Math.max(
        1,
        Math.min(72, positive(settings.maxDrawdownTimeRealHours, 4)),
      ),
    }
  }

  /** Serialize the check-and-create transition for one Main→Real parent. */
  private async withRealPseudoAdmission(mainPositionId: string, work: () => Promise<void>): Promise<boolean> {
    const client = getRedisClient()
    const key = `position_flow:real_admission:${this.connectionId}:${mainPositionId}`
    const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`
    const acquired = await client.set(key, token, { NX: true, PX: 30_000 } as any)
    if (acquired !== "OK" && (acquired as any) !== true) return false

    try {
      if (await getSettings(`real_pseudo:${this.connectionId}:main:${mainPositionId}`)) return false
      await work()
      return true
    } finally {
      try {
        if (typeof client.eval === "function") {
          await client.eval(
            `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end`,
            { keys: [key], arguments: [token] },
          )
        } else if ((await client.get(key)) === token) {
          await client.del(key)
        }
      } catch { /* the bounded lease expires automatically */ }
    }
  }

  /**
   * Handle pseudo position close event
   */
  async onPseudoPositionClose(pseudoPositionId: string): Promise<void> {
    try {
      await initRedis()
      const position = await getSettings(`pseudo_position:${pseudoPositionId}`)

      if (!position) {
        console.log(`[v0] Position ${pseudoPositionId} not found`)
        return
      }

      const direction = resolveConsistentTradeDirection(position.direction, position.side)
      if (!direction) {
        console.error(`[v0] Refusing to close ${pseudoPositionId}: missing or conflicting direction`)
        return
      }

      const stageSettings = await this.loadMainTradeStageSettings()
      const grossProfitLoss = this.calculateGrossProfitLoss(position, direction)
      // Evaluation and PF ratios are defined after the close cost: a pseudo
      // close pays the real round trip once (`simulatedCloseCostPercent`, as
      // every other simulated close does) and PositionCost is the unit the
      // ratio is expressed in. The live exchange PnL report remains
      // venue-authoritative elsewhere; this only changes strategy
      // qualification semantics.
      const profitLoss = netMovePctAfterPositionCost(
        grossProfitLoss,
        simulatedCloseCostPercent(stageSettings.positionCostPct),
      )
      const isWin = profitLoss > 0
      const drawdown = this.calculateDrawdown(profitLoss)

      if (position.position_level === "base" && position.base_position_id) {
        await this.basePseudoManager.updatePerformance(position.base_position_id, profitLoss, isWin, drawdown)
        await this.evaluateForMainPseudoGraduation(position.base_position_id, position.symbol)
      }

      if (position.position_level === "main") {
        await this.evaluateForRealPseudoGraduation(position)
      }

      console.log(
        `[v0] Processed ${position.position_level} position close ${pseudoPositionId}: ${isWin ? "WIN" : "LOSS"} ${profitLoss.toFixed(2)}%`,
      )
    } catch (error) {
      console.error(`[v0] Error handling pseudo position close:`, error)
    }
  }

  /**
   * Process validation for Real Pseudo Positions
   */
  async processRealPseudoValidation(symbol: string): Promise<void> {
    try {
      await initRedis()
      const client = getRedisClient()
      const stageSettings = await this.loadMainTradeStageSettings()
      await this.reconcileActiveRealPseudo()

      // Get main pseudo positions for this connection+symbol
      const positionIds = await scanRedisSetMembers(
        client,
        `pseudo_positions:${this.connectionId}:main`,
        { count: 250 },
      )
      
      const mainPositions = await this.loadSettingsBatch(
        positionIds.map((posId) => `pseudo_position:${posId}`),
      )
      for (const mainPos of mainPositions) {
        if (!mainPos || mainPos.symbol !== symbol || !["open", "active", "main_active"].includes(mainPos.status)) continue
        if ((mainPos.profit_factor || 0) < stageSettings.mainRatio) continue

        // Check if real pseudo already exists
        const existingReal = await getSettings(`real_pseudo:${this.connectionId}:main:${mainPos.id}`)
        if (existingReal) continue

        if (await this.isValidForRealPseudo(mainPos, stageSettings)) {
          await this.createRealPseudoPosition(mainPos)
        }
      }
    } catch (error) {
      console.error(`[v0] Error processing real pseudo validation for ${symbol}:`, error)
    }
  }

  /**
   * Check if Main Pseudo position qualifies for Real Pseudo
   */
  private async isValidForRealPseudo(
    mainPosition: any,
    stageSettings: Awaited<ReturnType<PositionFlowCoordinator["loadMainTradeStageSettings"]>>,
  ): Promise<boolean> {
    if ((mainPosition.profit_factor || 0) < stageSettings.realRatio) return false

    const hoursOpen = mainPosition.created_at
      ? (Date.now() - new Date(mainPosition.created_at).getTime()) / (1000 * 60 * 60)
      : 0
    if (hoursOpen > stageSettings.realMaxDrawdownHours) return false

    if (mainPosition.base_position_id) {
      const basePos = await getSettings(`base_pseudo:${mainPosition.base_position_id}`)
      if (basePos && (basePos.status === "failed" || (basePos.win_rate || 0) < 0.4)) {
        return false
      }
    }

    return true
  }

  /**
   * Create Real Pseudo Position from validated Main Pseudo
   */
  private async createRealPseudoPosition(mainPosition: any): Promise<void> {
    try {
      await initRedis()
      const client = getRedisClient()
      await this.withRealPseudoAdmission(mainPosition.id, async () => {
        const realId = `rp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
        const direction = resolveConsistentTradeDirection(mainPosition.direction, mainPosition.side)
        if (!direction) throw new TypeError("Main position has no valid, consistent direction")
        const protection = calculatePositionProtectionPrices(mainPosition)
        const realPseudo = {
          id: realId,
          connection_id: this.connectionId,
          main_config_id: mainPosition.id,
          base_config_id: mainPosition.base_position_id,
          symbol: mainPosition.symbol,
          side: direction,
          entry_price: mainPosition.entry_price,
          quantity: mainPosition.quantity || 1,
          takeprofit: protection.takeprofit,
          stoploss: protection.stoploss,
          trailing_enabled: mainPosition.trailing_enabled || false,
          trail_start: mainPosition.trail_start,
          trail_stop: mainPosition.trail_stop,
          status: "validated",
          validated_at: new Date().toISOString(),
          profit_factor: mainPosition.profit_factor,
        }

        await setSettings(`real_pseudo:${realId}`, realPseudo)
        await Promise.all([
          setSettings(`real_pseudo:${this.connectionId}:main:${mainPosition.id}`, { id: realId }),
          client.sadd(`real_pseudo_positions:${this.connectionId}`, realId),
        ])
        console.log(`[v0] Created Real Pseudo position ${realId} for ${mainPosition.symbol} from Main ${mainPosition.id}`)
      })
    } catch (error) {
      console.error(`[v0] Error creating Real Pseudo position:`, error)
    }
  }

  /**
   * Process mirroring of Real Pseudo positions to exchange
   */
  async processExchangeMirroring(): Promise<void> {
    try {
      await initRedis()
      const client = getRedisClient()
      await this.reconcileActiveRealPseudo()

      const realPosIds = await scanRedisSetMembers(
        client,
        `real_pseudo_positions:${this.connectionId}`,
        { count: 250 },
      )
      const realPositions = await this.loadSettingsBatch(
        realPosIds.map((realId) => `real_pseudo:${realId}`),
      )

      // Exchange mutation remains deliberately serial: independent Redis and
      // calculation reads are parallel, but account-level order placement must
      // preserve deterministic risk checks and exchange ordering.
      for (let index = 0; index < realPosIds.length; index++) {
        const realId = realPosIds[index]
        const realPos = realPositions[index]
        if (!realPos || realPos.status !== "validated") continue

        // Check not already mirrored
        const mirrored = await getSettings(`exchange_mirror:${this.connectionId}:${realId}`)
        if (mirrored) continue

        // A validated Real row has already completed its rolling PF/DDT gate.
        // Mirroring is therefore direct: applying another threshold here
        // would make Live a hidden fifth evaluation stage.
        await this.exchangePositionManager.mirrorToExchange(realPos)
        await setSettings(`exchange_mirror:${this.connectionId}:${realId}`, {
          mirrored_at: new Date().toISOString(),
        })

        await this.closeOrInvalidateRealPseudo(realId, "mirrored_to_live_exchange")
        console.log(
          `[v0] Mirrored validated REAL PSEUDO ${realId} directly to LIVE ` +
          `(ratio: ${Number(realPos.profit_factor || 0).toFixed(2)})`,
        )
      }
    } catch (error) {
      console.error(`[v0] Error processing exchange mirroring:`, error)
    }
  }

  private calculateGrossProfitLoss(position: any, direction: "long" | "short"): number {
    const priceChange = (position.current_price - position.entry_price) / position.entry_price
    const multiplier = direction === "long" ? 1 : -1
    return priceChange * multiplier * 100
  }

  private calculateDrawdown(profitLoss: number): number {
    return profitLoss < 0 ? Math.abs(profitLoss) : 0
  }

  /**
   * MAIN PSEUDO: Evaluate base positions with profit factor
   */
  private async evaluateForMainPseudoGraduation(basePositionId: string, symbol: string): Promise<void> {
    try {
      await initRedis()
      const client = getRedisClient()
      const basePos = await getSettings(`base_pseudo:${basePositionId}`)
      if (!basePos) return
      const stageSettings = await this.loadMainTradeStageSettings()
      const sampleCount = Math.max(0, Number(basePos.total_positions) || 0)
      const averagePnlPct = sampleCount > 0
        ? (Number(basePos.total_profit_loss) || 0) / sampleCount
        : 0
      const profitFactor = movePctToMainTradePfRatio(
        averagePnlPct,
        stageSettings.positionCostPct,
      )

      if (profitFactor < stageSettings.baseRatio) return
      if (sampleCount < stageSettings.mainEvalPosCount) return

      // Check if MAIN PSEUDO already exists for this base
      const existingMain = await getSettings(`main_pseudo:${this.connectionId}:base:${basePositionId}`)
      if (existingMain) return

      const mainId = `mp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const takeProfitPct = takeProfitPositionCostRatioToPercent(
        stageSettings.positionCostPct,
        basePos.takeprofit_factor,
      )
      const stopLossPct = stopLossPositionCostRatioToPercent(
        stageSettings.positionCostPct,
        basePos.takeprofit_factor,
        basePos.stoploss_ratio,
      )
      const mainPseudo = {
        id: mainId,
        connection_id: this.connectionId,
        symbol: basePos.symbol || symbol,
        indication_type: basePos.indication_type,
        indication_range: basePos.indication_range,
        takeprofit_factor: basePos.takeprofit_factor,
        stoploss_ratio: basePos.stoploss_ratio,
        protection_coordinate: "position_cost_ratio",
        position_cost_pct: stageSettings.positionCostPct,
        takeprofit_pct: takeProfitPct,
        stoploss_pct: stopLossPct,
        trailing_enabled: basePos.trailing_enabled || false,
        trail_start: basePos.trail_start,
        trail_stop: basePos.trail_stop,
        entry_price: basePos.entry_price,
        current_price: basePos.entry_price,
        direction: basePos.direction,
        status: "main_active",
        base_position_id: basePositionId,
        position_level: "main",
        profit_factor: profitFactor,
        created_at: new Date().toISOString(),
      }

      await setSettings(`pseudo_position:${mainId}`, mainPseudo)
      await setSettings(`main_pseudo:${this.connectionId}:base:${basePositionId}`, { id: mainId })
      await client.sadd(`pseudo_positions:${this.connectionId}:main`, mainId)
      await client.sadd(`main_pseudo:${this.connectionId}`, mainId)

      console.log(`[v0] Created MAIN PSEUDO ${mainId} for base ${basePositionId} (PF: ${profitFactor.toFixed(2)})`)
      
      // Log main pseudo graduation
      await logProgressionEvent(this.connectionId, "main_pseudo_graduated", "info", `Graduated to main pseudo position`, {
        basePositionId,
        mainPositionId: mainId,
        symbol: basePos.symbol || symbol,
        indicationType: basePos.indication_type,
        profitFactor: profitFactor.toFixed(2),
      })
    } catch (error) {
      console.error(`[v0] Error evaluating for main pseudo graduation:`, error)
    }
  }

  /**
   * REAL PSEUDO: Validate MAIN positions with drawdown time from last X positions
   */
  private async evaluateForRealPseudoGraduation(mainPosition: any): Promise<void> {
    try {
      await initRedis()
      const client = getRedisClient()
      const stageSettings = await this.loadMainTradeStageSettings()

      // Get recent main positions for this base
      const mainPosIds = await scanRedisSetMembers(
        client,
        `pseudo_positions:${this.connectionId}:main`,
        { count: 250 },
      )
      const loadedPositions = await this.loadSettingsBatch(
        mainPosIds.map((posId) => `pseudo_position:${posId}`),
      )
      const lastXPositions = loadedPositions.filter(
        (pos) => pos && pos.base_position_id === mainPosition.base_position_id,
      )

      // Sort newest-first and evaluate this exact lineage's configured Real
      // window. The resulting Real row is subsequently mirrored directly.
      lastXPositions.sort((a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime())
      const recentPositions = lastXPositions.slice(0, stageSettings.realEvalPosCount)

      if (recentPositions.length < stageSettings.realEvalPosCount) return

      const avgDrawdownTime = this.calculateAverageDrawdownTime(recentPositions)
      const recentProfitFactor = calculatePositionCostRelativeAverageRatio(
        recentPositions,
        stageSettings.positionCostPct,
      )

      if (recentProfitFactor < stageSettings.realRatio) return
      if (avgDrawdownTime > stageSettings.realMaxDrawdownHours) return

      // Check if REAL PSEUDO already exists
      const existingReal = await getSettings(`real_pseudo:${this.connectionId}:main:${mainPosition.id}`)
      if (existingReal) return

      await this.withRealPseudoAdmission(mainPosition.id, async () => {
        const realId = `rp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
        const direction = resolveConsistentTradeDirection(mainPosition.direction, mainPosition.side)
        if (!direction) throw new TypeError("Main position has no valid, consistent direction")
        const protection = calculatePositionProtectionPrices(mainPosition)
        const realPseudo = {
          id: realId,
          connection_id: this.connectionId,
          main_config_id: mainPosition.id,
          base_config_id: mainPosition.base_position_id,
          symbol: mainPosition.symbol,
          side: direction,
          entry_price: mainPosition.entry_price,
          quantity: mainPosition.quantity || 1,
          takeprofit: protection.takeprofit,
          stoploss: protection.stoploss,
          trailing_enabled: mainPosition.trailing_enabled || false,
          trail_start: mainPosition.trail_start,
          trail_stop: mainPosition.trail_stop,
          status: "validated",
          validated_at: new Date().toISOString(),
          profit_factor: recentProfitFactor,
          avg_drawdown_time: avgDrawdownTime,
        }

        await setSettings(`real_pseudo:${realId}`, realPseudo)
        await Promise.all([
          setSettings(`real_pseudo:${this.connectionId}:main:${mainPosition.id}`, { id: realId }),
          client.sadd(`real_pseudo_positions:${this.connectionId}`, realId),
          client.sadd(`real_pseudo:${this.connectionId}`, realId),
        ])

        console.log(`[v0] Created REAL PSEUDO ${realId} representing MAIN ${mainPosition.id} (PF: ${recentProfitFactor.toFixed(2)}, DD: ${avgDrawdownTime.toFixed(1)}h)`)
        await logProgressionEvent(this.connectionId, "real_pseudo_graduated", "info", `Graduated to real pseudo position`, {
          mainPositionId: mainPosition.id,
          realPositionId: realId,
          symbol: mainPosition.symbol,
          profitFactor: recentProfitFactor.toFixed(2),
          avgDrawdownTime: avgDrawdownTime.toFixed(1),
        })
      })
    } catch (error) {
      console.error(`[v0] Error evaluating for real pseudo graduation:`, error)
    }
  }

  private calculateAverageDrawdownTime(positions: any[]): number {
    if (positions.length === 0) return 0
    const totalDrawdownHours = positions.reduce((sum: number, pos: any) => {
      const hoursOpen = pos.closed_at
        ? (new Date(pos.closed_at).getTime() - new Date(pos.created_at).getTime()) / (1000 * 60 * 60)
        : 0
      return sum + hoursOpen
    }, 0)
    return totalDrawdownHours / positions.length
  }

  async closeOrInvalidateRealPseudo(realId: string, reason: string = "processed_or_invalid"): Promise<void> {
    try {
      const client = getRedisClient()
      await client.srem(`real_pseudo:${this.connectionId}`, realId)
      await client.srem(`real_pseudo_positions:${this.connectionId}`, realId)
      const pos = await getSettings(`real_pseudo:${realId}`)
      if (pos) {
        pos.status = "closed"
        pos.closed_at = new Date().toISOString()
        pos.close_reason = reason
        await setSettings(`real_pseudo:${realId}`, pos)
      }
      await logProgressionEvent(this.connectionId, "real_pseudo_closed", "info", `Real pseudo closed: ${reason}`, { realId, reason })
    } catch (e) {
      console.error("[v0] closeOrInvalidateRealPseudo error", e)
    }
  }

  async reconcileActiveRealPseudo(): Promise<number> {
    try {
      const client = getRedisClient()
      const ids = await scanRedisSetMembers(
        client,
        `real_pseudo:${this.connectionId}`,
        { count: 250 },
      )
      const positions = await this.loadSettingsBatch(ids.map((id) => `real_pseudo:${id}`))
      const staleIds = ids.filter((_, index) => {
        const position = positions[index]
        return !position || position.status !== "validated"
      })
      await forEachWithConcurrency(
        staleIds,
        this.readConcurrency(staleIds.length),
        async (id) => {
          await Promise.all([
            client.srem(`real_pseudo:${this.connectionId}`, id),
            client.srem(`real_pseudo_positions:${this.connectionId}`, id),
          ])
        },
      )
      const removed = staleIds.length
      if (removed > 0) {
        await logProgressionEvent(this.connectionId, "real_pseudo_reconciled", "info", `Reconciled removed ${removed} stale real pseudo positions`)
      }
      return removed
    } catch {
      return 0
    }
  }
}
