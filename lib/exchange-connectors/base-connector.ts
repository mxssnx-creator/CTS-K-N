/**
 * Base Exchange Connector Interface
 * All exchange connectors must implement this interface for consistency
 */

import { getRateLimiter } from "@/lib/rate-limiter"
import { EXCHANGE_API_TYPES } from "@/lib/connection-predefinitions"
import { validateApiType, validateContractType, getApiPath } from "@/lib/api-type-validator"

// Supported API types across all exchanges
export const VALID_API_TYPES = [
  "spot",
  "perpetual_futures",
  "futures",
  "unified",
  "contract",
  "inverse",
  "margin",
  "portfolio",
  "swap",
  "standard",
  "forex",
] as const

export type ValidApiType = typeof VALID_API_TYPES[number]

export interface ExchangeCredentials {
  apiKey: string
  apiSecret: string
  apiPassphrase?: string
  /** Broker account identifier for Forex account APIs. */
  accountId?: string
  /** Trader password used only by the explicitly selected private bridge. */
  accountPassword?: string
  /** Broker server/terminal name used by the private bridge. */
  accountServer?: string
  /** Separately hosted private MT4/MT5 bridge URL. */
  bridgeUrl?: string
  /** Optional bearer token for a non-loopback bridge endpoint. */
  bridgeToken?: string
  /** Optional terminal path/instance selector for the bridge. */
  terminalPath?: string
  /** Optional venue/API base URL overrides. Do not log with credentials. */
  apiBaseUrl?: string
  quotesBaseUrl?: string
  chartsUrl?: string
  symbolSuffix?: string
  executionMode?: string
  forexExecutionMode?: "read_only" | "mt5_bridge" | string
  readOnly?: boolean
  lotSize?: number
  quantityUnit?: "base_units" | "lots" | "contracts"
  positionCostPercent?: number
  spreadBufferPips?: number
  spreadMultiplier?: number
  positionsAverage?: number
  marketType?: "crypto" | "forex"
  isTestnet: boolean
  apiType?: string // API type: spot, perpetual_futures, futures, unified, etc.
  contractType?: string // Contract type: usdt-perpetual, coin-perpetual, spot
  subType?: string // Exchange-specific subtype (e.g., BingX subType)
  marginType?: string
  positionMode?: string
  connectionMethod?: string
  connectionLibrary?: string
}

export interface ExchangeBalance {
  asset: string
  free: number
  locked: number
  total: number
}

export interface ExchangeTicker {
  bid: number
  ask: number
  last: number
  digits?: number
  spreadPrice?: number
  spreadPips?: number
  spreadBps?: number
  spreadPercent?: number
  positionCostPercent?: number
  spreadSource?: "exchange_tick" | "broker_tick" | "unknown"
  change24h?: number
  timestamp?: number
  marketType?: "crypto" | "forex"
}

export interface ExchangePosition {
  symbol: string
  side: "long" | "short"
  contracts: number
  contractSize: number
  currentPrice: number
  markPrice: number
  entryPrice: number
  leverage: number
  marginType: "cross" | "isolated"
  unrealizedPnl: number
  realizedPnl: number
  liquidationPrice: number
  timestamp: number
  quantityUnit?: "contracts" | "lots" | "base_units"
  marketType?: "crypto" | "forex"
  /** Contract/lot size for unit-aware notional reporting. */
  lotSize?: number
  /** Quote-currency → USD conversion used for cross-pair reporting. */
  quoteToUsdRate?: number
  /** Native terminal position ticket, required for exact SL/TP mutation. */
  positionTicket?: number
  /** Venue position identifier, when the venue exposes one (for exact close). */
  positionId?: string
  exchangePositionId?: string
  /** Broker-reported protective levels, when the venue exposes them. */
  stopLoss?: number
  takeProfit?: number
}

export interface ExchangeOrder {
  orderId: string
  /** Venue-side idempotency key supplied by the caller, when the exchange returns it. */
  clientOrderId?: string
  symbol: string
  side: "buy" | "sell"
  type: "limit" | "market"
  quantity: number
  price: number
  status: "pending" | "filled" | "partially_filled" | "cancelled"
  filledQty: number
  filledPrice: number
  timestamp: number
  updateTime: number
  quantityUnit?: "contracts" | "lots" | "base_units"
  contractSize?: number
  /** Native venue order family, retained for protection/recovery audits. */
  orderType?: string
  /** Native conditional family, e.g. Bybit StopLoss/TakeProfit. */
  stopOrderType?: string
  /** Native trigger level for conditional orders. */
  triggerPrice?: number
  /** Native trigger direction when the venue exposes one. */
  triggerDirection?: number
  /** Native trigger price source, e.g. Bybit LastPrice. */
  triggerBy?: string
  /** Explicit hedge leg, when the venue exposes one. */
  positionSide?: string
  /** Native hedge/one-way position index, when the venue exposes one. */
  positionIdx?: number
  /** Native close-only flags retained so reconciliation can fail closed. */
  reduceOnly?: boolean
  closeOnTrigger?: boolean
  /** Native order filter/family, when the venue returns it. */
  orderFilter?: string
}

/**
 * One venue-confirmed execution belonging to an order settlement.
 *
 * `fee` keeps the venue sign (a negative value means a cost on BingX), while
 * `feeCost` is always a positive accounting expense.  Keeping both prevents a
 * connector-specific sign convention from leaking into the engines.
 */
export interface ExchangeOrderSettlementFill {
  tradeId: string
  price: number
  quantity: number
  realizedPnl: number
  fee: number
  feeCost: number
  timestamp: number
}

/**
 * Authoritative per-order accounting normalized across venues.
 *
 * Live engines must use this object (or confirmed execution price/quantity
 * fields when a venue has no settlement endpoint) for realised accounting.
 * A ticker, trigger price, requested price or configured fee percentage is
 * never an acceptable live-PnL source.
 */
export interface ExchangeOrderSettlement {
  orderId: string
  symbol: string
  filledQuantity: number
  averageFillPrice: number
  /** Realised PnL before the positive `tradingFee` cost. */
  grossRealizedPnl: number
  /** Positive trading-fee expense represented by this settlement. */
  tradingFee: number
  /** Venue-authoritative result after represented fees. */
  netRealizedPnl: number
  /** True when netRealizedPnl also incorporates the apportioned entry fee. */
  netIncludesEntryFee: boolean
  source:
    | "bingx_fill_history"
    | "bingx_order_detail"
    | "bybit_closed_pnl"
    | "bybit_execution_history"
    | "instaforex_trade_history"
  settledAt: number
  fills: ExchangeOrderSettlementFill[]
}

export interface ExchangeOrderSettlementOptions {
  startTime?: number
  endTime?: number
}

export interface ExchangeConnectorResult {
  success: boolean
  balance: number // USDT balance
  equity?: number
  availableMargin?: number
  unrealizedProfit?: number
  settlementAsset?: string
  btcPrice?: number // BTC/USDT price (optional)
  balances?: ExchangeBalance[]
  capabilities: string[]
  error?: string
  logs: string[]
}

/**
 * Optional per-order flags. Kept opt-in so existing callers and connector
 * subclasses that only care about (symbol, side, qty, price, type) keep
 * working unchanged.
 *
 *   reduceOnly    — force the order to only reduce an existing position
 *                   (required for SL / TP / manual-close orders on perp
 *                   exchanges; without it the order can open a NEW
 *                   opposite-side position on hedge-mode accounts).
 *   positionSide  — explicit hedge-mode side of the position this order
 *                   applies to ("LONG" | "SHORT"). Must match the side
 *                   of the opened position, NOT the side of the order.
 *                   When omitted, the connector falls back to deriving
 *                   it from the order `side`.
 *   hedgeMode     — hint from the caller telling the connector whether
 *                   the account is in hedge mode. When set to `false`
 *                   the connector MUST NOT emit a `positionSide` that
 *                   would be rejected on a one-way account.
 */
export interface PlaceOrderOptions {
  reduceOnly?: boolean
  positionSide?: "LONG" | "SHORT"
  hedgeMode?: boolean
  clientOrderId?: string
  /**
   * Venue-native full-position conditional close. The wire request must omit
   * quantity so the venue follows the physical position as its size changes.
   */
  closePosition?: boolean
  /** Native terminal ticket for exact position-scoped protection/close. */
  positionTicket?: number
  /** Optional native terminal SL/TP attached atomically to an entry request. */
  stopLossPrice?: number
  takeProfitPrice?: number
}

export interface ExactPositionCloseOptions {
  /** Stable venue/client id used to correlate the emergency close. */
  clientOrderId?: string
}

export abstract class BaseExchangeConnector {
  protected credentials: ExchangeCredentials
  protected logs: string[] = []
  protected timeout = 40000 // 40 seconds (increased from 10s to handle BingX API latency)
  protected rateLimiter: ReturnType<typeof getRateLimiter>

  constructor(credentials: ExchangeCredentials, exchange: string) {
    this.credentials = credentials
    this.rateLimiter = getRateLimiter(exchange)

    // The deterministic paper connector is a transport mode, not an exchange
    // venue. Validating it against real venue API/contract registries produced
    // false warnings on every safe dev boot and obscured actionable failures.
    if (String(exchange || "").trim().toLowerCase() !== "simulated") {
      const apiValidation = validateApiType(exchange, credentials.apiType || "")
      if (!apiValidation.isValid) {
        this.log(`WARNING: Invalid API type - ${apiValidation.error}`)
      }

      const contractValidation = validateContractType(exchange, credentials.apiType || "")
      if (!contractValidation.isValid) {
        this.log(`WARNING: Invalid contract type - ${contractValidation.error}`)
      }
    }
  }

  protected appendLog(message: string): string {
    const raw = String(message)
    const bounded = raw.length > 2_000 ? `${raw.slice(0, 1_999)}…` : raw
    // Detach sliced messages so a small retained line cannot keep the full
    // response string alive. Connector instances can live for many days.
    const line = JSON.parse(JSON.stringify(bounded)) as string
    this.logs.push(line)
    if (this.logs.length > 200) this.logs.splice(0, this.logs.length - 200)
    return line
  }

  protected log(message: string): void {
    const timestamp = new Date().toISOString()
    const logMessage = this.appendLog(`[${timestamp}] ${message}`)
    if (process.env.NODE_ENV !== "test" && !process.env.JEST_WORKER_ID) {
      console.log(`[v0] ${logMessage}`)
    }
  }

  /**
   * Unified swap-trade execution gateway.
   *
   * BingX implements this with a switch over operation names
   * ("placeOrder", "cancelOrder", "batchPlaceOrders", "closeAllPositions",
   * "getOpenOrders", "setKillSwitch", etc.). Other connectors may override
   * this to expose equivalent operations. The default implementation returns
   * a structured failure so callers can safely branch on `result.success`.
   */
  async executeSwapTrade(
    operation: string,
    _params: Record<string, any> = {},
  ): Promise<any> {
    this.log(`executeSwapTrade("${operation}") is not implemented for this connector`)
    return {
      success: false,
      error: `executeSwapTrade not implemented for ${this.credentials.connectionLibrary || "this"} connector`,
    }
  }

  /**
   * Get the API path for this connection's contract type
   * Different exchanges use different paths based on api_type
   */
  protected getApiPath(): string {
    return getApiPath(
      this.credentials.connectionLibrary || "unknown",
      this.credentials.apiType || "spot"
    )
  }

  /**
   * Validate that this connection can execute an operation for the given contract type
   */
  protected canExecuteOperation(operationType: "trading" | "positions" | "funding"): boolean {
    const apiType = this.credentials.apiType || "spot"
    
    // Spot trading: cannot do positions, limited funding
    if (apiType === "spot") {
      if (operationType === "positions") {
        this.log(`WARNING: Cannot fetch positions for spot trading account`)
        return false
      }
    }
    
    // Perpetual: can do all operations
    if (apiType === "perpetual" || apiType === "perpetual_futures") {
      return true
    }
    
    // All types: can do trading and funding
    return true
  }

  protected logError(message: string): void {
    const timestamp = new Date().toISOString()
    const logMessage = this.appendLog(`[${timestamp}] ERROR: ${message}`)
    console.error(`[v0] ${logMessage}`)
  }

  protected getEffectiveAccountType(): string {
    // CRITICAL: Contract types vs Account types are DIFFERENT concepts
    // 
    // CONTRACT TYPES (what you trade): spot, perpetual_futures, futures, unified
    //   - Defines the trading section/market you're accessing
    //   - Independent variable that affects API endpoints and base URLs
    //   - Examples: BTC/USDT spot, BTC/USDT perpetual futures
    //
    // ACCOUNT TYPES (how exchange organizes wallets): UNIFIED, CONTRACT, SPOT
    //   - Bybit-specific parameter for wallet-level organization
    //   - UNIFIED = all contract types in one wallet
    //   - CONTRACT = derivatives/futures only wallet
    //   - SPOT = spot trading only wallet
    //
    // This method maps contract types → Bybit accountType parameter
    
    const apiType = this.credentials.apiType || "unified"
    
    if (apiType === "unified") {
      return "UNIFIED"
    }
    if (apiType === "perpetual_futures" || apiType === "futures" || apiType === "contract") {
      return "CONTRACT"
    }
    if (apiType === "spot") {
      return "SPOT"
    }
    // Default to UNIFIED for backward compatibility
    return "UNIFIED"
  }

  /**
   * Rate-limited fetch. Accepts either a pre-built URL string or a
   * LAZY URL BUILDER function.
   *
   * WHY THE BUILDER MATTERS: signed exchange requests embed a `timestamp`
   * in the query string. When the rate-limiter queue is backed up, a URL
   * built at call time can sit in the queue for seconds before actually
   * being sent — by then the embedded timestamp is stale and exchanges
   * reject it (BingX code=100421 "timestamp mismatch"). Passing a builder
   * defers timestamp + signature computation to the moment the rate-limit
   * slot is actually acquired, so the timestamp is always fresh.
   */
  protected async rateLimitedFetch(
    url: string | (() => string),
    options?: RequestInit | (() => RequestInit),
  ): Promise<Response> {
    // this.timeout is enforced via the rate-limiter's executeTimeoutMs parameter.
    // The timeout starts at dispatch time (when the request leaves the queue and
    // begins executing), NOT at enqueue time. This prevents abort signals from
    // firing during legitimate queue-wait periods and killing requests before
    // they reach BingX.
    return this.rateLimiter.execute(
      async () => {
        // Resolve the URL INSIDE the rate-limit slot so lazily-built signed
        // URLs carry a timestamp from send time, not queue-entry time.
        const resolvedUrl = typeof url === "function" ? url() : url
        const resolvedOptions = typeof options === "function" ? options() : options

        const controller = new AbortController()
        // The rate-limiter's executeTimeoutMs fires Promise.race at this.timeout
        // already; this AbortController is a belt-and-suspenders abort so the
        // underlying TCP connection is also cleaned up on timeout.
        const timeoutId = setTimeout(() => controller.abort(), this.timeout)
        try {
          const response = await fetch(resolvedUrl, {
            ...resolvedOptions,
            signal: controller.signal,
          })
          clearTimeout(timeoutId)
          return response
        } catch (error) {
          clearTimeout(timeoutId)
          throw error
        }
      },
      undefined, // no caller AbortSignal — timeouts are managed by executeTimeoutMs
      this.timeout, // executeTimeoutMs: starts at dispatch, not enqueue
    )
  }

  abstract testConnection(): Promise<ExchangeConnectorResult>
  abstract getBalance(): Promise<ExchangeConnectorResult>
  abstract getCapabilities(): string[]

  // Trading Methods (Order Management)
  //
  // NOTE: the 6th `options` param is optional; subclasses that don't yet
  // understand reduce-only / positionSide / hedgeMode are free to ignore it
  // (TS method parameter contravariance allows a narrower implementation).
  abstract placeOrder(
    symbol: string,
    side: "buy" | "sell",
    quantity: number,
    price?: number,
    orderType?: "limit" | "market",
    options?: PlaceOrderOptions
  ): Promise<{ success: boolean; orderId?: string; error?: string }>

  /**
   * Place a CONDITIONAL (stop / take-profit) order.
   *
   * Why it exists: a regular LIMIT order placed at the trigger price is
   * NOT a stop-loss. For SL on a long it's a sell-limit *below* market —
   * which most exchanges reject as an aggressive reduce-only, or worse,
   * fill instantly at the current bid. The result is no actual exchange
   * protection at all. A real SL/TP on perp exchanges is a separate
   * conditional order family (BingX `STOP_MARKET` / `TAKE_PROFIT_MARKET`,
   * Bybit `triggerPrice` + `triggerDirection`, etc.).
   *
   * Connectors that support conditional orders MUST override this method.
   * The default places a take-profit as a resting limit, which is what a
   * target is. A stop-loss is refused: a limit at the stop price is already
   * marketable, so the venue would close the position on arrival.
   *
   * @param closeSide       Order side that CLOSES the position
   *                        (sell for a long, buy for a short).
   * @param triggerPrice    Absolute price at which the conditional order
   *                        becomes a market order on the exchange.
   * @param kind            "stop_loss" or "take_profit" — connectors
   *                        use this to pick the correct trigger
   *                        direction and / or order type.
   */
  async placeStopOrder(
    symbol: string,
    closeSide: "buy" | "sell",
    quantity: number,
    triggerPrice: number,
    kind: "stop_loss" | "take_profit",
    options: PlaceOrderOptions = {},
  ): Promise<{ success: boolean; orderId?: string; error?: string }> {
    if (options.closePosition) {
      return {
        success: false,
        error: "closePosition stop orders require a connector with native full-position protection",
      }
    }
    if (kind === "stop_loss") {
      return {
        success: false,
        error: `No native stop-loss order is implemented for ${this.constructor.name}; nothing was sent`,
      }
    }
    return this.placeOrder(symbol, closeSide, quantity, triggerPrice, "limit", options)
  }

  /** True when this connector has its own answer for conditional orders. */
  hasOwnStopOrderPath(): boolean {
    return this.placeStopOrder !== BaseExchangeConnector.prototype.placeStopOrder
  }

  abstract cancelOrder(symbol: string, orderId: string): Promise<{ success: boolean; error?: string }>

  abstract getOrder(symbol: string, orderId: string): Promise<ExchangeOrder | null>

  abstract getOpenOrders(symbol?: string): Promise<ExchangeOrder[]>

  abstract getOrderHistory(symbol?: string, limit?: number): Promise<ExchangeOrder[]>

  /**
   * Return venue-confirmed fills/PnL/fees for one exact order id.
   *
   * Connectors without a settlement endpoint deliberately return null.  This
   * optional default keeps those connectors source-compatible while allowing
   * Main/Direct Trade to distinguish "not settled yet" from a zero-PnL trade.
   */
  async getOrderSettlement(
    _symbol: string,
    _orderId: string,
    _options: ExchangeOrderSettlementOptions = {},
  ): Promise<ExchangeOrderSettlement | null> {
    return null
  }

  // Position Methods (Perpetual/Futures Only)
  abstract getPositions(symbol?: string): Promise<ExchangePosition[]>

  abstract getPosition(symbol: string, direction?: "long" | "short"): Promise<ExchangePosition | null>

  abstract modifyPosition(
    symbol: string,
    leverage?: number,
    marginType?: "cross" | "isolated"
  ): Promise<{ success: boolean; error?: string }>

  abstract closePosition(symbol: string, positionSide?: "long" | "short"): Promise<{ success: boolean; error?: string }>

  /**
   * Close one exact native position.  The default deliberately fails closed:
   * a symbol-only close is not an equivalent operation and may touch an
   * external/manual position in the same symbol slot.
   */
  async closePositionByTicket(
    _symbol: string,
    _positionTicket: number,
    _quantity?: number,
    _options: ExactPositionCloseOptions = {},
  ): Promise<{ success: boolean; error?: string }> {
    return {
      success: false,
      error: "Exact position-ticket close is not supported by this connector",
    }
  }

  // Funding Methods (Deposits/Withdrawals)
  abstract getDepositAddress(coin: string): Promise<{ address?: string; error?: string }>

  abstract withdraw(coin: string, address: string, amount: number): Promise<{ success: boolean; txId?: string; error?: string }>

  abstract getTransferHistory(limit?: number): Promise<Array<{ type: string; coin: string; amount: number; timestamp: number }>>

  // Risk Management Methods
  abstract setLeverage(symbol: string, leverage: number): Promise<{ success: boolean; error?: string }>

  abstract setMarginType(symbol: string, marginType: "cross" | "isolated"): Promise<{ success: boolean; error?: string }>

  abstract setPositionMode(hedgeMode: boolean): Promise<{ success: boolean; error?: string }>

  abstract getTicker(symbol: string): Promise<ExchangeTicker | null>

  abstract getOHLCV(symbol: string, timeframe?: string, limit?: number): Promise<Array<{timestamp: number; open: number; high: number; low: number; close: number; volume: number}> | null>

  async getTopSymbols(_limit?: number): Promise<string[]> {
    return []
  }

  /**
   * Validate API type is supported for the exchange
   * @param exchange - Exchange name (e.g., "bybit", "bingx")
   * @param apiType - API type to validate (e.g., "spot", "perpetual_futures")
   * @returns true if valid, false if not
   */
  static validateApiType(exchange: string, apiType?: string): boolean {
    if (!apiType) return true // Undefined is OK, will use default

    const supported = EXCHANGE_API_TYPES[exchange.toLowerCase()]
    if (!supported) {
      console.warn(`[v0] [Connector] Unknown exchange: ${exchange}`)
      return false
    }

    const isValid = supported.includes(apiType)
    if (!isValid) {
      console.warn(`[v0] [Connector] Invalid API type '${apiType}' for ${exchange}. Supported: ${supported.join(", ")}`)
    }

    return isValid
  }

  /**
   * Get supported API types for an exchange
   * @param exchange - Exchange name
   * @returns Array of supported API types
   */
  static getSupportedApiTypes(exchange: string): string[] {
    return EXCHANGE_API_TYPES[exchange.toLowerCase()] || []
  }
}
