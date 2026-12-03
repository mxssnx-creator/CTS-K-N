import {relationalVolumeFactor,type VolumeContext} from "../shared/cts-volume/ratios.ts";
/**
 * Volume Calculator - Ratio-Based System
 * 
 * Calculates position volume based on ratio multipliers where ratio 1.0 = system default
 * 
 * RATIO-BASED SYSTEM:
 *   - Ratio 1.0 (default): Base volume for live trading (system internal default)
 *   - Ratio > 1.0: Higher volumes for strategy evaluations and optimizations
 *   - Live/channel ratios may sit at 0.1 (lowest) through 10; Base stays 1.0
 *   - Final calculated quantity = base_notional * ratios, then venue floors
 *   - Strategy internal calculations use higher ratios
 * 
 * Features:
 *   - Position volume calculated from the immutable Base identity, leverage, and risk management
 *   - Volume calculated at Exchange level when actual orders are executed
 *   - ONLY used by ExchangePositionManager
 *   - Base/Main/Real pseudo positions use counts and ratios (no absolute volumes)
 *   - Per-engine volume factors (main_volume_factor, preset_volume_factor) apply to live orders
 *   - The shared system ratio is identity and never silently changes quantity
 * 
 * Redis-native: All data stored in Redis via redis-db
 */

import { initRedis, getSettings, getAppSettings, setSettings, getRedisClient, getConnection } from "@/lib/redis-db"
import { getMaxLeverageForExchange } from "@/lib/leverage-policy"
import {
  applySystemVolumeFactor,
  BASE_VOLUME_RATIO,
  DEFAULT_VOLUME_STEP_RATIO,
  MAX_VOLUME_FACTOR,
  MAX_VOLUME_STEP_RATIO,
  MIN_VOLUME_FACTOR,
  MIN_VOLUME_STEP_RATIO,
  SYSTEM_VOLUME_FACTOR_MULTIPLIER,
} from "@/lib/constants"
import { getCanonicalConnectionSettingsOverlay, overlayNonEmpty } from "@/lib/connection-settings-overlay"
import { normalizePositionCostPercent, POSITION_COST_PERCENT_DEFAULT } from "@/lib/position-cost"
import { BINGX_PROD_VST_FALLBACK_ORIGIN, BINGX_PROD_VST_ORIGIN } from "@/lib/bingx-environment"
import {
  DEFAULT_FOREX_LOT_SIZE,
  DEFAULT_FOREX_POSITIONS_AVERAGE,
  forexNotionalUsd,
  isForexSymbol,
} from "@/lib/forex-market"
import { normalizeMarketType, type MarketType } from "@/lib/market-types"
import { isTruthyFlag } from "@/lib/connection-state-utils"
import {
  normalizeExchangeQuantityRules,
  roundQuantityDown,
  resolveExecutableQuantity,
} from "@/lib/order-quantity"
import { tradingPairKey } from "@/lib/trading-pair-keys"

/** Hard upper bound for one live/VST position relative to its PositionCost budget. */
/**
 * Ordinary ceiling on the executed notional of one position, as a multiple of
 * its PositionCost allocation. It matches the operator channel-factor maximum
 * so a configured live/preset factor in [0.1, 10] is the size that reaches the
 * venue for a 1× variant. A factor above this ceiling used to be rewritten
 * down to 5×, which made a raised volume factor look unchanged. A variant that
 * genuinely requests more is handled by VARIANT_EXECUTION_NOTIONAL_CEILING.
 */
export const MAX_LIVE_POSITION_COST_MULTIPLIER = 10

/**
 * Ceiling for a position whose VARIANT (Block/DCA) asks for more than the
 * ordinary allocation. Operator limit: 15x.
 *
 * Two ceilings had to move together for configured Block depth to reach the
 * venue — the variant multiplier and this execution notional — because either
 * one alone re-truncates the order. It stays a ceiling rather than being
 * removed: an unbounded request that exceeds balance and exposure is not
 * executed smaller, it is not executed at all, which measurably broke live
 * dispatch in six Real->Live scenarios.
 */
export const VARIANT_EXECUTION_NOTIONAL_CEILING = 15

/**
 * The only live minimum-floor allowance is the dedicated X02 BingX Prod-VST
 * account. It is virtual funds, pinned to an approved VST origin, and the
 * allowance never applies to Mainnet or another connection. The amount is
 * still bounded by balance × PositionCost, so a small or empty
 * account remains blocked rather than receiving a synthetic minimum.
 */
function isAuthorizedVstConnection(connection: Record<string, unknown> | null | undefined): boolean {
  if (!connection) return false
  const exchange = String(connection.exchange || "").trim().toLowerCase()
  const id = String(connection.id || "").trim().toLowerCase()
  const environment = String(connection.environment || "").trim().toLowerCase()
  const baseUrl = String(connection.base_url ?? connection.api_base_url ?? "").trim().replace(/\/$/, "")
  return id === "bingx-x02"
    && exchange === "bingx"
    && isTruthyFlag(connection.is_testnet)
    && environment === "prod-vst"
    && (baseUrl === BINGX_PROD_VST_ORIGIN || baseUrl === BINGX_PROD_VST_FALLBACK_ORIGIN)
}

/**
 * Venue-minimum live orders are allowed on every slot when PositionCost math
 * sits under the exchange floor but the wallet can still post the initial
 * margin. This is per-position, not an account-wide one-order cap: remaining
 * margin keeps admitting further min-size entries. VST keeps the original
 * account-wide PositionCost budget cap. Empty wallets that cannot cover
 * min-notional / leverage stay blocked.
 */
function liveMinimumNotionalAllowanceUsd(input: {
  connection: Record<string, unknown> | null | undefined
  resolvedMode?: "main" | "preset"
  sizingBalance: number
  positionCostPercent: number
  executableMinimumNotional: number
  leverage: number
}): number | undefined {
  if (input.resolvedMode !== "main" && input.resolvedMode !== "preset") return undefined
  const minNotional = Number(input.executableMinimumNotional)
  const balance = Number(input.sizingBalance)
  if (!(minNotional > 0) || !(balance > 0)) return undefined
  if (isAuthorizedVstConnection(input.connection)) {
    return Math.min(balance * (Number(input.positionCostPercent) / 100), minNotional)
  }
  const leverage = Math.max(1, Number(input.leverage) || 1)
  const requiredMargin = minNotional / leverage
  if (balance + Number.EPSILON < requiredMargin) return undefined
  return minNotional
}

/**
 * Volume calculations are diagnostics, not trading state. Keep a useful
 * audit window without creating one Redis detail key per calculation forever.
 */
export const VOLUME_CALC_LOG_RETENTION_SECONDS = 30 * 24 * 60 * 60
export const VOLUME_CALC_LOG_INDEX_LIMIT = 500

interface VolumeCalculationParams {
  baseVolumeFactor?: number
  positionsAverage?: number
  riskPercentage?: number
  maxLeverage?: number
  /** Legacy pure input: fraction of balance (0.001 = 0.1%). */
  positionCost?: number
  /** Canonical operator input: UI percent (0.1 = 0.1%). */
  positionCostPercent?: number
  /** Explicit fraction form for callers that already converted percent/100. */
  positionCostFraction?: number
  accountBalance: number
  currentPrice: number
  leverage?: number
  exchangeMinVolume?: number
  exchangeMinNotionalUsdt?: number
  quantityStep?: number
  quantityPrecision?: number
  marketType?: MarketType
  lotSize?: number
  /** Canonical pair key used for USD notional conversion of Forex lots. */
  symbol?: string
  /** Quote-currency → USD rate for cross pairs, when available. */
  quoteToUsdRate?: number

  // ── LIVE-only channel factor (pseudo positions retain channel identity) ──
  //
  // RATIO-BASED VOLUME SYSTEM:
  //   - Channel ratio 1.0 = identity
  //   - Live exchange volume = base_notional * ratio * channel factor
  //   - Strategy internal calcs can use higher ratios for optimization
  //
  // Which Trade Engine is asking for sizing? Determines which volume-
  // factor multiplier (if any) is applied to the LIVE notional.
  //
  // The Strategy stack (Base/Main/Real pseudo positions) is RATIO-based
  // and count-driven per spec — it MUST NOT receive a Main/Preset/Signal
  // channel multiplier. Strategy callers leave `tradeMode` undefined and
  // keep that channel path at identity.
  //
  //   - `"main"`   → multiply by `mainVolumeFactor`   (a.k.a. live_volume_factor)
  //   - `"preset"` → multiply by `presetVolumeFactor` (a.k.a. preset_volume_factor)
  //   - omitted    → no engine multiplier (pseudo-position / Strategy path)
  tradeMode?: "main" | "preset"

  // Volume scaling factors applied at the LIVE-EXECUTION layer only.
  // These are RATIO MULTIPLIERS where:
  //   - 1.0 = system baseline (no scaling from engine factor)
  //   - >1.0 = higher volume for aggregated/optimized orders
  //   - <1.0 = invalid for channel/base ratios and normalized to 1.0
  // Live-engine factors default to identity ratio 1 when missing or invalid.
  // Bounded to [1, 10] inside `calculatePositionVolume` so a misconfigured
  // setting can never blow out a live order to 100× the intended size.
  mainVolumeFactor?: number
  presetVolumeFactor?: number
  /** Signal-specific Main-channel factor; identity 1 for non-Signal orders. */
  signalVolumeFactor?: number
  /** Originating indication type. Only `signal` activates signalVolumeFactor. */
  relationalVolumeMultiplier?: number
  indicationType?: string
  // Adjust-type variant multiplier: block=1.5-2.0, dca=0.5, others=1.0.
  // Applied after liveEngineFactor; absent/undefined → 1.0 (no scaling).
  // Clamped to [0.01, 5] unless an explicitly combined Position-Count target
  // is being materialized. Unlike channel/base ratios, this explicitly
  // supports independent low-volume Position-Count/DCA variants.
  // RATIO-based: 1.0 = no variant scaling, >1 = larger, <1 = smaller
  sizeMultiplier?: number
  /**
   * Combined Position-Count rows represent the sum of every valid Set and may
   * legitimately exceed the ordinary variant cap. Callers must opt in only
   * after resolving that physical aggregate target.
   */
  allowUnboundedVariantMultiplier?: boolean
  /**
   * Optional bounded allowance for a live minimum floor. This is resolved by
   * the connection-aware async wrapper; pure callers remain unchanged.
   */
  minimumNotionalCeilingAllowanceUsd?: number
  /**
   * Minimum volume enforcement: size the order at exactly the smallest
   * executable quantity (exchange minimum quantity / minimum notional on the
   * quantity step), scaled by the variant multiplier so Block/DCA legs keep
   * their ratio. Ceilings still apply.
   */
  minimumVolumeOnly?: boolean
}

/**
 * Hard ceiling on a variant (Block/DCA/Position-Count) size multiplier.
 *
 * This is a RISK limit, not a tuning knob: it stops a recovery chain from
 * putting an unbounded multiple of the base notional on one position. A Block
 * lane at count 6 / level 6 requests 37x.
 *
 * Raised from 5x to 15x by operator decision, so configured Block recovery
 * depth actually reaches the venue. It stays a CEILING rather than being
 * removed: with no limit at all, a request that exceeds what balance and
 * exposure allow is not executed smaller — it is not executed AT ALL, which
 * measurably broke live dispatch (six Real->Live scenarios placed zero
 * orders). A bounded multiplier keeps the order placeable, which is the
 * property that matters when recovery runs on a reduced buffer.
 */
export const VARIANT_MULTIPLIER_CEILING = 15

const reportedTruncations = new Set<string>()
function reportVariantMultiplierTruncation(requested: number, applied: number): void {
  const key = `${requested.toFixed(2)}->${applied.toFixed(2)}`
  if (reportedTruncations.has(key)) return
  reportedTruncations.add(key)
  if (reportedTruncations.size > 64) reportedTruncations.clear()
  console.warn(
    `[v0] [VolumeCalculator] variant multiplier ${requested.toFixed(2)}x exceeds the ${VARIANT_MULTIPLIER_CEILING}x risk ceiling and is executed at ${applied.toFixed(2)}x — configured recovery depth beyond this point has no effect on size`,
  )
}

export interface VolumeCalculationResult {
  calculatedVolume?: number
  finalVolume?: number
  leverage: number
  positionSize?: number
  volume?: number
  volumeUsd?: number
  volumeAdjusted: boolean
  adjustmentReason?: string
  riskAmount?: number
  /** Pure strategy notional before exchange/universal minimum floors. */
  intendedNotionalUsd?: number
  /** Exchange/universal minimum notional implied by the effective quantity floor. */
  exchangeMinNotionalUsd?: number
  /** Raw sizing inputs echoed for live-stage risk validation and diagnostics. */
  accountBalance?: number
  positionCost?: number
  positionCostPercent?: number
  positionsAverage?: number
  liveEngineFactor?: number
  signalVolumeFactor?: number
  sizeMultiplier?: number
  exchangeMinVolume?: number
  volumeStepRatio?: number
  volumeBalanceAnchor?: number
  volumeBalanceEffective?: number
  /** Explicit global post-factor execution ratio, surfaced to UI/statistics. */
  systemVolumeFactor?: number
  /** True when sizing used the emergency balance fallback instead of venue data. */
  balanceIsFallback?: boolean
  quantityStep?: number
  quantityPrecision?: number
  exchangeMinQuantity?: number
  volumeKind?: "base" | "lots"
  lotSize?: number
  /** False means Forex sizing was refused because USD conversion was absent. */
  conversionAvailable?: boolean
  conversionSource?: string
  /** Maximum USD notional approved for this live/VST execution. */
  maxExecutionNotionalUsd?: number
  /** True when a channel/variant aggregate was reduced to the hard cap. */
  liveMultiplierCapped?: boolean
}


/**
 * Settings → "Minimum Volume Enforcement" (`min_volume_enforcement`,
 * connection overlay over app settings): on by default, the venue's smallest
 * executable quantity is the live order (the base order). The operator's live
 * volume factor scales that order above 1 (0.1, the default, up to 1 leave it
 * exactly the minimum), inside the 10x ordinary ceiling. Off sizes from
 * PositionCost and the factors, never below the minimum.
 */
export function minimumVolumeEnforced(settings: Record<string, unknown> | null | undefined): boolean {
  const raw = settings?.min_volume_enforcement ?? settings?.minVolumeEnforcement
  if (raw === undefined || raw === null || raw === "") return true
  return !(raw === false || ["false", "0", "off", "no"].includes(String(raw).trim().toLowerCase()))
}

export class VolumeCalculator {
  /**
   * Universal hard floor: $5 notional covers BingX/Binance/Bybit/OKX minimums
   * while remaining conservative for margin constraints. The 101400 auto-correction
   * handler persists exact per-pair minimums to `settings:trading_pair:{symbol}`,
   * so this floor is mainly the safety net for first-time pairs.
   *
   * BingX perpetual minimum maintenance margin per position is approximately $5
   * notional at 10x leverage → $0.50 margin. At $3 notional BingX returns
   * code=101204 (Insufficient margin) on pairs like XRP, SOL, BNB.
   */
  static readonly UNIVERSAL_MIN_NOTIONAL_USD = 5

  /**
   * Fetch account balance and compute the leverage safety cap.
   *
   * Extracted into its own method so the balance-fetch + cap logic lives in
   * a single clean scope with no `let` mutation — eliminating the TDZ risk
   * that existed when this logic was inlined inside calculateVolumeForConnection.
   *
   * Returns { accountBalance, maxLeverage } — both always finite numbers.
   */
  static async resolveBalanceAndLeverage(
    connectionId: string,
    rawLeverage: number,
  ): Promise<{ accountBalance: number; maxLeverage: number; balanceIsFallback: boolean }> {
    // Fetch balance — default $10,000 so the leverage cap is benign when
    // the exchange API is unreachable or the connection has no real key.
    let balance = 10000
    let balanceIsFallback = true
    let accountSnapshot: Record<string, unknown> = { equity: "", availableMargin: "", unrealizedProfit: "" }
    try {
      const cachedBalance = await getSettings(`connection_balance:${connectionId}`)
      const cachedNumeric = cachedBalance?.balance ? parseFloat(String(cachedBalance.balance)) : 0
      const fallbackMarker = cachedBalance?.is_fallback ?? cachedBalance?.isFallback
      const cachedIsFallback = fallbackMarker === undefined
        ? true
        : isTruthyFlag(fallbackMarker)
      // Authoritative venue cache only. A synthetic $10k fallback must not
      // size live orders — it over-sizes, then the venue rejects and the
      // engine stops processing remaining slots.
      if (cachedNumeric > 0 && !cachedIsFallback) {
        balance = cachedNumeric
        balanceIsFallback = false
      } else {
        const connection = await getConnection(connectionId)
        const connectionMarketType = normalizeMarketType(
          connection?.market_type ?? connection?.asset_class,
          connection?.exchange,
        )
        const connectionAccountId = String(connection?.account_id ?? connection?.api_key ?? "").trim()
        const canReadBalance = connectionMarketType === "forex"
          ? /^[0-9]{4,12}$/.test(connectionAccountId)
          : Boolean(
              connection?.api_key &&
              connection?.api_secret &&
              !connection.api_key.includes("PLACEHOLDER") &&
              connection.api_key.length >= 20,
            )
        if (canReadBalance) {
          const { createExchangeConnector } = await import("@/lib/exchange-connectors")
          const connector = await createExchangeConnector(connection.exchange, {
            apiKey: connectionMarketType === "forex" ? connectionAccountId : connection.api_key || "",
            apiSecret: connectionMarketType === "forex" ? "" : connection.api_secret || "",
            apiPassphrase: connectionMarketType === "forex" ? connection.api_passphrase : undefined,
            accountId: connectionMarketType === "forex" ? connectionAccountId : undefined,
            accountPassword: connectionMarketType === "forex" ? connection.account_password : undefined,
            accountServer: connectionMarketType === "forex" ? connection.account_server : undefined,
            bridgeUrl: connectionMarketType === "forex" ? connection.bridge_url : undefined,
            bridgeToken: connectionMarketType === "forex" ? connection.bridge_token : undefined,
            terminalPath: connectionMarketType === "forex" ? connection.terminal_path : undefined,
            apiBaseUrl: connection.api_base_url,
            quotesBaseUrl: connection.quotes_base_url,
            chartsUrl: connection.charts_url,
            executionMode: connectionMarketType === "forex" ? connection.execution_mode : undefined,
            forexExecutionMode: connectionMarketType === "forex" ? connection.forex_execution_mode : undefined,
            connectionMethod: connectionMarketType === "forex" ? connection.connection_method : undefined,
            connectionLibrary: connectionMarketType === "forex" ? connection.connection_library : undefined,
            readOnly: connectionMarketType === "forex"
              ? connection.read_only === true || connection.read_only === "1" || connection.read_only === "true"
              : undefined,
            apiType: connection.api_type,
            contractType: connection.contract_type,
            marketType: connectionMarketType,
            isTestnet: isTruthyFlag(connection.is_testnet),
          })
          try {
            const result = await connector.getBalance()
            if (result?.success && result?.balance && result.balance > 0) {
              balance = result.balance
              balanceIsFallback = false
              // Preserve account-wide venue values. They cannot be rebuilt
              // from the smaller subset of positions owned by CTS.
              accountSnapshot = {
                equity: Number.isFinite(result.equity) ? result.equity : "",
                availableMargin: Number.isFinite(result.availableMargin) ? result.availableMargin : "",
                unrealizedProfit: Number.isFinite(result.unrealizedProfit) ? result.unrealizedProfit : "",
                ...(result.settlementAsset ? { currency: result.settlementAsset } : {}),
              }
            }
          } catch {
            // getBalance threw (e.g. 100421 timestamp error) — use the $10k default.
            // Fall through to cache write below so subsequent calls skip the live fetch.
          }
        }
        // Cache the resolved balance (real or fallback) so every subsequent live
        // dispatch in this cycle skips the getBalance() round-trip entirely.
        // TTL: 90 s — short enough that a real balance change is picked up within
        // two minutes, long enough to cover a full 15-symbol cycle at 1 Hz.
        await setSettings(`connection_balance:${connectionId}`, {
          balance,
          ...accountSnapshot,
          timestamp: Date.now(),
          updated_at: new Date().toISOString(),
          is_fallback: balanceIsFallback,
        })
        // setSettings writes a hash and therefore cannot carry SET's EX
        // option. Apply the TTL explicitly so a crashed process cannot leave
        // an unbounded balance-cache key behind.
        await getRedisClient()
          .expire(`settings:connection_balance:${connectionId}`, 90)
          .catch(() => 0)
        // Optionally refresh the cache in the background after 90 s to avoid
        // every worker racing for the balance on the same expiry boundary.
        setTimeout(async () => {
          try {
            const { getRedisClient: _rc } = await import("@/lib/redis-db")
            await _rc().del(`settings:connection_balance:${connectionId}`)
          } catch { /* best-effort TTL reset */ }
        }, 90_000)
      }
    } catch {
      // Non-critical — fall back to the $10k default so volume is calculated.
    }

    // No balance-based leverage cap — operator policy is always-max-leverage.
    // The exchange setLeverage call clamps to the per-symbol bracket and the
    // 101204 auto-halve retry handles any remaining margin rejections.
    return { accountBalance: balance, maxLeverage: rawLeverage, balanceIsFallback }
  }

  /**
   * Calculate position volume with risk management (pure math, no DB).
   *
   * BEHAVIOR: minimum volume is ALWAYS enforced — never reject for "qty
   * too small". Three layers:
   *   1. Per-pair `exchangeMinVolume` (from trading_pair metadata)
   *   2. Universal $5-notional floor when no per-pair min is known
   *   3. Numeric safety: if math yields 0/NaN/Infinity (e.g. balance=0
   *      or currentPrice rounding), still emit at least layer 1 or 2.
   *
   * The result is flagged `volumeAdjusted: true` with an
   * `adjustmentReason` explaining the clamp so UI + logs show the user
   * exactly why the quantity doesn't match the pure math.
   */
  static calculatePositionVolume(params: VolumeCalculationParams): VolumeCalculationResult {
    const {
      positionsAverage,
      riskPercentage,
      maxLeverage,
      positionCost,
      positionCostPercent,
      positionCostFraction,
      accountBalance,
      currentPrice,
      leverage = 1,
      exchangeMinVolume = 0,
      exchangeMinNotionalUsdt = 0,
      quantityStep,
      quantityPrecision,
      marketType: requestedMarketType,
      lotSize,
      symbol,
      quoteToUsdRate,
      tradeMode,
      mainVolumeFactor,
      presetVolumeFactor,
      signalVolumeFactor,
      indicationType,
      relationalVolumeMultiplier = 1,
      sizeMultiplier,
      allowUnboundedVariantMultiplier = false,
      minimumNotionalCeilingAllowanceUsd,
      minimumVolumeOnly = false,
    } = params

    // Symbol inference is only a compatibility fallback for callers that
    // predate the marketType field. An explicit market type always wins, so
    // crypto symbols cannot be reclassified by a stale alias.
    const marketType = normalizeMarketType(
      requestedMarketType ?? (symbol && isForexSymbol(symbol) ? "forex" : "crypto"),
    )
    const isForex = marketType === "forex"
    const resolvedLotSize = isForex
      ? Math.max(1, Number(lotSize) || DEFAULT_FOREX_LOT_SIZE)
      : 1
    const configuredMinimum = Math.max(0, Number(exchangeMinVolume) || 0)
    const forexMinimumLots = isForex ? Math.max(0.01, configuredMinimum) : 0
    const forexLotStep = isForex
      ? Math.max(0.00000001, Number(quantityStep) > 0 ? Number(quantityStep) : 0.01)
      : 0
    const forexLotPrecision = isForex
      ? Math.max(0, Math.min(8, Number.isFinite(Number(quantityPrecision)) && Number(quantityPrecision) >= 0 ? Math.floor(Number(quantityPrecision)) : 2))
      : 0
    const forexNotionalPerLot = isForex && symbol
      ? forexNotionalUsd(1, currentPrice, symbol, resolvedLotSize, quoteToUsdRate)
      : 0
    const forexConversionAvailable = !isForex || (Boolean(symbol) && forexNotionalPerLot > 0)

    // Keep the unit conversion at the boundary. Internally all sizing uses a
    // fraction of balance, while settings and stats use UI percent values.
    // This prevents the common 0.1-versus-0.001 mistake from changing live
    // volume by 100x when a caller crosses an engine boundary.
    const resolvedPositionCostFraction = (() => {
      const explicitFraction = Number(positionCostFraction)
      if (Number.isFinite(explicitFraction) && explicitFraction > 0) return explicitFraction
      const percent = Number(positionCostPercent)
      if (Number.isFinite(percent) && percent > 0) return percent / 100
      const legacyFraction = Number(positionCost)
      return Number.isFinite(legacyFraction) && legacyFraction > 0 ? legacyFraction : 0
    })()
    const resolvedPositionCostPercent = resolvedPositionCostFraction * 100
    const systemVolumeFactor = Number(SYSTEM_VOLUME_FACTOR_MULTIPLIER)

    const quantityRules = normalizeExchangeQuantityRules({
      quantityStep,
      quantityPrecision,
      minQuantity: isForex ? forexMinimumLots : exchangeMinVolume,
      minNotionalUsdt: exchangeMinNotionalUsdt,
    })

    // ── Resolve the engine-specific channel factor (Live-only) ────
    //
    // RATIO-BASED SYSTEM:
    //   - Default channel ratio = 1.0
    //   - Live orders = base_notional * channel factor * variant * system ratio
    //   - Strategy calcs retain channel identity and use the same ratio basis
    //
    // Only applied when the CALLER explicitly identifies as a Live trade
    // engine via `tradeMode`. The Strategy stack (Base/Main/Real pseudo
    // positions) never sets `tradeMode`, so it always sees a 1.0 channel
    // identity multiplier here.
    //
    // Ratio multipliers:
    //   - 1.0 = identity (default, no engine scaling)
    //   - >1.0 = higher volumes for aggregation and optimization
    //   - 0.1 = lowest live/channel factor (more concurrent min-size orders)
    //
    // Bounds: [0.1, 10]. Ratio 0.1 is the live default.
    // Sub-unit Position-Count coordination is a separate variant multiplier
    // and is retained by `clampVariant`; it must never leak into a channel
    // factor or silently reduce the global basis. Clipping here means the
    // slider's UI range (1-10x) is also enforced server-side even if a
    // malformed POST bypasses the UI.
    const clampFactor = (raw: number | undefined): number => {
      const n = Number(raw)
      if (!Number.isFinite(n) || n <= 0) return MIN_VOLUME_FACTOR
      return Math.max(MIN_VOLUME_FACTOR, Math.min(MAX_VOLUME_FACTOR, n))
    }
    const channelVolumeFactor =
      tradeMode === "preset" ? clampFactor(presetVolumeFactor)
      : tradeMode === "main" ? clampFactor(mainVolumeFactor)
      : 1  // Strategy / pseudo-position path → identity (ratio-only)
    const effectiveSignalVolumeFactor =
      tradeMode === "main" && String(indicationType || "").trim().toLowerCase() === "signal"
        ? clampFactor(signalVolumeFactor)
        : 1
    // Base coordination remains exactly 1. Main/Preset and Signal are
    // independent, explicit ratios applied once at the Live boundary.
    const liveEngineFactor = channelVolumeFactor * effectiveSignalVolumeFactor * (Number.isFinite(relationalVolumeMultiplier)&&relationalVolumeMultiplier>0?Math.min(25,relationalVolumeMultiplier):1)

    // The operator's own volume knobs as a multiple of the base order: the
    // Main/Preset channel factor and, for Signal orders, the Signal factor.
    // Up to 1 they ARE the base order (0.1 is the default and the minimum, the
    // authorised size); above 1 they scale it, at most MAX_LIVE_POSITION_COST_MULTIPLIER.
    // Strategy ratios (relational, Block/DCA variants) are not part of it.
    //
    // Why a multiple of the base order: the PositionCost budget (balance x
    // PositionCost % / positionsAverage) is below the venue minimum on a small
    // wallet for EVERY factor in [0.1, 10] (32 USDT x 1 % x 10 / 1 = 3.2 USDT
    // against a 5 USDT floor), so a factor applied to the budget alone never
    // reached the venue and every order was the minimum whatever was set.
    const operatorFactorMultiple = tradeMode === "main" || tradeMode === "preset"
      ? Math.min(MAX_LIVE_POSITION_COST_MULTIPLIER, Math.max(1, channelVolumeFactor * effectiveSignalVolumeFactor))
      : 1

    // ── Resolve the effective minimum that MUST be honored ──────────
    // Take the larger of the per-pair minimum and the universal $5
    // notional floor. Guarantees we always have a positive lower bound
    // as long as `currentPrice > 0` (the upstream caller is responsible
    // for rejecting price=0 before we get here).
    const universalMinFromNotional =
      currentPrice > 0
        ? VolumeCalculator.UNIVERSAL_MIN_NOTIONAL_USD / currentPrice
        : 0
    const exchangeNotionalMinVolume = currentPrice > 0 && exchangeMinNotionalUsdt > 0
      ? exchangeMinNotionalUsdt / currentPrice
      : 0
    const effectiveMin = isForex
      ? (forexConversionAvailable ? forexMinimumLots : 0)
      : Math.max(
          exchangeMinVolume || 0,
          exchangeNotionalMinVolume,
          universalMinFromNotional,
        )

    const roundForexLotsUp = (raw: number): number => {
      if (!isForex) return raw
      const safeRaw = Number.isFinite(raw) && raw > 0 ? raw : 0
      const stepped = Math.ceil((Math.max(safeRaw, forexMinimumLots) - Number.EPSILON) / forexLotStep) * forexLotStep
      return Number(Math.max(forexMinimumLots, stepped).toFixed(forexLotPrecision))
    }

    const executableQuantity = (raw: number): { quantity: number; adjusted: boolean; reason?: string } => {
      if (!isForex) {
        return resolveExecutableQuantity(
          raw,
          currentPrice,
          quantityRules,
          { universalMinNotionalUsdt: VolumeCalculator.UNIVERSAL_MIN_NOTIONAL_USD },
        )
      }
      if (!forexConversionAvailable) {
        return {
          quantity: 0,
          adjusted: true,
          reason: `Forex USD conversion rate unavailable for ${symbol}; refusing to synthesize a lot quantity`,
        }
      }
      const quantity = roundForexLotsUp(raw)
      return {
        quantity,
        adjusted: quantity !== raw,
        reason: quantity !== raw
          ? `Forex volume rounded up to ${quantity.toFixed(forexLotPrecision)} lots on a ${forexLotStep.toFixed(forexLotPrecision)}-lot step`
          : undefined,
      }
    }

    const volumeNotional = (quantity: number): number =>
      isForex
        ? forexNotionalUsd(Math.max(0, Number(quantity) || 0), currentPrice, symbol, resolvedLotSize, quoteToUsdRate)
        : Math.max(0, Number(quantity) || 0) * currentPrice

    /**
     * Round a live/VST quantity down to the approved notional ceiling. Venue
     * minimums may round an entry upward, but they must never enlarge a live
     * order beyond the risk budget. If the minimum itself does not fit, fail
     * closed with quantity zero so the caller can record a blocked entry.
     */
    const executableQuantityAtMost = (
      raw: number,
      maxNotionalUsd: number,
    ): { quantity: number; adjusted: boolean; reason?: string } => {
      if (!(maxNotionalUsd > 0) || !(currentPrice > 0)) {
        return { quantity: 0, adjusted: true, reason: "Live exposure ceiling is unavailable" }
      }
      const safeRaw = Number.isFinite(raw) && raw > 0 ? raw : 0
      const minimum = isForex
        ? roundForexLotsUp(effectiveMin)
        : resolveExecutableQuantity(
            Math.max(effectiveMin, 0),
            currentPrice,
            quantityRules,
            { universalMinNotionalUsdt: VolumeCalculator.UNIVERSAL_MIN_NOTIONAL_USD },
          ).quantity
      const maxQuantity = isForex
        ? roundQuantityDown(maxNotionalUsd / Math.max(forexNotionalPerLot, Number.EPSILON), {
            quantityStep: forexLotStep,
            quantityPrecision: forexLotPrecision,
          })
        : roundQuantityDown(maxNotionalUsd / currentPrice, quantityRules)
      if (!(maxQuantity > 0) || maxQuantity + Number.EPSILON < minimum) {
        return {
          quantity: 0,
          adjusted: true,
          reason: `Live exposure ceiling ${maxNotionalUsd.toFixed(2)} USD is below the executable minimum`,
        }
      }

      // Preserve the normal entry-rounding contract while the requested
      // quantity is already below the ceiling. Only a quantity that actually
      // crosses the ceiling must be rounded down; otherwise a harmless
      // 0.545-lot request would become 0.54 lots even though 0.55 still fits
      // inside the approved notional budget.
      const crossesCeiling = safeRaw > maxQuantity + Number.EPSILON
      const candidate = crossesCeiling
        ? (isForex
            ? roundQuantityDown(maxQuantity, {
                quantityStep: forexLotStep,
                quantityPrecision: forexLotPrecision,
              })
            : roundQuantityDown(maxQuantity, quantityRules))
        : executableQuantity(safeRaw).quantity
      if (!(candidate > 0) || candidate + Number.EPSILON < minimum || volumeNotional(candidate) > maxNotionalUsd + 1e-8) {
        return {
          quantity: 0,
          adjusted: true,
          reason: `Live quantity cannot satisfy the ${maxNotionalUsd.toFixed(2)} USD exposure ceiling after venue rounding`,
        }
      }
      return {
        quantity: candidate,
        adjusted: candidate !== raw,
        reason: candidate !== raw
          ? `live/VST quantity capped at ${volumeNotional(candidate).toFixed(2)} USD (${MAX_LIVE_POSITION_COST_MULTIPLIER}x PositionCost budget)`
          : undefined,
      }
    }

    /**
     * Final clamp: never return less than `effectiveMin`, never NaN,
     * never Infinity. Used by both the positionCost and the
     * risk-percentage branches below.
     */
    /**
     * `variantScale` carries the Block/DCA multiplier into the floor.
     *
     * Without it the floor swallowed the strategy: a base of 0.2, 1.0 or 3.0
     * USD all clamped to the same exchange minimum, so on an account whose
     * base sits under the minimum a Block recovery executed exactly the same
     * size as a plain entry — the increase existed in the arithmetic and
     * vanished at the venue. The floor now scales with the multiplier the
     * variant asked for, so the step up survives; the execution ceiling and
     * the balance still bound the result.
     */
    const clampUp = (raw: number, variantScale = 1): { final: number; adjusted: boolean; reason?: string } => {
      const safeRaw = Number.isFinite(raw) && raw > 0 ? raw : 0
      const scale = Number.isFinite(variantScale) && variantScale > 1 ? variantScale : 1
      // The scaled floor applies ONLY where the plain floor actually binds —
      // i.e. the order is too small to execute at all. An order that already
      // clears the venue minimum is left exactly as calculated; inflating it
      // would multiply an aggregate that was already executable, which is the
      // per-part minimum inflation the Position-Count contract forbids.
      const scaledMin = effectiveMin > 0 ? effectiveMin * scale : effectiveMin
      if (effectiveMin > 0 && safeRaw < effectiveMin && scale > 1) {
        return {
          final: scaledMin,
          adjusted: true,
          reason: scale > 1
            ? `Calculated volume ${safeRaw.toFixed(8)} was below the variant-scaled minimum ${scaledMin.toFixed(isForex ? forexLotPrecision : 8)} (exchange minimum x${scale.toFixed(2)} variant multiplier) — clamped up so the strategy increase is not lost at the floor.`
            : undefined,
        }
      }
      if (effectiveMin > 0 && safeRaw < effectiveMin) {
        const usingUniversalFallback = !isForex && exchangeMinVolume <= 0
        const minimumLabel = isForex
          ? `Forex minimum ${forexMinimumLots.toFixed(forexLotPrecision)} lots`
          : usingUniversalFallback
            ? `universal $${VolumeCalculator.UNIVERSAL_MIN_NOTIONAL_USD} notional fallback`
            : "exchange minimum"
        return {
          final: effectiveMin,
          adjusted: true,
          reason:
            safeRaw <= 0
              ? `Sizing math yielded ${raw} — clamped up to enforced minimum ${effectiveMin.toFixed(isForex ? forexLotPrecision : 8)} (${minimumLabel}).`
              : `Calculated volume ${safeRaw.toFixed(8)} was below ${minimumLabel} ${effectiveMin.toFixed(isForex ? forexLotPrecision : 8)} — clamped up to minimum order size.`,
        }
      }
      return { final: safeRaw, adjusted: false }
    }

    // Minimum volume enforcement: the smallest executable order is the BASE
    // order. A Block/DCA leg keeps its ratio to it (variant multiplier) and the
    // operator's volume factor above 1 scales it (`factorMultiple`); a factor
    // up to 1, the 0.1 default included, leaves it exactly the minimum.
    const minimumVolumeTarget = (variantScale = 1, factorMultiple = 1): { final: number; adjusted: boolean; reason?: string } => {
      const variant = Number.isFinite(variantScale) && variantScale > 0 ? variantScale : 1
      const factor = Number.isFinite(factorMultiple) && factorMultiple > 1 ? factorMultiple : 1
      return {
        final: effectiveMin * variant * factor,
        adjusted: true,
        reason: `minimum volume enforcement: smallest executable order${variant !== 1 ? ` x${variant.toFixed(2)} variant` : ""}${factor !== 1 ? ` x${factor.toFixed(2)} volume factor` : ""}`,
      }
    }

    if (resolvedPositionCostFraction > 0) {
      // ── positions_average + engine factor wired into positionCost ─────
      //
      // Previous formula:
      //   pos_usd = (balance × positionCost) / posAvg
      //
      // Final formula (with channel and variant ratios):
      //   pos_usd = balance × positionCost × liveEngineFactor × variant / posAvg
      //
      // With positionCost expressed as a fraction of balance (the
      // calling site already converts `pct/100`), the denominator
      // divides total budgeted exposure across the expected concurrent
      // position count. The `liveEngineFactor` (1.0 by default; tunable
      // per Trade Engine — Main vs. Preset — through the Settings
      // dialog) lets operators independently scale the notional of
      // Main-engine orders vs. Preset-engine orders without touching
      // positionCost (which controls the per-position BUDGET share —
      // the two knobs compose).
      //
      // Strategy / pseudo-position calls leave `tradeMode` undefined, so
      // `liveEngineFactor === 1`. They intentionally do not receive a
      // Main/Preset channel factor.
      // ── Adjust-type / Position-Count variant multiplier ───────────────
      // Ordinary Block/DCA variants stay bounded. Only a caller that has
      // resolved one physical combined Position-Count target may opt in to a
      // larger aggregate; that preserves every valid Set without allowing a
      // malformed standalone configuration to inflate an exchange order.
      // Applied after liveEngineFactor so both multipliers compose:
      //   notional = balance × positionCost × liveEngineFactor × variantMult
      //              × systemVolumeFactor / posAvg
      const clampVariant = (raw: number | undefined): number => {
        const n = Number(raw)
        if (!Number.isFinite(n) || n <= 0) return 1
        const normalized = Math.max(0.01, n)
        if (allowUnboundedVariantMultiplier) return normalized
        const applied = Math.min(VARIANT_MULTIPLIER_CEILING, normalized)
        // Truncation used to be silent: a Block lane configured for 19x was
        // executed at 5x with nothing said anywhere, so the configured
        // recovery depth looked ineffective instead of capped. Report it once
        // per distinct multiplier so the gap between configured and executed
        // size is visible without flooding the log.
        if (applied < normalized) reportVariantMultiplierTruncation(normalized, applied)
        return applied
      }
      const variantMult = clampVariant(sizeMultiplier)

      const posAvg = positionsAverage && positionsAverage > 0 ? positionsAverage : 1
      const positionCostNotionalUsd = (accountBalance * resolvedPositionCostFraction) / posAvg
      const plainMinNotionalUsd = effectiveMin > 0 ? volumeNotional(effectiveMin) : 0
      // The ratio-derived notional is authoritative in every mode. Exchange
      // minimums are floors only: they never replace a base notional that
      // reaches them. A LIVE order whose PositionCost allocation sits below
      // the venue minimum has no executable base of its own, so its base is the
      // minimum itself; otherwise the factor multiplied a number below the
      // floor, the floor won for every factor and Main/Preset ratios, Block/DCA
      // scaling and the volume slider were indistinguishable from a minimum order.
      const liveOrder = tradeMode === "main" || tradeMode === "preset"
      const allocationUsd = liveOrder
        ? Math.max(positionCostNotionalUsd, plainMinNotionalUsd)
        : positionCostNotionalUsd
      const positionSizeUsd = applySystemVolumeFactor(
        allocationUsd * liveEngineFactor * variantMult,
      )
      // What the PositionCost budget alone asks for. Diagnostics keep reporting
      // this (the live row's intended notional) next to the size that is executed.
      const budgetIntentUsd = applySystemVolumeFactor(
        positionCostNotionalUsd * liveEngineFactor * variantMult,
      )
      const maxExecutionNotionalUsd = (tradeMode === "main" || tradeMode === "preset")
        ? (() => {
            // Ordinary positions keep the ordinary ceiling; a variant that
            // asks for more may reach the variant ceiling, never beyond it.
            const ceilingMultiplier = Math.min(
              VARIANT_EXECUTION_NOTIONAL_CEILING,
              Math.max(MAX_LIVE_POSITION_COST_MULTIPLIER, variantMult),
            )
            const ordinaryCeiling = positionCostNotionalUsd * ceilingMultiplier
            const allowance = Number(minimumNotionalCeilingAllowanceUsd)
            const base = Number.isFinite(allowance) && allowance > 0
              ? Math.max(ordinaryCeiling, allowance)
              : ordinaryCeiling
            // When the base sits UNDER the venue minimum, the floor is what the
            // order actually costs — and the variant scales that floor. The
            // ceiling has to admit it, otherwise the scaled floor is computed
            // and then pulled straight back to the ordinary ceiling, which is
            // how a Block increase silently became a plain minimum order.
            // Two bounds keep this from becoming a bypass:
            //
            // 1. The scale is capped at the ordinary position-cost multiple.
            //    An unbounded caller asking 500x must not turn a 5 USD venue
            //    minimum into a 2,500 USD ceiling.
            // 2. It applies only when the ordinary ceiling could already afford
            //    ONE minimum-size order. If the per-position budget cannot even
            //    reach the venue minimum, the entry is meant to be blocked —
            //    scaling the floor there would execute an order the book has no
            //    room for, which is exactly what the 300-position budget guard
            //    exists to prevent.
            const plainMinNotional = plainMinNotionalUsd
            // The operator's factor scales the floor like a variant does (see
            // operatorFactorMultiple), inside the same ordinary ceiling.
            const floorScale = Math.min(variantMult * operatorFactorMultiple, MAX_LIVE_POSITION_COST_MULTIPLIER)
            const scaledFloorNotional = plainMinNotional > 0
              && floorScale > 1
              && base + Number.EPSILON >= plainMinNotional
              ? plainMinNotional * floorScale
              : 0
            return scaledFloorNotional > base ? scaledFloorNotional : base
          })()
        : undefined
      // The requested quantity stays the PositionCost-derived one (the venue
      // minimum and the factor anchor are exposed through finalVolume).
      const calculatedVolume = currentPrice > 0 && forexConversionAvailable
        ? budgetIntentUsd / (isForex ? forexNotionalPerLot : currentPrice)
        : 0
      const executionNotional = maxExecutionNotionalUsd
        ? Math.min(positionSizeUsd, maxExecutionNotionalUsd)
        : positionSizeUsd
      const executionVolume = currentPrice > 0 && forexConversionAvailable
        ? executionNotional / (isForex ? forexNotionalPerLot : currentPrice)
        : 0
      const minimumOnly = minimumVolumeOnly && effectiveMin > 0
      const { final: clampedFinal, adjusted: clampedAdjusted, reason: clampReason } = minimumOnly
        ? minimumVolumeTarget(variantMult, operatorFactorMultiple)
        : clampUp(executionVolume, variantMult)
      const executable = maxExecutionNotionalUsd
        ? executableQuantityAtMost(clampedFinal, maxExecutionNotionalUsd)
        : executableQuantity(clampedFinal)
      const capAdjusted = Boolean(!minimumOnly && maxExecutionNotionalUsd && positionSizeUsd > maxExecutionNotionalUsd)
      const final = executable.quantity
      const adjusted = clampedAdjusted || executable.adjusted || capAdjusted
      const reason = [clampReason, executable.reason].filter(Boolean).join("; ") || undefined

      // Surface multiplier provenance in the adjustment reason only when
      // the factor actually changed sizing (≠ 1.0) to avoid log spam.
      const factorReason =
        channelVolumeFactor !== 1 && tradeMode
          ? `${tradeMode}-engine volume factor ${channelVolumeFactor.toFixed(2)}x applied`
          : undefined
      const signalFactorReason =
        effectiveSignalVolumeFactor !== 1
          ? `Signal volume factor ${effectiveSignalVolumeFactor.toFixed(2)}x applied`
          : undefined
      const variantReason =
        variantMult !== 1
          ? `variant size multiplier ${variantMult.toFixed(2)}x applied (Block/DCA adjust-type)`
          : undefined
      const systemReason = systemVolumeFactor !== 1
        ? `system volume factor ${systemVolumeFactor.toFixed(2)}x applied`
        : undefined
      const composedReason = [
        adjusted ? reason : undefined,
        factorReason,
        signalFactorReason,
        variantReason,
        systemReason,
      ].filter(Boolean).join(" | ") || undefined

      return {
        calculatedVolume,
        finalVolume: final,
        volume: final,
        volumeUsd: volumeNotional(final),
        leverage,
        volumeAdjusted: adjusted || Boolean(factorReason || signalFactorReason || variantReason || systemReason),
        adjustmentReason: composedReason,
        intendedNotionalUsd: budgetIntentUsd,
        exchangeMinNotionalUsd: volumeNotional(effectiveMin),
        accountBalance,
        positionCost: resolvedPositionCostFraction,
        positionCostPercent: resolvedPositionCostPercent,
        positionsAverage: posAvg,
        liveEngineFactor,
        signalVolumeFactor: effectiveSignalVolumeFactor,
        sizeMultiplier: variantMult,
        exchangeMinVolume: effectiveMin,
        systemVolumeFactor,
        quantityStep: quantityRules.quantityStep,
        quantityPrecision: quantityRules.quantityPrecision,
        exchangeMinQuantity: quantityRules.minQuantity,
        volumeKind: isForex ? "lots" : "base",
        lotSize: isForex ? resolvedLotSize : undefined,
        conversionAvailable: forexConversionAvailable,
        conversionSource: isForex && symbol
          ? (quoteToUsdRate && quoteToUsdRate > 0 ? "provided_quote_to_usd" : "pair_price_or_quote")
          : undefined,
        maxExecutionNotionalUsd,
        liveMultiplierCapped: capAdjusted,
      }
    }

    if (!riskPercentage || !positionsAverage) {
      throw new Error("riskPercentage and positionsAverage are required when positionCost is not provided")
    }

    const calculatedLeverage = maxLeverage || leverage
    const totalRiskAmount = accountBalance * (riskPercentage / 100)
    const riskPerPosition = totalRiskAmount / positionsAverage
    const rawVariant = Number(sizeMultiplier)
    const riskVariantMultiplier = Number.isFinite(rawVariant) && rawVariant > 0
      ? (allowUnboundedVariantMultiplier
          ? Math.max(0.01, rawVariant)
          : Math.min(VARIANT_MULTIPLIER_CEILING, Math.max(0.01, rawVariant)))
      : 1
    if (Number.isFinite(rawVariant) && rawVariant > VARIANT_MULTIPLIER_CEILING && !allowUnboundedVariantMultiplier) {
      reportVariantMultiplierTruncation(rawVariant, VARIANT_MULTIPLIER_CEILING)
    }
    // The Base→Main→Real coordination basis is immutable identity.
    // Low-volume variants are represented exclusively by `sizeMultiplier`
    // (Position-Count/DCA), while Main/Preset/Signal are explicit Live
    // channels. The deprecated `baseVolumeFactor` input is accepted by the
    // public contract for snapshot compatibility but is intentionally ignored.
    const strategyBaseRatio = BASE_VOLUME_RATIO
    const adjustedRisk = applySystemVolumeFactor(
      riskPerPosition *
      strategyBaseRatio *
      liveEngineFactor *
      riskVariantMultiplier,
    )
    const positionSize = adjustedRisk / (riskPercentage / 100)
    const rawVolume = currentPrice > 0 && forexConversionAvailable
      ? positionSize / ((isForex ? forexNotionalPerLot : currentPrice) * calculatedLeverage)
      : 0

    const riskPositionCostBudget = (accountBalance * (riskPercentage / 100)) / positionsAverage
    const maxExecutionNotionalUsd = (tradeMode === "main" || tradeMode === "preset")
      ? riskPositionCostBudget * MAX_LIVE_POSITION_COST_MULTIPLIER
      : undefined
    const rawExecutionNotional = volumeNotional(rawVolume)
    const executionNotional = maxExecutionNotionalUsd
      ? Math.min(rawExecutionNotional, maxExecutionNotionalUsd)
      : rawExecutionNotional
    const executionVolume = currentPrice > 0 && forexConversionAvailable
      ? executionNotional / (isForex ? forexNotionalPerLot : currentPrice)
      : 0
    const riskMinimumOnly = minimumVolumeOnly && effectiveMin > 0
    const { final: clampedFinal, adjusted: clampedAdjusted, reason: clampReason } = riskMinimumOnly
      ? minimumVolumeTarget(riskVariantMultiplier)
      : clampUp(executionVolume)
    const executable = maxExecutionNotionalUsd
      ? executableQuantityAtMost(clampedFinal, maxExecutionNotionalUsd)
      : executableQuantity(clampedFinal)
    const capAdjusted = Boolean(!riskMinimumOnly && maxExecutionNotionalUsd && rawExecutionNotional > maxExecutionNotionalUsd)
    const final = executable.quantity
    const adjusted = clampedAdjusted || executable.adjusted || capAdjusted
    const reason = [clampReason, executable.reason].filter(Boolean).join("; ") || undefined

    return {
      calculatedVolume: rawVolume,
      finalVolume: final,
      volume: final,
      volumeUsd: volumeNotional(final),
      leverage: calculatedLeverage,
      positionSize,
      volumeAdjusted: adjusted || liveEngineFactor !== 1 || riskVariantMultiplier !== 1 || systemVolumeFactor !== 1,
      adjustmentReason: [
        reason,
        liveEngineFactor !== 1 ? `live channel ratio ${liveEngineFactor.toFixed(2)}x applied` : undefined,
        riskVariantMultiplier !== 1 ? `variant ratio ${riskVariantMultiplier.toFixed(2)}x applied` : undefined,
        systemVolumeFactor !== 1
          ? `system volume factor ${systemVolumeFactor.toFixed(2)}x applied`
          : undefined,
      ].filter(Boolean).join(" | ") || undefined,
      riskAmount: adjustedRisk,
      intendedNotionalUsd: volumeNotional(rawVolume),
      exchangeMinNotionalUsd: volumeNotional(effectiveMin),
      accountBalance,
      positionCost: resolvedPositionCostFraction || undefined,
      positionCostPercent: resolvedPositionCostPercent || undefined,
      positionsAverage,
      liveEngineFactor,
      signalVolumeFactor: effectiveSignalVolumeFactor,
      sizeMultiplier: riskVariantMultiplier,
        exchangeMinVolume: effectiveMin,
        systemVolumeFactor,
        quantityStep: quantityRules.quantityStep,
        quantityPrecision: quantityRules.quantityPrecision,
        exchangeMinQuantity: quantityRules.minQuantity,
        volumeKind: isForex ? "lots" : "base",
        lotSize: isForex ? resolvedLotSize : undefined,
        conversionAvailable: forexConversionAvailable,
      conversionSource: isForex && symbol
          ? (quoteToUsdRate && quoteToUsdRate > 0 ? "provided_quote_to_usd" : "pair_price_or_quote")
          : undefined,
      maxExecutionNotionalUsd,
      liveMultiplierCapped: capAdjusted,
    }
  }

  /**
   * Resolve the LIVE engine + scaling factor for a given connection.
   *
   * Used by `calculateVolumeForConnection` when the caller passes
   * `tradeMode` explicitly OR leaves it for auto-resolve from the
   * connection's `is_preset_trade` / `is_live_trade` flags. Two-tier
   * factor stack:
   *
   *   per-connection override (saved by VolumeConfigurationPanel)
   *   > global setting (Settings → Overall → Volume Configuration)
   *   > 1.0 (canonical exchange-minimum ratio when unset)
   *
   * Trade-mode resolution from connection flags:
   *   - `is_preset_trade === true` AND `is_live_trade !== true` → "preset"
   *   - else                                                    → "main"
   *
   * Both flags true is unusual but possible during transitions; we
   * pick "main" because it's the conservative default — Preset's
   * factor often applies more aggressive multipliers and we don't
   * want an in-flight toggle to silently up-size existing live orders.
   *
   * Strategy callers (pseudo-position-manager) DO NOT call this helper
   * — they pass NO `tradeMode` to `calculateVolumeForConnection`, so
   * the engine factor never applies to pseudo positions per spec.
   */
  static resolveLiveEngine(
    connection: Record<string, unknown> | null | undefined,
    appSettings: Record<string, unknown> | null | undefined,
  ): {
    tradeMode: "main" | "preset"
    mainVolumeFactor: number
    presetVolumeFactor: number
    signalVolumeFactor: number
    volumeStepRatio: number
  } {
    const truthy = (v: unknown) =>
      v === true || v === "true" || v === 1 || v === "1"
    const num = (v: unknown, fallback: number) => {
      const n = Number(v)
      return Number.isFinite(n) && n > 0 ? n : fallback
    }
    const factor = (v: unknown): number => Math.max(MIN_VOLUME_FACTOR, Math.min(MAX_VOLUME_FACTOR, num(v, MIN_VOLUME_FACTOR)))
    const conn = connection || {}
    const app = appSettings || {}

    const isPreset = truthy(conn["is_preset_trade"])
    const isLive   = truthy(conn["is_live_trade"])
    const tradeMode: "main" | "preset" = isPreset && !isLive ? "preset" : "main"

    // Priority stack for the main (live) volume factor:
    //   1. Per-connection override in connection:{id} hash  → `live_volume_factor`
    //   2. Per-connection override in connection_settings:{id} overlay → same key
    //      (when the caller passes the merged settings object as `appSettings`)
    //   3. Global app_settings hash written by migration 034 → `volume_factor_live`
    //   4. Legacy UI-named variant                          → `mainTradeVolumeFactor`
    //   5. Snake-case UI variant                            → `main_trade_volume_factor`
      //   6. Canonical identity ratio (1.0) when unset
    //
    // Key-name history:
    //   Migration 034 writes `volume_factor_live` to app_settings.
    //   The volume endpoint writes `live_volume_factor` to connection:{id}.
    //   Older UI code may have written `mainTradeVolumeFactor` / `main_trade_volume_factor`.
    //   All variants are tried so every write path resolves correctly.
    const mainVolumeFactor = factor(
      conn["live_volume_factor"]
        ?? app["live_volume_factor"]
        ?? app["volume_factor_live"]
        ?? app["mainTradeVolumeFactor"]
        ?? app["main_trade_volume_factor"],
    )

    // Priority stack for the preset volume factor:
    //   1. Per-connection `preset_volume_factor`
    //   2. Global `volume_factor_preset` (migration 034)
    //   3. Legacy UI variants
    //   4. Canonical identity ratio (1.0) when unset
    const presetVolumeFactor = factor(
      conn["preset_volume_factor"]
        ?? app["preset_volume_factor"]
        ?? app["volume_factor_preset"]
        ?? app["presetTradeVolumeFactor"]
        ?? app["preset_trade_volume_factor"],
    )

    const signalVolumeFactor = factor(
      conn["signal_volume_factor"]
        ?? app["signal_volume_factor"]
        ?? app["volume_factor_signal"]
        ?? app["signalTradeVolumeFactor"]
        ?? app["signal_trade_volume_factor"]
        ?? app["signalVolumeFactor"],
    )

    const rawStep = num(
      conn["volume_step_ratio"]
        ?? app["volume_step_ratio"]
        ?? app["volumeStepRatio"]
        ?? app["main_volume_step_ratio"]
        ?? app["mainVolumeStepRatio"],
      DEFAULT_VOLUME_STEP_RATIO,
    )
    const volumeStepRatio = Math.max(MIN_VOLUME_STEP_RATIO, Math.min(MAX_VOLUME_STEP_RATIO, rawStep))

    return {
      tradeMode,
      mainVolumeFactor,
      presetVolumeFactor,
      signalVolumeFactor,
      volumeStepRatio,
    }
  }


  /**
   * Keep live-order sizing stable across tiny balance changes. The first
   * balance seen for each connection/mode becomes the sizing anchor; profit
   * only increases order size after the balance crosses anchor × (1 + step).
   * Drawdowns reset the anchor downward immediately so sizing never keeps using
   * a stale higher balance. Example: anchor 100, step 0.6 → recalc at >= 160.
   */
  private static async resolveSteppedSizingBalance(
    connectionId: string,
    tradeMode: "main" | "preset" | undefined,
    accountBalance: number,
    volumeStepRatio: number,
  ): Promise<{ sizingBalance: number; anchorBalance: number }> {
    const safeBalance = Number.isFinite(accountBalance) && accountBalance > 0 ? accountBalance : 0
    if (safeBalance <= 0) return { sizingBalance: accountBalance, anchorBalance: accountBalance }

    const mode = tradeMode === "preset" ? "preset" : "main"
    const step = Math.max(MIN_VOLUME_STEP_RATIO, Math.min(MAX_VOLUME_STEP_RATIO, Number(volumeStepRatio) || DEFAULT_VOLUME_STEP_RATIO))
    const key = `connection_volume_step_anchor:${connectionId}:${mode}`

    try {
      const existing = await getSettings(key)
      const rawAnchor = typeof existing === "object" && existing ? (existing as any).anchor_balance : existing
      const anchor = Number(rawAnchor)

      if (!Number.isFinite(anchor) || anchor <= 0 || safeBalance < anchor || safeBalance >= anchor * (1 + step)) {
        await setSettings(key, {
          anchor_balance: safeBalance,
          step_ratio: step,
          updated_at: new Date().toISOString(),
        })
        return { sizingBalance: safeBalance, anchorBalance: safeBalance }
      }

      return { sizingBalance: anchor, anchorBalance: anchor }
    } catch {
      return { sizingBalance: safeBalance, anchorBalance: safeBalance }
    }
  }

  /**
   * Calculate volume for a specific connection and symbol using Redis settings.
   *
   * ── `tradeMode` is an explicit, opt-in parameter ───────────────────
   * `calculateVolumeForConnection` is called from BOTH:
   *   - the pseudo-position manager (Strategy stack — ratio-only, MUST
   *     NOT see a volume multiplier per spec), and
   *   - the live-stage executor (real exchange orders — MUST see the
   *     multiplier).
   *
   * Auto-resolving the engine would silently apply the factor to
   * Strategy pseudo positions too, violating the spec. Instead the
   * caller decides:
   *   - Pseudo-position-manager (Strategy): omits `tradeMode` →
   *     `liveEngineFactor = 1` → ratio-only preserved.
   *   - Live-stage: passes `tradeMode: "main" | "preset"` explicitly
   *     (resolved via `resolveLiveEngine` at callsite).
   *
   * This is enforced by the type system: the only way to apply an
   * engine factor is to pass `tradeMode`, which the Strategy stack
   * never does.
   */
  static async calculateVolumeForConnection(
    connectionId: string,
    symbol: string,
    currentPrice: number,
    options: {
      tradeMode?: "main" | "preset"
      relationalVolumeContext?: VolumeContext
      relationalVolumeMultiplierOverride?: number
      /** Originating indication; `signal` applies the independent Signal factor. */
      indicationType?: string
      // Block/DCA variant multiplier from RealPosition.sizeMultiplier.
      // Absent / undefined → treated as 1.0 (no Block/DCA scaling).
      sizeMultiplier?: number
      /** See VolumeCalculationParams; reserved for a physical combined target. */
      allowUnboundedVariantMultiplier?: boolean
      /** Live bid/ask-aware PositionCost supplied by the market boundary. */
      positionCostPercentOverride?: number
      marketType?: MarketType
      lotSize?: number
      /** Quote-currency → USD rate for cross-pair Forex sizing. */
      quoteToUsdRate?: number
      // Live-stage margin retries can ask for a concrete leverage target
      // after an exchange-side leverage reduction. This keeps quantity
      // sizing coupled to the new margin target instead of blindly
      // resubmitting the quantity calculated for the original leverage.
      leverageOverride?: number
    } = {},
  ): Promise<VolumeCalculationResult> {
    try {
      await initRedis()

      // Get settings from Redis via the mirror-aware reader. The volume
      // calculator needs `exchangePositionCost`/`positionCost`,
      // `leveragePercentage`, and `useMaximalLeverage` from global app
      // settings plus per-connection overrides. Legacy defaults can remain in
      // `connection_settings:{id}` after migrations, while the Settings UI
      // writes the canonical mirror `settings:connection_settings:{id}`; read
      // both and let the canonical mirror win so live order sizing cannot fall
      // back to stale defaults in production.
      const globalSettings = (await getAppSettings()) || {}
      const connSettings = await getCanonicalConnectionSettingsOverlay(connectionId).catch(() => ({} as Record<string, string>))
      const connection = await getConnection(connectionId).catch(() => null)

      const settings: Record<string, unknown> = overlayNonEmpty(
        { ...(globalSettings as Record<string, unknown>) },
        connSettings as Record<string, unknown>,
      )
      if (connection) {
        const CONN_FIELDS_TO_OVERLAY = [
          "exchangePositionCost", "exchange_position_cost", "positionCost",
          "position_cost_percent", "positionCostPercent",
          "positions_average", "positionsAverage",
          "average_count", "averageCount", "market_type", "asset_class", "lot_size", "lotSize",
          "live_volume_factor", "preset_volume_factor", "signal_volume_factor", "volume_step_ratio",
          "leveragePercentage", "useMaximalLeverage",
        ] as const
        for (const f of CONN_FIELDS_TO_OVERLAY) {
          const v = (connection as Record<string, unknown>)[f]
          if (v !== undefined && v !== null && v !== "") settings[f] = v
        }
      }

      // ── Position cost resolution ─────────────────────────────────────
      // Priority: canonical per-connection settings overlay > connection:{id}
      // direct fields > global app_settings > built-in default 0.1%. Resolve
      // this AFTER all overlays; the old order calculated it before direct
      // connection/canonical settings were merged, producing default-sized live
      // orders despite saved operator sizing.
      const marketType = normalizeMarketType(
        options.marketType ?? settings.market_type ?? settings.asset_class,
        connection?.exchange,
      )
      const positionCostRaw =
        options.positionCostPercentOverride ??
        settings.exchangePositionCost ??
        settings.positionCost ??
        settings.exchange_position_cost ??
        settings.position_cost_percent ??
        settings.positionCostPercent ??
        POSITION_COST_PERCENT_DEFAULT
      const clampedPositionCostPercent = normalizePositionCostPercent(positionCostRaw)

      // ── Positions-average resolution ─────────────────────────────────
      const positionsAverage = (() => {
        const fallback = marketType === "forex" ? DEFAULT_FOREX_POSITIONS_AVERAGE : 2
        // A legacy global `positions_average` is commonly present even when
        // the connection intentionally stores only `average_count`. Resolve
        // the connection's aliases first so the global default cannot shadow
        // a saved per-connection sizing budget.
        const connectionPositionsAverage = connection
          ? (connection.positions_average
            ?? connection.positionsAverage
            ?? connection.average_count
            ?? connection.averageCount)
          : undefined
        const raw = parseFloat(String(
          connectionPositionsAverage
            ?? settings.positions_average
            ?? settings.positionsAverage
            ?? settings.average_count
            ?? settings.averageCount
            ?? fallback,
        ))
        return Number.isFinite(raw) && raw > 0 ? Math.min(600, raw) : fallback
      })()
      const lotSize = marketType === "forex"
        ? Math.max(1, Number(options.lotSize ?? settings.lot_size ?? settings.lotSize ?? connection?.lot_size) || DEFAULT_FOREX_LOT_SIZE)
        : undefined

      // Resolve effective leverage:
      //   useMaximalLeverage (default true)  → exchange predefinition max
      //   useMaximalLeverage false            → maxLeverage × (leveragePercentage / 100)
      //
      // Two downstream safety nets still apply after this:
      //   1. setLeverage(symbol, X) on the connector — venue clamps to per-symbol bracket.
      //   2. The live-stage 101204 auto-halve retry handles margin rejections.
      const exchangeMax   = getMaxLeverageForExchange(connection?.exchange)
      const useMaximal    = settings.useMaximalLeverage === true ||
                            settings.useMaximalLeverage === "true" ||
                            settings.useMaximalLeverage === undefined  // default on
      const levPct        = Math.max(1, Math.min(100, parseFloat(String(settings.leveragePercentage ?? "100"))))
      const overrideLeverage = Number(options.leverageOverride)
      const rawLeverage   = Number.isFinite(overrideLeverage) && overrideLeverage > 0
        ? Math.max(1, Math.floor(overrideLeverage))
        : useMaximal
          ? exchangeMax
          : Math.max(1, Math.round(exchangeMax * (levPct / 100)))

      // Delegate balance-fetch + leverage-cap to the helper method so the
      // logic lives in its own clean scope (no let mutation, no TDZ risk).
      const { accountBalance, maxLeverage, balanceIsFallback } =
        await VolumeCalculator.resolveBalanceAndLeverage(connectionId, rawLeverage)

      // ── Exchange minimum order size from Redis trading-pair metadata ─
      let tradingPair = await getRedisClient()
        .hgetall(tradingPairKey(symbol, connectionId))
        .catch(() => ({} as Record<string, unknown>))
      // loadExchangeQuantityRules (live stage) stores the venue contract as
      // camelCase `minQuantity`; older writers used `min_order_size`.
      // A minimum the venue enforced in a 101400 rejection (`minQuantityObserved`)
      // outranks a smaller contract figure.
      const positiveOrZero = (value: unknown) => {
        const parsed = Number(value)
        return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
      }
      const storedMinQuantity = Math.max(
        positiveOrZero(tradingPair?.minQuantity ?? tradingPair?.min_order_size),
        positiveOrZero(tradingPair?.minQuantityObserved),
      )
      const exchangeMinVolume = storedMinQuantity > 0 ? storedMinQuantity : undefined

      // ── Resolve engine factor IFF caller asked for it ──────────────
      //
      // We only do the connection-flag resolution when the caller
      // passed `options.tradeMode`. The pseudo-position-manager call
      // omits it, so this entire block is skipped for Strategy callers
      // — they go through with no engine multiplier (the in-place
      // ratio-only behaviour the spec requires).
      //
      // Live-stage callers pass tradeMode: "main" | "preset" explicitly.
      // Strategy callers omit it → liveEngineFactor stays 1.0.
      let resolvedMode: "main" | "preset" | undefined = options.tradeMode
      let mainVolumeFactor = 1
      let presetVolumeFactor = 1
      let signalVolumeFactor = 1
      let volumeStepRatio = DEFAULT_VOLUME_STEP_RATIO
      if (resolvedMode === "main" || resolvedMode === "preset") {
        // Pass BOTH the connection record (has live_volume_factor written
        // by the volume endpoint) AND the merged settings object (has
        // live_volume_factor from connection_settings overlay + global
        // volume_factor_live from app_settings) so resolveLiveEngine
        // can find the factor from whichever write path was used.
        const resolved = VolumeCalculator.resolveLiveEngine(connection, settings)
        mainVolumeFactor = resolved.mainVolumeFactor
        presetVolumeFactor = resolved.presetVolumeFactor
        signalVolumeFactor = resolved.signalVolumeFactor
        volumeStepRatio = resolved.volumeStepRatio
        // We honour the CALLER's explicit mode; resolveLiveEngine's
        // tradeMode result is informational here (used only when the
        // caller did not specify).
      }

      const steppedBalance = resolvedMode
        ? await VolumeCalculator.resolveSteppedSizingBalance(
            connectionId,
            resolvedMode,
            accountBalance,
            volumeStepRatio,
          )
        : { sizingBalance: accountBalance, anchorBalance: accountBalance }

      const exchangeMinNotionalUsdt = Number(
        tradingPair?.min_notional_usdt ??
        tradingPair?.minNotionalUsdt ??
        tradingPair?.min_notional ??
        tradingPair?.minNotional ??
        0,
      ) || 0
      const effectiveMinimumNotional = marketType === "forex"
        ? 0
        : Math.max(
            Number(exchangeMinVolume || 0) * Math.max(0, Number(currentPrice) || 0),
            exchangeMinNotionalUsdt,
            VolumeCalculator.UNIVERSAL_MIN_NOTIONAL_USD,
          )
      const pairQuantityRules = normalizeExchangeQuantityRules({
        minQuantity: exchangeMinVolume,
        minNotionalUsdt: exchangeMinNotionalUsdt,
        quantityStep: tradingPair?.quantity_step ?? tradingPair?.quantityStep ?? tradingPair?.step_size,
        quantityPrecision: tradingPair?.quantity_precision ?? tradingPair?.quantityPrecision,
      })
      // The budget must cover the actual quantity grid, not merely $5. For
      // example BTC's 0.0001 step at $79,000 requires $7.90 even with a $5 floor.
      const executableMinimumNotional = currentPrice > 0 && effectiveMinimumNotional > 0
        ? resolveExecutableQuantity(effectiveMinimumNotional / currentPrice, currentPrice, pairQuantityRules,
            { universalMinNotionalUsdt: VolumeCalculator.UNIVERSAL_MIN_NOTIONAL_USD }).quantity * currentPrice
        : 0
      const minimumNotionalCeilingAllowanceUsd = liveMinimumNotionalAllowanceUsd({
        connection,
        resolvedMode,
        sizingBalance: steppedBalance.sizingBalance,
        positionCostPercent: clampedPositionCostPercent,
        executableMinimumNotional,
        leverage: maxLeverage,
      })

      const result = this.calculatePositionVolume({
        positionCostPercent: clampedPositionCostPercent,
        positionsAverage,
        accountBalance: steppedBalance.sizingBalance,
        currentPrice,
        leverage: maxLeverage,
        exchangeMinVolume,
        exchangeMinNotionalUsdt,
        quantityStep: pairQuantityRules.quantityStep,
        quantityPrecision: pairQuantityRules.quantityPrecision,
        tradeMode: resolvedMode,
        mainVolumeFactor,
        presetVolumeFactor,
        signalVolumeFactor,
        indicationType: options.indicationType,
        relationalVolumeMultiplier: options.relationalVolumeMultiplierOverride ?? relationalVolumeFactor(settings.relationalVolumeRatios,{indicationType:options.indicationType,...options.relationalVolumeContext,symbol}),
        // Variant multiplier forwarded from the callsite (Block/DCA sizing).
        sizeMultiplier: options.sizeMultiplier,
        allowUnboundedVariantMultiplier: options.allowUnboundedVariantMultiplier === true,
        minimumNotionalCeilingAllowanceUsd,
        // Live orders only: strategy/pseudo callers pass no trade mode.
        minimumVolumeOnly: Boolean(resolvedMode) && minimumVolumeEnforced(settings),
        marketType,
        lotSize,
        symbol,
        quoteToUsdRate: options.quoteToUsdRate,
      })

      result.accountBalance = steppedBalance.sizingBalance
      result.volumeBalanceEffective = steppedBalance.sizingBalance
      result.volumeBalanceAnchor = steppedBalance.anchorBalance
      result.volumeStepRatio = volumeStepRatio
      result.balanceIsFallback = balanceIsFallback

      return result
    } catch (error) {
      console.error("[v0] Failed to calculate volume for connection:", error)
      throw error
    }
  }

  /**
   * Log volume calculation to Redis
   */
  static async logVolumeCalculation(
    connectionId: string,
    symbol: string,
    calculation: VolumeCalculationResult,
  ): Promise<void> {
    try {
      await initRedis()
      const client = getRedisClient()
      const logId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const logKey = `volume_calc:${connectionId}:${logId}`

      await client.set(logKey, JSON.stringify({
        connection_id: connectionId,
        symbol,
        leverage: calculation.leverage,
        calculated_volume: calculation.calculatedVolume,
        final_volume: calculation.finalVolume || calculation.volume,
        volume_usd: calculation.volumeUsd,
        volume_adjusted: calculation.volumeAdjusted,
        adjustment_reason: calculation.adjustmentReason || null,
        intended_notional_usd: calculation.intendedNotionalUsd,
        exchange_min_notional_usd: calculation.exchangeMinNotionalUsd,
        account_balance: calculation.accountBalance,
        balance_is_fallback: calculation.balanceIsFallback === true,
        position_cost: calculation.positionCost,
        position_cost_percent: calculation.positionCostPercent,
        positions_average: calculation.positionsAverage,
        live_engine_factor: calculation.liveEngineFactor,
        signal_volume_factor: calculation.signalVolumeFactor,
        size_multiplier: calculation.sizeMultiplier,
        volume_step_ratio: calculation.volumeStepRatio,
        volume_balance_anchor: calculation.volumeBalanceAnchor,
        volume_balance_effective: calculation.volumeBalanceEffective,
        quantity_step: calculation.quantityStep,
        quantity_precision: calculation.quantityPrecision,
        exchange_min_quantity: calculation.exchangeMinQuantity,
        volume_kind: calculation.volumeKind,
        lot_size: calculation.lotSize,
        max_execution_notional_usd: calculation.maxExecutionNotionalUsd,
        live_multiplier_capped: calculation.liveMultiplierCapped === true,
        created_at: new Date().toISOString(),
      }), { EX: VOLUME_CALC_LOG_RETENTION_SECONDS })

      // Store in Redis list instead of sorted set (Upstash doesn't support zadd)
      const volumeCalcsKey = `volume_calcs:${connectionId}`
      let volumeCalcs: string[] = []
      
      const existing = await client.get(volumeCalcsKey)
      if (existing) {
        try {
          const parsed = JSON.parse(existing)
          volumeCalcs = Array.isArray(parsed)
            ? parsed.map((value) => String(value)).filter(Boolean)
            : []
        } catch { volumeCalcs = [] }
      }
      
      // Prepend new entry
      volumeCalcs.unshift(logId)
      
      // Trim the index and eagerly delete detail keys that just fell out of
      // it. The detail TTL remains the safety net for orphaned/legacy keys.
      const evictedLogIds = volumeCalcs.length > VOLUME_CALC_LOG_INDEX_LIMIT
        ? volumeCalcs.slice(VOLUME_CALC_LOG_INDEX_LIMIT)
        : []
      if (evictedLogIds.length > 0) {
        await client.del(...evictedLogIds.map((id) => `volume_calc:${connectionId}:${id}`)).catch(() => 0)
        volumeCalcs = volumeCalcs.slice(0, VOLUME_CALC_LOG_INDEX_LIMIT)
      }
      
      await client.set(
        volumeCalcsKey,
        JSON.stringify(volumeCalcs),
        { EX: VOLUME_CALC_LOG_RETENTION_SECONDS },
      )
    } catch (error) {
      console.error("[v0] Failed to log volume calculation:", error)
    }
  }

  /**
   * Get volume calculation history from Redis
   */
  static async getVolumeHistory(connectionId: string, _symbol?: string, limit = 100) {
    try {
      await initRedis()
      const client = getRedisClient()

      // Get recent log IDs from list (prepended order, so slice from beginning)
      const volumeCalcsKey = `volume_calcs:${connectionId}`
      const existing = await client.get(volumeCalcsKey)
      
      let logIds: string[] = []
      if (existing) {
        try {
          const parsed = JSON.parse(existing)
          logIds = Array.isArray(parsed)
            ? parsed.map((value) => String(value)).filter(Boolean)
            : []
        } catch { logIds = [] }
      }
      
      if (!logIds || logIds.length === 0) return []

      // Take most recent entries (first in list)
      const recentIds = logIds.slice(0, Math.min(limit, logIds.length))
      
      const history = []
      for (const logId of recentIds) {
        const data = await client.get(`volume_calc:${connectionId}:${logId}`)
        if (data) {
          const parsed = typeof data === "string" ? JSON.parse(data) : data
          if (!_symbol || parsed.symbol === _symbol) {
            history.push(parsed)
          }
        }
      }

      return history.slice(0, limit)
    } catch (error) {
      console.error("[v0] Failed to get volume history:", error)
      return []
    }
  }

  /**
   * Calculate risk metrics for a position (pure math, no DB)
   */
  static calculateRiskMetrics(params: {
    entryPrice: number
    currentPrice: number
    volume: number
    leverage: number
    side: "long" | "short"
    stopLossPrice?: number
    takeProfitPrice?: number
  }) {
    const { entryPrice, currentPrice, volume, leverage, side, stopLossPrice, takeProfitPrice } = params

    const positionValue = volume * currentPrice
    const entryNotional = entryPrice * volume
    const safeLeverage = Math.max(1, Number(leverage) || 1)
    const marginUsd = entryNotional > 0 ? entryNotional / safeLeverage : 0

    // Leverage changes required margin and ROI; it never multiplies the
    // quote-currency PnL of a fixed contract quantity.
    const signedPriceMove = side === "long"
      ? currentPrice - entryPrice
      : entryPrice - currentPrice
    const unrealizedPnL = signedPriceMove * volume

    const unrealizedPnLPercent = entryNotional > 0 ? (unrealizedPnL / entryNotional) * 100 : 0
    const unrealizedRoiPercent = marginUsd > 0 ? (unrealizedPnL / marginUsd) * 100 : 0

    let potentialLoss = 0
    if (stopLossPrice) {
      if (side === "long") {
        potentialLoss = (stopLossPrice - entryPrice) * volume
      } else {
        potentialLoss = (entryPrice - stopLossPrice) * volume
      }
    }

    let potentialProfit = 0
    if (takeProfitPrice) {
      if (side === "long") {
        potentialProfit = (takeProfitPrice - entryPrice) * volume
      } else {
        potentialProfit = (entryPrice - takeProfitPrice) * volume
      }
    }

    let riskRewardRatio = 0
    if (potentialLoss !== 0) {
      riskRewardRatio = Math.abs(potentialProfit / potentialLoss)
    }

    return {
      positionValue,
      entryNotional,
      marginUsd,
      unrealizedPnL,
      unrealizedPnLPercent,
      unrealizedRoiPercent,
      potentialLoss,
      potentialProfit,
      riskRewardRatio,
    }
  }
}
