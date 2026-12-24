import { trendReversalAt } from "@/shared/cts-reversal/reversal";
import { latestWilderRsi } from "@/lib/wilder-rsi"
import { getRedisClient, initRedis, type RedisClientLike } from "@/lib/redis-db"
import {
  DEFAULT_MIN_STOP_LOSS_PCT,
  DEFAULT_MIN_TRAILING_STOP_DISTANCE_PCT,
  getActiveProtectionFloors,
  resolveProtectionFloors,
  protectionFloorsForRange,
} from "@/lib/protection-floors"
import {
  ALL_SIGNAL_SOURCE_DEFINITIONS as SIGNAL_SOURCE_DEFINITIONS,
  getSignalSource,
  getSignalSourceDescriptors,
  signalSourceSupportsSymbol,
  type SignalCandle,
  type SignalSourceDefinition,
  type SignalSourceDescriptor,
} from "@/lib/signal-source-registry"
import {
  SIGNAL_TRAILING_DEFAULT_MIN_STOP_PCT,
  SIGNAL_TRAILING_DEFAULT_POSITIVE_MOVE_RATIO,
  SIGNAL_TRAILING_DEFAULT_START_PCT,
  SIGNAL_TRAILING_DEFAULT_UPDATE_STOP_RANGE_RATIO,
  SIGNAL_TRAILING_MIN_STOP_PCT_FLOOR,
} from "@/lib/signal-trailing"
import { signalCoordinationRange, signalDistanceForStop } from "@/lib/signal-range-sets"
import { normalizeSignalTakeProfitSteps, signalStepStrategyRange } from "@/lib/signal-config-matrix"
import {
  MAX_STOP_LOSS_TO_TAKE_PROFIT_RATIO,
  normalizeProtectionPercentages,
} from "@/lib/trade-protection-contract"
import {
  SIGNAL_MAX_POSITIONS_DEFAULT,
  SIGNAL_POSITION_SELECTION_MODE,
  calculateSignalCandidateQuality,
  normalizeSignalMaxPositions,
  normalizeSignalMaxOrders,
  normalizeSignalMaxOrdersPerSymbol,
  normalizeSignalMinProfitFactor,
  SIGNAL_MAX_ORDERS_DEFAULT,
  SIGNAL_MIN_PF_DEFAULT,
  normalizeSignalPositionSelectionMode,
  signalCandidateRankKey,
  type SignalPositionSelectionMode,
} from "@/lib/signal-position-policy"
import {
  PREVIOUS_POSITION_MIN_PF_RATIO,
  movePctToMainTradePfRatio,
  netMovePctAfterPositionCost,
} from "@/lib/main-trade-profit-factor"
import { normalizeTradeDirection } from "@/lib/trade-direction"
import { simulatedCloseCostPercent } from "@/lib/trading-round-trip-cost"
import { isForexSymbol } from "@/lib/forex-market"
import { INDICATION_SET_RETENTION_SECONDS } from "@/lib/redis-retention"
import { iterateRedisSetMembers } from "@/lib/redis-scan"
import {
  SIGNAL_SOURCE_VALIDATION_SETTINGS_DEFAULT,
  dedupeCorrelatedSignalEvaluations,
  filterDispatchableSignalEvaluations,
  normalizeSignalSourceValidationSettings,
  validatedConsensusSatisfied,
  type SignalSourceValidationSettings,
} from "@/lib/signal-source-validation"
import { readSignalSourceSnapshot, snapshotDispatchView } from "@/lib/signal-source-validation-store"

export type SignalDirection = "long" | "short"
export type SignalPerformanceDirection = SignalDirection | "overall"
export const SIGNAL_PERFORMANCE_LOOKBACK = 12
export const SIGNAL_SOURCE_PERFORMANCE_LOOKBACK = 12
export const SIGNAL_LANE_PERFORMANCE_LOOKBACK = 10
export const SIGNAL_LIVE_DISABLE_LOOKBACK = 16
// Signal's OWN exact-configuration minimum. It used to alias the system-wide
// Previous-position contract (1.1), which Axis and Stage logic share and which
// stays as it is; Signals now have their own operator setting whose default is
// 1.25 (a value below 1.2 is raised to 1.25, see normalizeSignalMinProfitFactor).
export const SIGNAL_CONFIG_MINIMUM_PF_RATIO = SIGNAL_MIN_PF_DEFAULT
export const SIGNAL_REQUEST_INTERVAL_MIN_SECONDS = 30
export const SIGNAL_REQUEST_INTERVAL_MAX_SECONDS = 3600

export interface SignalSourceSettings {
  enabled: boolean
  weight: number
  disabledSymbols: string[]
  disabledLanes: string[]
}

export interface SignalIndicationSettings {
  enabled: boolean
  directExecutionEnabled: boolean
  trailingEnabled: boolean
  trailingOnly: boolean
  trailingStartPct: number
  trailingMinStopPct: number
  trailingPositiveMoveRatio: number
  trailingUpdateStopRangeRatio: number
  timeframeMinutes: number
  candleLimit: number
  maxSourcesPerCycle: number
  maxPositionsTotal: number
  /**
   * Most orders of the active Signal positions, partial fills included, every
   * internal position row counting as an order; 0 = unlimited (default).
   */
  maxOrders: number
  /** Optional cap on the orders of ONE symbol; 0 = unlimited (default), a finite value below 32 becomes 32. */
  maxOrdersPerSymbol: number
  sourceBasePositionsLimit: number
  symbolsPerSourceLimit: number
  sourceSymbolOrder: "volatility_12h"
  positionSelectionMode: SignalPositionSelectionMode
  requestIntervalSeconds: number
  requestTimeoutMs: number
  concurrency: number
  minimumSourceSignals: number
  /** InstaForex has one authoritative broker OHLC feed; keep its quorum explicit. */
  minimumSourceSignalsForex: number
  minimumAgreement: number
  minimumConfidence: number
  minimumStrength: number
  stopLossMinPct: number
  stopLossMaxPct: number
  /** Operator floor for every Signal stop-loss distance (percent, default 0.5). */
  minStopLossPct: number
  /** Operator floor for every Signal trailing-stop distance (percent, default 0.5). */
  minTrailingStopDistancePct: number
  stopLossAtrMultiplier: number
  takeProfitRewardRisk: number
  takeProfitMaxPct: number
  performanceLookback: number
  performanceMinSamples: number
  performanceDisableBelowPnl: number
  configMinimumPfRatio: number
  /** Independent lookbacks that must agree before a distance-range config fires. */
  signalSourcesRequired: number
  signalAutoPfEnabled: boolean
  signalAutoPfSamples: number
  signalAutoPfPause: number
  /** Take-profit steps (0.1 % each, 1-18) that run as their own lanes per source, stop and side. Empty: none. */
  takeProfitSteps: number[]
  performanceCooldownMinutes: number
  circuitFailureThreshold: number
  circuitCooldownSeconds: number
  databaseSize: number
  /** Source validation gate, active-source capacity and coordination tactics. */
  sourceValidation: SignalSourceValidationSettings
  sources: Record<string, SignalSourceSettings>
}

export interface SignalRisk {
  stopLossPct: number
  takeProfitPct: number
  rewardRisk: number
  sourceIds: string[]
  sourceId?: string
  configId?: string
  configIds?: string[]
  signalLanes?: Array<{ sourceId: string; configId: string }>
  trailing?: boolean
  trailingStopPct?: number
  agreement: number
  confidence: number
  generatedAt: number
}

export interface SignalSourceEvaluation {
  sourceId: string
  sourceName: string
  direction: SignalDirection
  confidence: number
  strength: number
  stopLossPct: number
  takeProfitPct: number
  rewardRisk: number
  atrPct: number
  lastPrice: number
  candleCount: number
  weight: number
}

export interface SignalPerformanceState {
  sourceId: string
  symbol: string
  direction: SignalDirection
  count: number
  wins: number
  grossProfit: number
  grossLoss: number
  profitFactor: number
  totalPnl: number
  averagePnl: number
  winRate: number
  autoDisabled: boolean
  disabledUntil: number
  updatedAt: number
  configId?: string
  costRelativeRatio?: number
  permanentlyDisabled?: boolean
}

export interface SignalPerformanceDecision {
  allowed: boolean
  probe: boolean
  state: SignalPerformanceState
  reason: "bootstrap" | "performing" | "negative_pnl" | "cooldown_probe"
}

export interface SignalSourceHealth {
  sourceId: string
  successes: number
  failures: number
  consecutiveFailures: number
  lastLatencyMs: number
  lastCandleCount: number
  lastStopLossPct?: number
  lastSuccessAt?: number
  lastFailureAt?: number
  lastError?: string
  circuitOpenUntil: number
}

export interface ProcessSignalIndicationsOptions {
  connectionId: string
  symbol: string
  settings?: unknown
  positionCostPct?: number
  now?: number
  fetchImpl?: typeof fetch
  sourceCursor?: number
  persist?: boolean
  /**
   * Start or reuse the production source cycle without waiting for remote
   * providers to finish. The completed, cached snapshot is returned on a
   * later call. Explicit adapter/test calls always remain synchronous unless
   * they opt into this mode themselves.
   */
  waitForCompletion?: boolean
}

export interface SignalSettingsResponse {
  settings: SignalIndicationSettings
  sources: SignalSourceDescriptor[]
}

const PERFORMANCE_TTL_SECONDS = 90 * 24 * 60 * 60
const HEALTH_TTL_SECONDS = 7 * 24 * 60 * 60
export const SIGNAL_INDICATION_STORAGE_KEY = "indications:signal"

const RECORD_SIGNAL_OUTCOME_LUA = `
local markerKey = KEYS[1]
local sampleKey = KEYS[2]
local stateKey = KEYS[3]
local indexKey = KEYS[4]
local marker = redis.call("SET", markerKey, ARGV[1], "NX", "EX", ARGV[2])
if not marker then return 0 end

redis.call("LPUSH", sampleKey, ARGV[3])
redis.call("LTRIM", sampleKey, 0, tonumber(ARGV[4]) - 1)
local samples = redis.call("LRANGE", sampleKey, 0, tonumber(ARGV[4]) - 1)
local count = 0
local wins = 0
local totalPnl = 0
local grossProfit = 0
local grossLoss = 0
for _, raw in ipairs(samples) do
  local ok, decoded = pcall(cjson.decode, raw)
  if ok and type(decoded) == "table" then
    local pnl = tonumber(decoded["pnl"])
    if pnl then
      count = count + 1
      totalPnl = totalPnl + pnl
      if pnl > 0 then
        wins = wins + 1
        grossProfit = grossProfit + pnl
      elseif pnl < 0 then
        grossLoss = grossLoss - pnl
      end
    end
  end
end
local profitFactor = 0
if grossLoss > 0 then
  profitFactor = grossProfit / grossLoss
elseif grossProfit > 0 then
  profitFactor = 999
end
local autoDisabled = count >= tonumber(ARGV[5]) and totalPnl < tonumber(ARGV[6])
local disabledUntil = 0
if autoDisabled then disabledUntil = tonumber(ARGV[1]) + tonumber(ARGV[7]) end
redis.call("HSET", stateKey,
  "sourceId", ARGV[8],
  "symbol", ARGV[9],
  "direction", ARGV[10],
  "count", tostring(count),
  "wins", tostring(wins),
  "grossProfit", tostring(grossProfit),
  "grossLoss", tostring(grossLoss),
  "profitFactor", tostring(profitFactor),
  "totalPnl", tostring(totalPnl),
  "averagePnl", tostring(count > 0 and totalPnl / count or 0),
  "winRate", tostring(count > 0 and wins / count or 0),
  "autoDisabled", autoDisabled and "1" or "0",
  "disabledUntil", tostring(disabledUntil),
  "updatedAt", ARGV[1])
redis.call("SADD", indexKey, stateKey)
redis.call("EXPIRE", markerKey, tonumber(ARGV[2]))
redis.call("EXPIRE", sampleKey, tonumber(ARGV[2]))
redis.call("EXPIRE", stateKey, tonumber(ARGV[2]))
redis.call("EXPIRE", indexKey, tonumber(ARGV[2]))
return 1
`

const DEFAULT_SOURCE_SETTINGS = Object.fromEntries(
  SIGNAL_SOURCE_DEFINITIONS.map((source) => [
    source.id,
    {
      enabled: source.enabledByDefault,
      weight: source.priority === 1 ? 1 : source.priority === 2 ? 0.9 : 0.75,
      disabledSymbols: [],
      disabledLanes: [],
    },
  ]),
) as Record<string, SignalSourceSettings>

export const DEFAULT_SIGNAL_INDICATION_SETTINGS: SignalIndicationSettings = {
  enabled: true,
  directExecutionEnabled: true,
  trailingEnabled: true,
  trailingOnly: false,
  trailingStartPct: SIGNAL_TRAILING_DEFAULT_START_PCT,
  trailingMinStopPct: SIGNAL_TRAILING_DEFAULT_MIN_STOP_PCT,
  trailingPositiveMoveRatio: SIGNAL_TRAILING_DEFAULT_POSITIVE_MOVE_RATIO,
  trailingUpdateStopRangeRatio: SIGNAL_TRAILING_DEFAULT_UPDATE_STOP_RANGE_RATIO,
  timeframeMinutes: 1,
  candleLimit: 60,
  maxSourcesPerCycle: SIGNAL_SOURCE_DEFINITIONS.length,
  maxPositionsTotal: SIGNAL_MAX_POSITIONS_DEFAULT,
  maxOrders: SIGNAL_MAX_ORDERS_DEFAULT,
  maxOrdersPerSymbol: SIGNAL_MAX_ORDERS_DEFAULT,
  sourceBasePositionsLimit: SIGNAL_MAX_POSITIONS_DEFAULT,
  symbolsPerSourceLimit: 10,
  sourceSymbolOrder: "volatility_12h",
  positionSelectionMode: SIGNAL_POSITION_SELECTION_MODE,
  requestIntervalSeconds: SIGNAL_REQUEST_INTERVAL_MIN_SECONDS,
  requestTimeoutMs: 2500,
  concurrency: 10,
  minimumSourceSignals: 3,
  minimumSourceSignalsForex: 1,
  minimumAgreement: 0.6,
  minimumConfidence: 0.6,
  minimumStrength: 0.2,
  stopLossMinPct: 0.2,
  stopLossMaxPct: 1.5,
  minStopLossPct: DEFAULT_MIN_STOP_LOSS_PCT,
  minTrailingStopDistancePct: DEFAULT_MIN_TRAILING_STOP_DISTANCE_PCT,
  stopLossAtrMultiplier: 0.85,
  takeProfitRewardRisk: 1.8,
  takeProfitMaxPct: 5,
  performanceLookback: SIGNAL_PERFORMANCE_LOOKBACK,
  performanceMinSamples: SIGNAL_PERFORMANCE_LOOKBACK,
  performanceDisableBelowPnl: 0,
  configMinimumPfRatio: SIGNAL_CONFIG_MINIMUM_PF_RATIO,
  signalSourcesRequired: 2,
  signalAutoPfEnabled: true,
  signalAutoPfSamples: 24,
  signalAutoPfPause: 12,
  takeProfitSteps: [],
  performanceCooldownMinutes: 60,
  circuitFailureThreshold: 3,
  circuitCooldownSeconds: 120,
  databaseSize: 250,
  sourceValidation: SIGNAL_SOURCE_VALIDATION_SETTINGS_DEFAULT,
  sources: DEFAULT_SOURCE_SETTINGS,
}

const globalSignalState = globalThis as typeof globalThis & {
  __signalSourceFetchCache?: Map<string, { expiresAt: number; promise: Promise<SignalCandle[]> }>
  __signalSourceHealth?: Map<string, SignalSourceHealth>
  __signalCycleCache?: Map<string, { expiresAt: number; indications: any[] }>
  __signalCycleInflight?: Map<string, Promise<any[]>>
  __signalCycleGeneration?: number
  __signalSettingsCache?: { expiresAt: number; settings: SignalIndicationSettings }
}

const FETCH_CACHE = globalSignalState.__signalSourceFetchCache ??
  (globalSignalState.__signalSourceFetchCache = new Map())
const HEALTH_CACHE = globalSignalState.__signalSourceHealth ??
  (globalSignalState.__signalSourceHealth = new Map())
const CYCLE_CACHE = globalSignalState.__signalCycleCache ??
  (globalSignalState.__signalCycleCache = new Map())
const CYCLE_INFLIGHT = globalSignalState.__signalCycleInflight ??
  (globalSignalState.__signalCycleInflight = new Map())
const FETCH_CACHE_MAX = 2048
const CYCLE_CACHE_MAX = 2048

export function invalidateSignalCycleCache(): void {
  CYCLE_CACHE.clear()
  CYCLE_INFLIGHT.clear()
  globalSignalState.__signalCycleGeneration =
    (globalSignalState.__signalCycleGeneration ?? 0) + 1
}

export function invalidateSignalSettingsCache(): void {
  delete globalSignalState.__signalSettingsCache
}

/** Effective Signal SL minimum: configured stopLossMinPct raised to the operator floor. */
export function effectiveSignalStopLossMinPct(
  settings: Pick<SignalIndicationSettings, "stopLossMinPct"> & Partial<Pick<SignalIndicationSettings, "minStopLossPct">>,
): number {
  return Math.max(
    Number(settings.stopLossMinPct) || 0,
    Number(settings.minStopLossPct) || DEFAULT_MIN_STOP_LOSS_PCT,
  )
}

function boundedNumber(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = Number(value)
  return Math.max(min, Math.min(max, Number.isFinite(parsed) ? parsed : fallback))
}

function bool(value: unknown, fallback: boolean): boolean {
  if (value === true || value === 1 || value === "1" || value === "true") return true
  if (value === false || value === 0 || value === "0" || value === "false") return false
  return fallback
}

export function normalizeSignalIndicationSettings(input: unknown): SignalIndicationSettings {
  const raw = input && typeof input === "object" && !Array.isArray(input)
    ? input as Record<string, any>
    : {}
  const sourceInput = raw.sources && typeof raw.sources === "object" && !Array.isArray(raw.sources)
    ? raw.sources as Record<string, any>
    : {}
  const sources = Object.fromEntries(SIGNAL_SOURCE_DEFINITIONS.map((source) => {
    const fallback = DEFAULT_SOURCE_SETTINGS[source.id]
    const incoming = sourceInput[source.id] && typeof sourceInput[source.id] === "object"
      ? sourceInput[source.id]
      : {}
    const disabledSymbols = Array.isArray(incoming.disabledSymbols)
      ? Array.from(new Set(
          incoming.disabledSymbols
            .map((value: unknown) => String(value ?? "").trim())
            .filter(Boolean)
            .map((value: string) => normalizeSymbol(value)),
        ))
      : []
    const disabledLanes = Array.isArray(incoming.disabledLanes)
      ? Array.from(new Set(
          incoming.disabledLanes
            .map(normalizeDisabledSignalLane)
            .filter((value: string | null): value is string => Boolean(value)),
        ))
      : []
    return [source.id, {
      enabled: bool(incoming.enabled, fallback.enabled),
      weight: boundedNumber(incoming.weight, fallback.weight, 0.1, 2),
      disabledSymbols,
      disabledLanes,
    }]
  })) as Record<string, SignalSourceSettings>

  const stopLossMinPct = boundedNumber(
    raw.stopLossMinPct,
    DEFAULT_SIGNAL_INDICATION_SETTINGS.stopLossMinPct,
    0.2,
    2,
  )
  const protectionFloors = resolveProtectionFloors(raw)
  const stopLossMaxPct = Math.max(
    stopLossMinPct,
    protectionFloors.minStopLossPct,
    boundedNumber(raw.stopLossMaxPct, DEFAULT_SIGNAL_INDICATION_SETTINGS.stopLossMaxPct, 0.2, 5),
  )
  // Exact-config evaluation uses a fixed window so equal lanes always use the
  // same evidence. Source-wide rows remain diagnostic and never suppress an
  // independent exact configuration.
  const performanceLookback = SIGNAL_PERFORMANCE_LOOKBACK
  const performanceMinSamples = SIGNAL_PERFORMANCE_LOOKBACK
  // Every enabled compatible adapter is processed. This retained field is
  // fixed to the complete registry size for backward-compatible payloads.
  const maxSourcesPerCycle = SIGNAL_SOURCE_DEFINITIONS.length
  const minimumSourceSignals = Math.min(
    maxSourcesPerCycle,
    Math.round(boundedNumber(
      raw.minimumSourceSignals,
      DEFAULT_SIGNAL_INDICATION_SETTINGS.minimumSourceSignals,
      2,
      20,
    )),
  )
  const minimumSourceSignalsForex = Math.min(
    maxSourcesPerCycle,
    Math.round(boundedNumber(
      raw.minimumSourceSignalsForex,
      DEFAULT_SIGNAL_INDICATION_SETTINGS.minimumSourceSignalsForex,
      1,
      20,
    )),
  )
  const legacyCacheIntervalSeconds = Number(raw.cacheTtlMs) / 1000
  const requestIntervalSeconds = Math.round(boundedNumber(
    raw.requestIntervalSeconds,
    Number.isFinite(legacyCacheIntervalSeconds)
      ? legacyCacheIntervalSeconds
      : DEFAULT_SIGNAL_INDICATION_SETTINGS.requestIntervalSeconds,
    SIGNAL_REQUEST_INTERVAL_MIN_SECONDS,
    SIGNAL_REQUEST_INTERVAL_MAX_SECONDS,
  ))
  const trailingOnly = bool(raw.trailingOnly, DEFAULT_SIGNAL_INDICATION_SETTINGS.trailingOnly)
  const trailingEnabled =
    trailingOnly || bool(raw.trailingEnabled, DEFAULT_SIGNAL_INDICATION_SETTINGS.trailingEnabled)

  return {
    enabled: bool(raw.enabled, true),
    // Fresh exact configurations always bootstrap. Keep the legacy response
    // field pinned to true so persisted settings and clients retain a stable
    // schema without allowing a bypass of the mature exact-config gate.
    directExecutionEnabled: true,
    trailingEnabled,
    trailingOnly,
    trailingStartPct: boundedNumber(
      raw.trailingStartPct,
      DEFAULT_SIGNAL_INDICATION_SETTINGS.trailingStartPct,
      0,
      10,
    ),
    // This floor is an execution invariant. Persisted legacy values and
    // manually-crafted API payloads cannot weaken the Signal trailing stop.
    trailingMinStopPct: boundedNumber(
      raw.trailingMinStopPct,
      DEFAULT_SIGNAL_INDICATION_SETTINGS.trailingMinStopPct,
      // The pre-existing 0.8 % Signal floor stays the effective minimum while
      // it is higher than the operator trailing-distance floor.
      Math.max(SIGNAL_TRAILING_MIN_STOP_PCT_FLOOR, protectionFloors.minTrailingStopDistancePct),
      10,
    ),
    trailingPositiveMoveRatio: boundedNumber(
      raw.trailingPositiveMoveRatio,
      DEFAULT_SIGNAL_INDICATION_SETTINGS.trailingPositiveMoveRatio,
      0.05,
      1,
    ),
    trailingUpdateStopRangeRatio: boundedNumber(
      raw.trailingUpdateStopRangeRatio,
      DEFAULT_SIGNAL_INDICATION_SETTINGS.trailingUpdateStopRangeRatio,
      0.1,
      1,
    ),
    // Signal is intentionally a one-minute short-horizon lane. Common
    // technical indicators own the configurable 1/5/15-minute grid.
    timeframeMinutes: 1,
    candleLimit: Math.round(boundedNumber(raw.candleLimit, 60, 20, 250)),
    maxSourcesPerCycle,
    maxPositionsTotal: normalizeSignalMaxPositions(raw.maxPositionsTotal),
    maxOrders: normalizeSignalMaxOrders(raw.maxOrders),
    // The former maxPositionsPerSymbol counted internal rows, which are orders;
    // it is not carried over (a stored value is simply ignored).
    maxOrdersPerSymbol: normalizeSignalMaxOrdersPerSymbol(raw.maxOrdersPerSymbol),
    sourceBasePositionsLimit: normalizeSignalMaxPositions(raw.sourceBasePositionsLimit ?? raw.maxPositionsTotal),
    symbolsPerSourceLimit: Math.round(boundedNumber(raw.symbolsPerSourceLimit, 10, 1, 100)),
    sourceSymbolOrder: "volatility_12h",
    positionSelectionMode: normalizeSignalPositionSelectionMode(raw.positionSelectionMode),
    requestIntervalSeconds,
    requestTimeoutMs: Math.round(boundedNumber(raw.requestTimeoutMs, 2500, 500, 10_000)),
    concurrency: Math.round(boundedNumber(raw.concurrency, 10, 1, 10)),
    minimumSourceSignals,
    minimumSourceSignalsForex,
    minimumAgreement: boundedNumber(raw.minimumAgreement, 0.6, 0.5, 1),
    minimumConfidence: boundedNumber(raw.minimumConfidence, 0.6, 0.5, 0.99),
    minimumStrength: boundedNumber(raw.minimumStrength, 0.2, 0.05, 0.95),
    stopLossMinPct,
    stopLossMaxPct,
    minStopLossPct: protectionFloors.minStopLossPct,
    minTrailingStopDistancePct: protectionFloors.minTrailingStopDistancePct,
    stopLossAtrMultiplier: boundedNumber(raw.stopLossAtrMultiplier, 0.85, 0.1, 3),
    takeProfitRewardRisk: boundedNumber(raw.takeProfitRewardRisk, 1.8, 1.1, 5),
    takeProfitMaxPct: boundedNumber(raw.takeProfitMaxPct, 5, 0.5, 22),
    performanceLookback,
    performanceMinSamples,
    performanceDisableBelowPnl: 0,
    // Signal's own operator setting. It is decoupled from the system-wide
    // Previous-position contract (PREVIOUS_POSITION_MIN_PF_RATIO, 1.1), which
    // Axis and the Stage pipeline keep. A legacy or missing value (for example
    // the old 0.3) below 1.2 becomes 1.25.
    configMinimumPfRatio: normalizeSignalMinProfitFactor(raw.configMinimumPfRatio),
    signalSourcesRequired: Math.round(boundedNumber(raw.signalSourcesRequired, 2, 2, 5)),
    signalAutoPfEnabled: bool(raw.signalAutoPfEnabled, true),
    signalAutoPfSamples: Math.round(boundedNumber(raw.signalAutoPfSamples, 24, 12, 48)),
    signalAutoPfPause: Math.round(boundedNumber(raw.signalAutoPfPause, 12, 4, 24)),
    takeProfitSteps: normalizeSignalTakeProfitSteps(raw.takeProfitSteps),
    performanceCooldownMinutes: Math.round(boundedNumber(raw.performanceCooldownMinutes, 60, 1, 24 * 60)),
    circuitFailureThreshold: Math.round(boundedNumber(raw.circuitFailureThreshold, 3, 1, 20)),
    circuitCooldownSeconds: Math.round(boundedNumber(raw.circuitCooldownSeconds, 120, 10, 3600)),
    databaseSize: Math.round(boundedNumber(raw.databaseSize, 250, 25, 2000)),
    sourceValidation: normalizeSignalSourceValidationSettings(raw.sourceValidation),
    sources,
  }
}

export function signalSettingsResponse(input: unknown): SignalSettingsResponse {
  return {
    settings: normalizeSignalIndicationSettings(input),
    sources: getSignalSourceDescriptors(),
  }
}

export async function loadSignalIndicationSettings(): Promise<SignalIndicationSettings> {
  const cached = globalSignalState.__signalSettingsCache
  if (cached && cached.expiresAt > Date.now()) return cached.settings
  await initRedis()
  const raw = await getRedisClient().get(SIGNAL_INDICATION_STORAGE_KEY).catch(() => null)
  let settings: SignalIndicationSettings
  if (!raw) {
    settings = normalizeSignalIndicationSettings(DEFAULT_SIGNAL_INDICATION_SETTINGS)
  } else {
    try {
      settings = normalizeSignalIndicationSettings(JSON.parse(raw))
    } catch {
      settings = normalizeSignalIndicationSettings(DEFAULT_SIGNAL_INDICATION_SETTINGS)
    }
  }
  // Strategy coordination calls this once per symbol. A short shared cache
  // prevents that fan-out from becoming an equivalent Redis request fan-out;
  // the settings POST invalidates it synchronously before notifying engines.
  globalSignalState.__signalSettingsCache = {
    expiresAt: Date.now() + 5_000,
    settings,
  }
  return settings
}

// Both helpers run for every indication of every symbol on every cycle over a small, repeating vocabulary (source ids,
// symbols), so the results are memoised in small bounded maps (cleared whole when full: no unbounded growth).
const TEXT_MEMO_MAX = 4_096
const safePartMemo = new Map<string, string>()
const normalizeSymbolMemo = new Map<string, string>()

function memoised(memo: Map<string, string>, value: string, compute: (text: string) => string): string {
  if (!value) return compute("") // falsy input (empty, null, 0) behaves exactly as before
  const key = typeof value === "string" ? value : String(value)
  const hit = memo.get(key)
  if (hit !== undefined) return hit
  const result = compute(key)
  if (memo.size >= TEXT_MEMO_MAX) memo.clear()
  memo.set(key, result)
  return result
}

function safePart(value: string): string {
  return memoised(safePartMemo, value, (text) => String(text || "unknown").trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "_") || "unknown")
}

function normalizeSymbol(symbol: string): string {
  return memoised(normalizeSymbolMemo, symbol, (text) => String(text || "unknown").toUpperCase().replace(/[^A-Z0-9]+/g, ""))
}

export function signalSourceLaneIdentity(
  symbol: string,
  direction: SignalDirection,
): string {
  return `${normalizeSymbol(symbol)}:${direction}`
}

function normalizeDisabledSignalLane(value: unknown): string | null {
  const match = String(value ?? "").trim().match(/^(.+):(long|short)$/i)
  if (!match) return null
  const symbol = normalizeSymbol(match[1])
  if (!symbol) return null
  return signalSourceLaneIdentity(symbol, match[2].toLowerCase() as SignalDirection)
}

export function signalSourceLaneManuallyDisabled(
  settings: SignalIndicationSettings,
  sourceId: string,
  symbol: string,
  direction: SignalDirection,
): boolean {
  const source = settings.sources[sourceId]
  if (!source) return true
  const normalizedSymbol = normalizeSymbol(symbol)
  return (
    source.disabledSymbols.includes(normalizedSymbol) ||
    source.disabledLanes.includes(signalSourceLaneIdentity(normalizedSymbol, direction))
  )
}

function performanceStateKey(
  connectionId: string,
  sourceId: string,
  symbol: string,
  direction: SignalDirection,
): string {
  return `signal:performance:${safePart(connectionId)}:${safePart(sourceId)}:${normalizeSymbol(symbol)}:${direction}`
}

function signalPerformanceV2SourceKey(connectionId: string, sourceId: string): string {
  return `signal:performance:v2:${safePart(connectionId)}:source:${safePart(sourceId)}`
}

function signalPerformanceV2LaneKey(
  connectionId: string,
  sourceId: string,
  symbol: string,
  direction: SignalPerformanceDirection,
): string {
  return (
    `signal:performance:v2:${safePart(connectionId)}:lane:${safePart(sourceId)}:` +
    `${normalizeSymbol(symbol)}:${direction}`
  )
}

function signalPerformanceV2ConfigKey(
  connectionId: string,
  sourceId: string,
  symbol: string,
  direction: SignalPerformanceDirection,
  configId: string,
  liveOnly = false,
): string {
  return (
    `signal:performance:v2:${safePart(connectionId)}:` +
    `${liveOnly ? "live_config" : "config"}:${safePart(sourceId)}:` +
    `${normalizeSymbol(symbol)}:${direction}:${safePart(configId)}`
  )
}

function performanceNumber(raw: Record<string, string> | null | undefined, field: string): number {
  const value = Number(raw?.[field])
  return Number.isFinite(value) ? value : 0
}

/**
 * Source and source×symbol×direction rows are diagnostics. They are retained
 * for analytics, but cannot block a separate exact configuration lane.
 */
export async function getSignalSourceLanePerformanceDecision(
  client: RedisClientLike,
  input: {
    connectionId: string
    sourceId: string
    symbol: string
    direction: SignalDirection
  },
): Promise<{ allowed: boolean; sourceAllowed: boolean; laneAllowed: boolean }> {
  void client
  void input
  return { allowed: true, sourceAllowed: true, laneAllowed: true }
}

export interface SignalConfigurationPerformanceRequest {
  sourceId: string
  symbol: string
  direction: SignalDirection
  configId: string
}

export interface SignalConfigurationPerformanceDecision {
  allowed: boolean
  ratio: number
  samples: number
  permanentlyDisabled: boolean
}

/**
 * Fresh lanes bootstrap through the first twelve results. Thereafter, the
 * exact source × symbol × direction × config lane must meet the canonical
 * Previous-position ratio; a permanently disabled real-exchange lane remains
 * blocked. The legacy direct-execution setting cannot bypass either rule.
 */
export function signalConfigurationExecutionAllowed(
  directExecutionEnabled: boolean,
  decision: SignalConfigurationPerformanceDecision | undefined,
): boolean {
  void directExecutionEnabled
  return decision ? decision.allowed && !decision.permanentlyDisabled : true
}

export function signalConfigurationPerformanceIdentity(
  request: SignalConfigurationPerformanceRequest,
): string {
  return (
    `${safePart(request.sourceId)}|${normalizeSymbol(request.symbol)}|` +
    `${request.direction}|${request.configId}`
  )
}

/**
 * One bounded Redis pipeline resolves every exact Signal configuration before
 * Base materialisation. The first 12 outcomes bootstrap; mature config lanes
 * require the configured PositionCost-relative average and a 16-live-result
 * permanent-disable lane must remain healthy.
 */
// Per-config performance decisions are read for every (source, symbol, direction, config) of every symbol on every
// cycle (about 28,000 HGETALLs a second at 30 symbols), while the hashes only change when a Signal outcome is
// recorded. Decisions are cached for a short time and dropped at once when this process records an outcome; the
// maximum age bounds the staleness for a writer in another process. SIGNAL_PERFORMANCE_CACHE_MS=0 turns it off.
const SIGNAL_PERFORMANCE_CACHE_MS = (() => {
  const configured = Number(process.env.SIGNAL_PERFORMANCE_CACHE_MS ?? 15_000)
  return Number.isFinite(configured) && configured >= 0 ? Math.min(configured, 120_000) : 15_000
})()
const SIGNAL_PERFORMANCE_CACHE_MAX = 60_000
const signalPerformanceCache = new Map<string, { at: number; epoch: number; decision: SignalConfigurationPerformanceDecision }>()
const signalPerformanceEpochs = new Map<string, number>()

// Keyed like the Redis keys (safePart), so a writer that only knows the key finds the same connection.
function signalPerformanceEpoch(connectionId: string): number {
  return signalPerformanceEpochs.get(safePart(connectionId)) ?? 0
}

/** Called after this process wrote a performance hash: every cached decision of the connection is stale. */
function invalidateSignalPerformanceCache(connectionId: string): void {
  signalPerformanceEpochs.set(safePart(connectionId), signalPerformanceEpoch(connectionId) + 1)
}

/** Test hook: forget every cached decision. */
export function clearSignalPerformanceCache(): void {
  signalPerformanceCache.clear()
  signalPerformanceEpochs.clear()
}

export async function getSignalConfigurationPerformanceBatch(
  connectionId: string,
  requests: readonly SignalConfigurationPerformanceRequest[],
  minimumRatio = SIGNAL_CONFIG_MINIMUM_PF_RATIO,
): Promise<Map<string, SignalConfigurationPerformanceDecision>> {
  const unique = Array.from(new Map(requests.map((request) => [
    signalConfigurationPerformanceIdentity(request),
    request,
  ])).entries())
  const output = new Map<string, SignalConfigurationPerformanceDecision>()
  if (unique.length === 0) return output
  const now = Date.now()
  const epoch = signalPerformanceEpoch(connectionId)
  const pending: typeof unique = []
  for (const entry of unique) {
    const hit = SIGNAL_PERFORMANCE_CACHE_MS > 0
      ? signalPerformanceCache.get(`${connectionId}|${entry[0]}|${minimumRatio}`)
      : undefined
    if (hit && hit.epoch === epoch && now - hit.at < SIGNAL_PERFORMANCE_CACHE_MS) output.set(entry[0], hit.decision)
    else pending.push(entry)
  }
  if (pending.length === 0) return output
  await initRedis()
  const client = getRedisClient()
  const pipeline = client.multi()
  for (const [, request] of pending) {
    pipeline.hgetall(signalPerformanceV2ConfigKey(
      connectionId,
      request.sourceId,
      request.symbol,
      request.direction,
      request.configId,
      false,
    ))
    pipeline.hgetall(signalPerformanceV2ConfigKey(
      connectionId,
      request.sourceId,
      request.symbol,
      request.direction,
      request.configId,
      true,
    ))
  }
  const values = await pipeline.exec().catch(() => [])
  if (signalPerformanceCache.size + pending.length > SIGNAL_PERFORMANCE_CACHE_MAX) signalPerformanceCache.clear()
  pending.forEach(([identity], index) => {
    const configValue = values?.[index * 2]
    const liveValue = values?.[index * 2 + 1]
    const configRaw = (Array.isArray(configValue) ? configValue?.[1] : configValue) as
      | Record<string, string>
      | undefined
    const liveRaw = (Array.isArray(liveValue) ? liveValue?.[1] : liveValue) as
      | Record<string, string>
      | undefined
    const samples = performanceNumber(configRaw, "count")
    const ratio = performanceNumber(configRaw, "averagePnl")
    const permanentlyDisabled =
      liveRaw?.permanentlyDisabled === "1" ||
      liveRaw?.permanentlyDisabled === "true"
    const decision: SignalConfigurationPerformanceDecision = {
      allowed:
        !permanentlyDisabled &&
        (samples < SIGNAL_PERFORMANCE_LOOKBACK || ratio + Number.EPSILON >= minimumRatio),
      ratio,
      samples,
      permanentlyDisabled,
    }
    output.set(identity, decision)
    // A failed or partial read (no reply for this config) is not remembered.
    if (SIGNAL_PERFORMANCE_CACHE_MS > 0 && Array.isArray(values) && values[index * 2] !== undefined) {
      signalPerformanceCache.set(`${connectionId}|${identity}|${minimumRatio}`, { at: now, epoch, decision })
    }
  })
  return output
}

function emptyPerformanceState(sourceId: string, symbol: string, direction: SignalDirection): SignalPerformanceState {
  return {
    sourceId,
    symbol: normalizeSymbol(symbol),
    direction,
    count: 0,
    wins: 0,
    grossProfit: 0,
    grossLoss: 0,
    profitFactor: 0,
    totalPnl: 0,
    averagePnl: 0,
    winRate: 0,
    autoDisabled: false,
    disabledUntil: 0,
    updatedAt: 0,
  }
}

function parsePerformanceState(
  raw: Record<string, string> | null | undefined,
  sourceId: string,
  symbol: string,
  direction: SignalDirection,
): SignalPerformanceState {
  const fallback = emptyPerformanceState(sourceId, symbol, direction)
  if (!raw || Object.keys(raw).length === 0) return fallback
  const count = Math.max(0, Number(raw.count) || 0)
  const wins = Math.max(0, Number(raw.wins) || 0)
  const grossProfit = Math.max(0, Number(raw.grossProfit) || 0)
  const grossLoss = Math.max(0, Number(raw.grossLoss) || 0)
  const totalPnl = Number(raw.totalPnl) || 0
  const storedProfitFactor = Number(raw.profitFactor)
  const profitFactor = Number.isFinite(storedProfitFactor) && storedProfitFactor >= 0
    ? storedProfitFactor
    : grossLoss > 0
      ? grossProfit / grossLoss
      : grossProfit > 0
        ? 999
        : 0
  return {
    sourceId: raw.sourceId || sourceId,
    symbol: raw.symbol || fallback.symbol,
    direction:
      raw.direction === "long" || raw.direction === "short"
        ? raw.direction
        : direction,
    count,
    wins,
    grossProfit,
    grossLoss,
    profitFactor,
    totalPnl,
    averagePnl: count > 0 ? totalPnl / count : 0,
    winRate: count > 0 ? wins / count : 0,
    autoDisabled: raw.autoDisabled === "1" || raw.autoDisabled === "true",
    disabledUntil: Math.max(0, Number(raw.disabledUntil) || 0),
    updatedAt: Math.max(0, Number(raw.updatedAt) || 0),
  }
}

export async function getSignalPerformanceState(
  client: RedisClientLike,
  input: {
    connectionId: string
    sourceId: string
    symbol: string
    direction: SignalDirection
  },
): Promise<SignalPerformanceState> {
  const key = performanceStateKey(
    input.connectionId,
    input.sourceId,
    input.symbol,
    input.direction,
  )
  return parsePerformanceState(
    await client.hgetall(key).catch(() => ({})),
    input.sourceId,
    input.symbol,
    input.direction,
  )
}

export async function getSignalPerformanceDecision(
  client: RedisClientLike,
  input: {
    connectionId: string
    sourceId: string
    symbol: string
    direction: SignalDirection
    settings: SignalIndicationSettings
    now?: number
  },
): Promise<SignalPerformanceDecision> {
  const now = input.now ?? Date.now()
  const key = performanceStateKey(input.connectionId, input.sourceId, input.symbol, input.direction)
  const state = await getSignalPerformanceState(client, input)
  const enoughSamples =
    state.count >= input.settings.performanceMinSamples &&
    state.count >= Math.min(input.settings.performanceLookback, input.settings.performanceMinSamples)
  if (!enoughSamples) return { allowed: true, probe: false, state, reason: "bootstrap" }
  if (state.totalPnl >= input.settings.performanceDisableBelowPnl) {
    return { allowed: true, probe: false, state, reason: "performing" }
  }
  if (now < state.disabledUntil) {
    return { allowed: false, probe: false, state: { ...state, autoDisabled: true }, reason: "negative_pnl" }
  }

  const cooldownMs = input.settings.performanceCooldownMinutes * 60_000
  const probeKey = `${key}:probe`
  const lease = await client.set(probeKey, String(now), { NX: true, PX: cooldownMs }).catch(() => null)
  if (lease === "OK") {
    return { allowed: true, probe: true, state: { ...state, autoDisabled: true }, reason: "cooldown_probe" }
  }
  return { allowed: false, probe: false, state: { ...state, autoDisabled: true }, reason: "negative_pnl" }
}

async function recordSignalPerformanceLane(input: {
  client: RedisClientLike
  key: string
  indexKey: string
  markerId: string
  sourceId: string
  symbol: string
  direction: SignalPerformanceDirection
  sampleValue: number
  closedAt: number
  lookback: number
  minimumSamples: number
  disableBelowTotal: number
  cooldownMs: number
  laneKind: "source" | "lane" | "config" | "live_config"
  configId?: string
  permanent?: boolean
}): Promise<void> {
  const sampleKey = `${input.key}:samples`
  const marker = `${input.key}:position:${safePart(input.markerId)}`
  const sample = JSON.stringify({
    positionId: input.markerId,
    pnl: input.sampleValue,
    closedAt: input.closedAt,
  })
  let recorded = false
  if (typeof input.client.eval === "function") {
    try {
      const result = await input.client.eval(RECORD_SIGNAL_OUTCOME_LUA, {
        keys: [marker, sampleKey, input.key, input.indexKey],
        arguments: [
          String(input.closedAt),
          String(PERFORMANCE_TTL_SECONDS),
          sample,
          String(input.lookback),
          String(input.minimumSamples),
          String(input.disableBelowTotal),
          String(input.cooldownMs),
          input.sourceId,
          normalizeSymbol(input.symbol),
          input.direction,
        ],
      })
      recorded = Number(result) === 0 || Number(result) === 1
    } catch {
      recorded = false
    }
  }
  if (!recorded) {
    const claimed = await input.client.set(marker, String(input.closedAt), {
      NX: true,
      EX: PERFORMANCE_TTL_SECONDS,
    }).catch(() => null)
    if (claimed !== "OK") return
    const write = input.client.multi()
    write.lpush(sampleKey, sample)
    write.ltrim(sampleKey, 0, input.lookback - 1)
    write.expire(sampleKey, PERFORMANCE_TTL_SECONDS)
    write.sadd(input.indexKey, input.key)
    write.expire(input.indexKey, PERFORMANCE_TTL_SECONDS)
    await write.exec()
    const samples = await input.client.lrange(sampleKey, 0, input.lookback - 1)
    const values = samples.map((raw) => {
      try {
        return Number(JSON.parse(raw)?.pnl)
      } catch {
        return Number.NaN
      }
    }).filter(Number.isFinite)
    const count = values.length
    const totalPnl = values.reduce((sum, value) => sum + value, 0)
    const grossProfit = values.filter((value) => value > 0)
      .reduce((sum, value) => sum + value, 0)
    const grossLoss = Math.abs(values.filter((value) => value < 0)
      .reduce((sum, value) => sum + value, 0))
    const wins = values.filter((value) => value > 0).length
    const autoDisabled =
      count >= input.minimumSamples &&
      totalPnl < input.disableBelowTotal
    await input.client.hset(input.key, {
      sourceId: input.sourceId,
      symbol: normalizeSymbol(input.symbol),
      direction: input.direction,
      count: String(count),
      wins: String(wins),
      grossProfit: String(grossProfit),
      grossLoss: String(grossLoss),
      profitFactor: String(
        grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? 999 : 0,
      ),
      totalPnl: String(totalPnl),
      averagePnl: String(count > 0 ? totalPnl / count : 0),
      winRate: String(count > 0 ? wins / count : 0),
      autoDisabled: autoDisabled ? "1" : "0",
      disabledUntil: String(
        autoDisabled ? input.closedAt + input.cooldownMs : 0,
      ),
      updatedAt: String(input.closedAt),
    })
    await input.client.expire(input.key, PERFORMANCE_TTL_SECONDS)
  }

  const state = await input.client.hgetall(input.key).catch(() => ({}))
  const metadata: Record<string, string> = {
    laneKind: input.laneKind,
    ...(input.configId && { configId: input.configId }),
  }
  if (
    input.permanent &&
    performanceNumber(state, "count") >= input.minimumSamples &&
    performanceNumber(state, "averagePnl") < 0
  ) {
    metadata.permanentlyDisabled = "1"
  }
  await input.client.hset(input.key, metadata)
  await input.client.expire(input.key, PERFORMANCE_TTL_SECONDS)
  const owner = /signal:performance:v\d+:([^:]+):/.exec(input.key)
  invalidateSignalPerformanceCache(owner ? owner[1] : "")
}

export async function recordSignalPerformanceOutcome(input: {
  connectionId: string
  positionId: string
  symbol: string
  direction: SignalDirection
  pnl: number
  /**
   * Gross signed market move in percent; the real round trip
   * (`simulatedCloseCostPercent`, the same cost every simulated close pays) is
   * deducted here once, and PositionCost stays the unit of the ratio.
   */
  pnlPct?: number
  /**
   * `pnlPct` is already net of trading costs (a real close: the venue's net
   * PnL), so no PositionCost may be deducted a second time.
   */
  pnlPctIsNet?: boolean
  positionCostPct?: number
  sourceIds: readonly string[]
  signalLanes?: ReadonlyArray<{ sourceId: string; configId: string }>
  liveExchange?: boolean
  sharedAttribution?: boolean
  settings?: unknown
  openedAt?: number
  closedAt?: number
}): Promise<void> {
  if (
    !input.connectionId ||
    !input.positionId ||
    (input.direction !== "long" && input.direction !== "short") ||
    !Number.isFinite(input.pnl)
  ) {
    return
  }
  await initRedis()
  const client = getRedisClient()
  const settings = input.settings === undefined
    ? await loadSignalIndicationSettings()
    : normalizeSignalIndicationSettings(input.settings)
  // Exact execution lanes own their result exclusively. Contributor sourceIds
  // remain diagnostic context and must not let a consensus (or any direct
  // source) loss disable healthy sibling sources. Legacy positions without an
  // exact lane retain the established source + consensus aggregation.
  const laneSourceIds = (input.signalLanes || []).map(lane => safePart(lane.sourceId))
  const contributorIds = input.sourceIds.map(safePart)
  const sourceIds = [...new Set(
    laneSourceIds.length > 0
      ? laneSourceIds
      : [...contributorIds, "consensus"],
  )]
  const closedAt = input.closedAt ?? Date.now()
  const explicitMovePct = Number(input.pnlPct)
  const grossMarketMovePct = Number.isFinite(explicitMovePct)
    ? explicitMovePct
    : input.pnl
  const positionCostPct =
    Number(input.positionCostPct) > 0 ? Number(input.positionCostPct) : 0.1
  // Previous-position quality is stored after exactly one close cost. The
  // exchange PnL remains authoritative for reporting, but admission quality
  // must use the same net result contract as every other strategy set: a
  // simulated close pays the real round trip once (what the Set outcome of
  // the very same close is charged in live-stage), PositionCost is only the
  // unit of the ratio. Charging PositionCost alone (0.10 %) made a paper
  // Signal result 0.05 percentage points better than its Set outcome.
  // Older close callers and deterministic tests may not yet carry pnlPct;
  // their signed PnL remains a percentage-compatible fallback.
  // A real close arrives venue-net (fees already paid); deducting the
  // modelled cost again made every live Signal result look worse than the
  // exchange settled it.
  const netMarketMovePct = input.pnlPctIsNet === true
    ? grossMarketMovePct
    : netMovePctAfterPositionCost(grossMarketMovePct, simulatedCloseCostPercent(positionCostPct))
  const costRelativeRatio = movePctToMainTradePfRatio(
    netMarketMovePct,
    positionCostPct,
  )
  const owners = new Set([...laneSourceIds, ...contributorIds])
  const singleSource = owners.size === 1 && !owners.has("consensus") && !owners.has("unknown")
  const evidence = input.sharedAttribution || !singleSource || !Number.isFinite(explicitMovePct)
    ? "shared" : input.liveExchange && input.pnlPctIsNet === true ? "exchange" : "paper"

  await Promise.all(sourceIds.map(async (sourceId) => {
    const key = performanceStateKey(input.connectionId, sourceId, input.symbol, input.direction)
    const marker = `${key}:position:${safePart(input.positionId)}`
    const sampleKey = `${key}:samples`
    const indexKey = `signal:performance:index:${safePart(input.connectionId)}`
    const sample = JSON.stringify({
      positionId: input.positionId,
      pnl: costRelativeRatio,
      grossMarketMovePct,
      netMarketMovePct,
      positionCostPct,
      openedAt: input.openedAt,
      closedAt,
      evidence,
    })
    if (typeof client.eval === "function") {
      try {
        const recorded = await client.eval(RECORD_SIGNAL_OUTCOME_LUA, {
          keys: [marker, sampleKey, key, indexKey],
          arguments: [
            String(closedAt),
            String(PERFORMANCE_TTL_SECONDS),
            sample,
            String(settings.performanceLookback),
            String(settings.performanceMinSamples),
            String(settings.performanceDisableBelowPnl),
            String(settings.performanceCooldownMinutes * 60_000),
            sourceId,
            normalizeSymbol(input.symbol),
            input.direction,
          ],
        })
        if (Number(recorded) === 0 || Number(recorded) === 1) return
      } catch {
        // The adapter-safe fallback below is also idempotent. If Redis
        // committed before a transport error, its marker prevents replay.
      }
    }
    const claimed = await client.set(marker, String(closedAt), {
      NX: true,
      EX: PERFORMANCE_TTL_SECONDS,
    }).catch(() => null)
    if (claimed !== "OK") return
    try {
      const write = client.multi()
      write.lpush(sampleKey, sample)
      write.ltrim(sampleKey, 0, settings.performanceLookback - 1)
      write.expire(sampleKey, PERFORMANCE_TTL_SECONDS)
      write.sadd(indexKey, key)
      write.expire(indexKey, PERFORMANCE_TTL_SECONDS)
      await write.exec()

      const rawSamples = await client.lrange(sampleKey, 0, settings.performanceLookback - 1)
      const pnls = rawSamples.map((raw) => {
        try {
          return Number(JSON.parse(raw)?.pnl)
        } catch {
          return Number.NaN
        }
      }).filter(Number.isFinite)
      const count = pnls.length
      const totalPnl = pnls.reduce((sum, pnl) => sum + pnl, 0)
      const wins = pnls.filter((pnl) => pnl > 0).length
      const grossProfit = pnls
        .filter((pnl) => pnl > 0)
        .reduce((sum, pnl) => sum + pnl, 0)
      const grossLoss = Math.abs(pnls
        .filter((pnl) => pnl < 0)
        .reduce((sum, pnl) => sum + pnl, 0))
      const profitFactor = grossLoss > 0
        ? grossProfit / grossLoss
        : grossProfit > 0
          ? 999
          : 0
      const autoDisabled =
        count >= settings.performanceMinSamples &&
        totalPnl < settings.performanceDisableBelowPnl
      const disabledUntil = autoDisabled
        ? closedAt + settings.performanceCooldownMinutes * 60_000
        : 0
      await client.hset(key, {
        sourceId,
        symbol: normalizeSymbol(input.symbol),
        direction: input.direction,
        count: String(count),
        wins: String(wins),
        grossProfit: String(grossProfit),
        grossLoss: String(grossLoss),
        profitFactor: String(profitFactor),
        totalPnl: String(totalPnl),
        averagePnl: String(count > 0 ? totalPnl / count : 0),
        winRate: String(count > 0 ? wins / count : 0),
        autoDisabled: autoDisabled ? "1" : "0",
        disabledUntil: String(disabledUntil),
        updatedAt: String(closedAt),
      })
      await client.expire(key, PERFORMANCE_TTL_SECONDS)
    } catch (error) {
      await client.del(marker).catch(() => 0)
      throw error
    }
  }))

  const v2IndexKey = `signal:performance:v2:index:${safePart(input.connectionId)}`
  const cooldownMs = settings.performanceCooldownMinutes * 60_000
  const attributedSources = sourceIds
  // Source, source×symbol×direction and exact-config rows all use the same
  // PositionCost-relative unit. Long+Short rows are stored beside the
  // direction-specific admission rows for independent aggregate analytics.
  await Promise.all(attributedSources.flatMap((sourceId) => [
    recordSignalPerformanceLane({
      client,
      key: signalPerformanceV2SourceKey(input.connectionId, sourceId),
      indexKey: v2IndexKey,
      markerId: input.positionId,
      sourceId,
      symbol: "_overall",
      direction: "overall",
      sampleValue: costRelativeRatio,
      closedAt,
      lookback: SIGNAL_SOURCE_PERFORMANCE_LOOKBACK,
      minimumSamples: SIGNAL_SOURCE_PERFORMANCE_LOOKBACK,
      disableBelowTotal: 0,
      cooldownMs,
      laneKind: "source",
    }),
    ...([input.direction, "overall"] as const).map((performanceDirection) =>
      recordSignalPerformanceLane({
        client,
        key: signalPerformanceV2LaneKey(
          input.connectionId,
          sourceId,
          input.symbol,
          performanceDirection,
        ),
        indexKey: v2IndexKey,
        markerId: input.positionId,
        sourceId,
        symbol: input.symbol,
        direction: performanceDirection,
        sampleValue: costRelativeRatio,
        closedAt,
        lookback: SIGNAL_LANE_PERFORMANCE_LOOKBACK,
        minimumSamples: SIGNAL_LANE_PERFORMANCE_LOOKBACK,
        disableBelowTotal: 0,
        cooldownMs,
        laneKind: "lane",
      }),
    ),
  ]))

  const exactLanes = Array.from(new Map(
    (input.signalLanes || []).map((lane) => {
      const normalized = {
        sourceId: safePart(String(lane.sourceId || "")),
        configId: String(lane.configId || ""),
      }
      return [`${normalized.sourceId}|${normalized.configId}`, normalized]
    }),
  ).values()).filter((lane) => lane.sourceId && lane.configId)
  await Promise.all(exactLanes.flatMap((lane) =>
    ([input.direction, "overall"] as const).flatMap((performanceDirection) => {
      const tasks: Promise<void>[] = [
        recordSignalPerformanceLane({
          client,
          key: signalPerformanceV2ConfigKey(
            input.connectionId,
            lane.sourceId,
            input.symbol,
            performanceDirection,
            lane.configId,
            false,
          ),
          indexKey: v2IndexKey,
          markerId: input.positionId,
          sourceId: lane.sourceId,
          symbol: input.symbol,
          direction: performanceDirection,
          sampleValue: costRelativeRatio,
          closedAt,
          lookback: SIGNAL_PERFORMANCE_LOOKBACK,
          minimumSamples: SIGNAL_PERFORMANCE_LOOKBACK,
          disableBelowTotal:
            settings.configMinimumPfRatio * SIGNAL_PERFORMANCE_LOOKBACK,
          cooldownMs,
          laneKind: "config",
          configId: lane.configId,
        }),
      ]
      if (input.liveExchange) {
        tasks.push(recordSignalPerformanceLane({
          client,
          key: signalPerformanceV2ConfigKey(
            input.connectionId,
            lane.sourceId,
            input.symbol,
            performanceDirection,
            lane.configId,
            true,
          ),
          indexKey: v2IndexKey,
          markerId: input.positionId,
          sourceId: lane.sourceId,
          symbol: input.symbol,
          direction: performanceDirection,
          sampleValue: costRelativeRatio,
          closedAt,
          lookback: SIGNAL_LIVE_DISABLE_LOOKBACK,
          minimumSamples: SIGNAL_LIVE_DISABLE_LOOKBACK,
          disableBelowTotal: 0,
          cooldownMs,
          laneKind: "live_config",
          configId: lane.configId,
          permanent: true,
        }))
      }
      return tasks
    }),
  ))
}

export async function listSignalPerformance(
  connectionId: string,
): Promise<SignalPerformanceState[]> {
  await initRedis()
  const client = getRedisClient()
  const indexKey = `signal:performance:index:${safePart(connectionId)}`
  const states: SignalPerformanceState[] = []
  let batch: string[] = []
  const flushBatch = async () => {
    if (batch.length === 0) return
    const currentBatch = batch
    batch = []
    const batchStates = (await Promise.all(currentBatch.map(async (key) => {
      const raw = await client.hgetall(key).catch(() => ({}))
      const parts = key.split(":")
      const direction = normalizeTradeDirection(parts.at(-1))
      if (!direction) return null
      const symbol = parts.at(-2) || "unknown"
      const sourceId = parts.at(-3) || "unknown"
      return parsePerformanceState(raw, sourceId, symbol, direction)
    }))).filter((state): state is SignalPerformanceState => state !== null)
    states.push(...batchStates)
  }

  // The index is a growing, shared set. SSCAN keeps Redis responsive and the
  // 64-row read window prevents a status poll from creating one Promise per
  // historical lane while still returning every indexed state.
  for await (const key of iterateRedisSetMembers(client, indexKey, { count: 250 })) {
    batch.push(key)
    if (batch.length >= 64) await flushBatch()
  }
  await flushBatch()
  return states.sort((left, right) =>
    left.symbol.localeCompare(right.symbol) ||
    left.direction.localeCompare(right.direction) ||
    left.sourceId.localeCompare(right.sourceId),
  )
}

function ema(values: number[], period: number): number {
  if (values.length === 0) return 0
  const alpha = 2 / (period + 1)
  let current = values[0]
  for (let index = 1; index < values.length; index++) {
    current = values[index] * alpha + current * (1 - alpha)
  }
  return current
}

function rsi(values: number[], period = 14): number {
  // Wilder over the whole window (lib/wilder-rsi.ts), not a plain mean of the last changes.
  return latestWilderRsi(values, Math.min(period, Math.max(2, values.length - 1)))
}

function atr(candles: SignalCandle[], period = 14): number {
  if (candles.length < 2) return 0
  const start = Math.max(1, candles.length - period)
  let sum = 0
  let count = 0
  for (let index = start; index < candles.length; index++) {
    const current = candles[index]
    const previousClose = candles[index - 1].close
    sum += Math.max(
      current.high - current.low,
      Math.abs(current.high - previousClose),
      Math.abs(current.low - previousClose),
    )
    count++
  }
  return count > 0 ? sum / count : 0
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function recentReturn(closes: number[], periods: number): number {
  if (closes.length <= periods) return 0
  const previous = closes[closes.length - 1 - periods]
  const current = closes[closes.length - 1]
  return previous > 0 ? current / previous - 1 : 0
}

export function evaluateSignalCandles(input: {
  source: SignalSourceDefinition
  candles: SignalCandle[]
  settings: SignalIndicationSettings
  positionCostPct: number
  weight?: number
}): SignalSourceEvaluation | null {
  const candles = input.candles.slice(-Math.max(20, input.settings.candleLimit))
  if (candles.length < 20) return null
  const closes = candles.map((candle) => candle.close)
  const latest = candles[candles.length - 1]
  if (!(latest.close > 0)) return null

  const averageTrueRange = atr(candles)
  const fallbackRange = candles.slice(-10).reduce(
    (sum, candle) => sum + Math.abs(candle.close - candle.open),
    0,
  ) / Math.min(10, candles.length)
  const atrPct = (Math.max(averageTrueRange, fallbackRange) / latest.close) * 100
  const fast = ema(closes.slice(-30), 5)
  const slow = ema(closes.slice(-45), 13)
  const trendScale = Math.max(averageTrueRange, latest.close * 0.0005)
  const trendScore = clamp((fast - slow) / trendScale, -1, 1)
  const momentum3 = recentReturn(closes, 3)
  const momentum9 = recentReturn(closes, 9)
  const movementScale = Math.max(atrPct / 100, 0.0005)
  const momentumScore = clamp(momentum3 / movementScale, -1, 1)
  const rsiScore = clamp((rsi(closes) - 50) / 30, -1, 1)
  const rangeWindow = candles.slice(-14)
  const rangeHigh = Math.max(...rangeWindow.map((candle) => candle.high))
  const rangeLow = Math.min(...rangeWindow.map((candle) => candle.low))
  const rangeScore = rangeHigh > rangeLow
    ? clamp(((latest.close - rangeLow) / (rangeHigh - rangeLow) - 0.5) * 2, -1, 1)
    : 0
  const recentVolumes = candles.slice(-20).map((candle) => candle.volume).filter((volume) => volume > 0)
  const averageVolume = recentVolumes.length > 0
    ? recentVolumes.reduce((sum, volume) => sum + volume, 0) / recentVolumes.length
    : 0
  const volumeImpulse = averageVolume > 0
    ? clamp((latest.volume / averageVolume - 1) * Math.sign(momentum3 || trendScore), -1, 1)
    : 0
  let rawScore =
    trendScore * 0.35 +
    momentumScore * 0.3 +
    rsiScore * 0.18 +
    rangeScore * 0.12 +
    volumeImpulse * 0.05
  if (input.source.reversal) {
    const { period, tactic } = input.source.reversal
    const col = (key: keyof SignalCandle) => candles.map(candle => candle[key])
    const bars = { t: col("timestamp"), o: col("open"), h: col("high"), l: col("low"), c: closes, v: col("volume") }
    const i = candles.length - 1
    const interval = input.source.timeframeMinutes * 60_000
    const direction = trendReversalAt(bars, i, period, tactic, interval)
    if (!direction || direction === trendReversalAt(bars, i - 1, period, tactic, interval)) return null
    rawScore = direction * clamp(Math.abs(latest.close - latest.open) / trendScale, 0, 1)
  }
  const strength = Math.abs(rawScore)
  if (!Number.isFinite(strength) || strength < input.settings.minimumStrength) return null

  const positionCostFloor = Math.max(0, Number(input.positionCostPct) || 0) + 0.08
  const rawStopLossPct = atrPct * input.settings.stopLossAtrMultiplier + positionCostFloor
  // A tight stop in a volatile market is not a low-risk trade; it is merely a
  // likely stop-out. Reject instead of clipping when the required ATR band is
  // materially above the configured short-trade ceiling.
  if (rawStopLossPct > input.settings.stopLossMaxPct * 1.25) return null
  const stopLossPct = clamp(
    rawStopLossPct,
    effectiveSignalStopLossMinPct(input.settings),
    Math.max(input.settings.stopLossMaxPct, effectiveSignalStopLossMinPct(input.settings)),
  )
  const rewardRisk = input.settings.takeProfitRewardRisk
  const minimumTakeProfitPct = stopLossPct * rewardRisk
  if (minimumTakeProfitPct > input.settings.takeProfitMaxPct) return null
  const momentumTarget = Math.abs(momentum9) * 100 * 0.75
  const takeProfitPct = clamp(
    Math.max(minimumTakeProfitPct, momentumTarget),
    minimumTakeProfitPct,
    input.settings.takeProfitMaxPct,
  )
  const confidence = clamp(
    0.5 + strength * 0.45 + Math.min(0.04, candles.length / 2500),
    0.5,
    0.99,
  )
  if (confidence < input.settings.minimumConfidence) return null

  return {
    sourceId: input.source.id,
    sourceName: input.source.name,
    direction: rawScore >= 0 ? "long" : "short",
    confidence,
    strength,
    stopLossPct,
    takeProfitPct,
    rewardRisk: takeProfitPct / stopLossPct,
    atrPct,
    lastPrice: latest.close,
    candleCount: candles.length,
    weight: boundedNumber(input.weight, 1, 0.1, 2),
  }
}

async function mapLimit<T, R>(
  values: readonly T[],
  concurrency: number,
  mapper: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (values.length === 0) return []
  const output = new Array<R>(values.length)
  let cursor = 0
  const workers = Array.from(
    { length: Math.max(1, Math.min(values.length, concurrency)) },
    async () => {
      while (cursor < values.length) {
        const index = cursor++
        output[index] = await mapper(values[index], index)
      }
    },
  )
  await Promise.all(workers)
  return output
}

function sourceHealthKey(connectionId: string, sourceId: string): string {
  return `${safePart(connectionId)}:${safePart(sourceId)}`
}

function defaultSourceHealth(sourceId: string): SignalSourceHealth {
  return {
    sourceId,
    successes: 0,
    failures: 0,
    consecutiveFailures: 0,
    lastLatencyMs: 0,
    lastCandleCount: 0,
    circuitOpenUntil: 0,
  }
}

async function persistSourceHealth(
  client: RedisClientLike,
  connectionId: string,
  health: SignalSourceHealth,
): Promise<void> {
  await client.hset(`signal:source_health:${safePart(connectionId)}`, health.sourceId, JSON.stringify(health))
  await client.expire(`signal:source_health:${safePart(connectionId)}`, HEALTH_TTL_SECONDS)
}

async function updateSourceHealth(
  client: RedisClientLike,
  connectionId: string,
  source: SignalSourceDefinition,
  update: {
    success: boolean
    latencyMs: number
    candleCount?: number
    error?: unknown
    settings: SignalIndicationSettings
    now: number
    stopLossPct?: number
  },
): Promise<SignalSourceHealth> {
  const key = sourceHealthKey(connectionId, source.id)
  const previous = HEALTH_CACHE.get(key) ?? defaultSourceHealth(source.id)
  const errorText = update.error instanceof Error ? update.error.message : String(update.error || "")
  const health: SignalSourceHealth = update.success
    ? {
        ...previous,
        successes: previous.successes + 1,
        consecutiveFailures: 0,
        lastLatencyMs: update.latencyMs,
        lastCandleCount: update.candleCount ?? previous.lastCandleCount,
        lastStopLossPct: update.stopLossPct ?? previous.lastStopLossPct,
        lastSuccessAt: update.now,
        lastError: undefined,
        circuitOpenUntil: 0,
      }
    : {
        ...previous,
        failures: previous.failures + 1,
        consecutiveFailures: previous.consecutiveFailures + 1,
        lastLatencyMs: update.latencyMs,
        lastFailureAt: update.now,
        lastError: errorText.replace(/\s+/g, " ").slice(0, 240),
        circuitOpenUntil:
          previous.consecutiveFailures + 1 >= update.settings.circuitFailureThreshold
            ? update.now + update.settings.circuitCooldownSeconds * 1000
            : previous.circuitOpenUntil,
      }
  HEALTH_CACHE.set(key, health)
  await persistSourceHealth(client, connectionId, health).catch(() => {})
  return health
}

async function updateSourceStopLoss(
  client: RedisClientLike,
  connectionId: string,
  source: SignalSourceDefinition,
  stopLossPct: number,
): Promise<void> {
  const key = sourceHealthKey(connectionId, source.id)
  const previous = HEALTH_CACHE.get(key) ?? defaultSourceHealth(source.id)
  const next = { ...previous, lastStopLossPct: stopLossPct }
  HEALTH_CACHE.set(key, next)
  await persistSourceHealth(client, connectionId, next).catch(() => {})
}

function trimFetchCache(now: number): void {
  for (const [key, cached] of FETCH_CACHE) {
    if (cached.expiresAt <= now) FETCH_CACHE.delete(key)
  }
  while (FETCH_CACHE.size >= FETCH_CACHE_MAX) {
    const oldest = FETCH_CACHE.keys().next().value
    if (oldest === undefined) break
    FETCH_CACHE.delete(oldest)
  }
}

function buildSimulatedSignalCandles(
  symbol: string,
  sourceId: string,
  limit: number,
  now: number,
): SignalCandle[] {
  const symbolSeed = [...normalizeSymbol(symbol)].reduce((sum, char) => sum + char.charCodeAt(0), 0)
  const sourceSeed = [...sourceId].reduce((sum, char) => sum + char.charCodeAt(0), 0)
  const base = 50 + (symbolSeed % 450) + (sourceSeed % 7) / 10
  const count = Math.max(20, limit)
  return Array.from({ length: count }, (_, index) => {
    // Deterministic, liquid-looking upward candles make every enabled source
    // exercise the same Signal consensus path in FORCE_SIMULATED debug/soak
    // runs without issuing an external HTTP request.
    const previous = base * (1 + Math.max(0, index - 1) * 0.0008)
    const close = base * (1 + index * 0.0008)
    return {
      timestamp: now - (count - 1 - index) * 60_000,
      open: previous,
      high: Math.max(previous, close) * 1.0006,
      low: Math.min(previous, close) * 0.9994,
      close,
      volume: 1_000 + index * 5 + (sourceSeed % 31),
    }
  })
}

async function fetchSourceCandles(input: {
  client: RedisClientLike
  connectionId: string
  source: SignalSourceDefinition
  symbol: string
  settings: SignalIndicationSettings
  now: number
  fetchImpl: typeof fetch
  useCache: boolean
}): Promise<SignalCandle[]> {
  const healthKey = sourceHealthKey(input.connectionId, input.source.id)
  let health = HEALTH_CACHE.get(healthKey)
  if (!health) {
    const persisted = await input.client
      .hget(`signal:source_health:${safePart(input.connectionId)}`, input.source.id)
      .catch(() => null)
    if (persisted) {
      try {
        health = { ...defaultSourceHealth(input.source.id), ...JSON.parse(persisted) }
        HEALTH_CACHE.set(healthKey, health)
      } catch {
        health = undefined
      }
    }
  }
  if (health && health.circuitOpenUntil > input.now) {
    throw new Error(`circuit_open_until_${health.circuitOpenUntil}`)
  }
  const cacheKey = [
    safePart(input.connectionId),
    input.source.id,
    normalizeSymbol(input.symbol),
    input.settings.timeframeMinutes,
    input.settings.candleLimit,
  ].join(":")
  if (input.useCache) {
    const cached = FETCH_CACHE.get(cacheKey)
    if (cached && cached.expiresAt > input.now) return cached.promise
  }

  const requestPromise = (async () => {
    const startedAt = Date.now()
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), input.settings.requestTimeoutMs)
    try {
      const request = input.source.buildRequest({
        symbol: input.symbol,
        limit: input.settings.candleLimit,
        now: input.now,
      })
      const response = await input.fetchImpl(request.url, {
        ...request.init,
        headers: {
          Accept: "application/json, text/xml, application/xml",
          ...(request.init?.headers || {}),
        },
        signal: controller.signal,
      })
      if (!response.ok) throw new Error(`http_${response.status}`)
      const contentType = response.headers.get("content-type") || ""
      const normalizedContentType = contentType.toLowerCase()
      if (
        contentType &&
        !normalizedContentType.includes("json") &&
        !normalizedContentType.includes("xml") &&
        !normalizedContentType.includes("text/plain")
      ) {
        throw new Error(`unexpected_content_type_${contentType.split(";")[0]}`)
      }
      const body = await response.text()
      let payload: unknown = body
      try {
        payload = body ? JSON.parse(body) : null
      } catch {
        // XML sources, notably InstaForex Charts, are parsed by their adapter.
      }
      const candles = input.source.parse(payload).slice(-input.settings.candleLimit)
      if (candles.length < 20) throw new Error(`insufficient_candles_${candles.length}`)
      await updateSourceHealth(input.client, input.connectionId, input.source, {
        success: true,
        latencyMs: Date.now() - startedAt,
        candleCount: candles.length,
        settings: input.settings,
        now: input.now,
      })
      return candles
    } catch (error) {
      await updateSourceHealth(input.client, input.connectionId, input.source, {
        success: false,
        latencyMs: Date.now() - startedAt,
        error,
        settings: input.settings,
        now: input.now,
      })
      throw error
    } finally {
      clearTimeout(timeout)
    }
  })()

  if (input.useCache) {
    trimFetchCache(input.now)
    FETCH_CACHE.set(cacheKey, {
      expiresAt: input.now + input.settings.requestIntervalSeconds * 1000,
      promise: requestPromise,
    })
    requestPromise.catch(() => {
      const cached = FETCH_CACHE.get(cacheKey)
      if (cached?.promise === requestPromise) FETCH_CACHE.delete(cacheKey)
    })
  }
  return requestPromise
}

function selectSources(
  settings: SignalIndicationSettings,
  symbol: string,
  _cursor: number,
): SignalSourceDefinition[] {
  return SIGNAL_SOURCE_DEFINITIONS.filter((source) =>
    (settings.sources[source.id]?.enabled ?? source.enabledByDefault) &&
    !settings.sources[source.id]?.disabledSymbols.includes(normalizeSymbol(symbol)) &&
    signalSourceSupportsSymbol(source, symbol),
  )
}

function minimumSourceSignalsForSymbol(
  settings: SignalIndicationSettings,
  symbol: string,
): number {
  return isForexSymbol(symbol)
    ? settings.minimumSourceSignalsForex
    : settings.minimumSourceSignals
}

function lowStopConsensus(
  evaluations: SignalSourceEvaluation[],
  settings: SignalIndicationSettings,
  requiredSourceSignals = settings.minimumSourceSignals,
): { direction: SignalDirection; contributors: SignalSourceEvaluation[]; risk: SignalRisk } | null {
  if (evaluations.length < requiredSourceSignals) return null
  const voteWeight = (evaluation: SignalSourceEvaluation) => {
    const lowStopBonus = 1 + 0.2 * (1 - evaluation.stopLossPct / settings.stopLossMaxPct)
    return evaluation.weight * evaluation.confidence * evaluation.strength * lowStopBonus
  }
  const byDirection = {
    long: evaluations.filter((evaluation) => evaluation.direction === "long"),
    short: evaluations.filter((evaluation) => evaluation.direction === "short"),
  }
  const longWeight = byDirection.long.reduce((sum, evaluation) => sum + voteWeight(evaluation), 0)
  const shortWeight = byDirection.short.reduce((sum, evaluation) => sum + voteWeight(evaluation), 0)
  const totalWeight = longWeight + shortWeight
  if (!(totalWeight > 0) || longWeight === shortWeight) return null
  const direction: SignalDirection = longWeight > shortWeight ? "long" : "short"
  const contributors = byDirection[direction]
  const winningWeight = direction === "long" ? longWeight : shortWeight
  const agreement = winningWeight / totalWeight
  if (contributors.length < requiredSourceSignals || agreement < settings.minimumAgreement) return null

  const orderedByStop = [...contributors].sort(
    (left, right) => left.stopLossPct - right.stopLossPct || right.confidence - left.confidence,
  )
  const lowRiskPool = orderedByStop.slice(0, Math.max(1, Math.ceil(orderedByStop.length / 2)))
  const riskWeight = lowRiskPool.reduce((sum, evaluation) => sum + voteWeight(evaluation), 0)
  const stopLossPct = clamp(
    lowRiskPool.reduce(
      (sum, evaluation) => sum + evaluation.stopLossPct * voteWeight(evaluation),
      0,
    ) / Math.max(riskWeight, Number.EPSILON),
    effectiveSignalStopLossMinPct(settings),
    Math.max(settings.stopLossMaxPct, effectiveSignalStopLossMinPct(settings)),
  )
  const averageRewardRisk = contributors.reduce(
    (sum, evaluation) => sum + evaluation.rewardRisk * voteWeight(evaluation),
    0,
  ) / winningWeight
  const rewardRisk = clamp(
    Math.max(settings.takeProfitRewardRisk, averageRewardRisk),
    1.1,
    5,
  )
  const minimumTakeProfitPct = stopLossPct * settings.takeProfitRewardRisk
  if (minimumTakeProfitPct > settings.takeProfitMaxPct) return null
  const takeProfitPct = clamp(
    Math.max(
      stopLossPct * rewardRisk,
      lowRiskPool.reduce((sum, evaluation) => sum + evaluation.takeProfitPct, 0) / lowRiskPool.length,
    ),
    minimumTakeProfitPct,
    settings.takeProfitMaxPct,
  )
  const confidence = clamp(
    agreement * 0.55 +
    contributors.reduce((sum, evaluation) => sum + evaluation.confidence, 0) / contributors.length * 0.45,
    0.5,
    0.99,
  )
  return {
    direction,
    contributors,
    risk: {
      stopLossPct,
      takeProfitPct,
      rewardRisk: takeProfitPct / stopLossPct,
      sourceIds: contributors.map((evaluation) => evaluation.sourceId),
      agreement,
      confidence,
      generatedAt: Date.now(),
    },
  }
}

/** Consensus baseline: established sources plus candidates validation made active. */
export function consensusBaselineEvaluations(
  evaluations: SignalSourceEvaluation[],
  lifecycleById: ReadonlyMap<string, string>,
  dispatchView: ReturnType<typeof snapshotDispatchView>,
): SignalSourceEvaluation[] {
  return evaluations.filter((evaluation) =>
    lifecycleById.get(evaluation.sourceId) !== "candidate" ||
    dispatchView?.statuses.get(evaluation.sourceId) === "active")
}

/**
 * Consensus with risk-only vetoes: the gated consensus is emitted only when the
 * baseline population, the gated population and (when enabled) the
 * venue-deduplicated population all reach consensus in the same direction and
 * the validated-consensus tactic is satisfied. Stops/targets come from the
 * gated population so blocked sources never shape risk.
 */
export function signalConsensusWithVetoes(input: {
  baseline: SignalSourceEvaluation[]
  gated: SignalSourceEvaluation[]
  settings: SignalIndicationSettings
  requiredSourceSignals: number
  dispatchView: ReturnType<typeof snapshotDispatchView>
}): ReturnType<typeof lowStopConsensus> {
  const baseline = lowStopConsensus(input.baseline, input.settings, input.requiredSourceSignals)
  if (!baseline) return null
  const gated = lowStopConsensus(input.gated, input.settings, input.requiredSourceSignals)
  if (!gated || gated.direction !== baseline.direction) return null
  const tactics = input.settings.sourceValidation.tactics
  if (tactics.correlationDedupe) {
    const deduped = lowStopConsensus(
      dedupeCorrelatedSignalEvaluations(input.gated, input.dispatchView?.ranks ?? new Map()),
      input.settings,
      input.requiredSourceSignals,
    )
    if (!deduped || deduped.direction !== gated.direction) return null
  }
  if (tactics.validatedConsensus && !validatedConsensusSatisfied(gated.contributors, input.dispatchView)) {
    return null
  }
  return gated
}

const STARTUP_OPTIMIZATION_SCHEDULED = new Set<string>()

function scheduleSignalSourceStartupOptimization(connectionId: string, fetchImpl?: typeof fetch): void {
  // Explicit adapter/test calls never trigger background work.
  if (fetchImpl || process.env.NODE_ENV === "test") return
  if (STARTUP_OPTIMIZATION_SCHEDULED.has(connectionId)) return
  STARTUP_OPTIMIZATION_SCHEDULED.add(connectionId)
  void import("@/lib/signal-source-optimizer")
    .then(({ runSignalSourceOptimization }) => runSignalSourceOptimization({
      connectionId,
      trigger: "engine_start",
      force: true,
      fetchImpl: fetch,
    }))
    .catch(() => {
      STARTUP_OPTIMIZATION_SCHEDULED.delete(connectionId)
    })
}

export function normalizeSignalRisk(value: unknown): SignalRisk | undefined {
  const raw = value && typeof value === "object" ? value as Record<string, any> : {}
  const sourceIds = Array.isArray(raw.sourceIds)
    ? [...new Set(raw.sourceIds.map((item: unknown) => safePart(String(item))).filter(Boolean))]
    : []
  if (sourceIds.length === 0) return undefined
  const protection = normalizeProtectionPercentages({
    takeProfitPct: raw.takeProfitPct,
    fallbackTakeProfitPct: 0.1,
    stopLossPct: raw.stopLossPct,
    fallbackStopLossPct: raw.takeProfitPct,
    minimumTakeProfitPct: 0.01,
    // Persisted/API Signal risk can never carry a stop tighter than the
    // operator stop-loss floor (default 0.5 %).
    minimumStopLossPct: protectionFloorsForRange(signalStepStrategyRange(raw.configId)).minStopLossPct,
    maxStopLossToTakeProfitRatio: MAX_STOP_LOSS_TO_TAKE_PROFIT_RATIO,
  })
  const stopLossPct = protection.stopLossPct
  const takeProfitPct = protection.takeProfitPct
  const computedRewardRisk = takeProfitPct / stopLossPct
  const declaredRewardRisk = Number(raw.rewardRisk)
  // Persisted/API payloads commonly carry a deliberately rounded ratio (for
  // example 2.333333 for 1.05 / 0.45). Preserve that harmless presentation
  // precision when it agrees with the normalized pair; a materially stale
  // declaration is still replaced by the authoritative TP/SL calculation.
  const rewardRisk = Number.isFinite(declaredRewardRisk) &&
    Math.abs(declaredRewardRisk - computedRewardRisk) <= Math.max(1e-6, Math.abs(computedRewardRisk) * 1e-6)
    ? declaredRewardRisk
    : computedRewardRisk
  return {
    stopLossPct,
    takeProfitPct,
    // The persisted field can be stale or computed from an uncapped legacy
    // pair. Keep the normalized TP/SL pair authoritative while accepting
    // harmless decimal presentation rounding.
    rewardRisk,
    sourceIds,
    ...(raw.sourceId && { sourceId: safePart(String(raw.sourceId)) }),
    ...(raw.configId && { configId: String(raw.configId) }),
    ...(Array.isArray(raw.configIds) && {
      configIds: [...new Set(raw.configIds.map((item: unknown) => String(item)).filter(Boolean))],
    }),
    ...(Array.isArray(raw.signalLanes) && {
      signalLanes: Array.from(
        new Map(
          raw.signalLanes
            .map((lane: any) => ({
              sourceId: safePart(String(lane?.sourceId || "")),
              configId: String(lane?.configId || ""),
            }))
            .filter((lane: { sourceId: string; configId: string }) =>
              Boolean(lane.sourceId && lane.configId),
            )
            .map((lane: { sourceId: string; configId: string }) => [
              `${lane.sourceId}|${lane.configId}`,
              lane,
            ]),
        ).values(),
      ),
    }),
    ...(raw.trailing !== undefined && { trailing: bool(raw.trailing, false) }),
    ...(Number(raw.trailingStopPct) > 0 && {
      trailingStopPct: Number(raw.trailingStopPct),
    }),
    agreement: clamp(Number(raw.agreement) || 0, 0, 1),
    confidence: clamp(Number(raw.confidence) || 0, 0, 1),
    generatedAt: Math.max(0, Number(raw.generatedAt) || Date.now()),
  }
}

/**
 * Merge Signal attribution when a Signal/default or Signal/Block leg joins an
 * already-open position owned by another indication type.
 *
 * Source ids are a union for terminal per-source PnL booking. Protection uses
 * the tightest positive SL and TP percentages observed so an accumulation can
 * never silently widen an already-established risk contract.
 */
export function mergeSignalRisks(...values: unknown[]): SignalRisk | undefined {
  const risks = values
    .map(normalizeSignalRisk)
    .filter((risk): risk is SignalRisk => Boolean(risk))
  if (risks.length === 0) return undefined
  if (risks.length === 1) return {
    ...risks[0],
    sourceIds: [...risks[0].sourceIds],
    ...(risks[0].configIds && { configIds: [...risks[0].configIds] }),
    ...(risks[0].signalLanes && {
      signalLanes: risks[0].signalLanes.map((lane) => ({ ...lane })),
    }),
  }

  const stopLossPct = Math.min(...risks.map((risk) => risk.stopLossPct))
  const takeProfitPct = Math.min(...risks.map((risk) => risk.takeProfitPct))
  return {
    stopLossPct,
    takeProfitPct,
    rewardRisk: takeProfitPct / stopLossPct,
    sourceIds: [...new Set(risks.flatMap((risk) => risk.sourceIds))],
    configIds: [...new Set(risks.flatMap((risk) =>
      risk.configIds?.length
        ? risk.configIds
        : risk.configId
          ? [risk.configId]
          : [],
    ))],
    signalLanes: Array.from(
      new Map(
        risks
          .flatMap((risk) => risk.signalLanes || [])
          .map((lane) => [`${lane.sourceId}|${lane.configId}`, { ...lane }]),
      ).values(),
    ),
    agreement: Math.max(...risks.map((risk) => risk.agreement)),
    confidence: Math.max(...risks.map((risk) => risk.confidence)),
    generatedAt: Math.max(...risks.map((risk) => risk.generatedAt)),
  }
}

async function persistSignalCycle(
  client: RedisClientLike,
  connectionId: string,
  symbol: string,
  indications: any[],
  settings: SignalIndicationSettings,
  diagnostic: Record<string, unknown>,
): Promise<void> {
  const activeCount = indications.length
  const selectedSourceCount = Array.isArray(diagnostic.selectedSources)
    ? diagnostic.selectedSources.length
    : Number(diagnostic.selectedSources) || 0
  const successfulSourceCount = Array.isArray(diagnostic.successfulSources)
    ? diagnostic.successfulSources.length
    : Number(diagnostic.successfulSources) || 0
  const evaluatedCount = Math.max(activeCount, selectedSourceCount, successfulSourceCount)
  const pipeline = client.multi()
  const activeKey = `indication_sets_active:${connectionId}`
  const activeRawKey = `indications_active:${connectionId}`
  const setWindow5 = `indication_sets_window:${connectionId}:last5`
  const setWindow60 = `indication_sets_window:${connectionId}:last60min`
  const rawWindow5 = `indications_window:${connectionId}:last5`
  const rawWindow60 = `indications_window:${connectionId}:last60min`
  for (const key of [activeKey, activeRawKey, setWindow5, setWindow60, rawWindow5, rawWindow60]) {
    pipeline.hset(key, `${symbol}:signal`, String(activeCount))
  }
  // Signal does not use the exhaustive local parameter grid. Its evaluated
  // dimension is the bounded source basket attempted in this cycle. Persist
  // it beside qualified output so the shared stats contract stays truthful.
  pipeline.hset(activeKey, `${symbol}:signal:evaluated`, String(evaluatedCount))
  const signalDirectionCounts = indications.reduce(
    (counts, indication) => {
      const direction = indication?.metadata?.direction
      if (direction === "long" || direction === "short") counts[direction]++
      return counts
    },
    { long: 0, short: 0 },
  )
  for (const key of [activeKey, setWindow5, setWindow60]) {
    pipeline.hset(key, {
      [`${symbol}:signal:long`]: String(signalDirectionCounts.long),
      [`${symbol}:signal:short`]: String(signalDirectionCounts.short),
    })
  }
  pipeline.expire(activeKey, 600)
  pipeline.expire(activeRawKey, 600)
  pipeline.expire(setWindow5, 300)
  pipeline.expire(setWindow60, 4200)
  pipeline.expire(rawWindow5, 300)
  pipeline.expire(rawWindow60, 4200)

  for (const indication of indications) {
    const direction = indication?.metadata?.direction
    if (direction !== "long" && direction !== "short") continue
    const sourceId = safePart(
      indication?.metadata?.signal?.sourceId ||
      indication?.metadata?.signal?.sourceIds?.[0] ||
      "consensus",
    )
    const setKey =
      `indication_set:${connectionId}:${symbol}:signal:${direction}:source:${sourceId}`
    const entry = {
      id: `signal_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      timestamp: new Date(indication.timestamp || Date.now()).toISOString(),
      type: "signal",
      direction,
      profitFactor: indication.profitFactor,
      signalScore: indication.signalScore,
      rawSignalStrength: indication.rawSignalStrength,
      confidence: indication.confidence,
      config: {
        sourceId,
        sourceIds: indication.metadata?.signal?.sourceIds || [],
        timeframeMinutes: settings.timeframeMinutes,
      },
      metadata: indication.metadata,
    }
    pipeline.rpush(setKey, JSON.stringify(entry))
    pipeline.ltrim(setKey, -settings.databaseSize, -1)
    pipeline.sadd(`indication_sets:index:${connectionId}`, setKey)
    pipeline.sadd(`indication_sets:index:${connectionId}:${symbol}`, setKey)
    pipeline.sadd(`indication_sets:index:${connectionId}:${symbol}:signal`, setKey)
    pipeline.expire(setKey, INDICATION_SET_RETENTION_SECONDS)
    pipeline.expire(`indication_sets:index:${connectionId}`, INDICATION_SET_RETENTION_SECONDS)
    pipeline.expire(`indication_sets:index:${connectionId}:${symbol}`, INDICATION_SET_RETENTION_SECONDS)
    pipeline.expire(`indication_sets:index:${connectionId}:${symbol}:signal`, INDICATION_SET_RETENTION_SECONDS)
  }
  if (activeCount > 0) {
    pipeline.hincrby(`progression:${connectionId}`, "indication_sets_total", activeCount)
  }
  const diagnosticKey = `signal:cycle:${safePart(connectionId)}:${normalizeSymbol(symbol)}`
  pipeline.set(diagnosticKey, JSON.stringify({ ...diagnostic, timestamp: Date.now() }))
  pipeline.expire(diagnosticKey, 3600)
  const rankKey = signalCandidateRankKey(connectionId)
  const primary = indications[0]
  if (
    primary &&
    (primary.direction === "long" || primary.direction === "short")
  ) {
    const confidence = clamp(Number(primary.confidence) || 0, 0, 1)
    const agreement = clamp(Number(primary.metadata?.signal?.agreement) || 0, 0, 1)
    const strength = clamp(Number(primary.rawSignalStrength) || 0, 0, 1)
    const rewardRisk = clamp(Number(primary.metadata?.signal?.rewardRisk) || 0, 0, 5)
    const stopLossPct = clamp(Number(primary.metadata?.signal?.stopLossPct ?? primary.stopLoss ?? primary.stopLossPct) || 0, 0, 100)
    const drawdownPct = clamp(Number(primary.metadata?.signal?.drawdownPct ?? primary.maxDrawdownPct) || stopLossPct, 0, 100)
    const volatility12hPct = clamp(Number(primary.metadata?.signal?.volatility12hPct ?? primary.metadata?.volatility ?? primary.volatility) || 0, 0, 10_000)
    pipeline.hset(rankKey, normalizeSymbol(symbol), JSON.stringify({
      symbol: normalizeSymbol(symbol),
      direction: primary.direction,
      score: calculateSignalCandidateQuality({
        confidence,
        agreement,
        strength,
        rewardRisk,
      }),
      confidence,
      agreement,
      strength,
      rewardRisk,
      stopLossPct,
      drawdownPct,
      volatility12hPct,
      generatedAt: Number(primary.timestamp) || Date.now(),
      expiresAt: Date.now() + Math.max(120_000, settings.requestIntervalSeconds * 3_000),
    }))
  } else {
    pipeline.hdel(rankKey, normalizeSymbol(symbol))
  }
  pipeline.expire(rankKey, 24 * 60 * 60)
  await pipeline.exec()
}

async function processSignalIndicationsUncached(
  options: ProcessSignalIndicationsOptions,
): Promise<any[]> {
  const settings = normalizeSignalIndicationSettings(options.settings)
  const now = options.now ?? Date.now()
  await initRedis()
  const client = getRedisClient()
  const shouldPersist = options.persist !== false
  if (!settings.enabled) {
    if (shouldPersist) {
      await persistSignalCycle(client, options.connectionId, options.symbol, [], settings, {
        enabled: false,
        selectedSources: 0,
        successfulSources: 0,
      }).catch(() => {})
    }
    return []
  }

  // General Jest suites must not start hundreds of real internet requests.
  // Dedicated adapter/live-source tests pass an explicit fetch implementation.
  if (
    process.env.NODE_ENV === "test" &&
    !options.fetchImpl &&
    !(process.env.FORCE_SIMULATED === "1" && process.env.FORCE_LIVE !== "1")
  ) return []

  const sourceCursor = options.sourceCursor ?? await client
    .incr(`signal:source_cursor:${safePart(options.connectionId)}:${normalizeSymbol(options.symbol)}`)
    .catch(() => 0)
  client.expire(
    `signal:source_cursor:${safePart(options.connectionId)}:${normalizeSymbol(options.symbol)}`,
    86400,
  ).catch(() => 0)
  const sources = selectSources(settings, options.symbol, sourceCursor)
  const requiredSourceSignals = minimumSourceSignalsForSymbol(settings, options.symbol)
  const fetchImpl = options.fetchImpl ?? fetch
  const simulatedSourceData =
    !options.fetchImpl &&
    process.env.FORCE_SIMULATED === "1" &&
    process.env.FORCE_LIVE !== "1"

  const providerCandles = new Map<string, Promise<SignalCandle[]>>()
  const fetched = await mapLimit(sources, settings.concurrency, async (source) => {
    try {
      const provider = source.candleSourceId ? getSignalSource(source.candleSourceId)! : source
      let request = providerCandles.get(provider.id)
      if (!request) {
        request = simulatedSourceData ? Promise.resolve(buildSimulatedSignalCandles(
          options.symbol, provider.id, settings.candleLimit, now,
        )) : fetchSourceCandles({
          client, connectionId: options.connectionId, source: provider, symbol: options.symbol,
          settings, now, fetchImpl, useCache: !options.fetchImpl,
        })
        providerCandles.set(provider.id, request)
      }
      const candles = await request
      if (simulatedSourceData) {
        await updateSourceHealth(client, options.connectionId, source, {
          success: true,
          latencyMs: 0,
          candleCount: candles.length,
          settings,
          now,
        })
      }
      const evaluation = evaluateSignalCandles({
        source,
        candles,
        settings,
        positionCostPct: Number(options.positionCostPct) || 0.1,
        weight: settings.sources[source.id]?.weight,
      })
      if (evaluation) {
        await updateSourceStopLoss(
          client,
          options.connectionId,
          source,
          evaluation.stopLossPct,
        )
      }
      return evaluation
    } catch {
      return null
    }
  })
  const evaluated = fetched.filter((evaluation): evaluation is SignalSourceEvaluation => Boolean(evaluation))

  const allowedEvaluations = evaluated.filter(evaluation => !signalSourceLaneManuallyDisabled(
    settings,
    evaluation.sourceId,
    options.symbol,
    evaluation.direction,
  ))

  // Source activation gate + risk-only tactics. Unvalidated candidate sources
  // never dispatch; tactics can only veto, never add.
  const validationSnapshot = await readSignalSourceSnapshot(options.connectionId, { now }).catch(() => null)
  if (!validationSnapshot) scheduleSignalSourceStartupOptimization(options.connectionId, options.fetchImpl)
  const dispatchView = snapshotDispatchView(validationSnapshot)
  const lifecycleById = new Map(SIGNAL_SOURCE_DEFINITIONS.map((source) => [
    source.id,
    source.lifecycle || "established",
  ] as const))
  const gated = filterDispatchableSignalEvaluations({
    evaluations: allowedEvaluations,
    snapshot: dispatchView,
    lifecycleById,
    settings: settings.sourceValidation,
    stopLossAtrMultiplier: settings.stopLossAtrMultiplier,
    stopLossMaxPct: settings.stopLossMaxPct,
    now,
  })
  const dispatchEvaluations = gated.allowed
  const consensus = signalConsensusWithVetoes({
    // Baseline = exactly the pre-validation population (established sources
    // only). The gated consensus must agree with it, so the gate can never
    // turn a previously rejected consensus into an accepted one.
    // Candidate sources join once validation has made them active, so a
    // proven new source counts fully; unvalidated candidates never do.
    baseline: consensusBaselineEvaluations(allowedEvaluations, lifecycleById, dispatchView),
    gated: dispatchEvaluations,
    settings,
    requiredSourceSignals,
    dispatchView,
  })
  const indications: any[] = []
  // Every website source remains an independent Signal lane. Source and
  // source×symbol diagnostics do not suppress another exact configuration;
  // exact Previous-position quality is enforced downstream.
  const directSources = [...dispatchEvaluations].sort(
    (left, right) =>
      left.stopLossPct - right.stopLossPct ||
      right.confidence - left.confidence ||
      right.strength - left.strength ||
      left.sourceId.localeCompare(right.sourceId),
  )
  for (const evaluation of directSources) {
    indications.push({
      type: "signal",
      symbol: options.symbol,
      value: evaluation.lastPrice,
      profitFactor: evaluation.rewardRisk,
      signalScore: evaluation.rewardRisk,
      rawSignalStrength: evaluation.strength,
      confidence: evaluation.confidence,
      timestamp: now,
      direction: evaluation.direction,
      signalRange: signalDistanceForStop(evaluation.stopLossPct),
      strategyRange: signalCoordinationRange(signalDistanceForStop(evaluation.stopLossPct)),
      metadata: {
        direction: evaluation.direction,
        primary: indications.length === 0,
        mode: "direct_source",
        signal: {
          sourceId: evaluation.sourceId,
          sourceIds: [evaluation.sourceId],
          stopLossPct: evaluation.stopLossPct,
          takeProfitPct: evaluation.takeProfitPct,
          rewardRisk: evaluation.rewardRisk,
          agreement: 1,
          confidence: evaluation.confidence,
          generatedAt: now,
          atrPct: evaluation.atrPct,
          candleCount: evaluation.candleCount,
          selectedSourceCount: sources.length,
          evaluatedSourceCount: evaluated.length,
          allowedSourceCount: allowedEvaluations.length,
          requiredSourceSignals,
        },
      },
    })
  }
  if (consensus) {
    const consensusDecision = await getSignalPerformanceDecision(client, {
      connectionId: options.connectionId,
      sourceId: "consensus",
      symbol: options.symbol,
      direction: consensus.direction,
      settings,
      now,
    })
    if (consensusDecision.allowed) {
      const sourceSummary = consensus.contributors.map((evaluation) => ({
        sourceId: evaluation.sourceId,
        direction: evaluation.direction,
        confidence: evaluation.confidence,
        strength: evaluation.strength,
        stopLossPct: evaluation.stopLossPct,
        takeProfitPct: evaluation.takeProfitPct,
        atrPct: evaluation.atrPct,
        candleCount: evaluation.candleCount,
      }))
      indications.push({
        type: "signal",
        symbol: options.symbol,
        value: consensus.contributors.reduce(
          (sum, evaluation) => sum + evaluation.lastPrice,
          0,
        ) / consensus.contributors.length,
        profitFactor: consensus.risk.rewardRisk,
        signalScore: consensus.risk.rewardRisk,
        rawSignalStrength: consensus.contributors.reduce(
          (sum, evaluation) => sum + evaluation.strength,
          0,
        ) / consensus.contributors.length,
        confidence: consensus.risk.confidence,
        timestamp: now,
        direction: consensus.direction,
        signalRange: signalDistanceForStop(consensus.risk.stopLossPct),
        strategyRange: signalCoordinationRange(signalDistanceForStop(consensus.risk.stopLossPct)),
        metadata: {
          direction: consensus.direction,
          primary: true,
          mode: "multi_source_consensus",
          signal: {
            ...consensus.risk,
            sourceId: "consensus",
            contributors: sourceSummary,
            selectedSourceCount: sources.length,
            evaluatedSourceCount: evaluated.length,
            allowedSourceCount: allowedEvaluations.length,
            requiredSourceSignals,
            performanceProbe: consensusDecision.probe,
          },
        },
      })
    }
  }

  if (shouldPersist) {
    await persistSignalCycle(client, options.connectionId, options.symbol, indications, settings, {
      enabled: true,
      selectedSources: sources.map((source) => source.id),
      successfulSources: evaluated.map((evaluation) => evaluation.sourceId),
      performanceAllowedSources: allowedEvaluations.map((evaluation) => evaluation.sourceId),
      dispatchableSources: dispatchEvaluations.map((evaluation) => evaluation.sourceId),
      sourceValidationVetoes: gated.vetoed,
      sourceValidationSnapshotAt: validationSnapshot?.generatedAt ?? null,
      direction: indications[0]?.metadata?.direction ?? null,
      sourceRegistrySize: SIGNAL_SOURCE_DEFINITIONS.length,
      requiredSourceSignals,
    }).catch(() => {})
  }
  return indications
}

export async function processSignalIndications(
  options: ProcessSignalIndicationsOptions,
): Promise<any[]> {
  const settings = normalizeSignalIndicationSettings(options.settings)
  const waitForCompletion = options.waitForCompletion !== false
  // Explicit fetch implementations are test/diagnostic calls and deliberately
  // bypass the production cycle cache so every requested adapter is exercised.
  if (options.fetchImpl || options.persist === false) {
    return processSignalIndicationsUncached({ ...options, settings })
  }
  if (!settings.enabled) return []
  const now = options.now ?? Date.now()
  const settingsFingerprint = JSON.stringify({
    directExecutionEnabled: settings.directExecutionEnabled,
    timeframeMinutes: settings.timeframeMinutes,
    candleLimit: settings.candleLimit,
    maxSourcesPerCycle: settings.maxSourcesPerCycle,
    maxPositionsTotal: settings.maxPositionsTotal,
    maxOrders: settings.maxOrders,
    maxOrdersPerSymbol: settings.maxOrdersPerSymbol,
    positionSelectionMode: settings.positionSelectionMode,
    requestIntervalSeconds: settings.requestIntervalSeconds,
    minimumSourceSignals: settings.minimumSourceSignals,
    minimumSourceSignalsForex: settings.minimumSourceSignalsForex,
    minimumAgreement: settings.minimumAgreement,
    minimumConfidence: settings.minimumConfidence,
    minimumStrength: settings.minimumStrength,
    stopLossMinPct: settings.stopLossMinPct,
    stopLossMaxPct: settings.stopLossMaxPct,
    stopLossAtrMultiplier: settings.stopLossAtrMultiplier,
    takeProfitRewardRisk: settings.takeProfitRewardRisk,
    takeProfitMaxPct: settings.takeProfitMaxPct,
    configMinimumPfRatio: settings.configMinimumPfRatio,
    sources: settings.sources,
  })
  const key = `${safePart(options.connectionId)}:${normalizeSymbol(options.symbol)}:${settingsFingerprint}`
  const cached = CYCLE_CACHE.get(key)
  if (cached && cached.expiresAt > now) return cached.indications
  const inflight = CYCLE_INFLIGHT.get(key)
  if (inflight) return waitForCompletion ? inflight : []

  while (CYCLE_CACHE.size >= CYCLE_CACHE_MAX) {
    const oldest = CYCLE_CACHE.keys().next().value
    if (oldest === undefined) break
    CYCLE_CACHE.delete(oldest)
  }
  const generation = globalSignalState.__signalCycleGeneration ?? 0
  const promise = processSignalIndicationsUncached({ ...options, settings, now })
    .then((indications) => {
      if ((globalSignalState.__signalCycleGeneration ?? 0) === generation) {
        CYCLE_CACHE.set(key, {
          expiresAt: now + settings.requestIntervalSeconds * 1000,
          indications,
        })
      }
      return indications
    })
    .finally(() => {
      if (CYCLE_INFLIGHT.get(key) === promise) CYCLE_INFLIGHT.delete(key)
  })
  CYCLE_INFLIGHT.set(key, promise)
  if (!waitForCompletion) {
    // The source cycle owns its own AbortController/timeouts and the shared
    // in-flight map prevents a second realtime symbol tick from launching a
    // duplicate provider fan-out. Keep the rejection observed while allowing
    // the canonical indication/strategy pipeline to continue immediately.
    void promise.catch(() => {})
    return []
  }
  return promise
}

export async function getSignalSourceHealth(connectionId: string): Promise<SignalSourceHealth[]> {
  await initRedis()
  const raw: Record<string, string> = await getRedisClient()
    .hgetall(`signal:source_health:${safePart(connectionId)}`)
    .catch(() => ({} as Record<string, string>))
  return SIGNAL_SOURCE_DEFINITIONS.map((source) => {
    try {
      const parsed = raw[source.id] ? JSON.parse(raw[source.id]) : {}
      return { ...defaultSourceHealth(source.id), ...parsed, sourceId: source.id }
    } catch {
      return defaultSourceHealth(source.id)
    }
  })
}

export const __signalIndicationTestUtils = {
  atr,
  clearCaches(): void {
    FETCH_CACHE.clear()
    HEALTH_CACHE.clear()
    invalidateSignalCycleCache()
  },
  ema,
  lowStopConsensus,
  rsi,
  selectSources,
}
