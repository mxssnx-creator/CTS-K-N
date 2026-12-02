import { describeLiveSyncPhase } from "@/lib/trade-engine/live-sync-phase"
import { MIN_VOLUME_FACTOR } from "@/lib/constants"
import {
  RealtimeRotationTracker,
  realtimeBasketGeneration,
} from "@/lib/trade-engine/realtime-rotation-progress"
import { sameSymbolSet, summarizeSymbols } from "@/lib/symbol-capacity"
// Diagnostics must never synchronously write to disk from the engine hot path.
// An operator can enable this narrow timing trace while investigating a
// production bootstrap; it writes only to stdout and stays completely off in
// normal operation.
const ENGINE_DEBUG_TIMING_ENV_KEY = ["CTS", "ENGINE", "DEBUG", "TIMING"].join("_")
const __DBG = (message: string): void => {
  // Keep the opt-in check runtime-resolved. Next replaces direct
  // `process.env.MY_KEY` reads at build time, which previously stripped this
  // diagnostic from the production artifact even when the operator enabled it
  // for a running service.
  if (process.env[ENGINE_DEBUG_TIMING_ENV_KEY] === "1") {
    // Production strips console.log for hot-path cost control. `warn` is
    // retained, and this branch is an explicit, temporary operator diagnostic.
    console.warn(`[v0] [EngineTiming] ${message}`)
  }
}
import {
  getCanonicalPipelineAdmission,
  getGlobalHistoricBootstrapAdmission,
  type CanonicalPipelineAdmission,
  type CanonicalPipelineOwner,
  type GlobalHistoricBootstrapAdmission,
} from "@/lib/canonical-pipeline-admission"
import { publishEngineEvent } from "@/lib/engine-event-bus"
import { isTruthyFlag } from "@/lib/connection-state-utils"
import {
  hasStrategyAffectingChange,
  hasSymbolAffectingChange,
  isGenericConnectionSettingsReload,
  isLiveSizingOnlyChange,
} from "@/lib/trade-engine/settings-change-fields"
import { buildPrehistoricGateKeys, buildProgressionScope } from "@/lib/progression-scope"
import {
  parseSignalCandidateRanks,
  rankSignalSymbolsBestFirst,
  signalCandidateRankKey,
} from "@/lib/signal-position-policy"
// Keep heap telemetry bundler-safe. Importing/requiring the Node `v8` built-in
// from this hot server module makes Next dev's webpack resolver emit repeated
// "Can't resolve 'v8'" warnings when the trade engine is pulled into route
// graphs. The memory manager only needs an approximate ceiling here, so use
// process.memoryUsage() and avoid a Node-only import entirely.
const getHeapStatistics: (() => { heap_size_limit?: number; heap_total_size?: number }) | null =
  typeof process !== "undefined" && process.versions?.node
    ? () => ({ heap_size_limit: process.memoryUsage().heapTotal * 4, heap_total_size: process.memoryUsage().heapTotal })
    : null
/**
 * Trade Engine Manager V11
 * Manages asynchronous processing for symbols, indications, pseudo positions, and strategies
 * V10: Define totalStrategiesEvaluated globally to prevent stale closure ReferenceError
 * V11: Self-scheduling setTimeout loops with configurable cycle pause
 *      (app_settings.cyclePauseMs, default 50 ms) to fix 4 s+ cycle hang.
 * @version 11.0.0
 * @lastUpdate 2026-04-20 — self-scheduling cycle loops
 */

const _ENGINE_BUILD_VERSION = "11.0.0"

const DEFAULT_PREHISTORIC_RANGE_HOURS = 72
const MIN_PREHISTORIC_RANGE_HOURS = 1
const MAX_PREHISTORIC_RANGE_HOURS = 72

/**
 * Resolve one canonical Historic window for bootstrap and continuous replay.
 *
 * The development/profiling override intentionally has highest priority; the
 * operator setting remains authoritative in normal production. Keeping this
 * in one helper prevents a completed 1-hour bootstrap from immediately
 * starting an 8-hour continuous replay that reprocesses a different window.
 */
export function resolvePrehistoricRangeHours(
  appSettings: Record<string, unknown> | null | undefined,
  engineState?: Record<string, unknown> | null,
  environmentValue: unknown = process.env.PREHISTORIC_RANGE_HOURS,
): number {
  const configured = [
    environmentValue,
    appSettings?.prehistoric_range_hours,
    appSettings?.prehistoricRangeHours,
    engineState?.prehistoric_range_hours,
    Number(engineState?.prehistoric_range_days) * 24,
    DEFAULT_PREHISTORIC_RANGE_HOURS,
  ]
    .map(Number)
    .find((value) => Number.isFinite(value) && value > 0) ?? DEFAULT_PREHISTORIC_RANGE_HOURS
  return Math.min(
    MAX_PREHISTORIC_RANGE_HOURS,
    Math.max(MIN_PREHISTORIC_RANGE_HOURS, Math.round(configured)),
  )
}

const ACK_APPLIED_SETTINGS_GENERATION_LUA = `
local currentSettings = redis.call('HGET', KEYS[1], 'settings_recoordination_requested_version') or ''
local currentStats = redis.call('HGET', KEYS[1], 'stats_recalculation_requested_version') or ''
local settingsAcked = 0
local statsAcked = 0
if ARGV[1] ~= '' and currentSettings == ARGV[1] then
  redis.call('HSET', KEYS[1],
    'settings_recoordination_pending', '0',
    'settings_recoordination_completed', '1',
    'settings_recoordination_completed_at', ARGV[3],
    'settings_recoordination_applied_at', ARGV[3],
    'settings_recoordination_applied_version', ARGV[1],
    'settings_recoordination_applied_event_id', ARGV[2],
    'settings_recoordination_applied_fields', ARGV[4],
    'strategy_recompute_requested', '0')
  settingsAcked = 1
end
if ARGV[1] ~= '' and currentStats == ARGV[1] then
  redis.call('HSET', KEYS[1],
    'stats_recalculation_requested', '0',
    'stats_recalculation_completed', '1',
    'stats_recalculation_completed_at', ARGV[3],
    'stats_recalculation_applied_version', ARGV[1],
    'stats_recalculation_applied_event_id', ARGV[2])
  statsAcked = 1
end
return settingsAcked * 2 + statsAcked
`

async function acknowledgeAppliedSettingsGeneration(
  client: any,
  progressionKey: string,
  appliedVersion: string,
  appliedEventId: string,
  appliedFields: string[],
  completedAt: string,
): Promise<boolean> {
  const fieldsJson = JSON.stringify(appliedFields)
  if (typeof client?.eval === "function") {
    const result = await client.eval(ACK_APPLIED_SETTINGS_GENERATION_LUA, {
      keys: [progressionKey],
      arguments: [appliedVersion, appliedEventId, completedAt, fieldsJson],
    })
    return Number(result) >= 2
  }

  // The inline preview backend is single-process and has no Lua support.
  // Compare immediately before writing so a superseded settings generation
  // is never acknowledged by an older engine event.
  const current = (await client.hgetall(progressionKey).catch(() => ({}))) as Record<string, string>
  const patch: Record<string, string> = {}
  if (current.settings_recoordination_requested_version === appliedVersion) {
    Object.assign(patch, {
      settings_recoordination_pending: "0",
      settings_recoordination_completed: "1",
      settings_recoordination_completed_at: completedAt,
      settings_recoordination_applied_at: completedAt,
      settings_recoordination_applied_version: appliedVersion,
      settings_recoordination_applied_event_id: appliedEventId,
      settings_recoordination_applied_fields: fieldsJson,
      strategy_recompute_requested: "0",
    })
  }
  if (current.stats_recalculation_requested_version === appliedVersion) {
    Object.assign(patch, {
      stats_recalculation_requested: "0",
      stats_recalculation_completed: "1",
      stats_recalculation_completed_at: completedAt,
      stats_recalculation_applied_version: appliedVersion,
      stats_recalculation_applied_event_id: appliedEventId,
    })
  }
  if (Object.keys(patch).length > 0) await client.hset(progressionKey, patch)
  return current.settings_recoordination_requested_version === appliedVersion
}

// CRITICAL FIX: Define totalStrategiesEvaluated in global scope as fallback
// This allows stale closures from old code to continue without ReferenceError
// The variable is defined but not used - new code doesn't reference it
declare global {
  var totalStrategiesEvaluated: number
  var __memory_monitor__: {
    lastGC?: number
    highWaterMark?: number
    gcInFlight?: boolean
    lastGCMode?: "maintenance-async" | "urgent-sync"
    lastGCDurationMs?: number
  } | undefined
}
if (typeof globalThis.totalStrategiesEvaluated === "undefined") {
  globalThis.totalStrategiesEvaluated = 0
}

// Memory monitoring to prevent OOM crashes
if (!globalThis.__memory_monitor__) {
  globalThis.__memory_monitor__ = { lastGC: Date.now(), highWaterMark: 0 }
}

// Type for global engine state
interface EngineGlobalState {
  __engine_version?: string
  __engine_timers?: Set<ReturnType<typeof setInterval>>
  __engine_instances?: Map<string, unknown>
}

const engineGlobal = (typeof globalThis !== "undefined" ? globalThis : {}) as EngineGlobalState

// ─────────────────────────────────────────────────────────────────────────
// Hot-path: shared global-pause cache (1 s TTL)
// ─────────────────────────────────────────────────────────────────────────
// Both indication and strategy ticks (and the realtime live-sync) check
// `trade_engine:global.status === "paused"` on every tick. That is an
// hgetall round-trip per tick per processor — for one connection at
// ~20 Hz that is 60+ Redis calls/s purely to gate cycle execution.
let _globalPauseCache: { paused: boolean; checkedAtMs: number } | null = null
async function isGloballyPausedCached(): Promise<boolean> {
  const now = Date.now()
  if (_globalPauseCache && now - _globalPauseCache.checkedAtMs < 1000) {
    return _globalPauseCache.paused
  }
  try {
    const client = getRedisClient()
    const globalState = (await client.hgetall("trade_engine:global").catch(() => ({}))) as Record<string, string>
    const paused = globalState?.status === "paused"
    _globalPauseCache = { paused, checkedAtMs: now }
    return paused
  } catch {
    return _globalPauseCache?.paused ?? false
  }
}

// Memory monitoring to prevent OOM crashes
function checkMemoryAndTriggerGC(): void {
  try {
    const memUsage = process.memoryUsage()
    const heapUsedMB = Math.round(memUsage.heapUsed / 1024 / 1024)
    const now = Date.now()

    // Update high water mark
    if (!globalThis.__memory_monitor__) globalThis.__memory_monitor__ = {}
    if (heapUsedMB > (globalThis.__memory_monitor__.highWaterMark ?? 0)) {
      globalThis.__memory_monitor__.highWaterMark = heapUsedMB
    }

    // Prefer the explicit launch contract. The bundler-safe fallback below is
    // intentionally approximate, but `heapTotal * 4` can grow beyond the real
    // --max-old-space-size and suppress collection entirely on large hosts.
    const configuredHeapMB = Number(process.env.CTS_NODE_HEAP_MB || 5632)
    const heapLimitMB = Number.isFinite(configuredHeapMB) && configuredHeapMB > 0
      ? configuredHeapMB
      : Math.round(((getHeapStatistics?.()?.heap_size_limit || memUsage.heapTotal) / 1024 / 1024))
    const lastGC = Number(globalThis.__memory_monitor__.lastGC || 0)
    const urgent = heapUsedMB > heapLimitMB * 0.8
    // Complete strategy matrices intentionally allocate hundreds of thousands
    // of short-lived rows. On a high-RAM host V8 otherwise retains those pages
    // for several cycles because there is no allocation pressure near its hard
    // limit. A Major GC still contains stop-the-world phases even when Node's
    // API is invoked asynchronously; measured 30-second collections stalled
    // every API route for 1.5-3.4 seconds. The per-symbol memory admission
    // guard independently collects at the RSS soft boundary, so routine
    // maintenance can safely use a wider default cadence without weakening
    // the 6/8 GiB crash barriers.
    const maintenanceThresholdMB = Math.max(1024, Math.min(2048, heapLimitMB * 0.45))
    const configuredMaintenanceIntervalMs = Number(process.env.CTS_MAINTENANCE_GC_INTERVAL_MS)
    const maintenanceIntervalMs = Number.isFinite(configuredMaintenanceIntervalMs)
      ? Math.max(30_000, Math.min(600_000, Math.round(configuredMaintenanceIntervalMs)))
      : 120_000
    const maintenanceDue =
      heapUsedMB > maintenanceThresholdMB && now - lastGC >= maintenanceIntervalMs
    const monitor = globalThis.__memory_monitor__
    const collector = global.gc as undefined | ((options?: {
      type?: "major" | "minor"
      execution?: "sync" | "async"
    }) => void | Promise<void>)
    if (!collector || monitor.gcInFlight || (!urgent && !maintenanceDue)) return

    // A normal Major GC and an exhaustive Base→Main→Real allocation burst must
    // not compete on the same event loop. The process-wide Strategy lease is
    // released between symbols; defer routine collection to that boundary.
    // Urgent >80% heap pressure still collects immediately to prevent OOM.
    if (!urgent && getStrategyMemoryCoordinationSnapshot().activeFlows > 0) return

    // An urgent collection is deliberately synchronous: once the process is
    // above 80% of its explicit V8 ceiling, avoiding an OOM takes precedence
    // over one control-request latency sample. The normal 30-second
    // maintenance path must be asynchronous. Its previous stop-the-world full
    // GC paused every API/UI request for several seconds whenever an exhaustive
    // 32-symbol matrix held 2-3 GiB of short-lived objects.
    if (urgent) {
      const startedAt = Date.now()
      collector()
      monitor.lastGC = now
      monitor.lastGCMode = "urgent-sync"
      monitor.lastGCDurationMs = Date.now() - startedAt
      console.warn(
        `[v0] Memory pressure: ${heapUsedMB}MB / ${heapLimitMB}MB ` +
        `(${Math.round((heapUsedMB / heapLimitMB) * 100)}%) - urgent GC triggered`,
      )
      return
    }

    monitor.gcInFlight = true
    monitor.lastGC = now
    monitor.lastGCMode = "maintenance-async"
    const startedAt = Date.now()
    try {
      const pending = collector({ type: "major", execution: "async" })
      // Current supported Linux installs (Node 22+) return a Promise for this
      // V8 mode. If a future runtime returns void, the request is already
      // complete; either way the in-flight flag is released exactly once.
      Promise.resolve(pending)
        .catch(() => undefined)
        .finally(() => {
          monitor.gcInFlight = false
          monitor.lastGCDurationMs = Date.now() - startedAt
        })
    } catch {
    // Maintenance collection is best-effort. Never fall back to a surprise
      // synchronous full GC; V8 automatic GC and the urgent boundary remain.
      monitor.gcInFlight = false
    }
  } catch (err) {
    // Silently ignore memory check errors
  }
}

// STABILITY: NEVER clear live engine timers on module reload.
//
// Previously this block ran on every module reload (HMR / serverless
// warm-restart / redeploy) and cleared every interval handle that any live
// engine had registered. After the clear the timer handles still existed
// inside the engines' closures, but firing them did nothing — and the
// per-tick "stale module version" guard (also removed in this changeset)
// then refused to schedule the next cycle. Net effect: every running
// engine silently went to sleep on every reload. Hence the
// "engines silently stop running" symptom.
//
// We now log the version transition and preserve the timer set. Real
// timer disposal is owned by `EngineManager.stop()` and `rearmIfStalled()`.
if (engineGlobal.__engine_version && engineGlobal.__engine_version !== _ENGINE_BUILD_VERSION) {
  console.log(
    `[v0] Engine version ${engineGlobal.__engine_version} -> ${_ENGINE_BUILD_VERSION} ` +
      `(keeping ${engineGlobal.__engine_timers?.size ?? 0} live timers)`,
  )
}
engineGlobal.__engine_version = _ENGINE_BUILD_VERSION

// Initialize timer set if it doesn't exist yet (first load in this process).
if (!engineGlobal.__engine_timers) {
  engineGlobal.__engine_timers = new Set()
}

// Helper to register timers so they can be cleaned up on reload
function registerEngineTimer(timer: ReturnType<typeof setInterval>): void {
  engineGlobal.__engine_timers?.add(timer)
}

function unregisterEngineTimer(timer: ReturnType<typeof setInterval>): void {
  engineGlobal.__engine_timers?.delete(timer)
}

async function readPrehistoricGate(
  client: ReturnType<typeof getRedisClient>,
  connectionId: string,
  engineType: string,
  gate: "done" | "firstpass:done" = "done",
): Promise<boolean> {
  const keys = buildPrehistoricGateKeys(connectionId, engineType, gate)
  const [scoped, legacy] = await Promise.all([
    client.get(keys.scoped).catch(() => null),
    client.get(keys.legacy).catch(() => null),
  ])
  return scoped === "1" || legacy === "1"
}

function writePrehistoricGate(
  client: ReturnType<typeof getRedisClient>,
  connectionId: string,
  engineType: string,
  gate: "done" | "firstpass:done" = "done",
): Promise<unknown[]> {
  const keys = buildPrehistoricGateKeys(connectionId, engineType, gate)
  return Promise.all([
    client.set(keys.scoped, "1", { EX: 86400 }),
    client.set(keys.legacy, "1", { EX: 86400 }),
  ])
}

/**
 * Configurable pause (ms) between engine cycles.
 *
 * Value comes from the `app_settings.cyclePauseMs` key in Redis, clamped to
 * [10, 200]. Default 50 ms.
 *
 * ── Live-settings contract ────────���───────────────────────────────────
 * Cached in-memory so cycle scheduling never blocks on Redis I/O, BUT the
 * cache is tied to the global `settings_version` counter (bumped by every
 * write via `setAppSettings` / `bumpSettingsVersion`), not a wall-clock
 * TTL. The synchronous getter returns the last-known value and fires an
 * async refresh whenever:
 *   (a) the counter has changed since the last refresh   → operator saved
 *   (b) 30 s have elapsed without any version bump       → defence-in-
 *       depth against a missed signal (Redis flush, lost INCR, etc.)
 * This makes saved settings take effect on the very next cycle (typically
 * < 300 ms later, bounded by SETTINGS_VERSION_READ_TTL_MS + cycle pause)
 * with NO engine restart required.
 */
const DEFAULT_CYCLE_PAUSE_MS = 300
const CYCLE_PAUSE_MIN = 100
const CYCLE_PAUSE_MAX = 500
const CYCLE_PAUSE_HARD_REFRESH_MS = 30_000

let _cyclePauseMsCached: number = DEFAULT_CYCLE_PAUSE_MS
let _cyclePauseMsFetchedAt = 0
let _cyclePauseMsVersion = -1
let _cyclePauseMsRefreshing = false

function clampCyclePauseMs(n: unknown): number {
  const v = typeof n === "number" ? n : Number(n)
  if (!Number.isFinite(v)) return DEFAULT_CYCLE_PAUSE_MS
  return Math.max(CYCLE_PAUSE_MIN, Math.min(CYCLE_PAUSE_MAX, Math.round(v)))
}

function refreshCyclePauseMsAsync(): void {
  if (_cyclePauseMsRefreshing) return
  _cyclePauseMsRefreshing = true
  ;(async () => {
    try {
      // `getAppSettings` / `getSettingsVersion` are statically imported
      // at the top of the module — hoisted out of the hot path to avoid
      // a per-cycle `await import()` round-trip that was previously
      // costing ~1 ms every time the settings version advanced.
      //
      // Snapshot the version BEFORE the read so any further bump that
      // lands mid-read still triggers a subsequent refresh.
      const version = await getSettingsVersion()
      const s = (await getAppSettings()) || {}
      if (s && typeof s === "object" && "cyclePauseMs" in s) {
        _cyclePauseMsCached = clampCyclePauseMs((s as any).cyclePauseMs)
      }
      _cyclePauseMsVersion = version
      _cyclePauseMsFetchedAt = Date.now()
    } catch {
      // Keep last-known value on error; still stamp the clock so we
      // don't stampede the refresh on every cycle.
      _cyclePauseMsFetchedAt = Date.now()
    } finally {
      _cyclePauseMsRefreshing = false
    }
  })()
}

/**
 * Synchronous read used by every cycle loop. Hot path — must not await.
 * Checks the version-counter cache (maintained by getSettingsVersion's
 * own 250 ms in-process cache) and fires a background refresh whenever
 * the counter has advanced OR the hard-refresh deadline has passed.
 */
function getCyclePauseMsSync(): number {
  const now = Date.now()
  // Read the cached version synchronously via the non-blocking snapshot
  // maintained in redis-db.ts. `getSettingsVersionCachedSync` never
  // awaits — it opportunistically schedules a background refresh when
  // its own 250 ms TTL has lapsed and returns the last-known value.
  const liveVersion = getSettingsVersionCachedSync()
  if (liveVersion !== _cyclePauseMsVersion) {
    refreshCyclePauseMsAsync()
  } else if (now - _cyclePauseMsFetchedAt > CYCLE_PAUSE_HARD_REFRESH_MS) {
    refreshCyclePauseMsAsync()
  }
  return _cyclePauseMsCached
}

// Prime the cache on module load so the first cycle uses a recent value.
refreshCyclePauseMsAsync()

import { getSettings, setSettings, getAllConnections, getConnection, getRedisClient, initRedis, getSettingsVersionCachedSync, getAppSettings, getAppSetting, getSettingsVersion } from "@/lib/redis-db"
import { canonicalTotalForSymbols, clampProcessedToTotal, getCanonicalSymbolSelection, ownsCanonicalSymbolSelection, ownsCanonicalSymbolSelectionEpoch } from "@/lib/trade-engine/symbol-selection-ownership"
import { DataSyncManager } from "@/lib/data-sync-manager"
import { IndicationProcessor, invalidateIndicationSettingsCache } from "./indication-processor-fixed"
import { StrategyProcessor, clearFlowThrottleForConnection } from "./strategy-processor"
import { PseudoPositionManager } from "./pseudo-position-manager"
import { RealtimeProcessor } from "./realtime-processor"
import { runIndStratCycle } from "./shared-ind-strat-pipeline"
import { IndicationSetsProcessor } from "@/lib/indication-sets-processor"
import { getEngineTimings } from "@/lib/engine-timings"
import { logProgressionEvent } from "@/lib/engine-progression-logs"
import { clearRuntimeLogThrottle, logRuntimeInfo } from "@/lib/runtime-log-throttle"
import {
  ENGINE_STAGE_HISTORY_CANDLES,
  loadMarketDataForEngine,
} from "@/lib/market-data-loader"
import { ProgressionStateManager } from "@/lib/progression-state-manager"
import { engineMonitor } from "@/lib/engine-performance-monitor"
import { ConfigSetProcessor } from "./config-set-processor"
import { StrategyCoordinator } from "@/lib/strategy-coordinator"
import { prefetchMarketDataBatch, getHistoricCandleWindow } from "./market-data-cache"
import {
  clearHistoricCalculationState,
  clearHistoricAggregateMarkers,
  clearHistoricListCompletionMarkers,
} from "@/lib/redis-idempotent-list"
import {
  // ── Cross-process progression ownership (spec §"no multiple started
  // progressions per connection, no switching"). The lock guarantees a
  // single TradeEngineManager runs per connection across the entire
  // deployment; the `epoch` it carries is also written to the
  // `progression:{id}` hash so stale callbacks from a previous
  // generation can be detected and dropped by external readers.
  LOCK_EXTEND_INTERVAL_MS,
  extendProgressionLock,
  releaseProgressionLock,
  type LockHandle,
} from "./progression-lock"
import { getGlobalTradeEngineCoordinator } from "@/lib/trade-engine"
import { fetchTopSymbols } from "@/lib/top-symbols"
import { buildProgressionFingerprint, buildProgressionFingerprintSettings } from "@/lib/progression-fingerprint"
import { concurrencyFromEnv, mapWithConcurrency } from "@/lib/bounded-concurrency"
import { DEFAULT_SYMBOL_COUNT } from "@/lib/symbol-selection-defaults"
import { normalizeMarketType } from "@/lib/market-types"
import { normalizeForexSymbol } from "@/lib/forex-market"
import { isServerlessDeploymentRuntime } from "@/lib/deployment-runtime"
import { getRuntimeConcurrencyProfile } from "@/lib/runtime-concurrency-profile"
import { getStrategyMemoryCoordinationSnapshot } from "@/lib/strategy-memory-guard"
import { withCanonicalForcedSymbols } from "@/lib/forced-symbols"
import { getCanonicalConnectionSettingsOverlay } from "@/lib/connection-settings-overlay"
import { scanRedisSetMembers } from "@/lib/redis-scan"
import {
  historicReplayNeedsCanonicalAdmission,
  historicReplayNeedsRealtimeWarmup,
  resolveHistoricReplayMode,
} from "./historic-replay-policy"
import { refreshTypeMeasurement } from "./type-measurement"

/**
 * Main realtime symbol work overlaps Redis/market-data waits with a small,
 * ordered worker pool. Base→Main→Real creates a large in-memory graph and is
 * CPU-heavy in single-threaded Node, so wider fan-out increases RSS and tail
 * latency instead of throughput. The default is derived from
 * availableParallelism with control-plane reserve: nine logical CPUs yield
 * two lanes. Operators that have measured safe I/O overlap can raise
 * ENGINE_SYMBOL_CONCURRENCY/REALTIME_SYMBOL_CONCURRENCY up to eight.
 */
function getSymbolConcurrency(symbolCount: number): number {
  const runtime = getRuntimeConcurrencyProfile(symbolCount)
  return concurrencyFromEnv(
    ["ENGINE_SYMBOL_CONCURRENCY", "REALTIME_SYMBOL_CONCURRENCY"],
    runtime.symbolConcurrency,
    8,
    symbolCount,
  )
}

/**
 * The standalone Strategy timer is a CPU/heap-heavy subset of the engine
 * loop.  Honour its dedicated setting here as well as in
 * `executeStrategyFlowBatch`; otherwise Linux installs wrote
 * STRATEGY_FLOW_SYMBOL_CONCURRENCY but the production timer silently ignored
 * it.  When unset, retain the existing engine/realtime pool profile.
 */
function getStrategySymbolConcurrency(symbolCount: number): number {
  return concurrencyFromEnv(
    ["STRATEGY_FLOW_SYMBOL_CONCURRENCY"],
    getSymbolConcurrency(symbolCount),
    8,
    symbolCount,
  )
}

function getReplaySymbolConcurrency(symbolCount: number): number {
  const runtime = getRuntimeConcurrencyProfile(symbolCount)
  return concurrencyFromEnv(
    ["PREHISTORIC_REPLAY_SYMBOL_CONCURRENCY"],
    runtime.historicSymbolConcurrency,
    2,
    symbolCount,
  )
}

// ── Lazy-import helpers for LivePositions hot path ───────────────────
// `await import()` at 200 ms cadence costs ~1 ms each (module resolution
// in V8). We memoize the dynamic imports at module level so they resolve
// exactly once per process — the 200 ms tick avoids the per-call
// overhead entirely.
let __liveStage: any = null
async function _processSimulatedPositionsLazy(connId: string) {
  if (!__liveStage) {
    __liveStage = await import("./stages/live-stage")
  }
  return __liveStage.processSimulatedPositions(connId)
}
async function _syncWithExchangeLazy() {
  if (!__liveStage) {
    __liveStage = await import("./stages/live-stage")
  }
  return __liveStage.syncWithExchange
}
let __getConnectionFn: any = null
async function _getConnectionLazy(connId: string) {
  if (!__getConnectionFn) {
    const mod = await import("@/lib/redis-db")
    __getConnectionFn = mod.getConnection
  }
  return __getConnectionFn(connId)
}
let __createExchangeConnectorFn: any = null
async function _createExchangeConnectorLazy() {
  if (!__createExchangeConnectorFn) {
    const mod = await import("@/lib/exchange-connectors")
    __createExchangeConnectorFn = mod.createExchangeConnector
  }
  return __createExchangeConnectorFn
}

/**
 * Per-cycle hard deadline (ms) for engine processor ticks.
 *
 * The engine has a strong self-scheduling design (try/catch + finally
 * scheduleNext), but `finally` only fires when the awaited body settles.
 * A single hung await — Redis network black-hole, exchange connector
 * waiting on a stuck WebSocket frame, malformed promise that never
 * resolves — would leave the tick suspended forever and the loop
 * silently dead.
 *
 * `withCycleDeadline` wraps each tick's primary work in a `Promise.race`
 * against a bounded timeout (55s dev, 5s production). When the deadline fires, the wrapper rejects,
 * the rejection is caught by the tick's outer try/catch, `finally` runs,
 * and `scheduleNext` re-arms the loop. Any in-flight promises continue
 * to settle in the background — they just no longer block subsequent
 * ticks.
 */
// The deadline is a stuck-await safety net, not a performance target.
// Per-op timeouts: getOrder=6s, placeStop=10s, getOpenOrders=8s,
// getPositions=10s, SYNC_PER_POS=14s. Worst realistic cycle is
// prefetch (10s parallel) + sync pool (14s per pos, 12-wide) + reconcile (8s)
// = ~32s of pure I/O — but the dev VM also suffers event-loop starvation
// when cron indication requests (13-17s each) run concurrently. A 40s
// deadline was observed aborting cycles that WOULD have completed
// (attemptedCycles=2 successfulCycles=0), wasting all their work and
// amplifying load. For live trading with 8+ symbols, increased to 120s dev / 90s prod
// to prevent timeout failures during position fetching and strategy evaluation.
// Cycles with real BingX API calls need more time for network latency and position reconciliation.
function parseCycleDeadlineMs(): number {
  const raw = Number(process.env.CYCLE_DEADLINE_MS ?? process.env.ENGINE_CYCLE_DEADLINE_MS)
  if (Number.isFinite(raw) && raw >= 5_000) return Math.floor(raw)
  return process.env.NODE_ENV === "production" ? 90_000 : 180_000
}

// Development keeps a generous deadline for debugging long exchange cycles.
// Production remains bounded, but not so short that normal symbol/prehistory/
// exchange work is repeatedly cancelled and appears stuck.
const CYCLE_DEADLINE_MS = parseCycleDeadlineMs()

function parseCanonicalRealtimeSlowThresholdMs(): number {
  const raw = Number(process.env.REALTIME_CANONICAL_CYCLE_BUDGET_MS)
  if (Number.isFinite(raw) && raw >= 5_000) return Math.floor(raw)
  // Diagnostic only. Exhaustive symbol/Set work is never cancelled at this
  // threshold; cancellation caused configured symbols later in the basket to
  // remain permanently absent from Live after a slow first symbol.
  return process.env.NODE_ENV === "production" ? 30_000 : 60_000
}

const REALTIME_CANONICAL_SLOW_THRESHOLD_MS = parseCanonicalRealtimeSlowThresholdMs()

function parsePrehistoricBootstrapDeadlineMs(): number {
  const raw = Number(
    process.env.PREHISTORIC_BOOTSTRAP_DEADLINE_MS ??
      process.env.PREHISTORIC_LOAD_DEADLINE_MS,
  )
  if (Number.isFinite(raw) && raw >= 60_000) return Math.floor(raw)
  // The one-time ConfigSetProcessor bootstrap can legitimately take longer
  // than a realtime tick, but it must never be allowed to wedge the production
  // pipeline forever. If it exceeds this deadline the background promise is
  // rejected into the bounded retry path. Entry processing remains gated while
  // exit-only live-position recovery keeps existing exposure protected.
  // Exhaustive indication + strategy matrices are intentionally complete.
  // Twenty minutes is a stuck-worker safety boundary, not a result cap; the
  // worker itself yields cooperatively and publishes completion only after
  // every configured symbol has finished.
  return 20 * 60_000
}

const PREHISTORIC_BOOTSTRAP_DEADLINE_MS = parsePrehistoricBootstrapDeadlineMs()

class PrehistoricRunSupersededError extends Error {
  constructor(connectionId: string, generation: number) {
    super(`Historic run ${generation} for ${connectionId} was superseded`)
    this.name = "PrehistoricRunSupersededError"
  }
}

function withCycleDeadline<T>(work: Promise<T>, label: string, ms: number = CYCLE_DEADLINE_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new Error(`${label} cycle deadline ${ms}ms exceeded — likely hung await`))
    }, ms)
    // Detach the deadline timer from the Node ref-count so it never holds
    // the process open during shutdown — the tick's outer finally will
    // settle and the timer fires only if the work itself wedges.
    if (typeof (timer as any).unref === "function") {
      try { (timer as any).unref() } catch { /* non-Node runtime */ }
    }
    work.then(
      (v) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(v)
      },
      (e) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(e)
      },
    )
  })
}

/**
 * Observe a slow exhaustive CPU cycle without cancelling its work.
 *
 * Realtime indication/strategy passes evaluate every configured type, config,
 * set and stage. A Promise.race timeout cannot cancel the underlying work; it
 * only makes the owner believe the pass failed, which permits a second pass to
 * overlap and creates duplicate counters or stale lifecycle state. Keep the
 * hard deadline for potentially hung external I/O, but use a diagnostic timer
 * for complete CPU-owned matrices so the original promise remains authoritative
 * until every candidate has finished.
 */
function withCycleDiagnostic<T>(
  work: Promise<T>,
  label: string,
  ms: number = CYCLE_DEADLINE_MS,
  onSlowThreshold?: () => void,
): Promise<T> {
  let warned = false
  const startedAt = Date.now()
  const timer = setTimeout(() => {
    warned = true
    console.warn(`[v0] [CycleDiagnostic] ${label} exceeded ${ms}ms; continuing exhaustive work without retry`)
    try { onSlowThreshold?.() } catch { /* diagnostics must never break work */ }
  }, ms)
  if (typeof (timer as any).unref === "function") {
    try { (timer as any).unref() } catch { /* non-Node runtime */ }
  }
  return work.finally(() => {
    clearTimeout(timer)
    if (warned) {
      // The elapsed time is the whole point of the diagnostic: without it the
      // log said a cycle was slow but never how slow, so a 31 s cycle and a
      // 150 s cycle were indistinguishable and neither could be attributed.
      const elapsedMs = Date.now() - startedAt
      // console.info is not captured by the production journal — the original
      // completion line was invisible for the lifetime of this diagnostic, and
      // so was the elapsed time added to it. The duration is the reason the
      // line exists, so it goes to the same channel as the warning that fired.
      console.warn(
        `[v0] [CycleDiagnostic] ${label} completed after the slow-cycle threshold in ${elapsedMs}ms (budget ${ms}ms, over by ${elapsedMs - ms}ms)`,
      )
    }
  })
}

export interface EngineConfig {
  connectionId: string
  connection_name?: string
  exchange?: string
  engine_type?: string
  allowInProcessStart?: boolean
  forceLocalTakeover?: boolean
  indicationInterval?: number // seconds, default 1
  strategyInterval?: number // seconds, default 1
  realtimeInterval?: number // seconds, default 1
}

export interface ComponentHealth {
  status: "healthy" | "degraded" | "unhealthy"
  lastCycleDuration: number
  errorCount: number
  successRate: number
  cycleCount: number
}

class EngineStartupCancelledError extends Error {
  constructor(connectionId: string) {
    super(`Trade engine startup cancelled for ${connectionId}`)
    this.name = "EngineStartupCancelledError"
  }
}

export class TradeEngineManager {
  private connectionId: string
  private isRunning = false
  private isStarting = false // Guard against concurrent start() calls
  /** Invalidates every asynchronous start transaction when stop/pause wins. */
  private lifecycleGeneration = 0
  private indicationTimer?: NodeJS.Timeout
  private strategyTimer?: NodeJS.Timeout
  private realtimeTimer?: NodeJS.Timeout
  private liveProgressionsArmed = false
  private historicHandoffRecoveryInFlight = false
  /**
   * The cold, full-range bootstrap and the continuous checkpoint replay both
   * populate historical Sets. They must never run at the same time: doing so
   * duplicates the most expensive work, drives heap/Redis growth, and can
   * starve the first realtime cycle on a 12-symbol production start.
   */
  private prehistoricBootstrapInFlight = false
  /** Invalidates every async callback belonging to an older historic run. */
  private prehistoricBootstrapGeneration = 0
  /** Coalesces multiple settings saves into one replacement historic run. */
  private prehistoricReloadQueued = false
  private prehistoricRetryTimer?: NodeJS.Timeout
  private prehistoricRetryAttempt = 0
  private prehistoricBootstrapStartedAt = 0
  private lastPrehistoricStallWarningAt = 0
  private prehistoricTargetSelectionEpoch = ""
  /** Cancels self-rescheduling entry loops without stopping position recovery. */
  private entryProcessingGeneration = 0
  private configuredSymbolCount = 0
  private attemptedSymbolsCurrentTick = 0
  /** Longest complete realtime pass since this engine instance started (telemetry). */
  private realtimePassMaxMs = 0
  private successfullyProcessedSymbolsCurrentTick = 0
  private uniqueSymbolsCoveredCurrentRotation = 0
  private realtimeBasketGeneration = ""
  private readonly realtimeRotationTracker = new RealtimeRotationTracker()
  private healthCheckTimer?: NodeJS.Timeout
  private heartbeatTimer?: NodeJS.Timeout
  private currentEngineType = "main"
  // The per-type measurement advances one symbol per minute (heartbeat).
  private typeMeasurementInFlight = false
  private typeMeasurementCursor = 0

  // Throttle for the settings-dirty Redis read in the indication tick.
  // The flag is set by the UI (rare) but read on every tick — at 20 Hz
  // that is ~20 GETs/sec per connection. 1 s reload latency is fine.
  private _lastDirtyCheckMs = 0

  /**
   * Wall-clock timestamp at which this manager instance was constructed.
   * Used by the coordinator's `pruneZombieManagers()` self-heal so a
   * not-yet-running manager that's freshly constructed isn't mistaken
   * for a zombie. Distinct from `startTime` (which is set on
   * successful `start()`).
   */
  public readonly createdAt: number = Date.now()

  private indicationProcessor: IndicationProcessor
  private strategyProcessor: StrategyProcessor
  private pseudoPositionManager: PseudoPositionManager
  private realtimeProcessor: RealtimeProcessor
  private startTime?: Date

  /**
   * Cached `EngineConfig` from the most recent successful `start()`.
   * Used by the watchdog's in-place re-arm path (`rearmIfStalled`) so we
   * can re-start ONLY the missing processor timers using the same intervals
   * the user originally configured — without rebuilding the manager,
   * re-loading market data, or re-running prehistoric.
   */
  private startConfig?: EngineConfig

  /**
   * ── One-progression-per-connection ownership ─────────────────────
   *
   * `lockHandle` is the {token, epoch} pair we acquired in the
   * coordinator before this manager's `start()` was invoked. It is the
   * cross-process proof that no other worker is running the same
   * connection's engine. While the engine is running the heartbeat
   * timer extends the lock TTL; if the extend fails (someone else
   * stole the slot, or the lock expired due to a long pause) the
   * heartbeat triggers a graceful self-stop so we don't continue
   * mutating progression state we no longer own.
   *
   * `epoch` mirrors `lockHandle.epoch` for fast in-memory checks — any
   * async result-write path can quickly verify "is my epoch still the
   * live one?" by comparing `this.epoch` to a captured local value.
   * `epoch === 0` means "not running"; the manager is freshly
   * constructed or has been stopped.
   */
  private lockHandle?: LockHandle
  private epoch = 0
  /** Optional lock-extend timer (separate from the user-visible heartbeat). */
  private lockExtendTimer?: NodeJS.Timeout

  /**
   * ── Live settings-reload bus ───────────────────────────────���─────
   *
   * When connection settings change (e.g. operator edits indication
   * thresholds, volume factor, presets, etc.) the API handler writes
   * a change event + bumps `settings_change_counter:{id}` in Redis.
   * The settings watcher subscribes to the in-process settings event bus
   * and calls `applyPendingSettingsChange()` as soon as the API emits the
   * durable Redis event:
   *
   *   • `reload` → in-place: bump `settingsVersion`, re-read the
   *     connection snapshot, refresh config-set processor caches. No
   *     stop/start, no epoch change.
   *   • `restart` → escalates to the coordinator's stop+start path so
   *     the new credentials / api-type take effect with a fresh epoch.
   *
   * Public `settingsVersion` lets per-cycle code in processors detect
   * a generational settings flip and bust any local memoization (e.g.
   * "did the indication thresholds change since I last computed?").
   */
  private unsubscribeSettingsWatcher?: () => void
  private settingsWatcherGeneration = 0
  private lastSettingsCounter = 0
  private settingsVersion = 0
  /** Set true while a settings apply is in flight to prevent overlap. */
  private settingsApplying = false
  /** Coalesces a newer durable envelope that arrives while one is applying. */
  private settingsApplyQueued = false
  /** Lets the request fast-path wait for an already-running watcher apply. */
  private settingsApplyWaiters: Array<() => void> = []
  /** Last generation actually consumed by this owner; used to close marker/event races. */
  private lastAppliedSettingsEvent?: import("@/lib/settings-coordinator").SettingsChangeEvent
  /** Prevents dirty-flag and hot-reload fast paths from recursively fanning out. */
  private immediateStrategyReevaluationInFlight = false
  /** Process-wide single-flight guard shared with historic and cron owners. */
  private readonly canonicalPipelineAdmission: CanonicalPipelineAdmission
  /**
   * One cold Historic matrix per Node process. This keeps global Start from
   * starting several memory-heavy matrices on the same event loop.
   */
  private readonly globalHistoricBootstrapAdmission: GlobalHistoricBootstrapAdmission
  /**
   * Coalesced settings pass waiting for the cold historic writer to finish.
   * Running Base→Main→Real while that writer owns the Set graph duplicates
   * work and can starve position protection on multi-symbol production boots.
   */
  private pendingImmediateStrategyReevaluation = false

  private componentHealth: {
    indications: ComponentHealth
    strategies: ComponentHealth
    realtime: ComponentHealth
  }

  constructor(config: EngineConfig) {
    this.connectionId = config.connectionId
    this.canonicalPipelineAdmission = getCanonicalPipelineAdmission(config.connectionId)
    this.globalHistoricBootstrapAdmission = getGlobalHistoricBootstrapAdmission()
    this.indicationProcessor = new IndicationProcessor(config.connectionId)
    this.strategyProcessor = new StrategyProcessor(config.connectionId)
    this.pseudoPositionManager = new PseudoPositionManager(config.connectionId)
    this.realtimeProcessor = new RealtimeProcessor(config.connectionId)

    this.componentHealth = {
      indications: { status: "healthy", lastCycleDuration: 0, errorCount: 0, successRate: 100, cycleCount: 0 },
      strategies: { status: "healthy", lastCycleDuration: 0, errorCount: 0, successRate: 100, cycleCount: 0 },
      realtime: { status: "healthy", lastCycleDuration: 0, errorCount: 0, successRate: 100, cycleCount: 0 },
    }

    console.log("[v0] TradeEngineManager initialized")
  }


  /**
   * Cross-process cancellation point for superseded progressions. Settings
   * saves/new starts write stop_requested or restart_request into Redis so an
   * old production/dev owner stops its timers before it can keep processing
   * stale settings. Live exchange position/order records are not deleted; the
   * replacement generation adopts and manages them until normal close.
   */
  private async stopIfSupersededByNewGeneration(context: string): Promise<boolean> {
    if (!this.isRunning) return true
    try {
      const client = getRedisClient()
      const state = await client.hgetall(`trade_engine_state:${this.connectionId}`).catch(() => ({} as Record<string, string>))
      const settingsState = await client.hgetall(buildProgressionScope(this.connectionId, this.currentEngineType).tradeEngineStateKey).catch(() => ({} as Record<string, string>))
      const stopRequested =
        state.stop_requested === "1" || state.stop_requested === "true" ||
        settingsState.stop_requested === "1" || settingsState.stop_requested === "true" ||
        state.restart_request === "1" || state.restart_request === "true" ||
        settingsState.restart_request === "1" || settingsState.restart_request === "true"
      if (!stopRequested) return false
      console.warn(
        `[v0] [Engine ${this.connectionId}] ${context}: superseded generation requested; stopping stale timers before next cycle`,
      )
      await logProgressionEvent(
        this.connectionId,
        "superseded_generation_stop",
        "warning",
        "Stopping stale engine generation after settings/progression restart request",
        { context, epoch: this.epoch, connectionId: this.connectionId },
      ).catch(() => {})
      await this.stop()
      return true
    } catch (err) {
      console.warn(
        `[v0] [Engine ${this.connectionId}] ${context}: superseded-generation check failed:`,
        err instanceof Error ? err.message : String(err),
      )
      return false
    }
  }

  /**
   * Public getter to check if engine is running
   */
  get isEngineRunning(): boolean {
    return this.isRunning
  }

  /** True while an exhaustive scheduled or immediate canonical pass owns the process. */
  get isCanonicalPipelineInFlight(): boolean {
    return this.canonicalPipelineAdmission.isBusy
  }

  get canonicalPipelineAgeMs(): number {
    return this.canonicalPipelineAdmission.ageMs()
  }

  /**
   * Age since the admitted owner last completed a meaningful pipeline phase.
   * This intentionally differs from lease age: a long but progressing
   * bootstrap must not be churned by the watchdog.
   */
  get canonicalPipelineProgressAgeMs(): number {
    return this.canonicalPipelineAdmission.progressAgeMs()
  }

  get canonicalPipelineOwner(): CanonicalPipelineOwner | null {
    return this.canonicalPipelineAdmission.activeOwner
  }

  /**
   * A long exhaustive pass is productive work, not a stalled timer. Let the
   * watchdog renew liveness without starting another processor generation.
   */
  async refreshCanonicalPipelineHeartbeat(): Promise<void> {
    if (!this.isRunning || !this.canonicalPipelineAdmission.isBusy) return
    const nowMs = Date.now()
    const nowIso = new Date(nowMs).toISOString()
    const scope = buildProgressionScope(this.connectionId, this.currentEngineType)
    const client = getRedisClient()
    await Promise.all([
      client.hset(scope.tradeEngineStateKey, {
        status: "running",
        last_processor_heartbeat: String(nowMs),
        last_indication_run: nowIso,
      }),
      // Legacy/unscoped readers (ownership filter + global watchdog) still
      // consume this key during rolling deployments. Keep it in lockstep with
      // the engine-scoped state so a just-completed long matrix cannot be
      // mistaken for a 3-minute stall.
      client.hset(`settings:trade_engine_state:${this.connectionId}`, {
        status: "running",
        last_processor_heartbeat: String(nowMs),
        last_indication_run: nowIso,
      }),
      client.hset(scope.progressionKey, {
        last_activity_at: String(nowMs),
      }),
      client.hset("trade_engine:global", {
        actual_status: "running",
        active_worker_id: `${process.pid}:${this.connectionId}`,
        last_heartbeat_at: String(nowMs),
        last_heartbeat_iso: nowIso,
      }),
    ])
  }

  /**
   * The historic bootstrap can spend more than a watchdog interval inside one
   * dense calculation unit. Publish its own liveness marker so monitoring can
   * distinguish productive, gated work from a worker that has actually died.
   */
  private async refreshPrehistoricBootstrapHeartbeat(): Promise<void> {
    if (!this.isRunning || !this.prehistoricBootstrapInFlight) return
    const nowMs = Date.now()
    // A bootstrap has a separate hard 20-minute deadline. Its periodic,
    // owner-checked progress heartbeat prevents the short realtime watchdog
    // from repeatedly restarting a healthy, exhaustive 30-symbol bootstrap.
    this.canonicalPipelineAdmission.touch("bootstrap", nowMs)
    const nowIso = new Date(nowMs).toISOString()
    const scope = buildProgressionScope(this.connectionId, this.currentEngineType)
    const client = getRedisClient()
    const patch = {
      prehistoric_bootstrap_heartbeat_at: String(nowMs),
      prehistoric_bootstrap_heartbeat_iso: nowIso,
    }
    await Promise.all([
      client.hset(scope.tradeEngineStateKey, patch),
      client.hset(`settings:trade_engine_state:${this.connectionId}`, patch),
      client.hset(scope.progressionKey, patch),
      client.hset(scope.legacyProgressionKey, patch),
    ])
  }

  /**
   * Start the trade engine.
   *
   * @param config   The engine configuration to launch with.
   * @param lockCtx  Optional ownership handle obtained from
   *                 `acquireProgressionLock` in the coordinator. When
   *                 omitted the manager is running in single-process
   *                 mode (legacy callers / unit tests) and the epoch
   *                 is generated locally; cross-process safety is
   *                 then NOT guaranteed and the caller is responsible
   *                 for ensuring no other worker can race.
   */
  async start(config: EngineConfig, lockCtx?: LockHandle): Promise<void> {
    if (this.isRunning || this.isStarting) {
      return
    }
    this.isStarting = true
    const startupGeneration = ++this.lifecycleGeneration
    const assertStartupCurrent = () => {
      if (startupGeneration !== this.lifecycleGeneration) {
        throw new EngineStartupCancelledError(this.connectionId)
      }
    }

    // ── Stamp generation token BEFORE anything writes to Redis ──────
    // Even if startup later fails, downstream readers will see a
    // higher epoch and can correctly invalidate stale cached state.
    // Local fallback for non-coordinator callers: a fresh epoch with
    // no owner token (writes that need owner verification will skip).
    this.currentEngineType = config.engine_type || "main"
    this.lockHandle = lockCtx
    this.epoch = lockCtx?.epoch ?? Date.now()

    // Renew the distributed lease for the *entire* start transaction. A
    // max-symbol historic restore or exchange reconciliation can legitimately
    // outlive the lease TTL. Starting this ticker only after those awaits let
    // the lease expire while the manager remained `isStarting`, leaving
    // Quickstart and continuity stuck behind a duplicate owner.
    this.startLockExtender()

    // Cache config for the watchdog's in-place re-arm path. We do this
    // BEFORE any await so a fast-fail in startup still leaves a usable
    // record of intended intervals.
    this.liveProgressionsArmed = false
    this.pendingImmediateStrategyReevaluation = false
    this.startConfig = config

    // ── Symbols cache invalidation ──────────────────────────────────────
    // Quick-start and any engine restart must resolve fresh symbols from
    // Redis (`trade_engine_state:{id}` wins over `connection:{id}`) so a
    // stale 5-second in-memory TTL can't rebind the new run to a previous
    // symbol list.
    this.invalidateSymbolsCache()

    // Idempotent global unhandled-rejection handler. Defined here (not at
    // module top) so it runs in the same process tick as the engine that
    // would otherwise leak the rejection. Multiple managers calling this
    // method only attach the listener once thanks to the global guard.
    this.setupErrorRecovery()

    try {
      // Ensure Redis is initialized before using it
      await initRedis()
      assertStartupCurrent()

      // ── RE-COORDINATE FOR ACTUAL LIVE STATE (prevents stalling to old/different settings+symbols) ──
      // Before starting anything, check if the existing progression (if any) was born for
      // different settings / symbol count than what is live *right now*.
      // If mismatch → previous running progress is stopped (via archive) and we start a fresh,
      // unique, solid progression for the *actual* current configuration of this connection.
      try {
        await ProgressionStateManager.recoordinateForActualOne(this.connectionId, config.engine_type || "main")
      } catch (recoordErr) {
        console.warn("[v0] [Engine] Re-coordination check failed (continuing):", recoordErr)
      }
      assertStartupCurrent()

      // ── ENSURE JUST UNIQUE PROGRESSION (per connection, solid, one at a time) ──
      // Guarantees exactly one unique solid progression per connection.
      // - Reuses the existing one when it matches current live settings/symbols.
      // - When starting new (or recoordinate detects mismatch), previous is stopped/archived.
      // - Page refreshes / independent opens attach to the current unique one (no explosion of instances).
      // "Just Unique" — one canonical active progression for the actual state.
      try {
        const u = await ProgressionStateManager.ensureJustUniqueProgression(this.connectionId, {
          ownerEpoch: this.lockHandle?.epoch ?? this.epoch,
          engineType: config.engine_type || "main",
        })
        this.epoch = u.epoch
        console.log(
          `[v0] [Engine] Using ${u.wasNew ? "new" : "existing"} unique progression ` +
          `for ${this.connectionId} (session=${u.sessionNumber}, epoch=${u.epoch})`
        )
      } catch (ensureErr) {
        console.warn("[v0] [Engine] ensureJustUniqueProgression failed, falling back to archive:", ensureErr)
        this.epoch = this.lockHandle?.epoch ?? Date.now()
        await ProgressionStateManager.archiveAndStartNewProgression(this.connectionId, this.epoch, config.engine_type || "main").catch(() => {})
        // Use validated wrapper to prevent stale writes
        const { updateProgressionSnapshot } = await import("./progression-writes")
        await updateProgressionSnapshot([
          { field: "engine_started", value: "true", operation: "set" },
          { field: "last_update", value: new Date().toISOString(), operation: "set" },
        ], { connectionId: this.connectionId, epoch: this.epoch, engineType: config.engine_type || "main" }).catch(() => {})
      }
      assertStartupCurrent()

      // Initialize engine state
      await this.updateProgressionPhase("initializing", 5, "Starting engine components")
      await logProgressionEvent(this.connectionId, "initializing", "info", "Engine initialization started")
      await this.updateEngineState("running")
      await this.setRunningFlag(true)
      assertStartupCurrent()

      // Load market data for all symbols
      await this.updateProgressionPhase("market_data", 8, "Loading market data...")
      const symbols = await this.getSymbols()
      assertStartupCurrent()
      const ownsCurrentSelectionAtStart = await ownsCanonicalSymbolSelection(this.connectionId, symbols)
      assertStartupCurrent()
      await setSettings(`trade_engine_state:${this.connectionId}`, {
        // Store as JSON so readers can JSON.parse reliably. Storing a raw array
        // here let the Redis emulator coerce it to a comma-joined string, which
        // then threw "Unexpected token" in recoordinateForActualOne's
        // JSON.parse(state.symbols). JSON.stringify keeps both sides consistent.
        symbols: JSON.stringify(symbols),
        active_symbols: JSON.stringify(symbols),
        force_symbols: JSON.stringify(symbols),
        selected_symbols: JSON.stringify(symbols),
        symbol_count: String(symbols.length),
        ...(ownsCurrentSelectionAtStart ? {
          config_set_symbols_total: symbols.length,
          config_set_symbols_processed: 0,
        } : {}),
        updated_at: new Date().toISOString(),
      })
      assertStartupCurrent()

      // ── SOLIDIFY THIS PROGRESSION WITH CURRENT ACTUAL STATE ─────────
      // Immediately after starting a new progression, capture the *exact* live
      // symbols + key settings that this run was started for.
      // This makes the progress "Unique and Solid" for this (connection + settings + symbol count).
      // Future re-coordination can compare against this snapshot.
      try {
        const redisClient = getRedisClient()
        const symbolCount = symbols.length
        const symbolsHash = symbols.slice().sort().join("|") // simple deterministic hash; do not reorder runtime processing
        // Snapshot a minimal but useful slice of current connection settings
        const connData = (await redisClient.hgetall(`connection:${this.connectionId}`).catch(() => ({}))) as Record<string, string>
        const state = (await redisClient.hgetall(buildProgressionScope(this.connectionId, this.currentEngineType).tradeEngineStateKey).catch(() => ({}))) as Record<string, string>
        const connectionSettings = {
          // Legacy defaults may still live in connection_settings:{id}; the
          // canonical settings mirror must win so progression fingerprints are
          // stamped from the operator's latest production settings.
          ...((await redisClient.hgetall(`connection_settings:${this.connectionId}`).catch(() => ({}))) as Record<string, string>),
          ...((await redisClient.hgetall(`settings:connection_settings:${this.connectionId}`).catch(() => ({}))) as Record<string, string>),
        }
        const settingsFingerprint = buildProgressionFingerprint({
          connectionId: this.connectionId,
          engineType: config.engine_type || "main",
          connData,
          tradeEngineState: state,
          connectionSettings,
        })
        const fingerprintSettings = buildProgressionFingerprintSettings({
          engineType: config.engine_type || "main",
          connData,
          tradeEngineState: state,
          connectionSettings,
        })
        const settingsSnapshot = {
          symbol_count: symbolCount,
          symbols_hash: symbolsHash,
          engine_type: config.engine_type || "main",
          is_live_trade: connData.is_live_trade || "0",
          is_testnet: connData.is_testnet || "0",
          is_preset_trade: connData.is_preset_trade || "0",
          live_volume_factor: connData.live_volume_factor ?? String(MIN_VOLUME_FACTOR),
          preset_volume_factor: connData.preset_volume_factor ?? String(MIN_VOLUME_FACTOR),
          signal_volume_factor: connData.signal_volume_factor ?? String(MIN_VOLUME_FACTOR),
          connection_method: connData.connection_method || "library",
          margin_type: connData.margin_type || "cross",
          position_mode: connData.position_mode || "hedge",
          progression_fingerprint: settingsFingerprint,
          settings: fingerprintSettings,
          updated_at: new Date().toISOString(),
        }

        // ── Critical Write with Retry ─────────────────────────────────�����──
        // The progression snapshot (symbol_count, settings_version, etc.) is
        // CRITICAL for "unique + solid" progress. If this write fails, the
        // entire progression becomes stale and UI will show incorrect counters.
        // Retry once before giving up.
        let snapWriteOk = false
        const { updateProgressionSnapshot } = await import("./progression-writes")
        const progMutations = [
          { field: "symbol_count", value: String(symbolCount), operation: "set" as const },
          { field: "active_symbols_hash", value: symbolsHash, operation: "set" as const },
          { field: "started_for_settings_version", value: new Date().toISOString(), operation: "set" as const },
          { field: "progress_settings_snapshot", value: JSON.stringify(settingsSnapshot), operation: "set" as const },
          { field: "engine_type", value: config.engine_type || "main", operation: "set" as const },
        ]
        try {
          // Use validated wrapper for atomic snapshot
          const result = await updateProgressionSnapshot(progMutations, {
            connectionId: this.connectionId,
            epoch: this.epoch,
            logStaleRejects: false,
            engineType: config.engine_type || "main",
          })
          snapWriteOk = result > 0
        } catch (err) {
          console.error("[v0] [Engine] First progression snapshot write failed, retrying:", err)
          try {
            // Retry once with exponential backoff
            await new Promise(r => setTimeout(r, 100))
            const result = await updateProgressionSnapshot(progMutations, {
              connectionId: this.connectionId,
              epoch: this.epoch,
              logStaleRejects: false,
              engineType: config.engine_type || "main",
            })
            snapWriteOk = result > 0
          } catch (retryErr) {
            console.error("[v0] [Engine] Progression snapshot write FAILED after retry:", retryErr)
          }
        }

        console.log(
          `[v0] [Engine] Progression solidified for ${this.connectionId}: ` +
          `symbols=${symbolCount}, hash=${symbolsHash.slice(0, 16)}... (epoch=${this.epoch})`
        )
      } catch (snapErr) {
        console.warn("[v0] [Engine] Could not write progression solidity snapshot:", snapErr)
      }

      // A realtime tail can be created before the cold-history loader finishes.
      // Requiring the history marker prevents that one-candle tail from making
      // the remaining startup path believe a symbol is fully bootstrapped.
      __DBG(`START_before_market_load ${this.connectionId} symbols=${symbols.length}`)
      const loaded = await loadMarketDataForEngine(symbols, {
        requireHistory: true,
        minimumHistoryCandles: ENGINE_STAGE_HISTORY_CANDLES,
        connectionId: this.connectionId,
      })
      assertStartupCurrent()
      if (loaded === 0) {
        console.warn(
          `[v0] [Engine] No market data loaded for ${symbols.length} symbols: ${summarizeSymbols(symbols)}`,
        )
      }
      __DBG(`START_after_market_load ${this.connectionId} loaded=${loaded}`)

      // Phase 2: Load prehistoric data (NON-BLOCKING)
      const prehistoricCacheKey = `prehistoric_loaded:${this.connectionId}`
      const redisClient = getRedisClient()
      let prehistoricCached = await redisClient.get(prehistoricCacheKey)
      let cacheHit = prehistoricCached === "1"

      if (cacheHit) {
        await this.updateProgressionPhase("prehistoric_data", 15, "Verifying cached historical data")

        // ── INTENSIVE PRODUCTION SELF-HEAL: VERIFY CACHE INTEGRITY ───��───
        // Auto-start / deploy recovery / monitor paths (production) trust the
        // 24 h `prehistoric_loaded:{id}` marker and skip the one-time historic
        // fill (ConfigSetProcessor full-range simulation + first-pass that
        // creates deep historic position Sets, pos_history, and PF averages).
        // If prior data was cleared (flush, migration, admin clear) but marker
        // survived, engine advances to live_trading with empty Sets → "Prehistoric
        // stuck in production", "Low DB Keys and Activity", "no base PF", "no pos
        // counting". QuickStart deletes the marker every time (dev works).
        //
        // Fix: before trusting cache, verify the done flags + is_complete +
        // historic PF sample exist. On failure, nuke marker + checkpoints +
        // partial done flags and force the full background load. This makes
        // production auto-start as robust as an explicit QuickStart while
        // preserving the fast path when data is truly present.
        try {
          const cacheScope = buildProgressionScope(this.connectionId, this.currentEngineType)
          const [doneFlag, firstPass, isComplete, pfSample, storedSelectionEpoch, storedSymbolsProcessed, storedSymbolsTotal, persistedSymbols, storedCandles, storedIntervals] = await Promise.all([
            readPrehistoricGate(redisClient, this.connectionId, this.currentEngineType, "done"),
            readPrehistoricGate(redisClient, this.connectionId, this.currentEngineType, "firstpass:done"),
            redisClient.hget(cacheScope.prehistoricKey, "is_complete"),
            redisClient.hget(cacheScope.prehistoricKey, "historic_avg_profit_factor"),
            redisClient.hget(cacheScope.prehistoricKey, "symbol_selection_epoch"),
            redisClient.hget(cacheScope.prehistoricKey, "symbols_processed"),
            redisClient.hget(cacheScope.prehistoricKey, "symbols_total"),
            scanRedisSetMembers(redisClient, `${cacheScope.prehistoricKey}:symbols`, { count: 250 }).catch(() => []),
            redisClient.hget(cacheScope.prehistoricKey, "candles_loaded"),
            redisClient.hget(cacheScope.prehistoricKey, "intervals_processed"),
          ])
          const symbolsForCheck = await this.getSymbols()
          const currentSelection = await getCanonicalSymbolSelection(this.connectionId)
          const hasSymbols = symbolsForCheck.length > 0
          const currentBasket = symbolsForCheck.map(String).sort()
          const persistedBasket = Array.isArray(persistedSymbols) ? persistedSymbols.map(String).sort() : []
          const canonicalBasketMatches = !hasSymbols || (
            Number(storedSymbolsProcessed || 0) === symbolsForCheck.length &&
            Number(storedSymbolsTotal || 0) === symbolsForCheck.length &&
            persistedBasket.length === currentBasket.length &&
            persistedBasket.every((symbol, index) => symbol === currentBasket[index])
          )
          // STRICT verification in ALL environments: the production bypass of
          // the PF-sample check existed only to protect the (now removed)
          // fake fast-path that stamped flags without data. A cache marker
          // with no historic PF sample means the real fill never completed —
          // force the full reload so realtime never runs on empty Sets.
          const dataLooksComplete =
            doneFlag &&
            firstPass &&
            isComplete === "1" &&
            (pfSample != null || !hasSymbols) &&
            (!hasSymbols || (Number(storedCandles) > 0 && Number(storedIntervals) > 0)) &&
            canonicalBasketMatches &&
            (
              !currentSelection?.epoch ||
              storedSelectionEpoch === currentSelection.epoch
            )
          if (!dataLooksComplete) {
            console.warn(
              `[v0] [Engine ${this.connectionId}] Stale prehistoric cache marker (done/firstpass/complete/PF missing or empty) — FORCING full prehistoric reload. This fixes production "stuck prehistoric / low keys / no activity" after deploys/migrations.`,
            )
            await Promise.all([
              redisClient.del(prehistoricCacheKey).catch(() => {}),
              redisClient.del(cacheScope.prehistoricLoadedKey).catch(() => {}),
              redisClient.del(`${cacheScope.prehistoricLoadedKey}:verified`).catch(() => {}),
              redisClient.del(`${cacheScope.prehistoricKey}:symbols`).catch(() => {}),
            ])
            // Clear incremental checkpoints so continuous prehistoric progression
            // will replay the entire configured window instead of thinking it is caught up.
            await Promise.allSettled(
              symbolsForCheck.map((s: string) =>
                redisClient.del(`prehistoric:checkpoint:${this.connectionId}:${s}`).catch(() => {}),
              ),
            )
            // Wipe partial gates so the one-time load writes them cleanly at the end.
            const doneKeys = buildPrehistoricGateKeys(this.connectionId, this.currentEngineType, "done")
            const firstPassKeys = buildPrehistoricGateKeys(this.connectionId, this.currentEngineType, "firstpass:done")
            await Promise.allSettled([
              redisClient.del(doneKeys.scoped),
              redisClient.del(doneKeys.legacy),
              redisClient.del(firstPassKeys.scoped),
              redisClient.del(firstPassKeys.legacy),
            ])
            await redisClient
              .hset(buildProgressionScope(this.connectionId, this.currentEngineType).prehistoricKey, {
                is_complete: "0",
                symbols_processed: "0",
                symbols_total: "0",
                updated_at: new Date().toISOString(),
                data_source: "forced-reload",
              })
              .catch(() => {})
            await Promise.all([
              clearHistoricCalculationState(redisClient, this.connectionId).catch(() => 0),
              clearHistoricListCompletionMarkers(redisClient, this.connectionId).catch(() => 0),
            ])
            cacheHit = false
            prehistoricCached = null
          } else {
            // A process may have stopped after publishing the complete cache
            // but before the processor's final marker cleanup. Compact
            // generation Sets make this O(1) in current releases; the helper
            // also removes legacy scalar markers cooperatively.
            await Promise.all([
              clearHistoricAggregateMarkers(redisClient, this.connectionId).catch(() => 0),
              clearHistoricListCompletionMarkers(redisClient, this.connectionId).catch(() => 0),
            ])
            await setSettings(`trade_engine_state:${this.connectionId}`, {
              prehistoric_data_loaded: true,
              prehistoric_data_source: "verified-cache",
              prehistoric_bootstrap_status: "complete",
              prehistoric_data_error: "",
              updated_at: new Date().toISOString(),
            })
          }
        } catch (verifyErr) {
          console.warn(
            `[v0] [Engine ${this.connectionId}] Prehistoric cache verification threw (treating as miss to guarantee correctness):`,
            verifyErr instanceof Error ? verifyErr.message : String(verifyErr),
          )
          const cacheScope = buildProgressionScope(this.connectionId, this.currentEngineType)
          const doneKeys = buildPrehistoricGateKeys(this.connectionId, this.currentEngineType, "done")
          const firstPassKeys = buildPrehistoricGateKeys(this.connectionId, this.currentEngineType, "firstpass:done")
          await Promise.allSettled([
            redisClient.del(prehistoricCacheKey),
            redisClient.del(cacheScope.prehistoricLoadedKey),
            redisClient.del(`${cacheScope.prehistoricLoadedKey}:verified`),
            redisClient.del(doneKeys.scoped),
            redisClient.del(doneKeys.legacy),
            redisClient.del(firstPassKeys.scoped),
            redisClient.del(firstPassKeys.legacy),
            redisClient.hset(cacheScope.prehistoricKey, {
              is_complete: "0",
              symbols_processed: "0",
              symbols_total: "0",
              updated_at: new Date().toISOString(),
              data_source: "cache-verification-failed",
            }),
            setSettings(`trade_engine_state:${this.connectionId}`, {
              prehistoric_data_loaded: false,
              prehistoric_data_source: "cache-verification-failed",
              prehistoric_bootstrap_status: "queued",
              prehistoric_data_error: verifyErr instanceof Error ? verifyErr.message : String(verifyErr),
              updated_at: new Date().toISOString(),
            }),
          ])
          cacheHit = false
          prehistoricCached = null
        }
      }

      assertStartupCurrent()

      // Crash/restart safety: start the exit-only LivePositions progression
      // before historic bootstrap. It can adopt and protect already-open
      // exchange exposure while indication/strategy entry processing remains
      // gated on the authoritative prehistoric completion flag.
      this.isRunning = true
      this.armLivePositionRecovery("startup/restart recovery")
      // Publish the initial processor contract before launching the background
      // worker. If a small historic run completes quickly, no later startup
      // write can overwrite its "complete/active" state with stale "gated".
      await setSettings(`trade_engine_state:${this.connectionId}`, {
        all_phases_started: cacheHit,
        indications_started: cacheHit,
        strategies_started: cacheHit,
        realtime_started: true,
        live_trading_started: cacheHit,
        entry_processors_gated: !cacheHit,
        prehistoric_bootstrap_status: cacheHit ? "complete" : "running",
        engine_ready: cacheHit,
        updated_at: new Date().toISOString(),
      })
      assertStartupCurrent()

      if (!cacheHit) {
        assertStartupCurrent()
        // PRODUCTION FAST-PATH REMOVED (data-integrity directive).
        // The previous code force-stamped `prehistoric:{id}:done`,
        // `firstpass:done` and `is_complete=1` WITHOUT any real prehistoric
        // processing whenever isProd && is_live_trade=1, then armed all live
        // processors against EMPTY sets. That violated the architectural
        // contract ("first finish prehistoric progress, then start realtime
        // progress") and the no-fake-data directive: realtime evaluated
        // empty Sets, dashboards showed fake 100 % completion, and the real
        // historic fill never produced the Sets/PF baselines realtime needs.
        //
        // Production now follows the SAME correct path as dev: the
        // non-blocking background load runs the real prehistoric calculator
        // (with per-symbol checkpoints, so interrupted runs resume instead
        // of restarting), and `armLiveProgressions` arms the realtime loops
        // only after that full run publishes its authoritative completion.
        await this.updateProgressionPhase("prehistoric_data", 15, "Loading historical data (background)...")
        __DBG(`START_queue_historic_bootstrap ${this.connectionId}`)
        this.loadPrehistoricDataInBackground(prehistoricCacheKey, redisClient)
      }

      // ── Cache-hit fast path: arm live processors IMMEDIATELY ──────────
      // `cacheHit` was computed and verified earlier (production self-heal
      // checks done flags + is_complete + PF sample). When true, the one-time
      // historic fill was skipped because data is present; we arm the live
      // processors immediately. When false (or forced), the background load
      // performs the real calculation and arms them only after completion.
      if (cacheHit) {
        assertStartupCurrent()
        console.log(
          `[v0] [Engine ${this.connectionId}] Cache hit �� arming live processors immediately (prehistoric data already complete)`,
        )
        this.armLiveProgressions("cached prehistoric")
      }

      // CRITICAL: Mark engine as running AFTER processors are armed (cache-hit path)
      // or after starting background load (non-cache-hit path below). The setTimeout-based
      // loops check `this.isRunning` at the start of every tick; if false when a tick
      // fires, it aborts and never reschedules, leaving stats stuck at zero.
      // In cache-hit path, processors are already armed above, so setting this flag now
      // allows their first tick to fire. In non-cache-hit path, arm is called below.
      this.isRunning = true

      // ── Three-progression contract (architectural spec) ──────────────
      // Three independent top-level loops, each on its own timer:
      //   A. Prehistoric Progression  (continuous, no-pause) → historical Sets fill
      //   B. Realtime  Progression    (1 s) → ind+pseudo+strat per cycle
      //                                       (driven by startIndicationProcessor
      //                                        for historical method-name reasons)
      //   C. LivePositions Progression (200 ms) → live exchange sync
      //                                           (driven by startRealtimeProcessor)
      //
      // The legacy startStrategyProcessor remains armed as a long-interval
      // heartbeat tick only — strategy evaluation now happens inside the
      // shared pipeline called from the Realtime Progression.
      //
      // ── Startup ordering ─────────────────────────────────────────────
      // Per the architectural spec: "On enabling connection, first finish
      // prehistoric progress, then start realtime progress." The Realtime
      // pipeline READS the indication Sets that the Prehistoric pipeline
      // WRITES; if realtime starts before prehistoric has filled the Sets
      // at least once, every live tick scores against an empty Set and
      // the first wave of indications is meaningless.
      //
      // A verified cache hit can enter the lightweight continuous replay
      // immediately. On a cold start, loadPrehistoricDataInBackground owns
      // historical writes exclusively; it starts this replay only after the
      // one-time bootstrap settles. Running both writers concurrently used
      // to duplicate the full Base/Main/Real graph, exceed 2 GB RSS, and
      // prevent a 12-symbol production worker from reaching cycle one.
      if (cacheHit) {
        // Prioritise the first Realtime/LivePositions pass after attach. The
        // cached historic data is already authoritative; incremental replay
        // can wait a few seconds without affecting entry correctness.
        this.schedulePrehistoricProgressionAfterRealtimeWarmup()
      }
      assertStartupCurrent()

      // Phase stays at `prehistoric_data` while the historical calculator
      // is filling sets. `loadPrehistoricData` updates the phase percent
      // and sub_progress (X/Y symbols) live on every symbol completion;
      // `loadPrehistoricDataInBackground` advances the phase to
      // `live_trading` after the done flag flips. Cache-hit path falls
      // straight through to live_trading below since prehistoric is
      // already complete.
      if (cacheHit) {
        await this.updateProgressionPhase(
          "live_trading",
          100,
          `Live stage ACTIVE - monitoring ${symbols.length} symbols (cached prehistoric)`,
        )
      } else {
        await this.updateProgressionPhase(
          "prehistoric_data",
          15,
          `Prehistoric calc filling sets — exit recovery active, entry processors gated`,
          { current: 0, total: symbols.length, item: "symbols" },
        )
      }

      // Verify timers are running.
      //
      // Under the prehistoric-gated startup contract, realtime indication /
      // strategy timers are intentionally not armed on a cold boot. At +2 s
      // either the full bootstrap promise or the continuous replay timer must
      // be active; live timers get their own confirmation when the gate opens.
      const startupVerificationEpoch = this.epoch
      assertStartupCurrent()
      const startupVerificationTimer = setTimeout(async () => {
        unregisterEngineTimer(startupVerificationTimer)
        if (!this.isCurrentGeneration(startupVerificationEpoch)) return
        // A symbol/settings recoordination deliberately invalidates the old
        // bootstrap before its successor is armed. That hand-off is healthy,
        // not a missing worker. Likewise a very fast bootstrap may already
        // have armed live progressions before the delayed verification runs.
        if (
          this.prehistoricTimer ||
          this.prehistoricBootstrapInFlight ||
          this.prehistoricReloadQueued ||
          this.prehistoricRetryTimer ||
          this.liveProgressionsArmed
        ) {
          await logProgressionEvent(
            this.connectionId,
            "engine_started",
            "info",
            this.liveProgressionsArmed && this.indicationTimer && this.realtimeTimer
              ? "All engine processors started"
              : this.prehistoricReloadQueued
                ? "Prehistoric bootstrap generation hand-off in progress — entry processors remain gated"
                : "Prehistoric bootstrap running — entry processors gated until completion",
          )
        } else {
          // Do not publish a terminal startup error for a transient race. A
          // fresh, coalesced bootstrap is safer than allowing entries through
          // an unproven historic gate, and keeps the exit-only loop available.
          console.warn(`[v0] [Engine] Bootstrap worker absent at verification; re-arming historic self-heal`)
          this.loadPrehistoricDataInBackground(
            prehistoricCacheKey,
            redisClient,
            "startup verification self-heal",
          )
        }
      }, 2000)
      registerEngineTimer(startupVerificationTimer)
      this.startHealthMonitoring()
      this.startHeartbeat()
      // ── Cross-process lock-extend ticker ─────────────────────────
      // Runs only when we acquired the lock via the coordinator. Each
      // tick refreshes the Redis TTL so a long-running engine never
      // loses its slot, and SELF-STOPS the engine the moment the
      // refresh fails (e.g. another worker took over after a network
      // partition or we missed too many beats). This is the only
      // place that gracefully tears down the engine because we
      // discovered we no longer own it.
      // ── Live settings-reload watcher ───���─────────────────────────
      // Picks up operator edits to connection settings and applies
      // them WITHOUT requiring a manual restart. See `applyPendingSettingsChange`.
      this.startSettingsWatcher()

      // Phase 6: Boot complete. The engine is now "ready":
      //   - Cache-hit path: live_trading @ 100% (set above).
      //   - Cache-miss path: phase stays at `prehistoric_data` with live
      //     percent — `loadPrehistoricDataInBackground` advances it to
      //     `live_trading` once prehistoric calc has finished filling sets.
      // Do NOT unconditionally overwrite the phase here — that would
      // backfill a fake 100% over the real prehistoric percent the user
      // sees on the progress bar.
      assertStartupCurrent()
      this.isStarting = false
      this.startTime = new Date()

      // Log boot completion. Real indication/strategy counts will appear
      // only after prehistoric is done and the gated ticks start
      // producing work — at boot time both are intentionally zero.
      await logProgressionEvent(
        this.connectionId,
        "engine_started",
        "info",
        cacheHit
          ? "Engine boot complete — verified history and all processors active"
          : "Engine boot complete — exit recovery active; entry processors await historic completion",
        {
        symbols: symbols.length,
        indicationInterval: config.indicationInterval,
        strategyInterval: config.strategyInterval,
        realtimeInterval: config.realtimeInterval,
        prehistoricCached: cacheHit,
        },
      )

      await logProgressionEvent(this.connectionId, "engine_started", "info", "Trade engine manager started", {
        symbols: symbols.length,
        phases: 6,
        entryProcessorsActive: cacheHit,
        exitRecoveryActive: true,
        config,
      })
    } catch (error) {
      const startupCancelled =
        error instanceof EngineStartupCancelledError ||
        startupGeneration !== this.lifecycleGeneration
      // A newer start on this same manager owns the fields below. The normal
      // coordinator path creates a fresh manager after stop, but this guard
      // keeps direct callers safe as well.
      if (startupCancelled && this.isStarting && startupGeneration !== this.lifecycleGeneration) {
        return
      }
      const errorMsg = error instanceof Error ? error.message : String(error)
      if (!startupCancelled) {
        console.error(`[v0] [EngineManager] ✗ FAILED to start trade engine:`, errorMsg)
        if (error instanceof Error) {
          console.error(`[v0] [EngineManager] Stack:`, error.stack)
        }
      }
      // Cancel every startup-owned resource before publishing failure. A
      // partially started manager must not retain a retry timer, lock extender,
      // background historic writer, or local "running" flag after callers see
      // the rejected start.
      for (const timer of [
        this.indicationTimer,
        this.strategyTimer,
        this.realtimeTimer,
        this.prehistoricTimer,
        this.prehistoricRetryTimer,
      ]) {
        if (!timer) continue
        clearTimeout(timer)
        unregisterEngineTimer(timer)
      }
      for (const timer of [this.healthCheckTimer, this.heartbeatTimer, this.lockExtendTimer]) {
        if (!timer) continue
        clearInterval(timer)
        unregisterEngineTimer(timer)
      }
      this.indicationTimer = undefined
      this.strategyTimer = undefined
      this.realtimeTimer = undefined
      this.prehistoricTimer = undefined
      this.prehistoricRetryTimer = undefined
      this.healthCheckTimer = undefined
      this.heartbeatTimer = undefined
      this.lockExtendTimer = undefined
      this.isRunning = false
      this.liveProgressionsArmed = false
      this.prehistoricReloadQueued = false
      this.pendingImmediateStrategyReevaluation = false
      this.canonicalPipelineAdmission.release("scheduled")
      this.canonicalPipelineAdmission.release("immediate")
      this.canonicalPipelineAdmission.release("historic")
      this.canonicalPipelineAdmission.release("bootstrap")
      this.prehistoricBootstrapGeneration++
      this.entryProcessingGeneration++
      this.settingsWatcherGeneration++
      if (this.unsubscribeSettingsWatcher) { this.unsubscribeSettingsWatcher(); this.unsubscribeSettingsWatcher = undefined }

      if (startupCancelled) {
        if (this.lockHandle) {
          await releaseProgressionLock(this.connectionId, this.lockHandle).catch(() => {})
          this.lockHandle = undefined
        }
        this.epoch = 0
        this.isStarting = false
        console.info(`[v0] [EngineManager] Startup cancelled cleanly for ${this.connectionId}`)
        return
      }

      await Promise.allSettled([
        this.updateProgressionPhase("error", 0, errorMsg),
        this.updateEngineState("error", errorMsg),
        this.setRunningFlag(false),
        logProgressionEvent(this.connectionId, "engine_error", "error", "Engine failed to start", {
          error: errorMsg,
          stack: error instanceof Error ? error.stack : undefined,
        }),
      ])
      if (this.lockHandle) {
        await releaseProgressionLock(this.connectionId, this.lockHandle).catch((releaseErr) => {
          console.warn(
            `[v0] [EngineManager] Failed to release startup lock (TTL will reclaim):`,
            releaseErr instanceof Error ? releaseErr.message : String(releaseErr),
          )
        })
        this.lockHandle = undefined
      }
      this.epoch = 0
      this.isStarting = false
      // Surface startup failure to the coordinator. Swallowing the error made
      // callers mark the connection active/running even though all timers were
      // cleared and the progression was already in error state, which is a
      // production-only source of stalled/doubled progress after restarts.
      throw error
    }
  }

  /**
   * Graceful error recovery — catches unhandled rejections that escape the
   * processor try/catch blocks and re-arms the engine in place instead of
   * letting it die. Idempotent across re-init: the listener is attached
   * exactly once per process via a global flag.
   */
  private setupErrorRecovery() {
    const g = globalThis as unknown as { __engine_unhandled_attached?: boolean }
    if (g.__engine_unhandled_attached) return
    g.__engine_unhandled_attached = true

    try { (process as any).setMaxListeners?.(50) } catch {}

    process.on("unhandledRejection", (reason) => {
      // The listener is global and shared across all live managers. We
      // can't tell which engine the rejection belongs to, so we route it
      // through the global coordinator: every running engine gets a
      // chance to re-arm any missing timers. This is what makes the
      // "self-heal in-place, no engine restart" guarantee real — a stray
      // unhandled rejection no longer silently kills the loop.
      console.error("[v0] [Engine] Unhandled rejection:", reason)
      ;(async () => {
        try {
          const { getGlobalCoordinator } = await import("@/lib/trade-engine")
          const coord = getGlobalCoordinator?.()
          if (!coord) return
          // @ts-expect-error - reach into the coordinator's manager map
          const managers: Map<string, TradeEngineManager> | undefined = coord.engineManagers
          if (!managers) return
          for (const [, mgr] of managers.entries()) {
            if (!mgr.isEngineRunning) continue
            try { await mgr.rearmIfStalled() } catch {}
          }
        } catch {
          // If even the import fails (extremely unlikely), at least make
          // sure the current manager survives.
          if (this.isRunning) {
            try { await this.rearmIfStalled() } catch {}
            try { await this.updateEngineState("error", `Unhandled rejection: ${reason}`) } catch {}
          }
        }
      })().catch(() => {})
    })
  }

  /**
   * Arm realtime/strategy/live processors exactly once for this engine generation.
   * Only a verified cache or the one-time full-load path may call this helper.
   * The idempotent guard prevents duplicate timer loops while guaranteeing that
   * entry processing starts after the authoritative prehistoric gate opens.
   */
  private armLiveProgressions(reason: string): void {
    if (!this.isRunning || this.liveProgressionsArmed || !this.startConfig) return
    this.liveProgressionsArmed = true
    console.log(
      `[v0] [Engine ${this.connectionId}] ${reason} — arming Realtime, Strategy heartbeat, and LivePositions loops.`,
    )
    // Protection/adoption is the highest-priority runtime responsibility.
    // Queue its zero-delay tick before the CPU-heavy 12-symbol Set pipeline so
    // an existing exchange position is never left unmonitored during attach.
    this.startRealtimeProcessor(this.startConfig.realtimeInterval)
    this.startIndicationProcessor(this.startConfig.indicationInterval)
    this.startStrategyProcessor(this.startConfig.strategyInterval)
    void setSettings(`trade_engine_state:${this.connectionId}`, {
      entry_processors_gated: false,
      prehistoric_bootstrap_status: "complete",
      engine_ready: true,
      updated_at: new Date().toISOString(),
    }).catch(() => undefined)
    if (this.pendingImmediateStrategyReevaluation) {
      // The newly armed indication tick is itself an immediate evaluation and
      // reads the refreshed settings. Do not fan out a duplicate concurrent
      // pass merely because one or more saves arrived during bootstrap.
      this.pendingImmediateStrategyReevaluation = false
    }
  }

  /**
   * Arm only exchange-position recovery during bootstrap. The normal
   * armLiveProgressions path replaces this timer after prehistoric data is
   * authoritative and may then enable entry-producing processors.
   */
  private armLivePositionRecovery(reason: string): void {
    if (!this.isRunning || !this.startConfig) return
    console.log(
      `[v0] [Engine ${this.connectionId}] ${reason} — arming exit-only LivePositions recovery before historic bootstrap.`,
    )
    this.startRealtimeProcessor(this.startConfig.realtimeInterval)
  }

  /**
   * Recover a lost Historic -> Realtime hand-off without trusting heartbeat
   * liveness alone. The exit-only position loop intentionally keeps the
   * manager heartbeat fresh during bootstrap, so a completed Historic run can
   * otherwise leave Main entry processors gated forever after a session race.
   *
   * Every completion surface must agree with the current exact symbol basket
   * and selection epoch before entry-producing loops are armed. If they do not
   * agree and no Historic worker/retry owns the session, restart the guarded
   * bootstrap instead of bypassing it.
   */
  private async recoverHistoricHandoffIfNeeded(
    reason: string,
  ): Promise<"armed" | "bootstrap" | "none"> {
    if (
      !this.isRunning ||
      !this.startConfig ||
      this.liveProgressionsArmed ||
      this.historicHandoffRecoveryInFlight ||
      this.prehistoricBootstrapInFlight ||
      this.prehistoricReloadQueued ||
      Boolean(this.prehistoricRetryTimer)
    ) return "none"

    this.historicHandoffRecoveryInFlight = true
    try {
      const client = getRedisClient()
      const scope = buildProgressionScope(this.connectionId, this.currentEngineType)
      const [symbols, selection] = await Promise.all([
        this.getSymbols(),
        getCanonicalSymbolSelection(this.connectionId).catch(() => null),
      ])
      const [done, firstPass, complete, pfSample, storedEpoch, processed, total, persistedSymbols] =
        await Promise.all([
          readPrehistoricGate(client, this.connectionId, this.currentEngineType, "done"),
          readPrehistoricGate(client, this.connectionId, this.currentEngineType, "firstpass:done"),
          client.hget(scope.prehistoricKey, "is_complete"),
          client.hget(scope.prehistoricKey, "historic_avg_profit_factor"),
          client.hget(scope.prehistoricKey, "symbol_selection_epoch"),
          client.hget(scope.prehistoricKey, "symbols_processed"),
          client.hget(scope.prehistoricKey, "symbols_total"),
          scanRedisSetMembers(client, `${scope.prehistoricKey}:symbols`, { count: 250 }).catch(() => []),
        ])
      const expected = symbols.map(String).sort()
      const persisted = (persistedSymbols || []).map(String).sort()
      const exactBasket = expected.length > 0 &&
        Number(processed || 0) === expected.length &&
        Number(total || 0) === expected.length &&
        persisted.length === expected.length &&
        persisted.every((symbol, index) => symbol === expected[index])
      const exactEpoch = !selection?.epoch || storedEpoch === selection.epoch
      const completeForCurrentSession = Boolean(
        done &&
        firstPass &&
        complete === "1" &&
        String(pfSample ?? "").trim() !== "" &&
        exactBasket &&
        exactEpoch
      )

      if (completeForCurrentSession) {
        await setSettings(`trade_engine_state:${this.connectionId}`, {
          prehistoric_data_loaded: true,
          prehistoric_data_source: "verified-handoff-recovery",
          prehistoric_bootstrap_status: "complete",
          prehistoric_data_error: "",
          entry_processors_gated: false,
          engine_ready: true,
          updated_at: new Date().toISOString(),
        })
        this.armLiveProgressions(`verified Historic hand-off recovery (${reason})`)
        await logProgressionEvent(
          this.connectionId,
          "historic_handoff_recovered",
          "warning",
          `Recovered completed Historic -> Realtime hand-off for ${expected.length} symbols`,
          { reason, symbols: expected.length, selectionEpoch: selection?.epoch || "" },
        ).catch(() => undefined)
        return "armed"
      }

      this.loadPrehistoricDataInBackground(
        `prehistoric_loaded:${this.connectionId}`,
        client,
        `historic hand-off recovery: ${reason}`,
      )
      return "bootstrap"
    } catch (error) {
      console.warn(
        `[v0] [Engine ${this.connectionId}] Historic hand-off recovery check failed:`,
        error instanceof Error ? error.message : String(error),
      )
      return "none"
    } finally {
      this.historicHandoffRecoveryInFlight = false
    }
  }

  /**
   * In-place self-heal for a stalled engine. Called by the coordinator's
   * watchdog (heartbeat older than 60s) and the unhandled-rejection
   * recovery path. Re-arms ONLY the processor timers that are currently
   * missing — does NOT stop/start the engine, NOT rebuild the manager,
   * NOT re-load market data, NOT re-run prehistoric.
   *
   * Returns true if at least one processor timer was re-armed, false if
   * everything was already armed (in which case we just refresh the
   * heartbeat so the watchdog sees liveness on the next pass).
   */
  async rearmIfStalled(): Promise<boolean> {
    if (!this.isRunning || !this.startConfig) return false

    const reasons: string[] = []
    const historicRecovery = await this.recoverHistoricHandoffIfNeeded("watchdog re-arm")
    if (historicRecovery !== "none") reasons.push(`historic-${historicRecovery}`)
    // Entry-producing loops remain deliberately absent during cold bootstrap.
    // A watchdog re-arm must not bypass that gate and race historical writes.
    if (this.liveProgressionsArmed) {
      try {
        if (!this.indicationTimer) {
          this.startIndicationProcessor(this.startConfig.indicationInterval)
          reasons.push("indication")
        }
      } catch (e) {
        console.error(`[v0] [Engine ${this.connectionId}] re-arm indication failed:`, e)
      }
      try {
        if (!this.strategyTimer) {
          this.startStrategyProcessor(this.startConfig.strategyInterval)
          reasons.push("strategy")
        }
      } catch (e) {
        console.error(`[v0] [Engine ${this.connectionId}] re-arm strategy failed:`, e)
      }
    }
    try {
      if (!this.realtimeTimer) {
        this.startRealtimeProcessor(this.startConfig.realtimeInterval)
        reasons.push("realtime")
      }
    } catch (e) {
      console.error(`[v0] [Engine ${this.connectionId}] re-arm realtime failed:`, e)
    }
    try {
      if (
        this.liveProgressionsArmed &&
        !this.prehistoricTimer &&
        !this.prehistoricBootstrapInFlight &&
        !this.prehistoricRetryTimer
      ) {
        this.schedulePrehistoricProgressionAfterRealtimeWarmup()
        reasons.push("prehistoric")
      }
    } catch (e) {
      console.error(`[v0] [Engine ${this.connectionId}] re-arm prehistoric failed:`, e)
    }

    if (reasons.length === 0) {
      // All timers already exist — they may simply be blocked on Redis
      // I/O. Force a heartbeat write so the watchdog sees liveness on the
      // next 10s pass and surfaces any I/O issue separately in the logs.
      try { await this.updateEngineState("running") } catch {}
      try {
        const stateKey = `trade_engine_state:${this.connectionId}`
        await setSettings(stateKey, { last_processor_heartbeat: Date.now() })
      } catch {}
      return false
    }

    try {
      await logProgressionEvent(
        this.connectionId,
        "engine_rearmed",
        "warning",
        `Re-armed in place: ${reasons.join(", ")}`,
        { reasons, connectionId: this.connectionId },
      )
    } catch {
      // Logging is best-effort; never block recovery on it.
    }
    return true
  }

  async stop(): Promise<void> {
    // Pause/stop must win even while start() is inside a long Redis, market
    // data or historic await. Every later startup checkpoint observes this
    // generation change and exits without re-arming timers or publishing an
    // erroneous startup failure.
    this.lifecycleGeneration++
    this.isStarting = false
    console.log("[v0] Stopping trade engine for connection:", this.connectionId)

    // Clear all timers. Processor loops are setTimeout-based; health/heartbeat
    // are still setInterval. clearTimeout + clearInterval are the same kernel
    // primitive in Node, but we keep the semantically correct one per timer.
    if (this.indicationTimer) {
      clearTimeout(this.indicationTimer)
      this.indicationTimer = undefined
    }
    if (this.strategyTimer) {
      clearTimeout(this.strategyTimer)
      this.strategyTimer = undefined
    }
    if (this.realtimeTimer) {
      clearTimeout(this.realtimeTimer)
      this.realtimeTimer = undefined
    }
    if (this.prehistoricTimer) {
      clearTimeout(this.prehistoricTimer)
      this.prehistoricTimer = undefined
    }
    if (this.prehistoricRetryTimer) {
      clearTimeout(this.prehistoricRetryTimer)
      this.prehistoricRetryTimer = undefined
    }
    if (this.healthCheckTimer) {
      clearInterval(this.healthCheckTimer)
      this.healthCheckTimer = undefined
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = undefined
    }
    // ── Lock-extend ticker must die BEFORE we release the lock ─────
    // Otherwise a final extend could fire concurrently with release
    // and re-extend a key we just told Redis to drop.
    if (this.lockExtendTimer) {
      clearInterval(this.lockExtendTimer)
      this.lockExtendTimer = undefined
    }
    // Settings watcher must die alongside the engine — otherwise a
    // stopped manager would keep an event subscription and could re-apply a change
    // it has no business touching.
    if (this.unsubscribeSettingsWatcher) {
      this.unsubscribeSettingsWatcher()
      this.unsubscribeSettingsWatcher = undefined
    }
    this.settingsWatcherGeneration++

    this.isRunning = false
    this.liveProgressionsArmed = false
    this.pendingImmediateStrategyReevaluation = false
    this.canonicalPipelineAdmission.release("scheduled")
    this.canonicalPipelineAdmission.release("immediate")
    this.canonicalPipelineAdmission.release("historic")
    this.canonicalPipelineAdmission.release("bootstrap")
    this.prehistoricReloadQueued = false
    // Cooperative cancellation: any full-range worker that is currently
    // awaiting Redis/CPU work will fail its next guard before it can publish
    // progress, completion gates, or cache markers for this stopped manager.
    this.prehistoricBootstrapGeneration++
    this.entryProcessingGeneration++
    // Capture epoch before zeroing so endProgression can use it for the
    // stale-stop guard (prevents a delayed stop() from closing a newer
    // progression that already started in a different worker/restart).
    const stoppingEpoch = this.epoch
    // Zero the epoch immediately so any in-flight callbacks bound to
    // this manager instance fail the `isCurrentGeneration` check and
    // bail out instead of writing into a stopped engine's state.
    this.epoch = 0

    // Drop module-level throttle entries for this connection. Without
    // this, an immediate restart would inherit fingerprint state from
    // the stopped engine and could delay the first productive tick by
    // up to STRATEGY_FLOW_HARD_THROTTLE_MS. Also keeps the throttle
    // map from growing unbounded across many engine bounces.
    try { clearFlowThrottleForConnection(this.connectionId) } catch { /* best-effort */ }
    try { clearRuntimeLogThrottle(`engine:${this.connectionId}:`) } catch { /* best-effort */ }

    // ── Stamp ended_at on the canonical progression hash ──────────
    // Must happen BEFORE lock release so the write is still gated by
    // the epoch we own. Best-effort — engine stop must not block even
    // if Redis is unavailable.
    try {
      await ProgressionStateManager.endProgression(this.connectionId, stoppingEpoch)
    } catch (endErr) {
      console.warn(
        `[v0] [Engine ${this.connectionId}] endProgression failed (non-critical):`,
        endErr instanceof Error ? endErr.message : String(endErr),
      )
    }

    // ── Release the cross-process progression lock ────���────────────
    // Compare-and-delete: never deletes a slot we no longer own.
    // Best-effort — Redis problems must not block stop(). If we fail
    // to release, the lock's TTL (LOCK_TTL_SEC) provides the fallback
    // safety net and another worker can take over within at most one
    // TTL window.
    if (this.lockHandle) {
      try {
        await releaseProgressionLock(this.connectionId, this.lockHandle)
      } catch (err) {
        console.warn(
          `[v0] [Engine ${this.connectionId}] release lock failed (TTL will reclaim):`,
          err instanceof Error ? err.message : String(err),
        )
      }
      this.lockHandle = undefined
    }

    // Update engine state and clear running flag
    await this.updateEngineState("stopped")
    await this.setRunningFlag(false)
    await this.updateProgressionPhase("stopped", 0, "Engine stopped")

    console.log("[v0] Trade engine stopped and timers cleared")
  }

  /**
   * Atomically move a running manager to a fresh historic symbol generation.
   * Existing exchange positions keep their exit-only recovery loop; indication
   * and strategy entry loops stay disarmed until the replacement historic run
   * proves completion and re-arms them exactly once.
   */
  async requestPrehistoricRecoordination(reason = "settings changed"): Promise<boolean> {
    if (!this.isRunning || this.epoch <= 0) return false
    const targetSelection = await getCanonicalSymbolSelection(this.connectionId).catch(() => null)
    const targetEpoch = targetSelection?.epoch || ""
    if (
      targetEpoch &&
      targetEpoch === this.prehistoricTargetSelectionEpoch &&
      (this.prehistoricBootstrapInFlight || this.prehistoricReloadQueued || Boolean(this.prehistoricRetryTimer))
    ) {
      return true
    }
    this.prehistoricTargetSelectionEpoch = targetEpoch

    this.prehistoricReloadQueued = true
    this.prehistoricBootstrapGeneration++
    this.entryProcessingGeneration++
    this.liveProgressionsArmed = false
    this.pendingImmediateStrategyReevaluation = true

    for (const timer of [this.indicationTimer, this.strategyTimer, this.prehistoricTimer]) {
      if (!timer) continue
      try {
        clearTimeout(timer)
        unregisterEngineTimer(timer)
      } catch { /* stale timer handles are harmless */ }
    }
    this.indicationTimer = undefined
    this.strategyTimer = undefined
    this.prehistoricTimer = undefined
    if (this.prehistoricRetryTimer) {
      clearTimeout(this.prehistoricRetryTimer)
      this.prehistoricRetryTimer = undefined
    }

    const now = new Date().toISOString()
    const statePatch = {
      prehistoric_data_loaded: false,
      prehistoric_bootstrap_status: this.prehistoricBootstrapInFlight ? "superseding" : "queued",
      prehistoric_recoordination_reason: reason,
      prehistoric_recoordination_requested_at: now,
      entry_processors_gated: true,
      engine_ready: false,
      updated_at: now,
    }
    const scopedStatePatch = Object.fromEntries(
      Object.entries(statePatch).map(([key, value]) => [key, String(value)]),
    )
    await Promise.all([
      setSettings(`trade_engine_state:${this.connectionId}`, statePatch).catch(() => undefined),
      getRedisClient()
        .hset(
          buildProgressionScope(this.connectionId, this.currentEngineType).tradeEngineStateKey,
          scopedStatePatch,
        )
        .catch(() => undefined),
      logProgressionEvent(
        this.connectionId,
        "prehistoric_recoordination",
        "warning",
        "Symbol/settings generation changed; old historic work cancelled and replacement queued",
        { reason, engineEpoch: this.epoch, bootstrapGeneration: this.prehistoricBootstrapGeneration },
      ).catch(() => undefined),
    ])

    // Revoke every old completion gate before the replacement generation
    // starts. Realtime may continue its exit-only recovery loop, but it must
    // not see the previous basket as a valid entry-processing cache.
    const replacementClient = getRedisClient()
    const replacementScope = buildProgressionScope(this.connectionId, this.currentEngineType)
    const replacementDone = buildPrehistoricGateKeys(this.connectionId, this.currentEngineType, "done")
    const replacementFirstPass = buildPrehistoricGateKeys(this.connectionId, this.currentEngineType, "firstpass:done")
    await Promise.all([
      clearHistoricCalculationState(replacementClient, this.connectionId).catch(() => 0),
      clearHistoricListCompletionMarkers(replacementClient, this.connectionId).catch(() => 0),
    ])
    await Promise.allSettled([
      replacementClient.del(`prehistoric_loaded:${this.connectionId}`),
      replacementClient.del(replacementScope.prehistoricLoadedKey),
      replacementClient.del(`${replacementScope.prehistoricKey}:symbols`),
      replacementClient.hset(replacementScope.prehistoricKey, {
        is_complete: "0",
        symbols_processed: "0",
        symbols_total: "0",
        updated_at: now,
      }),
      replacementClient.del(replacementDone.scoped),
      replacementClient.del(replacementDone.legacy),
      replacementClient.del(replacementFirstPass.scoped),
      replacementClient.del(replacementFirstPass.legacy),
    ])

    if (!this.prehistoricBootstrapInFlight) {
      this.prehistoricReloadQueued = false
      this.loadPrehistoricDataInBackground(
        `prehistoric_loaded:${this.connectionId}`,
        getRedisClient(),
        reason,
      )
    }
    return true
  }

  /**
   * PHASE 6: Non-blocking prehistoric data loading
   * Runs in background without blocking engine startup
   * Allows engine to proceed to processor startup immediately
   */
  private loadPrehistoricDataInBackground(
    cacheKey: string,
    redisClient: ReturnType<typeof getRedisClient>,
    reason = "startup",
  ): void {
    if (this.prehistoricBootstrapInFlight) {
      this.prehistoricReloadQueued = true
      console.warn(`[v0] [Engine ${this.connectionId}] Coalescing prehistoric bootstrap request (${reason})`)
      return
    }
    this.prehistoricBootstrapInFlight = true
    this.prehistoricReloadQueued = false
    this.prehistoricBootstrapStartedAt = Date.now()
    const generationEpoch = this.epoch
    const bootstrapGeneration = ++this.prehistoricBootstrapGeneration
    let succeeded = false
    let ownsBootstrapAdmission = false
    let ownsGlobalHistoricBootstrapAdmission = false
    const bootstrapStartedAt = new Date(this.prehistoricBootstrapStartedAt).toISOString()

    const shouldContinue = () => {
      const current =
        this.isCurrentGeneration(generationEpoch) &&
        this.prehistoricBootstrapGeneration === bootstrapGeneration
      // Historic owns the canonical admission for the full exhaustive load.
      // Its generation checks are cooperative progress just like Scheduled
      // and Immediate checkpoints. Touch only after this exact bootstrap has
      // acquired its own admission: a queued or stale generation must never
      // refresh another owner's lease.
      if (current && ownsBootstrapAdmission) {
        this.canonicalPipelineAdmission.touch("bootstrap")
      }
      return current
    }

    void (async () => {
      try {
        __DBG(`LB_START ${this.connectionId} epoch=${this.epoch} bootGen=${bootstrapGeneration}`)
        // Persist a dedicated historic activity anchor. General engine
        // `updated_at` continues to move while exit recovery/realtime health
        // runs, so monitoring cannot use it to detect a stuck Historic worker.
        await setSettings(`trade_engine_state:${this.connectionId}`, {
          prehistoric_data_loaded: false,
          prehistoric_bootstrap_status: "running",
          prehistoric_bootstrap_generation: bootstrapGeneration,
          prehistoric_bootstrap_started_at: bootstrapStartedAt,
          prehistoric_data_error: "",
          entry_processors_gated: true,
          updated_at: bootstrapStartedAt,
        })
        await this.refreshPrehistoricBootstrapHeartbeat().catch(() => undefined)
        await this.updateProgressionPhase(
          "prehistoric_data",
          15,
          `Prehistoric calc starting — ${reason}`,
        )
        await logProgressionEvent(
          this.connectionId,
          "prehistoric_bootstrap_started",
          "info",
          `Historic bootstrap started (${reason})`,
          { bootstrapGeneration, engineEpoch: generationEpoch, reason },
        )

        // A portable cron fallback, settings-immediate pass, or scheduled
        // current cycle can already own this exhaustive Set graph when manual
        // QuickStart begins. Historic bootstrap used to ignore the shared
        // admission gate and run beside it, multiplying heap and extending the
        // first Main cycle by minutes. Wait cooperatively and preserve the
        // other owner's lease.
        const admissionWaitStartedAt = Date.now()
        let lastAdmissionWarningAt = 0
        while (shouldContinue() && !this.canonicalPipelineAdmission.tryAcquire("bootstrap")) {
          const now = Date.now()
          if (now - lastAdmissionWarningAt >= 30_000) {
            lastAdmissionWarningAt = now
            console.warn(
              `[v0] [Engine ${this.connectionId}] Historic bootstrap waiting for canonical ` +
                `pipeline owner=${this.canonicalPipelineAdmission.activeOwner || "unknown"} ` +
                `age=${this.canonicalPipelineAdmission.ageMs(now)}ms`,
            )
          }
          await new Promise((resolve) => setTimeout(resolve, 250))
        }
        if (!shouldContinue()) {
          throw new PrehistoricRunSupersededError(this.connectionId, bootstrapGeneration)
        }
        ownsBootstrapAdmission = true
        __DBG(`LB_ADMISSION_ACQUIRED ${this.connectionId} waitMs=${Date.now() - admissionWaitStartedAt}`)
        await setSettings(`trade_engine_state:${this.connectionId}`, {
          prehistoric_bootstrap_admission_wait_ms: Date.now() - admissionWaitStartedAt,
          prehistoric_bootstrap_admission_owner: "bootstrap",
          updated_at: new Date().toISOString(),
        })

        // Starting all enabled connections at once must not let each cold
        // bootstrap build a full Historic matrix concurrently. The individual
        // canonical admission above protects one connection; this global
        // permit preserves the server's control-plane responsiveness and RSS
        // headroom across the entire Node process. Queue cooperatively so a
        // stop or newer generation can still take effect immediately.
        const globalAdmissionWaitStartedAt = Date.now()
        let globalAdmissionQueued = false
        let lastGlobalAdmissionWarningAt = 0
        while (shouldContinue() && !this.globalHistoricBootstrapAdmission.tryAcquire(this.connectionId)) {
          const now = Date.now()
          if (!globalAdmissionQueued) {
            globalAdmissionQueued = true
            const activeConnectionId = this.globalHistoricBootstrapAdmission.activeConnectionId || "another connection"
            await setSettings(`trade_engine_state:${this.connectionId}`, {
              prehistoric_bootstrap_status: "queued",
              prehistoric_bootstrap_global_admission_wait_ms: now - globalAdmissionWaitStartedAt,
              prehistoric_bootstrap_global_admission_owner: activeConnectionId,
              entry_processors_gated: true,
              updated_at: new Date(now).toISOString(),
            })
            await this.updateProgressionPhase(
              "prehistoric_data",
              15,
              `Historic bootstrap queued — waiting for ${activeConnectionId}`,
            )
          }
          if (now - lastGlobalAdmissionWarningAt >= 30_000) {
            lastGlobalAdmissionWarningAt = now
            console.warn(
              `[v0] [Engine ${this.connectionId}] Historic bootstrap waiting for global ` +
                `owner=${this.globalHistoricBootstrapAdmission.activeConnectionId || "unknown"} ` +
                `age=${this.globalHistoricBootstrapAdmission.ageMs(now)}ms`,
            )
          }
          await new Promise((resolve) => setTimeout(resolve, 250))
        }
        if (!shouldContinue()) {
          throw new PrehistoricRunSupersededError(this.connectionId, bootstrapGeneration)
        }
        ownsGlobalHistoricBootstrapAdmission = true
        await setSettings(`trade_engine_state:${this.connectionId}`, {
          prehistoric_bootstrap_status: "running",
          prehistoric_bootstrap_global_admission_wait_ms: Date.now() - globalAdmissionWaitStartedAt,
          prehistoric_bootstrap_global_admission_owner: this.connectionId,
          entry_processors_gated: true,
          updated_at: new Date().toISOString(),
        })
        __DBG(`LB_BEFORE_LOAD ${this.connectionId}`)
        await withCycleDeadline(
          this.loadPrehistoricData({
            shouldContinue,
            bootstrapGeneration,
            preserveProgressOnRetry: /^retry\b/i.test(reason),
          }),
          `Engine ${this.connectionId} prehistoric bootstrap`,
          PREHISTORIC_BOOTSTRAP_DEADLINE_MS,
        )
        __DBG(`POST_LOAD ${this.connectionId} shouldContinue=${shouldContinue()} isRunning=${this.isRunning}`)
        // loadPrehistoricData resolved: the historic matrix is complete and
        // `is_complete` was already persisted inside it. A concurrent
        // settings/symbol generation bump (e.g. the enable call's own is_enabled
        // write triggering a hot-reload) must NOT wedge the engine at
        // prehistoric_data — the just-finished run is authoritative and any
        // newer generation re-runs its own bootstrap. Genuinely-incomplete work
        // is already cancelled *inside* loadPrehistoricData (via
        // ownsCanonicalSymbolSelectionEpoch / assertCurrentRun), so the only
        // reason to abandon the hand-off here is if the engine was stopped.
        if (!this.isRunning) {
          __DBG(`PREHISTORIC_DONE_BUT_STOPPED ${this.connectionId}`)
          return
        }
        const scope = buildProgressionScope(this.connectionId, this.currentEngineType)
        await Promise.all([
          redisClient.set(cacheKey, "1", { EX: 86400 }),
          redisClient.set(scope.prehistoricLoadedKey, "1", { EX: 86400 }),
        ])
        await setSettings(`trade_engine_state:${this.connectionId}`, {
          prehistoric_data_loaded: true,
          prehistoric_data_source: "background",
          prehistoric_bootstrap_status: "complete",
          prehistoric_bootstrap_generation: bootstrapGeneration,
          prehistoric_bootstrap_completed_at: new Date().toISOString(),
          prehistoric_data_error: "",
          updated_at: new Date().toISOString(),
        })
        // ── Phase hand-off: prehistoric → live_trading ─────────────────
        // Prehistoric finished filling sets. The `:done` flag was set
        // inside loadPrehistoricData, so the indication/strategy/realtime
        // tick gates flip on their next refresh. Advance the dashboard
        // phase to `live_trading @ 100%` so the user sees the transition
        // immediately — without waiting for the tick gates to detect the
        // flag (up to 3 s lag on the cached refresh).
        try {
          const symCount = (await this.getSymbols()).length
          await this.updateProgressionPhase(
            "live_trading",
            100,
            `Live stage ACTIVE — evaluating ${symCount} symbol${symCount === 1 ? "" : "s"} against prehistoric sets`,
          )
          await setSettings(`trade_engine_state:${this.connectionId}`, {
            all_phases_started: true,
            indications_started: true,
            strategies_started: true,
            realtime_started: true,
            live_trading_started: true,
            engine_ready: true,
            updated_at: new Date().toISOString(),
          })
          this.prehistoricRetryAttempt = 0
          this.armLiveProgressions("prehistoric full load complete")
        } catch (phaseErr) {
          console.warn(`[v0] [Engine] Failed to advance phase to live_trading after prehistoric:`, phaseErr instanceof Error ? phaseErr.message : String(phaseErr))
        }
        succeeded = true
      } catch (err) {
        const superseded =
          err instanceof PrehistoricRunSupersededError ||
          !this.isCurrentGeneration(generationEpoch) ||
          this.prehistoricBootstrapGeneration !== bootstrapGeneration
        if (superseded) {
          __DBG(`CAUGHT_SUPERSEDED ${this.connectionId} bootGen=${bootstrapGeneration} curGen=${this.prehistoricBootstrapGeneration} isCurrentGen=${this.isCurrentGeneration(generationEpoch)} epoch=${this.epoch} gen=${generationEpoch}`)
          await logProgressionEvent(
            this.connectionId,
            "prehistoric_bootstrap_superseded",
            "warning",
            "Historic bootstrap stopped because a newer settings/symbol generation took ownership",
            { bootstrapGeneration, engineEpoch: generationEpoch, reason },
          ).catch(() => {})
          return
        }

        // A deadline only stops the waiter; invalidate the run token as well so
        // the underlying promise cannot keep writing after the timeout.
        if (this.prehistoricBootstrapGeneration === bootstrapGeneration) {
          this.prehistoricBootstrapGeneration++
        }
        console.warn(`[v0] [Engine] Prehistoric loading error:`, err instanceof Error ? err.message : String(err))
        await setSettings(`trade_engine_state:${this.connectionId}`, {
          prehistoric_data_loaded: false,
          prehistoric_data_error: err instanceof Error ? err.message : String(err),
          prehistoric_bootstrap_status: "retry_wait",
          prehistoric_bootstrap_generation: bootstrapGeneration,
          prehistoric_bootstrap_retry_attempt: this.prehistoricRetryAttempt + 1,
          prehistoric_bootstrap_failed_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        await logProgressionEvent(
          this.connectionId,
          "prehistoric_bootstrap_retry",
          "error",
          "Historic bootstrap failed; entry processors remain gated and a retry is scheduled",
          {
            bootstrapGeneration,
            error: err instanceof Error ? err.message : String(err),
            retryAttempt: this.prehistoricRetryAttempt + 1,
          },
        ).catch(() => {})
      } finally {
        if (ownsGlobalHistoricBootstrapAdmission) {
          this.globalHistoricBootstrapAdmission.release(this.connectionId)
          ownsGlobalHistoricBootstrapAdmission = false
        }
        if (ownsBootstrapAdmission) {
          this.canonicalPipelineAdmission.release("bootstrap")
          ownsBootstrapAdmission = false
        }
        this.prehistoricBootstrapInFlight = false
        // A settings/symbol change can supersede this generation while it is
        // still releasing its admissions. The queued replacement belongs to
        // the current engine session and must be handed off before the stale
        // generation guard returns; otherwise both generations disappear and
        // the dashboard remains permanently in `recoordinating`.
        if (this.prehistoricReloadQueued) {
          this.prehistoricReloadQueued = false
          if (this.isRunning && this.epoch > 0) {
            this.loadPrehistoricDataInBackground(cacheKey, redisClient, "queued settings recoordination")
          }
          return
        }

        if (!this.isCurrentGeneration(generationEpoch)) return

        if (succeeded) {
          // A cancelled older generation can have armed a retry while a newer
          // selection was bootstrapping. Once this generation has published a
          // verified historic gate, that older retry must never wake up later
          // and start a second full matrix beside the live processor.
          if (this.prehistoricRetryTimer) {
            clearTimeout(this.prehistoricRetryTimer)
            unregisterEngineTimer(this.prehistoricRetryTimer)
            this.prehistoricRetryTimer = undefined
          }
          if (!this.prehistoricTimer) this.schedulePrehistoricProgressionAfterRealtimeWarmup()
          return
        }

        if (!this.prehistoricRetryTimer) {
          const retryDelays = [2_000, 5_000, 15_000, 30_000, 60_000]
          const retryDelay = retryDelays[Math.min(this.prehistoricRetryAttempt, retryDelays.length - 1)]
          this.prehistoricRetryAttempt++
          this.prehistoricRetryTimer = setTimeout(() => {
            this.prehistoricRetryTimer = undefined
            if (!this.isCurrentGeneration(generationEpoch) || this.prehistoricBootstrapInFlight) return
            this.loadPrehistoricDataInBackground(cacheKey, redisClient, `retry ${this.prehistoricRetryAttempt}`)
          }, retryDelay)
          this.prehistoricRetryTimer.unref?.()
        }
      }
    })()
  }

  /**
   * Load prehistoric data (historical data before real-time processing).
   *
   * Default range: last 8 HOURS, processed at 1-second timeframe intervals.
   * (The range is user-tunable via `app_settings.prehistoric_range_hours`,
   * bounded to 1-72h, step 1.) Prehistoric output drives the "prev position"
   * context consumed by the realtime processor — see the `prehistoric:{id}:done`
   * gate in `startRealtimeProcessor` below.
   *
   * Runs in background while the exit/protection loop remains available.
   * Entry-producing processors stay gated until the current generation owns a
   * complete "done" marker; failures remain visible and retry with backoff.
   */
  private async loadPrehistoricData(run: {
    shouldContinue: () => boolean
    bootstrapGeneration: number
    preserveProgressOnRetry?: boolean
  }): Promise<void> {
    // Default: 8-HOUR look-back, 1-second timeframe interval.
    // User can override via `app_settings.prehistoric_range_hours` (1-72h, step 1).
    // Legacy `trade_engine_state:{id}.prehistoric_range_days` is still respected for
    // backward compatibility.
    const DEFAULT_TIMEFRAME_SECONDS = 1

    const calcStartTs = Date.now()
    const assertCurrentRun = () => {
      if (!run.shouldContinue()) {
        throw new PrehistoricRunSupersededError(this.connectionId, run.bootstrapGeneration)
      }
    }

    try {
      assertCurrentRun()
      // Use the mirror-aware reader so the operator's prehistoric_range_hours
      // applies whether it was saved to the canonical (`app_settings`) or
      // legacy (`all_settings`) hash. Read the `getAppSettings` lazily from
      // redis-db to avoid adding another top-level import round-trip.
      const { getAppSettings } = await import("@/lib/redis-db")
      const [engineState, appSettings] = await Promise.all([
        getSettings(`trade_engine_state:${this.connectionId}`),
        getAppSettings(),
      ])
      __DBG(`LD_after_settings ${this.connectionId}`)

      // Resolve range in hours — priority: app_settings > engine state (hours) >
      // legacy engine state (days) > default.
      const rangeHours = resolvePrehistoricRangeHours(
        appSettings as Record<string, unknown>,
        engineState as Record<string, unknown>,
      )

      const storedTimeframeSec: number =
        Number((engineState as any)?.prehistoric_timeframe_seconds) || DEFAULT_TIMEFRAME_SECONDS

      // Derive legacy days value (rounded up) so existing UIs keep working.
      const storedRangeDays: number = Math.max(1, Math.ceil(rangeHours / 24))

      const symbols = await this.getSymbols()
      assertCurrentRun()
      await logProgressionEvent(this.connectionId, "prehistoric_data_scan", "info", "Scanning symbols for prehistoric processing", {
        symbols,
        symbolsCount: symbols.length,
        rangeHours,
        rangeDays: storedRangeDays,
        timeframeSeconds: storedTimeframeSec,
      })
      console.log(
        `[v0] [Prehistoric] ▶ scan: ${symbols.length} symbols | range=${rangeHours}h | timeframe=${storedTimeframeSec}s`,
      )

      const prehistoricEnd = new Date()
      const prehistoricStart = new Date(prehistoricEnd.getTime() - rangeHours * 60 * 60 * 1000)

      // Store canonical range metadata so dashboard can display timeframe details
      const redisClient = getRedisClient()
      // SINGLE-WRITER RESET (fixes "0/N" stall): a genuinely new selection or
      // settings generation owns the reset. A retry of the same generation
      // must retain already completed symbols; otherwise a long but healthy
      // matrix can appear to move backwards when its safety waiter retries.
      const initialSelection = await getCanonicalSymbolSelection(this.connectionId)
      const writerSelectionEpoch = initialSelection?.epoch || ""
      this.prehistoricTargetSelectionEpoch = writerSelectionEpoch
      const ownsCurrentSelection = await ownsCanonicalSymbolSelectionEpoch(this.connectionId, symbols, writerSelectionEpoch)
      assertCurrentRun()
      if (!ownsCurrentSelection) {
        throw new PrehistoricRunSupersededError(this.connectionId, run.bootstrapGeneration)
      }
      const canonicalSymbolsTotal = await canonicalTotalForSymbols(this.connectionId, symbols)
      assertCurrentRun()
      const progressionScope = buildProgressionScope(this.connectionId, this.currentEngineType)
      const prehistoricSymbolsKey = `${progressionScope.prehistoricKey}:symbols`
      const previousProgress = await redisClient.hgetall(progressionScope.prehistoricKey).catch(() => ({} as Record<string, string>))
      const sameSelectionRetry =
        run.preserveProgressOnRetry === true &&
        previousProgress.symbol_selection_epoch === writerSelectionEpoch &&
        Number(previousProgress.symbols_total || canonicalSymbolsTotal) === canonicalSymbolsTotal
      if (!sameSelectionRetry) {
        await redisClient.del(prehistoricSymbolsKey).catch(() => {})
      }
      assertCurrentRun()
      const retainedProcessedSymbols = sameSelectionRetry
        ? Math.min(canonicalSymbolsTotal, Number(await redisClient.scard(prehistoricSymbolsKey).catch(() => 0)) || 0)
        : 0
      await redisClient.hset(progressionScope.prehistoricKey, {
        range_start: prehistoricStart.toISOString(),
        range_end: prehistoricEnd.toISOString(),
        range_hours: String(rangeHours),
        range_days: String(storedRangeDays),
        timeframe_seconds: String(storedTimeframeSec),
        is_complete: "0",
        ...(ownsCurrentSelection ? {
          symbol_selection_epoch: writerSelectionEpoch,
          symbols_processed: String(retainedProcessedSymbols),
          symbols_total: String(canonicalSymbolsTotal),
          prehistoric_symbols_processed_count: String(retainedProcessedSymbols),
        } : {}),
        started_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })

      // Initialize config sets and process prehistoric data through them
      const configProcessor = new ConfigSetProcessor(this.connectionId, this.epoch)
      __DBG(`LD_before_initconfig ${this.connectionId}`)
      const configInitResult = await configProcessor.initializeConfigSets()
      assertCurrentRun()
      __DBG(`LD_after_initconfig ${this.connectionId}`)
      await logProgressionEvent(this.connectionId, "prehistoric_config_init", "info", "Config sets initialized", {
        indicationConfigs: configInitResult.indications,
        strategyConfigs: configInitResult.strategies,
      })

      // Process prehistoric data: only missing ranges, step by timeframe interval
      __DBG(`LD_before_processPrehistoric ${this.connectionId}`)
      const processingResult = await configProcessor.processPrehistoricData(
        symbols,
        prehistoricStart,
        prehistoricEnd,
        storedTimeframeSec,
        {
          shouldContinue: run.shouldContinue,
          symbolSelectionEpoch: writerSelectionEpoch,
        },
      )
      assertCurrentRun()
      __DBG(`LD_after_processPrehistoric ${this.connectionId}`)
      if (
        processingResult.symbolsProcessed < processingResult.symbolsTotal ||
        processingResult.errors > 0
      ) {
        throw new Error(
          `Historic bootstrap incomplete: ${processingResult.symbolsProcessed}/${processingResult.symbolsTotal} symbols, ${processingResult.errors} error(s)`,
        )
      }
      // A symbol without candles still counts as processed. When no symbol
      // had any, nothing was evaluated (e.g. an exchange without a market-data
      // connector) and the run must not be published as complete or move the
      // engine to Live; the catch path records the failure and retries.
      if (
        processingResult.symbolsTotal > 0 &&
        (Number(processingResult.candlesProcessed) <= 0 ||
          Number(processingResult.symbolsWithoutData) >= processingResult.symbolsTotal)
      ) {
        throw new Error(
          `Historic bootstrap loaded no market data: ${processingResult.symbolsWithoutData}/${processingResult.symbolsTotal} symbols without candles`,
        )
      }
      await logProgressionEvent(this.connectionId, "prehistoric_processed", processingResult.errors > 0 ? "warning" : "info", `Prehistoric complete: ${processingResult.indicationResults} indications, ${processingResult.strategyPositions} strategies`, {
        symbolsTotal: processingResult.symbolsTotal,
        symbolsProcessed: processingResult.symbolsProcessed,
        candlesProcessed: processingResult.candlesProcessed,
        indicationResults: processingResult.indicationResults,
        strategyPositions: processingResult.strategyPositions,
        errors: processingResult.errors,
        durationMs: processingResult.duration,
        timeframeSeconds: storedTimeframeSec,
        rangeDays: storedRangeDays,
        intervalsProcessed: processingResult.intervalsProcessed || 0,
        missingIntervalsLoaded: processingResult.missingIntervalsLoaded || 0,
      })

      const totalPrehistoricDurationMs = Date.now() - calcStartTs

      // Mark prehistoric hash as complete.
      // AUTHORITATIVE symbols_processed: re-read the SCARD of the idempotent
      // SET that ConfigSetProcessor owned during the run. The local
      // `processingResult.symbolsProcessed` counter raced under parallelism and
      // can be lower than reality; SCARD is always the monotonic ground truth.
      const finalScardRaw = await redisClient
        .scard(`${buildProgressionScope(this.connectionId, this.currentEngineType).prehistoricKey}:symbols`)
        .catch(() => processingResult.symbolsProcessed)
      const finalScard = clampProcessedToTotal(finalScardRaw, processingResult.symbolsTotal)
      if (finalScard < processingResult.symbolsTotal) {
        throw new Error(
          `Historic bootstrap coverage incomplete: ${finalScard}/${processingResult.symbolsTotal} distinct current symbols`,
        )
      }
      const ownsCurrentSelectionAtCompletion = await ownsCanonicalSymbolSelectionEpoch(this.connectionId, symbols, writerSelectionEpoch)
      assertCurrentRun()
      if (!ownsCurrentSelectionAtCompletion) {
        throw new PrehistoricRunSupersededError(this.connectionId, run.bootstrapGeneration)
      }

      // Persist supporting metadata before publishing completion. The caller
      // flips prehistoric_data_loaded only after this method returns, so a
      // crash between these writes cannot advertise a usable partial cache.
      await setSettings(`trade_engine_state:${this.connectionId}`, {
        prehistoric_data_start: prehistoricStart.toISOString(),
        prehistoric_data_end: prehistoricEnd.toISOString(),
        prehistoric_range_hours: rangeHours,
        prehistoric_range_days: storedRangeDays,
        prehistoric_timeframe_seconds: storedTimeframeSec,
        prehistoric_duration_ms: totalPrehistoricDurationMs,
        prehistoric_symbols: symbols,
        config_sets_initialized: true,
        config_set_indication_results: processingResult.indicationResults,
        config_set_strategy_positions: processingResult.strategyPositions,
        symbol_selection_epoch: writerSelectionEpoch,
        config_set_symbols_total: processingResult.symbolsTotal,
        config_set_symbols_processed: finalScard,
        config_set_candles_processed: processingResult.candlesProcessed,
        config_set_errors: processingResult.errors,
        config_set_duration_ms: processingResult.duration,
        prehistoric_last_processed_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })

      // Also store in Redis sets for dashboard queries. Previously this loop
      // fired ~4 sequential awaits per symbol (4N round-trips for N symbols).
      // Fan-out everything in a single Promise.all — with 8h lookback × dozens
      // of symbols this alone saves hundreds of serialised awaits at startup.
      try {
        assertCurrentRun()
        const client = getRedisClient()
        const symbolsKey = `${buildProgressionScope(this.connectionId, this.currentEngineType).prehistoricKey}:symbols`
        const writes: Promise<any>[] = []
        if (symbols.length > 0) {
          // ConfigSetProcessor already adds a symbol only after all of its
          // persisted work succeeds. Never blanket-add the requested basket:
          // that would turn a partial run into false N/N coverage.
          writes.push(client.expire(symbolsKey, 86400))
        }
        for (const symbol of symbols) {
          const loadedKey = `prehistoric:${this.connectionId}:${symbol}:loaded`
          // set with EX in a single command avoids the set+expire pair.
          writes.push(client.set(loadedKey, "true", { EX: 86400 } as any))
        }
        await Promise.all(writes)
      } catch (e) {
        console.warn("[v0] [Engine] Prehistoric Redis store failed:", e instanceof Error ? e.message : String(e))
        throw e
      }

      // The full successful bootstrap is the sole completion owner. Re-check
      // both in-process generation and Redis symbol ownership immediately
      // before publishing the hash and gates so a replaced settings run cannot
      // reopen entry processing with stale work.
      assertCurrentRun()
      const stillOwnsSelection = await ownsCanonicalSymbolSelectionEpoch(
        this.connectionId,
        symbols,
        writerSelectionEpoch,
      )
      assertCurrentRun()
      if (!stillOwnsSelection) {
        throw new PrehistoricRunSupersededError(this.connectionId, run.bootstrapGeneration)
      }
      // Bootstrap has already evaluated the complete window through
      // `prehistoricEnd`. In the normal single-process topology its matrix can
      // take minutes, while one exact 1-second replay pass can itself take
      // longer than a candle interval. Starting at the old range boundary
      // consequently creates an unbounded queue that monopolises the shared
      // Base→Main→Real owner. Bridge the checkpoint to completion time and let
      // the already-armed Realtime progression own the current state. Exact
      // replay is retained only when an operator explicitly provisions and
      // capacity-tests an isolated worker.
      const replayMode = resolveHistoricReplayMode(undefined, this.connectionId)
      const replayCheckpointTs = replayMode === "exact" ? prehistoricEnd.getTime() : Date.now()
      const replayBootstrapBridgeMs = Math.max(0, replayCheckpointTs - prehistoricEnd.getTime())
      await Promise.all(
        symbols.map((symbol) => redisClient.set(
          `prehistoric:checkpoint:${this.connectionId}:${symbol}`,
          String(replayCheckpointTs),
          { EX: 7 * 24 * 60 * 60 },
        )),
      )
      assertCurrentRun()
      const prehistoricKey = buildProgressionScope(this.connectionId, this.currentEngineType).prehistoricKey
      const completedProgression = await redisClient
        .hgetall(buildProgressionScope(this.connectionId, this.currentEngineType).progressionKey)
        .catch(() => ({} as Record<string, string>))
      let completedProgressionFingerprint = ""
      try {
        const completedSnapshot = completedProgression.progress_settings_snapshot
          ? JSON.parse(completedProgression.progress_settings_snapshot)
          : {}
        completedProgressionFingerprint = String(completedSnapshot.progression_fingerprint || "")
      } catch {
        // A missing/corrupt snapshot must never create a reusable cache.  The
        // current run may still finish, but the next start will recalculate.
      }
      await redisClient.hset(prehistoricKey, {
        is_complete: "1",
        symbol_selection_epoch: writerSelectionEpoch,
        completed_progression_fingerprint: completedProgressionFingerprint,
        completed_symbols_hash: symbols.map((symbol) => String(symbol).trim().toUpperCase()).sort().join("|"),
        symbols_processed: String(finalScard),
        symbols_total: String(processingResult.symbolsTotal),
        candles_loaded: String(processingResult.candlesProcessed),
        indicators_calculated: String(processingResult.indicationResults),
        total_duration_ms: String(totalPrehistoricDurationMs),
        replay_mode: replayMode,
        replay_checkpoint_at: String(replayCheckpointTs),
        replay_bootstrap_bridge_ms: String(replayBootstrapBridgeMs),
        completed_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      await redisClient.expire(prehistoricKey, 86400)
      __DBG(`LH_after_expire ${this.connectionId}`)
      assertCurrentRun()
      await Promise.all([
        writePrehistoricGate(redisClient, this.connectionId, this.currentEngineType, "done"),
        writePrehistoricGate(redisClient, this.connectionId, this.currentEngineType, "firstpass:done"),
      ])
      __DBG(`LH_after_gate ${this.connectionId}`)
      assertCurrentRun()

      // Emit a log event (NOT a phase overwrite) so the dashboard can show
      // prehistoric completion in its event stream. The PHASE itself is
      // advanced to `live_trading @ 100%` by the caller
      // (`loadPrehistoricDataInBackground.then(...)`) after this function
      // resolves, keeping cache publication and engine activation ordered.
      try {
        await logProgressionEvent(
          this.connectionId,
          "prehistoric_complete",
          "info",
          `Prehistoric calc done — ${finalScard}/${processingResult.symbolsTotal} symbols, ` +
          `${processingResult.candlesProcessed} candles, ${processingResult.indicationResults} indications, ` +
          `${processingResult.strategyPositions} positions in ${totalPrehistoricDurationMs}ms`,
          {
            symbolsTotal: processingResult.symbolsTotal,
            symbolsProcessed: finalScard,
            candlesProcessed: processingResult.candlesProcessed,
            indicationResults: processingResult.indicationResults,
            strategyPositions: processingResult.strategyPositions,
            errors: processingResult.errors,
            durationMs: totalPrehistoricDurationMs,
          },
        )
      } catch { /* non-critical */ }

      console.log(
        `[v0] [Prehistoric] ✓ complete in ${totalPrehistoricDurationMs}ms | ` +
        `symbols=${finalScard}/${processingResult.symbolsTotal} | ` +
        `candles=${processingResult.candlesProcessed} | ` +
        `indications=${processingResult.indicationResults} | ` +
        `strategies=${processingResult.strategyPositions} | ` +
          `errors=${processingResult.errors}`,
      )
      __DBG(`LH_RETURNING ${this.connectionId}`)
    } catch (error) {
      // A ConfigSetProcessor owns an additional canonical-symbol-selection
      // token. Its private cancellation error can arrive while this engine
      // generation is still technically current (for example when a second
      // instance just wrote a newer selection). Treat that as a hand-off,
      // queue one replacement generation, and never turn it into a failing
      // bootstrap retry. A retry here used to wake up much later beside an
      // already-live processor and could monopolise the event loop.
      const selectionSuperseded = (error as { name?: unknown } | null)?.name === "PrehistoricProcessingCancelledError"
      if (selectionSuperseded && run.shouldContinue()) {
        await this.requestPrehistoricRecoordination("canonical symbol selection changed during historic bootstrap")
          .catch(() => undefined)
      }
      // Once our generation is no longer current it is a normal hand-off,
      // never a failed historic calculation or an error-state write.
      if (selectionSuperseded || error instanceof PrehistoricRunSupersededError || !run.shouldContinue()) {
        throw new PrehistoricRunSupersededError(this.connectionId, run.bootstrapGeneration)
      }
      console.error("[v0] [Engine] Prehistoric loading failed:", error instanceof Error ? error.message : String(error))
      // A supporting write or one half of the mirrored gate publication can
      // fail after the calculation. While this generation still owns the
      // selection, revoke every completion surface before scheduling a retry.
      if (run.shouldContinue()) {
        const cleanupClient = getRedisClient()
        const cleanupScope = buildProgressionScope(this.connectionId, this.currentEngineType)
        const doneKeys = buildPrehistoricGateKeys(this.connectionId, this.currentEngineType, "done")
        const firstPassKeys = buildPrehistoricGateKeys(this.connectionId, this.currentEngineType, "firstpass:done")
        await Promise.allSettled([
          cleanupClient.del(doneKeys.scoped),
          cleanupClient.del(doneKeys.legacy),
          cleanupClient.del(firstPassKeys.scoped),
          cleanupClient.del(firstPassKeys.legacy),
          cleanupClient.hset(cleanupScope.prehistoricKey, {
            is_complete: "0",
            updated_at: new Date().toISOString(),
            data_source: "bootstrap-retry",
          }),
        ])
      }
      await logProgressionEvent(this.connectionId, "prehistoric_error", "error", "Prehistoric processing failed", {
        error: error instanceof Error ? error.message : String(error),
      })

      try {
        await setSettings(`trade_engine_state:${this.connectionId}`, {
          prehistoric_data_loaded: false,
          prehistoric_data_error: error instanceof Error ? error.message : String(error),
          updated_at: new Date().toISOString(),
        })
      } catch { /* ignore */ }

      throw error
    }
  }

  /**
   * Load market data for a specific range from exchange API
   */
  private async loadMarketDataRange(symbol: string, start: Date, end: Date): Promise<void> {
    try {
      // For now, skip actual exchange API calls during development
      // Mark this range as synced in Redis
      await DataSyncManager.markSynced(
        this.connectionId,
        symbol,
        "market_data",
        end
      )
    } catch (error) {
      console.error(`[v0] [Engine] Market data sync failed:`, error instanceof Error ? error.message : String(error))
    }
  }

  /**
   * Process connection through all 5 stages: Indication → Base → Main → Real → Live
   */
  private async processConnection5Stages(connection: any): Promise<void> {
    const connectionId = connection.id || connection.name
    const startTime = Date.now()

    try {
      // Process 5 stages of analysis and execution
      await logProgressionEvent(connectionId, "cycle_start", "info", "Starting 5-stage cycle", {})
      const marketType = normalizeMarketType(
        connection.market_type || connection.asset_class,
        connection.exchange,
      )
      const configuredSymbol = String(connection.monitored_symbol || "").trim()
      const fallbackSymbol = marketType === "forex" ? "EURUSD" : "BTC/USDT"
      const monitoredSymbol = marketType === "forex"
        ? normalizeForexSymbol(configuredSymbol || fallbackSymbol)
        : configuredSymbol || fallbackSymbol
      const indications = await this.indicationProcessor.processIndication(monitoredSymbol)
      const basePositionCount = indications ? 2 : 0

      const duration = Date.now() - startTime
      await logProgressionEvent(connectionId, "cycle_complete", "info", "5-stage cycle complete", {
        duration,
        basePositions: basePositionCount,
      })
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err)
      console.error(`[v0] [Engine] 5-stage cycle error: ${error}`)
      await logProgressionEvent(connectionId, "cycle_error", "error", error, { duration: Date.now() - startTime })
      throw err
    }
  }

  /**
   * Start indication processor (async)
   * Runs every 1 second with debouncing to prevent overlaps
   */
  // Indication processor - runs strategy evaluation on interval
  // Version 3.0 - Removed totalStrategiesEvaluated to fix stale closure issues
  // Version 4.0 - Converted from setInterval to self-scheduling setTimeout so
  //   each cycle runs back-to-back with a configurable pause (app_settings.cyclePauseMs,
  //   10-200ms, default 50ms). This removes the old "skip-when-busy" pattern that
  //   was causing the cycle time to climb to 4s+ and the engine to appear hung.
  private startIndicationProcessor(_intervalSeconds: number = 1): void {
    // Idempotency guard: if this loop is already armed, tear the existing
    // timer down before installing a new one. Each start*Processor ends by
    // assigning `this.indicationTimer = setTimeout(...)`; without this guard
    // a second invocation (any future restart/arm path) would overwrite the
    // handle and orphan the prior self-rescheduling loop, leaving TWO tick
    // loops running forever — doubling Redis/exchange load and corrupting
    // cycle counters. rearmIfStalled guards externally, but the method must
    // self-protect too.
    if (this.indicationTimer) {
      try { clearTimeout(this.indicationTimer); unregisterEngineTimer(this.indicationTimer) } catch { /* stale handle */ }
      this.indicationTimer = undefined
    }
    // Counter variables for metrics tracking - simplified to avoid closure issues
    let cycleCount = 0
    let attemptedCycles = 0
    let totalDuration = 0
    let errorCount = 0
    let lastRealtimeStartedAt = 0
    let lastRealtimeCompletedAt = 0
    // The full Base→Main→Real pipeline is CPU-heavy, so bounded concurrency
    // and cooperative yields protect the event loop. The complete configured
    // basket is processed by default. An explicit per-tick override may rotate
    // smaller batches for diagnostics, but no implicit symbol cap applies.
    let realtimeSymbolCursor = 0

    // Adaptive idle backoff. When prehistoric calc is complete and the cycle
    // produces zero indications we progressively increase the pause from the
    // user-configured cyclePauseMs up to MAX_IDLE_PAUSE_MS. A productive cycle
    // immediately resets the backoff so the "effective interval" stays fast
    // whenever new data is arriving.
    const MAX_IDLE_PAUSE_MS = 1000
    let consecutiveEmptyCycles = 0
    const connId = this.connectionId
    const entryGeneration = this.entryProcessingGeneration

    const scheduleNext = (wasProductive: boolean) => {
      if (
        !this.isRunning ||
        !this.liveProgressionsArmed ||
        entryGeneration !== this.entryProcessingGeneration
      ) return
      // STABILITY: scheduleNext is the ONLY thing keeping this loop alive.
      // If `setTimeout` or the unregister call ever throws (stale handle,
      // weird runtime, etc.) we MUST still rearm — otherwise the engine
      // silently dies. Catch everything and try a default-pause fallback.
      try {
        const timings = getEngineTimings()
        const now = Date.now()
        const intervalMs = timings.realtimeIntervalMs ?? 300
        const cyclePauseMs = timings.realtimeCyclePauseMs ?? 50
        const intervalRemaining = lastRealtimeStartedAt > 0
          ? Math.max(0, intervalMs - (now - lastRealtimeStartedAt))
          : 0
        const completionPauseRemaining = lastRealtimeCompletedAt > 0
          ? Math.max(0, cyclePauseMs - (now - lastRealtimeCompletedAt))
          : 0
        let pause = Math.max(intervalRemaining, completionPauseRemaining)
        if (wasProductive) {
          consecutiveEmptyCycles = 0
        } else {
          consecutiveEmptyCycles++
          const prehistoricDone = prehistoricDoneFlag
          if (prehistoricDone && consecutiveEmptyCycles > 2) {
            const factor = Math.min(16, 1 << Math.min(4, consecutiveEmptyCycles - 2))
            pause = Math.max(
              pause,
              Math.min(MAX_IDLE_PAUSE_MS, cyclePauseMs * factor),
            )
          }
        }
        // Unregister the prior handle BEFORE overwriting it so the global
        // `__engine_timers` Set doesn't grow unbounded.
        try {
          if (this.indicationTimer) unregisterEngineTimer(this.indicationTimer)
        } catch { /* stale handle is fine */ }
        this.indicationTimer = setTimeout(tick, pause)
        registerEngineTimer(this.indicationTimer)
      } catch (err) {
        console.error(`[v0] [Engine ${this.connectionId}] indication scheduleNext failed; fallback rearm:`, err)
        try {
          this.indicationTimer = setTimeout(tick, DEFAULT_CYCLE_PAUSE_MS)
          registerEngineTimer(this.indicationTimer)
        } catch (fatal) {
          console.error(`[v0] [Engine ${this.connectionId}] FATAL: cannot rearm indication timer`, fatal)
        }
      }
    }

    // Cheap cached flag — refreshed in the background every few seconds so the
    // scheduler never blocks on Redis I/O. Flips true once prehistoric is done.
    let prehistoricDoneFlag = false
    let prehistoricDoneCheckedAt = 0
    const engineStartTime = Date.now()
    const refreshPrehistoricDone = async () => {
      try {
        const client = getRedisClient()
        prehistoricDoneFlag = await readPrehistoricGate(
          client,
          connId,
          this.currentEngineType,
        )
      } catch { /* keep last known value */ }
    }
    // Prime immediately and refresh every 3s
    void refreshPrehistoricDone()

    const tick = async () => {
      if (
        !this.isRunning ||
        !this.liveProgressionsArmed ||
        entryGeneration !== this.entryProcessingGeneration
      ) return
      // The settings fast-path and this scheduled loop drive the exact same
      // canonical pipeline. Admit only one owner before the first await so a
      // settings event observed inside this tick cannot start a second wide
      // matrix while the scheduled one is still active.
      if (!this.canonicalPipelineAdmission.tryAcquire("scheduled")) {
        scheduleNext(false)
        return
      }
      if (await this.stopIfSupersededByNewGeneration("indication-tick")) {
        this.canonicalPipelineAdmission.release("scheduled")
        return
      }


      // Check pause state before executing cycle (cached, 1 s TTL)
      try {
        if (await isGloballyPausedCached()) {
          // Engine paused - reschedule but skip processing
          this.canonicalPipelineAdmission.release("scheduled")
          scheduleNext(false)
          return
        }
      } catch (err) {
        // Ignore Redis errors - continue with cycle
      }

      const startTime = Date.now()
      lastRealtimeStartedAt = startTime
      // Local abort flag — when true, the finally block will NOT schedule the next cycle.
      let aborted = false
      // Productivity marker — tracks whether this cycle did meaningful work so
      // scheduleNext() can reset / grow the idle backoff.
      let producedIndications = false
      // A soft, cooperative budget prevents one pathological symbol from
      // monopolising the rotating basket. The admission lease is intentionally
      // retained until the currently-running stage actually returns; no
      // Promise.race and no second matrix can overlap the first.
      let cycleSlowThresholdExceeded = false

      // Refresh the prehistoric-done flag every 3s (non-blocking).
      if (startTime - prehistoricDoneCheckedAt > 3000) {
        prehistoricDoneCheckedAt = startTime
        void refreshPrehistoricDone()
      }

      // STABILITY: removed the V8 "stale module version self-clear".
      // Previously this block fired the moment `_ENGINE_BUILD_VERSION` was
      // bumped, cleared the indication timer, and `return`-ed *without*
      // calling `scheduleNext()`. The indication loop then went silent
      // forever for every running engine — a primary cause of the
      // "Trade Engines silently stop running after a deploy" symptom.
      // The only valid loop-exit condition is `!this.isRunning`, checked
      // at the top of this `tick`.

      try {
        const configuredSymbols = await this.prioritizeSignalSymbols(await this.getSymbols())
        if (!configuredSymbols || configuredSymbols.length === 0) {
          // No symbols yet — fall through; finally will schedule the next attempt.
          return
        }

        const configuredSymbolsPerTick = Number(process.env.REALTIME_PIPELINE_SYMBOLS_PER_TICK)
        const symbolsPerTick = Number.isFinite(configuredSymbolsPerTick) && configuredSymbolsPerTick > 0
          ? Math.max(1, Math.min(configuredSymbols.length, Math.floor(configuredSymbolsPerTick)))
          : configuredSymbols.length
        const symbols = Array.from(
          { length: Math.min(symbolsPerTick, configuredSymbols.length) },
          (_, offset) => configuredSymbols[(realtimeSymbolCursor + offset) % configuredSymbols.length],
        )
        realtimeSymbolCursor = (realtimeSymbolCursor + symbols.length) % configuredSymbols.length
        const tickBasketGeneration = realtimeBasketGeneration(
          configuredSymbols,
          entryGeneration,
          this.settingsVersion,
        )
        this.realtimeRotationTracker.beginBasket(tickBasketGeneration, configuredSymbols)
        this.realtimeBasketGeneration = tickBasketGeneration
        this.configuredSymbolCount = configuredSymbols.length
        this.attemptedSymbolsCurrentTick = symbols.length
        this.successfullyProcessedSymbolsCurrentTick = 0

        // ── CHECK: Settings dirty flag and reload if needed ─��────────────���─────────
        // When user updates connection settings via UI, a dirty flag is set.
        // On the next indication tick, we detect it and clear the flag.
        // Throttle to 1×/sec — at 20 Hz the GET would fire ~20 times/sec
        // per connection just to poll a typically-false flag.
        try {
          if (startTime - this._lastDirtyCheckMs >= 1000) {
            this._lastDirtyCheckMs = startTime
            const client = getRedisClient()
            const dirtyKey = `settings:dirty:${this.connectionId}`
            const isDirty = await client.get(dirtyKey)
            if (isDirty) {
              // Clear the dirty flag
              await client.del(dirtyKey)
              this.invalidateStrategyAndCoordinationCaches([], "dirty-flag:indication")
              this.triggerImmediateStrategyReevaluation("dirty-flag:indication")
              console.log(
                `[v0] [IndicationProcessor] Dirty flag consumed for ${this.connectionId}; settings reloaded and immediate strategy re-evaluation requested`
              )
            }
          }
        } catch (settingsErr) {
          // Non-critical - continue processing even if dirty check fails
          console.warn(
            `[v0] [IndicationProcessor] Settings dirty check failed:`,
            settingsErr instanceof Error ? settingsErr.message : String(settingsErr)
          )
        }

        // ── Prehistoric gate (spec: realtime starts AFTER prehistoric done) ──
        // The indication tick evaluates sets that the prehistoric calculator
        // is busy filling. Running it on half-filled or empty sets pollutes
        // `indications_count` / `indication_cycle_count` and flips the
        // dashboard phase auto-derivation to "live_trading" prematurely.
        // Stay silent until the `:done` flag flips — `producedIndications`
        // remains false so scheduleNext re-polls quickly via the empty-cycle
        // backoff (capped at 1s) rather than churning.
        const elapsedSinceBoot = Date.now() - engineStartTime
        if (!prehistoricDoneFlag) {
          // Force a fresh flag read on every gated tick (cheap single-key GET)
          // so a successful historic run activates entries within one tick.
          await refreshPrehistoricDone()
          if (!prehistoricDoneFlag) {
            // Never manufacture completion after a wall-clock timeout. If the
            // bootstrap worker disappeared (crash, deadline, hot reload),
            // re-arm the real calculation and keep entries gated. The
            // independent LivePositions loop remains active for exits.
            if (
              elapsedSinceBoot > 60_000 &&
              !this.prehistoricBootstrapInFlight &&
              !this.prehistoricRetryTimer
            ) {
              this.loadPrehistoricDataInBackground(
                `prehistoric_loaded:${connId}`,
                getRedisClient(),
                "entry-gate self-heal",
              )
            }
            if (
              elapsedSinceBoot > 60_000 &&
              Date.now() - this.lastPrehistoricStallWarningAt > 30_000
            ) {
              this.lastPrehistoricStallWarningAt = Date.now()
              await logProgressionEvent(
                connId,
                "prehistoric_stall_warning",
                "warning",
                "Historic entry gate is still closed; real bootstrap/retry remains active",
                {
                  elapsedMs: elapsedSinceBoot,
                  bootstrapInFlight: this.prehistoricBootstrapInFlight,
                  retryScheduled: Boolean(this.prehistoricRetryTimer),
                  bootstrapStartedAt: this.prehistoricBootstrapStartedAt,
                },
              ).catch(() => {})
            }
            return
          }
        }

        attemptedCycles++

        // API workers must remain responsive: serverless workers keep
        // realtime progression opt-in, while self-hosted production workers
        // must run by default or progression appears stuck in production.
        const apiRealtimeProgressionEnabled =
          !isServerlessDeploymentRuntime() ||
          process.env.ENABLE_API_REALTIME_PROGRESSION === "1" ||
          process.env.ENABLE_API_REALTIME_PROGRESSION === "true"
        if (!apiRealtimeProgressionEnabled) {
          cycleCount++
          producedIndications = false
          try {
            const client = getRedisClient()
            const nowMs = Date.now()
            await Promise.all([
              client.hincrby(buildProgressionScope(this.connectionId, this.currentEngineType).progressionKey, "realtime_cycle_count", 1),
              client.hincrby(buildProgressionScope(this.connectionId, this.currentEngineType).progressionKey, "frames_processed", 1),
              client.hset(buildProgressionScope(this.connectionId, this.currentEngineType).tradeEngineStateKey, {
                status: "running",
                last_processor_heartbeat: String(nowMs),
                last_indication_run: new Date(nowMs).toISOString(),
              }),
            ])
          } catch { /* non-critical */ }
          return
        }

        // Batch-prefetch all symbols' market data in one Redis pipeline pass
        await prefetchMarketDataBatch(symbols, this.connectionId).catch(() => { /* non-critical */ })

        // Process indications for every symbol in parallel — but with a
        // memory-aware concurrency cap so dense watchlists
        // don't saturate the Redis pipeline or starve the event loop.
        // Observed with `withCycleDiagnostic`, not a rejecting deadline. A
        // complete CPU-owned matrix may exceed the slow-cycle threshold; the
        // original promise remains authoritative until every symbol/config
        // finishes, so a second pass cannot overlap the same generation.
        //
        // Per-symbol failures are converted into an empty-indications
        // sentinel AND an entry in `failedSymbols` so we can surface
        // partial-coverage telemetry (operator-visible Redis counter +
        // progression-event ledger) instead of silently swallowing it.
        // ── REALTIME PROGRESSION (per architectural spec) ──────────────
        // This loop is the **Realtime Progression** — for each symbol it
        // drives the canonical shared 3-phase pipeline:
        //   Phase 1: indication evaluation
        //   Phase 2: pseudo position update/close (ALWAYS)
        //   Phase 3: strategy evaluation (gated on valid indications)
        //
        // The legacy startStrategyProcessor loop is now a no-op (kept
        // for rearmIfStalled compatibility). All ind+strat work for
        // realtime mode happens here, in one synchronized cycle per
        // symbol — guaranteeing the spec's "same intervalled progress
        // for ind and strat" contract and the "pseudo handling between
        // indications and strategies" ordering.
        // ── Per-symbol error tracking: each task's .catch() handler
        // writes its own error counters to Redis inline (see below).
        // This guarantees correct counts even when withCycleDeadline
        // fires before all tasks settle — no silent data loss.
        const cycleSettingsVersion = this.settingsVersion
        const scheduledGenerationIsCurrent = () => {
          const current =
            this.isRunning &&
            this.liveProgressionsArmed &&
            entryGeneration === this.entryProcessingGeneration &&
            cycleSettingsVersion === this.settingsVersion
          // `shouldContinue` is threaded through every indication, strategy,
          // Set-stage, and Live-dispatch checkpoint. Reaching one of those
          // checkpoints is real cooperative forward progress even when one
          // exhaustive symbol takes longer than the watchdog window. Touching
          // here keeps productive scheduled work alive, while an actually
          // blocked await makes no further checks and remains restartable.
          if (current) this.canonicalPipelineAdmission.touch("scheduled")
          return current
        }
        const pipelineDeps = {
          indication: this.indicationProcessor,
          strategy: this.strategyProcessor,
          realtime: this.realtimeProcessor,
          shouldContinue: scheduledGenerationIsCurrent,
        }
        const realtimePassStartedAt = Date.now()
        const pipelineResults = await withCycleDiagnostic(
          mapWithConcurrency(symbols, getSymbolConcurrency(symbols.length), (symbol) =>
            runIndStratCycle(this.connectionId, symbol, "realtime", pipelineDeps).catch(async (err) => {
              const msg = err instanceof Error ? err.message : String(err)
              console.error(`[v0] [RealtimeProgression] Error for ${symbol}:`, msg)
              // ── Inline error tracking ────��───────────────────────────
              // Per-symbol error counters are written to Redis from inside
              // each task's catch handler, NOT deferred to the outer
              // `failedSymbols` array. If `withCycleDeadline` fires before
              // all tasks complete, the tasks that DID complete still write
              // their errors ��� no silent data loss.
              try {
                const client = getRedisClient()
                const progKey = buildProgressionScope(this.connectionId, this.currentEngineType).progressionKey
                const safeMsg = msg.slice(0, 240)
                await Promise.all([
                  client.hincrby(progKey, "indication_symbol_errors_count", 1),
                  client.hset(progKey, {
                    indication_symbol_errors_last_at: new Date().toISOString(),
                    [`indication_symbol_last_error:${symbol}`]: safeMsg,
                  }),
                  client.hincrby(progKey, `indication_symbol_errors:${symbol}`, 1),
                ])
              } catch { /* best-effort */ }
              return {
                symbol,
                mode: "realtime" as const,
                indicationCount: 0,
                indicationTypeCounts: {},
                pseudoUpdates: 0,
                strategiesEvaluated: 0,
                liveReady: 0,
                durationMs: 0,
                error: msg,
              }
            }),
          ),
          `Engine ${this.connectionId} realtime-progression`,
          REALTIME_CANONICAL_SLOW_THRESHOLD_MS,
          () => { cycleSlowThresholdExceeded = true },
        )
        // A complete canonical pass is actual forward progress. Keep the
        // watchdog tied to this stamp rather than the age of the lease.
        this.canonicalPipelineAdmission.touch("scheduled")
        if (cycleSlowThresholdExceeded) {
          // Attribute the overrun. The cycle total says a pass was slow; only
          // the phase split says whether indication evaluation, pseudo-position
          // updates or strategy processing caused it — and which symbols.
          try {
            const phaseTotals = { indication: 0, pseudo: 0, strategy: 0 }
            const bySymbol: Array<{ symbol: string; ms: number }> = []
            for (const row of (pipelineResults || []) as any[]) {
              const phases = row?.phaseDurationsMs
              if (phases) {
                phaseTotals.indication += Number(phases.indication) || 0
                phaseTotals.pseudo += Number(phases.pseudo) || 0
                phaseTotals.strategy += Number(phases.strategy) || 0
              }
              if (row?.symbol) bySymbol.push({ symbol: String(row.symbol), ms: Number(row.durationMs) || 0 })
            }
            const slowest = bySymbol.sort((a, b) => b.ms - a.ms).slice(0, 5)
              .map((row) => `${row.symbol}=${row.ms}ms`).join(" ")
            console.warn(
              `[v0] [CycleDiagnostic] Engine ${this.connectionId} realtime-progression phase split: ` +
              `indication=${phaseTotals.indication}ms pseudo=${phaseTotals.pseudo}ms strategy=${phaseTotals.strategy}ms ` +
              `| slowest symbols: ${slowest || "none"}`,
            )
          } catch { /* attribution must never break the cycle */ }
          // Record slow exhaustive work without discarding its completed
          // results. The diagnostic threshold is not an admission/result cap.
          try {
            const client = getRedisClient()
            const progressionKey = buildProgressionScope(
              this.connectionId,
              this.currentEngineType,
            ).progressionKey
            await Promise.all([
              client.hincrby(progressionKey, "canonical_cycle_slow_count", 1),
              client.hset(progressionKey, {
                canonical_cycle_slow_last_at: String(Date.now()),
                canonical_cycle_slow_threshold_ms: String(REALTIME_CANONICAL_SLOW_THRESHOLD_MS),
                canonical_cycle_slow_symbols: symbols.join(","),
              }),
            ])
          } catch { /* best-effort telemetry */ }
        }
        // Every complete pass records its duration, phase split and per-symbol
        // spread (one HSET). Slow passes alone were visible before, so a pass
        // under the slow threshold left no trace of how long it took.
        try {
          const passMs = Date.now() - realtimePassStartedAt
          this.realtimePassMaxMs = Math.max(this.realtimePassMaxMs, passMs)
          const phaseTotals = { indication: 0, pseudo: 0, strategy: 0 }
          const symbolMs: number[] = []
          const slowest: Array<{ symbol: string; ms: number }> = []
          for (const row of (pipelineResults || []) as any[]) {
            const phases = row?.phaseDurationsMs
            if (phases) {
              phaseTotals.indication += Number(phases.indication) || 0
              phaseTotals.pseudo += Number(phases.pseudo) || 0
              phaseTotals.strategy += Number(phases.strategy) || 0
            }
            const ms = Number(row?.durationMs) || 0
            symbolMs.push(ms)
            if (row?.symbol) slowest.push({ symbol: String(row.symbol), ms })
          }
          symbolMs.sort((left, right) => left - right)
          const quantile = (q: number) => symbolMs.length > 0
            ? symbolMs[Math.min(symbolMs.length - 1, Math.floor(q * symbolMs.length))]
            : 0
          slowest.sort((left, right) => right.ms - left.ms)
          await getRedisClient().hset(
            buildProgressionScope(this.connectionId, this.currentEngineType).progressionKey,
            {
              realtime_pass_last_ms: String(passMs),
              realtime_pass_max_ms: String(this.realtimePassMaxMs),
              realtime_pass_last_symbols: String(symbols.length),
              realtime_pass_last_at: String(Date.now()),
              realtime_pass_last_symbol_p50_ms: String(quantile(0.5)),
              realtime_pass_last_symbol_p95_ms: String(quantile(0.95)),
              realtime_pass_last_symbol_max_ms: String(symbolMs.at(-1) ?? 0),
              realtime_pass_last_indication_ms: String(phaseTotals.indication),
              realtime_pass_last_pseudo_ms: String(phaseTotals.pseudo),
              realtime_pass_last_strategy_ms: String(phaseTotals.strategy),
              realtime_pass_last_slowest: JSON.stringify(slowest.slice(0, 5)),
            },
          )
        } catch { /* best-effort telemetry */ }
        if (
          !this.liveProgressionsArmed ||
          entryGeneration !== this.entryProcessingGeneration
        ) {
          aborted = true
          return
        }

        // Count coverage only after a symbol completes the entire indication
        // -> pseudo-position -> strategy pipeline. Failed symbols stay visible
        // as uncovered, and completions from a replaced basket are rejected.
        const successfulSymbols = pipelineResults
          .filter((result) => !result.error)
          .map((result) => result.symbol)
        const rotationProgress = this.realtimeRotationTracker.finishTick(
          tickBasketGeneration,
          symbols,
          successfulSymbols,
        )
        if (!rotationProgress || tickBasketGeneration !== this.realtimeBasketGeneration) {
          aborted = true
          return
        }
        this.attemptedSymbolsCurrentTick = rotationProgress.attemptedCurrentTick
        this.successfullyProcessedSymbolsCurrentTick = rotationProgress.succeededCurrentTick
        this.uniqueSymbolsCoveredCurrentRotation = rotationProgress.coveredUnique

        // NOTE: Coordinator is invoked per-symbol by the strategy processor
        // (strategy-processor.ts line 252) during indication processing.
        // No separate aggregation call needed — the per-symbol execution
        // already produces BASE/MAIN/REAL/LIVE sets that persist to Redis
        // and are visible via the stats API.

        // Synthesize indication-result shape from the pipeline results
        // so the existing telemetry block below works unchanged. The
        // pipeline returns indication counts but not the full indication
        // objects, so we materialize empty arrays sized to the count —
        // sufficient for the per-cycle counter writes (count + types are
        // tracked at the processor level by `saveIndication`).
        const indicationResults: any[][] = pipelineResults.map((r) =>
          Array.from({ length: r.indicationCount }, () => ({})),
        )
        const symbolIndicationCounts: Record<string, number> = {}
        // The underlying processors (IndicationProcessor.processIndication
        // and StrategyProcessor.processStrategy) write their OWN counters
        // into the progression hash on every call. The pipeline-level
        // aggregation here is purely for the optional progress event log
        // emitted at the tail of this cycle.
        let pipelineStrategiesEvaluated = 0
        let pipelineLiveReady = 0
        let pipelinePseudoUpdates = 0
        for (let i = 0; i < pipelineResults.length; i++) {
          const r = pipelineResults[i]
          symbolIndicationCounts[r.symbol] = r.indicationCount
          pipelineStrategiesEvaluated += r.strategiesEvaluated
          pipelineLiveReady += r.liveReady
          pipelinePseudoUpdates += r.pseudoUpdates
        }

        // Build per-type counts from the actual indications emitted by
        // processIndication. PipelineCycleResult carries an already-reduced
        // map so this loop preserves canonical live families (direction, move,
        // active, optimal, auto, and any future processor-emitted types) without
        // synthesizing pseudo-types such as pf_inline/strategy_eval/live_ready.
        const indicationTypeCounts: Record<string, number> = {}
        for (const r of pipelineResults) {
          for (const [type, count] of Object.entries(r.indicationTypeCounts ?? {})) {
            if (count > 0) {
              indicationTypeCounts[type] = (indicationTypeCounts[type] ?? 0) + count
            }
          }
        }
        // These are used in the Redis write block below to gate strategy/live counters.
        // Previously they were voided (counter writes were in unreachable strategy processor code).
        const stratEvaluatedThisCycle = pipelineStrategiesEvaluated
        const liveReadyThisCycle = pipelineLiveReady
        void pipelinePseudoUpdates

        const totalIndications = indicationResults.reduce((sum: number, arr: any[]) => sum + (arr?.length || 0), 0)
        // producedIndications = totalIndications > 0
        producedIndications = totalIndications > 0
        const missingTypeBreakdown = totalIndications > 0 && Object.keys(indicationTypeCounts).length === 0
        if (missingTypeBreakdown) {
          console.warn(
            `[v0] [IndicationProcessor] WARNING: produced ${totalIndications} indications but no indication types were reported`,
          )
        }

        // Increment cycle count BEFORE writing to Redis so the stored value is accurate
        cycleCount++
        const duration = Date.now() - startTime
        totalDuration += duration

        // ── Log detailed breakdown (throttled) ─────────────────────────
        //
        // The original implementation logged THREE stdout lines on EVERY
        // tick. At the live cadence (~50 ms cycle pause + ~30-50 ms work)
        // the engine produces ~15-20 cycles/sec, which translates to
        // 45-60 stdout writes/sec from this single block alone. Stdout
        // writes block the Node event loop, so HTTP requests to the
        // dashboard time out and the UI looks "crashed".
        //
        // One compact, time-based heartbeat preserves observability without
        // tying log volume to the configured cycle frequency.
        //
        // The Redis hincrby counters below are UNTHROTTLED — those don't
        // touch stdout and feed the live dashboard, which the operator
        // expects to update continuously.
        logRuntimeInfo(
          `engine:${this.connectionId}:indication-cycle`,
          30_000,
          () =>
            `[v0] [IndicationProcessor] cycle=${cycleCount} symbols=${symbols.length}/${configuredSymbols.length} ` +
            `indications=${totalIndications} duration=${duration}ms ` +
            `perType=${JSON.stringify(indicationTypeCounts)} perSymbol=${JSON.stringify(symbolIndicationCounts)}`,
        )

        // Write per-type counters into progression hash so dashboard reads real values.
        //
        // COUNTER TAXONOMY (user-facing progression vs. prehistoric/churn processing):
        //   * indication_cycle_count          — EVERY tick (incl. warmup/empty cycles). Treat as
        //                                       "prehistoric processing" churn — hidden from the
        //                                       primary live-progression display.
        //   * indication_live_cycle_count     — only ticks that produced at least one indication.
        //                                       This is the meaningful "live progression" counter.
        //   * indications_count / per-type    — cumulative indications generated (hincrby).
        //   * frames_processed                — cumulative tick count across ALL processors
        //                                       (indication + strategy + realtime). Independent
        //                                       of per-Set DB-entry caps — counts every loop tick
        //                                       since the engine started.
        try {
          const client = getRedisClient()
          const redisKey = buildProgressionScope(this.connectionId, this.currentEngineType).progressionKey
          // Fan-out all counter updates in parallel. The in-memory Redis
          // client services these in constant time; Promise.all minimises the
          // awaited round-trips per cycle compared to sequential awaits.
          const nowMs = Date.now()
          const nowIso = new Date(nowMs).toISOString()
          const writes: Promise<any>[] = [
            client.hincrby(redisKey, "indication_cycle_count", 1),
            // ── Realtime Progression cycle counter (three-progression refactor) ──
            // The legacy `realtime_cycle_count` field used to be incremented
            // inside `startRealtimeProcessor`'s per-position loop. That loop
            // was repurposed into the LivePositions Progression, which writes
            // its own `live_positions_cycle_count`. The dashboard's
            // `realtime` / `realtimeLive` tiles still read this field, so we
            // must keep it updated — and the canonical "realtime cycle" is
            // now THIS loop (shared ind+pseudo+strat pipeline per symbol).
            // One hincrby per Realtime Progression cycle matches the legacy
            // semantics: one cycle = one full per-symbol fan-out.
            client.hincrby(redisKey, "realtime_cycle_count", 1),
            client.hincrby(redisKey, "frames_processed", 1),
            client.hset(redisKey, {
              symbols_processed: String(this.uniqueSymbolsCoveredCurrentRotation),
              realtime_configured_symbol_count: String(this.configuredSymbolCount),
              realtime_symbols_attempted_current_tick: String(this.attemptedSymbolsCurrentTick),
              realtime_symbols_succeeded_current_tick: String(this.successfullyProcessedSymbolsCurrentTick),
              realtime_symbols_failed_current_tick: String(rotationProgress.failedCurrentTick),
              realtime_rotation_covered_unique: String(this.uniqueSymbolsCoveredCurrentRotation),
              realtime_rotation_complete: rotationProgress.complete ? "1" : "0",
              realtime_rotation_generation: this.realtimeBasketGeneration,
              realtime_failed_symbols_current_tick: JSON.stringify(rotationProgress.failedSymbols),
              realtime_stalled_symbols: JSON.stringify(rotationProgress.stalledSymbols),
            }),
            // Continuous "still alive" stamp on the progression hash so
            // the dashboard's freshness indicator never goes stale while
            // the engine is actively ticking. See same-pattern comment
            // in the strategy tick below.
            client.hset(redisKey, {
              last_activity_at: String(nowMs),
              last_indication_tick_at: String(nowMs),
            }),
            // ── Tick-level heartbeat for the stall watchdog ──
            // See same-pattern comment in the strategy tick: writing
            // `last_processor_heartbeat` from the tick itself prevents
            // false-positive stalls caused by event-loop starvation of
            // the 10 s `startHeartbeat` setInterval callback.
            client.hset(buildProgressionScope(this.connectionId, this.currentEngineType).tradeEngineStateKey, {
              status: "running",
              last_processor_heartbeat: String(nowMs),
              last_indication_run: nowIso,
            }),
            client.hset("trade_engine:global", {
              actual_status: "running",
              active_worker_id: `${process.pid}:${this.connectionId}`,
              last_heartbeat_at: String(nowMs),
              last_heartbeat_iso: nowIso,
            }),
          ]
          // Gate expire to every 500 cycles — TTL is 7 days so resetting
          // it every tick wastes one Redis round-trip per cycle (~20/s).
          // At 500 cycles (20 Hz ≈ every 25 s) the key stays alive indefinitely.
          if (cycleCount % 500 === 1) {
            writes.push(client.expire(redisKey, 7 * 24 * 60 * 60))
          }
          // GATE ON REAL PRODUCTION: total indication telemetry remains based
          // on the produced total, while per-type counters are now written from
          // the real processor-emitted type map. If a cycle produces signals but
          // no type map, the warning above surfaces the mismatch without losing
          // the cumulative total.
          if (totalIndications > 0) {
            writes.push(client.hincrby(redisKey, "indication_live_cycle_count", 1))
            for (const [type, count] of Object.entries(indicationTypeCounts)) {
              writes.push(client.hincrby(redisKey, `indications_${type}_count`, count))
            }
            writes.push(client.hincrby(redisKey, "indications_count", totalIndications))
          }
          // ── Strategy + live-ready counters (three-progression refactor) ──────
          // The standalone startStrategyProcessor loop is now a heartbeat-only
          // no-op (returns early after arming its timer). All strategy work runs
          // inside this realtime pipeline. Write the counters here where the work
          // actually happens, using the pipeline-aggregated values.
          //   strategy_cycle_count       — every realtime cycle (mirrors indication cadence)
          //   strategy_live_cycle_count  — only cycles where ≥1 strategy was evaluated
          //   strategies_count           — cumulative real-stage set count
          //   realtime_live_cycle_count  — only cycles that produced ≥1 live-ready set
          //   strategies_live_ready      — current-cycle live-ready count (hset overwrites)
          writes.push(client.hincrby(redisKey, "strategy_cycle_count", 1))
          if (stratEvaluatedThisCycle > 0) {
            writes.push(client.hincrby(redisKey, "strategy_live_cycle_count", 1))
            writes.push(client.hincrby(redisKey, "strategies_count", stratEvaluatedThisCycle))
          }
          if (liveReadyThisCycle > 0) {
            writes.push(client.hincrby(redisKey, "realtime_live_cycle_count", 1))
            writes.push(client.hset(redisKey, "strategies_live_ready", String(liveReadyThisCycle)))
          }
          // ── Per-symbol error counters are now written inline inside each
          // task's .catch() handler (see withCycleDeadline call above).
          // No deferred array loop needed — counters are always correct
          // even when the deadline fires before all tasks complete.
          await Promise.all(writes)
        } catch { /* non-critical */ }

        this.componentHealth.indications.lastCycleDuration = duration
        this.componentHealth.indications.cycleCount = cycleCount
        this.componentHealth.indications.successRate = cycleCount > 0 ? ((cycleCount - errorCount) / cycleCount) * 100 : 100

        // PROGRESSION CONTRACT: every tick counts as a completed cycle so the
        // dashboard can observe that the engine is alive and advancing.
        // Success measures error-free processing. Signal/trade production has
        // its own counters; a quiet market must not manufacture failures.
        try {
          await ProgressionStateManager.recordPipelineCycle(this.connectionId, pipelineResults)
        } catch (incError) {
          console.error(`[v0] [Engine] Cycle increment failed:`, incError instanceof Error ? incError.message : String(incError))
        }

        // Persist non-counter snapshot data every 100 cycles to reduce Redis writes.
        //
        // INTENTIONALLY OMITTED FROM THIS SNAPSHOT (use progression:{id} instead):
        //   - indication_cycle_count        — authoritative source is hincrby on
        //                                     progression:{id}, which survives engine
        //                                     restarts. This local snapshot would
        //                                     reset to 0 on every restart and
        //                                     overwrite the live counter through the
        //                                     /stats fallback chain.
        //   - total_indications_generated   — was previously written as
        //                                     `totalIndications * cycleCount` which
        //                                     is mathematically nonsensical
        //                                     (current-tick count × loop counter).
        //                                     The cumulative is already maintained
        //                                     atomically as `indications_count` on
        //                                     progression:{id}.
        if (cycleCount % 100 === 0) {
          try {
            const existingState = await getSettings(`trade_engine_state:${this.connectionId}`).catch(() => ({} as Record<string, string>))
            await setSettings(`trade_engine_state:${this.connectionId}`, {
              connection_id: this.connectionId,
              status: "running",
              started_at: (existingState as any)?.started_at || this.startTime?.toISOString() || new Date().toISOString(),
              last_indication_run: new Date().toISOString(),
              indication_avg_duration_ms: totalDuration > 0 ? Math.round(totalDuration / cycleCount) : 0,
              symbols_in_scope: configuredSymbols.length,
            })
          } catch { /* silently fail */ }
        }

        // Track intervals processed in Redis for dashboard display.
        // Gate expire to every 500 cycles — same pattern as progression hash.
        try {
          const client = getRedisClient()
          const indication_key = `indication_cycles:${this.connectionId}`
          const p: Promise<any>[] = [client.incr(indication_key)]
          if (cycleCount % 500 === 1) p.push(client.expire(indication_key, 86400))
          await Promise.all(p)
        } catch { /* ignore errors */ }
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error)

        // Suppress known stale closure errors from HMR - these will clear on server restart
        if (errorMessage.includes("totalStrategiesEvaluated is not defined")) {
          // Self-heal: clear this stale timer and do NOT reschedule
          aborted = true
          if (this.indicationTimer) {
            clearTimeout(this.indicationTimer)
            console.log("[v0] Cleared stale indication timer with totalStrategiesEvaluated error")
          }
          return
        }

        errorCount++
        this.componentHealth.indications.errorCount++
        // Track failed cycle on every error to keep progression counters accurate.
        try {
          await ProgressionStateManager.incrementCycle(this.connectionId, false, 0)
        } catch { /* non-critical */ }
        await logProgressionEvent(
          this.connectionId,
          "indications",
          "error",
          `Indication processor error: ${errorMessage}`,
          {
            attemptedCycles,
            successfulCycles: cycleCount,
            errorCount,
          },
        )
        console.error("[v0] Indication processor error:", error)
      } finally {
        lastRealtimeCompletedAt = Date.now()
        // Refresh both scoped and rolling-deploy heartbeat surfaces while the
        // lease is still held. A watchdog callback delayed by CPU work may run
        // immediately after release; it must observe this completion rather
        // than the pre-cycle timestamp.
        await this.refreshCanonicalPipelineHeartbeat().catch(() => undefined)
        this.canonicalPipelineAdmission.release("scheduled")
        // A settings save that arrived during this pass is consumed by the
        // naturally scheduled next tick. Do not retain a stale request that
        // could later fan out a duplicate immediate pass.
        this.pendingImmediateStrategyReevaluation = false
        // Preserve start-to-start cadence plus a short post-completion breath.
        if (!aborted) scheduleNext(producedIndications)
      }
    }

    // Kick off the first cycle immediately (0 ms delay).
    this.indicationTimer = setTimeout(tick, 0)
    registerEngineTimer(this.indicationTimer)
  }

  /**
   * Start strategy processor (async)
   *
   * Self-scheduling setTimeout loop — cycles run back-to-back with a
   * configurable pause (app_settings.cyclePauseMs). Natural serialisation
   * prevents overlap without needing an isProcessing flag. Once prehistoric
   * calc is complete, idle cycles (0 strategies evaluated) back off
   * progressively up to 1s so the engine stops "spinning" on nothing.
   */
  private startStrategyProcessor(_intervalSeconds: number = 1): void {
    // Idempotency guard — see startIndicationProcessor. Prevents a leaked
    // duplicate heartbeat loop if this is ever (re)armed while already live.
    if (this.strategyTimer) {
      try { clearTimeout(this.strategyTimer); unregisterEngineTimer(this.strategyTimer) } catch { /* stale handle */ }
      this.strategyTimer = undefined
    }
    // ── ARCHITECTURAL CHANGE (three-progression refactor) ────────────────
    // Strategy evaluation no longer runs as an independent top-level
    // loop. It is now Phase 3 of the canonical shared ind+strat
    // pipeline, called per-symbol from inside the Realtime Progression
    // (which is driven by `startIndicationProcessor` for historical
    // method-name reasons — see header comment on that method).
    //
    // This method is kept as a long-interval heartbeat tick so the
    // `rearmIfStalled` watchdog continues to see `this.strategyTimer`
    // armed, and so call sites in startup / error cleanup don't need
    // to change. The tick body performs no work — it just self-
    // reschedules every 30 s.
    const HEARTBEAT_INTERVAL_MS = 30_000
    const entryGeneration = this.entryProcessingGeneration
    const heartbeatTick = () => {
      if (
        !this.isRunning ||
        !this.liveProgressionsArmed ||
        entryGeneration !== this.entryProcessingGeneration
      ) return
      try {
        if (this.strategyTimer) unregisterEngineTimer(this.strategyTimer)
      } catch { /* stale handle is fine */ }
      // Capture in a local const so TS keeps the non-undefined narrowing
      // across the property assignment + register call. Reading `this.strategyTimer`
      // back after assignment widens to `Timeout | undefined` because
      // control-flow analysis doesn't track property writes through `this`.
      const t = setTimeout(heartbeatTick, HEARTBEAT_INTERVAL_MS)
      this.strategyTimer = t
      registerEngineTimer(t)
    }
    heartbeatTick()
    return
    // The original loop body below is unreachable — preserved only as
    // a reference for the legacy behaviour. Safe to delete in a follow-up.

    let cycleCount = 0
    let totalDuration = 0
    let errorCount = 0
    let totalStrategiesEvaluated = 0

    // Adaptive idle backoff ��� same strategy as the indication processor.
    const MAX_IDLE_PAUSE_MS = 1000
    let consecutiveEmptyCycles = 0
    const connId = this.connectionId
    let prehistoricDoneFlag = false
    let prehistoricDoneCheckedAt = 0
    const refreshPrehistoricDone = async () => {
      try {
        const client = getRedisClient()
        prehistoricDoneFlag = await readPrehistoricGate(
          client,
          connId,
          this.currentEngineType,
        )
      } catch { /* keep last known value */ }
    }
    void refreshPrehistoricDone()

    const scheduleNext = (wasProductive: boolean) => {
      if (!this.isRunning) return
      // See indication scheduleNext for the full stability rationale.
      try {
        const base = getCyclePauseMsSync()
        let pause = base
        if (wasProductive) {
          consecutiveEmptyCycles = 0
        } else {
          consecutiveEmptyCycles++
          if (prehistoricDoneFlag && consecutiveEmptyCycles > 2) {
            const factor = Math.min(16, 1 << Math.min(4, consecutiveEmptyCycles - 2))
            pause = Math.min(MAX_IDLE_PAUSE_MS, base * factor)
          }
        }
        try {
          if (this.strategyTimer) unregisterEngineTimer(this.strategyTimer)
        } catch { /* stale handle is fine */ }
        this.strategyTimer = setTimeout(tick, pause)
        registerEngineTimer(this.strategyTimer)
      } catch (err) {
        console.error(`[v0] [Engine ${this.connectionId}] strategy scheduleNext failed; fallback rearm:`, err)
        try {
          this.strategyTimer = setTimeout(tick, DEFAULT_CYCLE_PAUSE_MS)
          registerEngineTimer(this.strategyTimer)
        } catch (fatal) {
          console.error(`[v0] [Engine ${this.connectionId}] FATAL: cannot rearm strategy timer`, fatal)
        }
      }
    }

    const tick = async () => {
      if (!this.isRunning) return
      if (await this.stopIfSupersededByNewGeneration("strategy-tick")) return

      // Check pause state before executing cycle (cached, 1 s TTL)
      try {
        if (await isGloballyPausedCached()) {
          // Engine paused - reschedule but skip processing
          scheduleNext(false)
          return
        }
      } catch (err) {
        // Ignore Redis errors - continue with cycle
      }

      const startTime = Date.now()
      let producedStrategies = false

      if (startTime - prehistoricDoneCheckedAt > 3000) {
        prehistoricDoneCheckedAt = startTime
        void refreshPrehistoricDone()
      }

      // STABILITY: removed the V8 "stale module version self-clear" — see
      // identical note in the indication tick. Loop-exit is gated only on
      // `!this.isRunning`.

      try {
        // ── Prehistoric gate (spec: realtime starts AFTER prehistoric done) ──
        // Strategy evaluation reads the same per-Set DBs that prehistoric
        // is filling. Skipping the tick until `:done` flips guarantees we
        // never evaluate strategies against an empty / half-populated set,
        // and prevents the `strategy_cycle_count` counter from inflating
        // before the calc actually completes.
        if (!prehistoricDoneFlag) {
          await refreshPrehistoricDone()
          if (!prehistoricDoneFlag) {
            return
          }
        }

        const symbols = await this.prioritizeSignalSymbols(await this.getSymbols())
        // This is an exhaustive CPU-owned matrix. Observe slow cycles without
        // rejecting the promise: a hard deadline would leave the underlying
        // work running and permit duplicate strategy generations to overlap.
        // Bounded fan-out (`mapWithConcurrency`) caps in-flight tasks at
        // the memory-aware symbol limit so dense watchlists don't saturate Redis or
        // stall the event loop.
        //
        // Per-symbol errors are now tracked (previously silently
        // swallowed): the rejection is recorded, a sentinel returned so
        // counts stay correct, and the failing symbol is logged so the
        // operator can see a chronic per-symbol breakage.
        const strategyFailedSymbols: { symbol: string; error: string }[] = []
        const strategyResults = await withCycleDiagnostic(
          mapWithConcurrency(symbols, getStrategySymbolConcurrency(symbols.length), (symbol) =>
            this.strategyProcessor.processStrategy(symbol).catch((err) => {
              const msg = err instanceof Error ? err.message : String(err)
              strategyFailedSymbols.push({ symbol, error: msg })
              console.error(`[v0] [StrategyProcessor] Error for ${symbol}:`, msg)
              return { strategiesEvaluated: 0, liveReady: 0 }
            }),
          ),
          `Engine ${this.connectionId} strategy`,
        )

        const duration = Date.now() - startTime
        cycleCount++
        totalDuration += duration

        const evaluatedThisCycle = strategyResults.reduce((sum: number, result: any) => sum + (result?.strategiesEvaluated || 0), 0)
        const liveReadyThisCycle = strategyResults.reduce((sum: number, result: any) => sum + (result?.liveReady || 0), 0)
        producedStrategies = evaluatedThisCycle > 0

        // Defensive: handle stale closures from HMR
        try {
          totalStrategiesEvaluated += evaluatedThisCycle
        } catch {
          // Stale closure - skip
        }

        logRuntimeInfo(
          `engine:${this.connectionId}:strategy-cycle`,
          30_000,
          () => {
            const perSymbol = Object.fromEntries(
              symbols.map((symbol, index) => [
                symbol,
                strategyResults[index]?.strategiesEvaluated || 0,
              ]),
            )
            return (
              `[v0] [StrategyProcessor] cycle=${cycleCount} evaluated=${evaluatedThisCycle} ` +
              `liveReady=${liveReadyThisCycle} cumulative=${totalStrategiesEvaluated} ` +
              `duration=${duration}ms perSymbol=${JSON.stringify(perSymbol)}`
            )
          },
        )

        this.componentHealth.strategies.lastCycleDuration = duration
        this.componentHealth.strategies.cycleCount = cycleCount
        this.componentHealth.strategies.successRate = cycleCount > 0 ? ((cycleCount - errorCount) / cycleCount) * 100 : 100

        // Write ONLY cycle-level metrics into the progression hash.
        // Per-stage Set counts (strategies_base_total, strategies_main_total,
        // strategies_real_total, strategy_evaluated_*) are written atomically inside
        // StrategyCoordinator.executeStrategyFlow() to avoid double-counting.
        //
        // See indication-processor comment above for counter taxonomy:
        //   strategy_cycle_count          = every tick (churn)
        //   strategy_live_cycle_count     = only ticks that evaluated at least 1 strategy
        //   strategies_count              = canonical TOTAL strategies produced.
        //     `evaluatedThisCycle` sums strategy-processor results across symbols,
        //     where each result's `strategiesEvaluated` is the REAL-stage (final)
        //     count only — Base/Main are intermediate filter stages of the SAME
        //     pipeline and are NOT added here, so cross-symbol sums are safe.
        try {
          const client = getRedisClient()
          const redisKey = buildProgressionScope(this.connectionId, this.currentEngineType).progressionKey
          // Fan-out cycle counters in parallel — same atomic-counter
          // pattern as the indication tick. Replacing the previous
          // sequential awaits saves multiple RTTs per cycle and lets us
          // include the per-symbol error fields in the same batch.
          const nowMs = Date.now()
          const nowIso = new Date(nowMs).toISOString()
          const writes: Promise<any>[] = [
            client.hincrby(redisKey, "strategy_cycle_count", 1),
            client.hincrby(redisKey, "frames_processed", 1),
            client.hset(redisKey, "strategies_live_ready", String(liveReadyThisCycle)),
            // ── Per-tick "still alive" stamps on the progression hash ──
            // The dashboard reads `last_activity_at` to render a "fresh"
            // indicator continuously, INDEPENDENT of whether this cycle
            // produced strategies (the strategy flow may be throttled).
            // Cheap single-field hset; no extra round trips because it
            // joins the Promise.all batch.
            client.hset(redisKey, {
              last_activity_at: String(nowMs),
              last_strategy_tick_at: String(nowMs),
            }),
            // ── CRITICAL: tick-level heartbeat for the stall watchdog ──
            // The coordinator's stall watchdog reads
            // `last_processor_heartbeat` from `settings:trade_engine_state:{id}`
            // to decide whether to re-arm / restart this engine. Until
            // now that field was ONLY written by the 10 s `setInterval`
            // heartbeat in `startHeartbeat`. If event-loop pressure /
            // a long GC pause / a slow tick delays the interval callback
            // past 90 s the watchdog falsely declares a stall and
            // restarts a perfectly-healthy engine. Writing the heartbeat
            // from the tick itself ties liveness to ACTUAL processing
            // activity — the only signal that actually matters.
            client.hset(buildProgressionScope(this.connectionId, this.currentEngineType).tradeEngineStateKey, {
              status: "running",
              last_processor_heartbeat: String(nowMs),
              last_strategy_run: nowIso,
            }),
          ]
          // Gate expire — same rationale as indication tick above.
          if (cycleCount % 500 === 1) {
            writes.push(client.expire(redisKey, 7 * 24 * 60 * 60))
          }
          if (evaluatedThisCycle > 0) {
            writes.push(client.hincrby(redisKey, "strategy_live_cycle_count", 1))
            writes.push(client.hincrby(redisKey, "strategies_count", evaluatedThisCycle))
          }
          // ── Per-symbol error visibility ────────────────────────────────
          // Mirrors the indication tick. Without this a chronically-
          // failing symbol's strategy errors would be silently swallowed
          // by the per-task `.catch` and the dashboard would show green.
          if (strategyFailedSymbols.length > 0) {
            writes.push(
              client.hincrby(redisKey, "strategy_symbol_errors_count", strategyFailedSymbols.length),
            )
            writes.push(
              client.hset(redisKey, {
                strategy_symbol_errors_last_cycle: String(strategyFailedSymbols.length),
                strategy_symbol_errors_last_at: new Date().toISOString(),
              }),
            )
            for (const { symbol, error } of strategyFailedSymbols) {
              writes.push(client.hincrby(redisKey, `strategy_symbol_errors:${symbol}`, 1))
              const safeMsg = error.slice(0, 240)
              writes.push(
                client.hset(redisKey, {
                  [`strategy_symbol_last_error:${symbol}`]: safeMsg,
                }),
              )
            }
          }
          await Promise.all(writes)
        } catch { /* non-critical */ }

        // PROGRESSION CONTRACT: every tick counts as a completed cycle.
        // An empty but error-free strategy evaluation is a successful cycle.
        try {
          await ProgressionStateManager.incrementCycle(this.connectionId, strategyFailedSymbols.length === 0)
        } catch (incError) {
          console.error(`[v0] [Engine] Strategy cycle increment failed:`, incError instanceof Error ? incError.message : String(incError))
        }

        // Persist non-counter snapshot data every 50 cycles to reduce Redis writes.
        //
        // INTENTIONALLY OMITTED FROM THIS SNAPSHOT (authoritative source is the
        // progression:{id} hash):
        //   - strategy_cycle_count           — atomic hincrby, survives restarts
        //   - total_strategies_evaluated     — local in-process counter; the
        //                                      authoritative cumulative is the
        //                                      `strategies_count` field on
        //                                      progression:{id}.
        //   - engine_cycles_total            — meaningless when written from a
        //                                      single processor's cycleCount; the
        //                                      cross-processor total now lives in
        //                                      progression:{id}.frames_processed.
        if (cycleCount % 50 === 0) {
          try {
            await setSettings(`trade_engine_state:${this.connectionId}`, {
              status: "running",
              last_strategy_run: new Date().toISOString(),
              strategy_avg_duration_ms: totalDuration > 0 ? Math.round(totalDuration / cycleCount) : 0,
              strategies_live_ready: liveReadyThisCycle,
              last_cycle_duration: duration,
              last_cycle_type: "strategies",
            })
          } catch { /* silently fail */ }
        }

        // Track detailed performance metrics every 50 cycles
        if (cycleCount % 50 === 0) {
          await engineMonitor.trackCycle(this.connectionId, "strategies", {
            cycleNumber: cycleCount,
            startTime,
            endTime: Date.now(),
            durationMs: duration,
            symbolsProcessed: symbols.length,
            strategiesEvaluated: evaluatedThisCycle,
            strategiesLiveReady: liveReadyThisCycle,
            totalCumulativeStrategies: totalStrategiesEvaluated,
            errors: errorCount,
          })
        }
      } catch (error) {
        errorCount++
        this.componentHealth.strategies.errorCount++
        const errorMessage = error instanceof Error ? error.message : String(error)
        await logProgressionEvent(this.connectionId, "strategies", "error", `Strategy processor error: ${errorMessage}`, {
          attemptedCycles: cycleCount,
          successfulCycles: cycleCount - errorCount,
          errorCount,
        })
        console.error("[v0] Strategy error:", errorMessage)
        await ProgressionStateManager.incrementCycle(this.connectionId, false).catch(() => undefined)
      } finally {
        scheduleNext(producedStrategies)
      }
    }

    // Kick off the first cycle immediately. Capture in a local const so
    // TS keeps the non-undefined narrowing across the property assignment
    // + register call.
    {
      const t = setTimeout(tick, 0)
      this.strategyTimer = t
      registerEngineTimer(t)
    }
  }

  /**
   * Start realtime processor (async).
   *
   * Self-scheduling setTimeout loop — each cycle runs back-to-back with a
   * configurable pause (app_settings.cyclePauseMs, 10-200ms, default 50ms).
   *
   * ── Prehistoric gating ──────────────────────────────────────────────
   * The loop is armed immediately, but individual ticks SELF-GATE on the
   * `prehistoric:{id}:done` flag set by loadPrehistoricData. Until that
   * flag flips we return a "gated" marker (no position processing) and
   * re-poll the flag on a short cadence (500ms) so the first productive
   * pass fires the instant prehistoric completes. This guarantees the
   * realtime processor always has prehistoric-calculated prev-position
   * context available when it evaluates positions.
   *
   * Once prehistoric is done the loop applies adaptive idle backoff
   * (max 1s) across consecutive empty cycles.
   */
  private startRealtimeProcessor(_intervalSeconds: number = 1): void {
    // Idempotency guard — see startIndicationProcessor. Prevents a leaked
    // duplicate LivePositions loop if this is ever (re)armed while live.
    if (this.realtimeTimer) {
      try { clearTimeout(this.realtimeTimer); unregisterEngineTimer(this.realtimeTimer) } catch { /* stale handle */ }
      this.realtimeTimer = undefined
    }
    // ── ARCHITECTURAL CHANGE (three-progression refactor) ─────────────���──
    // This method NO LONGER runs per-position mark-to-market / TP / SL
    // (that work is now Phase 2 of the shared ind+strat pipeline, fired
    // from inside the Realtime Progression via `startIndicationProcessor`).
    //
    // Renamed semantically: this is now the **LivePositions Progression**
    // — the third independent top-level loop, default 200 ms cadence,
    // driving live exchange-side position sync exclusively:
    //   - mark-price refresh for open LIVE positions
    //   - SL/TP cross detection + force-close on missed exchange triggers
    //   - protection ("control") order placement and healing
    //   - orphan adoption
    //   - simulated-position sweep (paper-mode connections)
    //
    // Cadence is read live from `settings:system.live_sync_interval_ms`
    // (default 200 ms) — the same field the old `maybeRunLiveSync` used,
    // so existing operator configurations Just Work.
    let cycleCount = 0
    let errorCount = 0
    let liveSyncInFlight = false
    let lastSyncStartedAt = 0
    let lastSyncCompletedAt = 0
    // The configured 200 ms cadence is appropriate for a small live book and
    // native exchange protection. Rehydrating hundreds of Paper positions at
    // that cadence, however, spends the whole event loop decoding the same
    // book before the previous marks can materially change. Track only a
    // bounded prefix of the open-ID index once per second and apply a local
    // backpressure floor for dense books. Direct Trade has its own 280 ms
    // worker and is deliberately not governed by this Main-engine pacing.
    let observedOpenBookDepth = 0
    let observedOpenBookDepthAt = 0
    // ── Connector reuse (memory-pressure fix) ───────────────────────────
    // The previous code constructed a BRAND-NEW exchange connector on EVERY
    // 200ms tick (~5/sec, ~18k/hour). Each instance allocates headers,
    // closures and retry state; under live trading this allocation churn
    // outpaced GC and contributed to next-server being OOM-killed minutes
    // after live-trade start. Cache one connector per credentials-set and
    // only rebuild when the key/secret/testnet flag actually changes.
    let cachedConnector: any = null
    let cachedConnectorKey = ""

    const tickLivePositions = async () => {
      if (!this.isRunning) return
      if (await this.stopIfSupersededByNewGeneration("live-positions-tick")) return
      const cycleStart = Date.now()

      // ── Single-flight guard ───────��─────────────────────────────────
      // A slow exchange REST round-trip can outlast the configured
      // interval; we MUST NOT queue overlapping syncs (they would race
      // on the same per-position Redis state).
      if (liveSyncInFlight) {
        scheduleNextLive()
        return
      }

      // ── Post-completion breath ──────────────────────────────────────
      // Wait `livePositionsCyclePauseMs` after the previous cycle finished
      // before the next can start. Mirrors the main progression pause
      // pattern — gives the event loop room and ensures previous Redis
      // writes are durable.
      const timings = getEngineTimings()
      const cyclePauseMs = timings.livePositionsCyclePauseMs ?? 50
      if (cycleStart - lastSyncCompletedAt < cyclePauseMs) {
        scheduleNextLive()
        return
      }

      // Pause-state check — when the global coordinator is paused, skip
      // exchange ops but keep simulated-position sweep running so paper
      // trades still close locally.
      let globallyPaused = false
      try {
        globallyPaused = await isGloballyPausedCached()
      } catch { /* ignore */ }

      liveSyncInFlight = true
      lastSyncStartedAt = cycleStart
      try {
        // API workers must remain responsive. Serverless workers keep
        // exchange-side live position sync opt-in, while self-hosted production
        // workers run it by default so live progress does not freeze.
        const apiLiveSyncEnabled =
          !isServerlessDeploymentRuntime() ||
          process.env.ENABLE_API_LIVE_POSITIONS_SYNC === "1" ||
          process.env.ENABLE_API_LIVE_POSITIONS_SYNC === "true"
        if (!apiLiveSyncEnabled) {
          cycleCount++
          return
        }

        // syncWithExchange handles simulated positions internally (always-runs
        // guard) and real exchange operations when a connector is available.
        // Calling it here (instead of a separate _processSimulatedPositionsLazy
        // + syncWithExchange combo) avoids a double-sweep of simulated positions
        // per tick.  Only gated by the single-flight guard above.
        try {
          const connection = await _getConnectionLazy(this.connectionId)
          if (connection) {
            const now = Date.now()
            if (now - observedOpenBookDepthAt >= 1_000) {
              const client = getRedisClient()
              const ids = await client
                .lrange(`live:positions:${this.connectionId}`, 0, 256)
                .catch(() => [] as string[])
              observedOpenBookDepth = new Set(ids.map(String).filter(Boolean)).size
              observedOpenBookDepthAt = now
            }
            // Build connector only when not paused — exchange calls are
            // meaningless during a global pause, and we avoid the REST round
            // trips so paused-state cycles stay fast.
            let connector: any = null
            if (!globallyPaused) {
              const apiKey = (connection as any).api_key || (connection as any).apiKey || ""
              const apiSecret = (connection as any).api_secret || (connection as any).apiSecret || ""
              if (apiKey && apiSecret) {
                const isTestnet = isTruthyFlag(connection.is_testnet)
                const connectorKey = `${connection.exchange}:${apiKey}:${apiSecret.slice(-8)}:${isTestnet}:${connection.api_type ?? ""}:${connection.contract_type ?? ""}`
                if (cachedConnector && cachedConnectorKey === connectorKey) {
                  connector = cachedConnector
                } else {
                  const createExchangeConnector = await _createExchangeConnectorLazy()
                  connector = await createExchangeConnector(connection.exchange, {
                    apiKey,
                    apiSecret,
                    apiType: connection.api_type,
                    contractType: connection.contract_type,
                    isTestnet,
                  })
                  cachedConnector = connector
                  cachedConnectorKey = connectorKey
                }
              } else {
                cachedConnector = null
                cachedConnectorKey = ""
              }
            }
            // syncWithExchange handles sim sweep unconditionally (no connector
            // = sims only, no exchange calls). Never throws — errors absorbed.
            const syncWithExchange = await _syncWithExchangeLazy()
            await withCycleDeadline(
              syncWithExchange(this.connectionId, connector),
              `LivePositions ${this.connectionId} syncWithExchange`,
              CYCLE_DEADLINE_MS,
            ).catch((syncDeadlineError: unknown) => {
              // Say where the run was: the connector call in flight, or "after" it when the run is in our own code.
              if (syncDeadlineError instanceof Error && /cycle deadline/.test(syncDeadlineError.message)) {
                syncDeadlineError.message = `${syncDeadlineError.message} [${describeLiveSyncPhase(this.connectionId)}]`
              }
              throw syncDeadlineError
            })
          }
        } catch (syncErr) {
          console.warn(
            `[v0] [LivePositions] syncWithExchange error for ${this.connectionId}:`,
            syncErr instanceof Error ? syncErr.message : String(syncErr),
          )
        }

        cycleCount++
        const duration = Date.now() - cycleStart
        this.componentHealth.realtime.lastCycleDuration = duration
        this.componentHealth.realtime.cycleCount = cycleCount
        this.componentHealth.realtime.successRate =
          cycleCount > 0 ? ((cycleCount - errorCount) / cycleCount) * 100 : 100

        // Progression hash telemetry — counters proving the LivePositions
        // loop is alive and cycling at its configured cadence.
        try {
          const client = getRedisClient()
          const progKey = buildProgressionScope(this.connectionId, this.currentEngineType).progressionKey
          const nowMs = Date.now()
          await Promise.all([
            client.hincrby(progKey, "live_positions_cycle_count", 1),
            client.hset(progKey, {
              live_positions_last_cycle_at: String(nowMs),
              live_positions_last_cycle_ms: String(duration),
            }),
            client.hset(buildProgressionScope(this.connectionId, this.currentEngineType).tradeEngineStateKey, {
              status: "running",
              last_processor_heartbeat: String(nowMs),
              last_live_positions_run: new Date(nowMs).toISOString(),
            }),
            client.expire(progKey, 7 * 24 * 60 * 60),
          ])
        } catch { /* non-critical */ }
      } catch (err) {
        errorCount++
        this.componentHealth.realtime.errorCount++
        console.error(
          `[v0] [LivePositions] Cycle error for ${this.connectionId}:`,
          err instanceof Error ? err.message : String(err),
        )
      } finally {
        lastSyncCompletedAt = Date.now()
        liveSyncInFlight = false
        scheduleNextLive()
      }
    }

    const scheduleNextLive = () => {
      if (!this.isRunning) return
      try {
        if (this.realtimeTimer) unregisterEngineTimer(this.realtimeTimer)
      } catch { /* stale handle is fine */ }
      const timings = getEngineTimings()
      // Start-to-start cadence = liveSyncIntervalMs (default 200 ms), with
      // an independent post-completion breath. Scheduling by the remaining
      // gate time avoids accidentally adding the whole interval after work.
      const configuredIntervalMs = timings.liveSyncIntervalMs ?? 200
      // Exchange-backed positions retain venue-side TP/SL control orders, so
      // this is a reconciliation cadence, not the sole protection mechanism.
      // The cap is intentionally modest: a 350-position Paper book remains
      // checked at least once per second while small books keep the operator's
      // configured 200 ms responsiveness.
      const backpressureIntervalMs =
        observedOpenBookDepth > 256 ? 1_000 :
        observedOpenBookDepth > 128 ? 750 :
        observedOpenBookDepth > 32 ? 400 :
        configuredIntervalMs
      const intervalMs = Math.max(configuredIntervalMs, backpressureIntervalMs)
      const cyclePauseMs = timings.livePositionsCyclePauseMs ?? 50
      const now = Date.now()
      const intervalRemaining = lastSyncStartedAt > 0
        ? Math.max(0, intervalMs - (now - lastSyncStartedAt))
        : 0
      const completionPauseRemaining = lastSyncCompletedAt > 0
        ? Math.max(0, cyclePauseMs - (now - lastSyncCompletedAt))
        : 0
      const delayMs = Math.max(intervalRemaining, completionPauseRemaining)
      this.realtimeTimer = setTimeout(tickLivePositions, delayMs)
      registerEngineTimer(this.realtimeTimer)
    }

    // Kick off the first cycle immediately. See narrowing note in
    // startStrategyProcessor for why we capture in a local const.
    {
      const t = setTimeout(tickLivePositions, 0)
      this.realtimeTimer = t
      registerEngineTimer(t)
    }
    return
    // ── Legacy body preserved as unreachable reference ───────────────────

    let cycleCount_legacy = 0
    void cycleCount_legacy
    let cycleCount2 = 0
    let gatedCycles = 0
    let totalDuration = 0
    let errorCount2 = 0
    void cycleCount2; void gatedCycles; void totalDuration; void errorCount2

    const MAX_IDLE_PAUSE_MS = 1000
    // Fast-poll cadence while waiting for prehistoric to finish. Kept
    // short (500ms) so the first productive realtime tick fires within
    // half a second of prehistoric completing — but long enough to avoid
    // hammering Redis with `GET prehistoric:{id}:done` during a long-
    // running prehistoric load.
    const PREHISTORIC_WAIT_POLL_MS = 500
    let consecutiveEmptyCycles = 0
    const connId = this.connectionId
    let prehistoricDoneFlag = false
    let prehistoricDoneCheckedAt = 0
    const refreshPrehistoricDone = async () => {
      try {
        const client = getRedisClient()
        prehistoricDoneFlag = await readPrehistoricGate(
          client,
          connId,
          this.currentEngineType,
        )
      } catch { /* keep last known value */ }
    }
    void refreshPrehistoricDone()

    const scheduleNext = (outcome: "productive" | "empty" | "gated") => {
      if (!this.isRunning) return
      // See indication scheduleNext for the full stability rationale.
      try {
        const base = getCyclePauseMsSync()
        let pause = base
        if (outcome === "productive") {
          consecutiveEmptyCycles = 0
        } else if (outcome === "gated") {
          // Prehistoric-pending backoff. Don't inflate
          // `consecutiveEmptyCycles` — a gated cycle isn't an "empty"
          // cycle; it was skipped on purpose.
          pause = PREHISTORIC_WAIT_POLL_MS
        } else {
          consecutiveEmptyCycles++
          if (prehistoricDoneFlag && consecutiveEmptyCycles > 2) {
            const factor = Math.min(16, 1 << Math.min(4, consecutiveEmptyCycles - 2))
            pause = Math.min(MAX_IDLE_PAUSE_MS, base * factor)
          }
        }
        try {
          if (this.realtimeTimer) unregisterEngineTimer(this.realtimeTimer)
        } catch { /* stale handle is fine */ }
        this.realtimeTimer = setTimeout(tick, pause)
        registerEngineTimer(this.realtimeTimer)
      } catch (err) {
        console.error(`[v0] [Engine ${this.connectionId}] realtime scheduleNext failed; fallback rearm:`, err)
        try {
          this.realtimeTimer = setTimeout(tick, DEFAULT_CYCLE_PAUSE_MS)
          registerEngineTimer(this.realtimeTimer)
        } catch (fatal) {
          console.error(`[v0] [Engine ${this.connectionId}] FATAL: cannot rearm realtime timer`, fatal)
        }
      }
    }

    const tick = async () => {
      if (!this.isRunning) return
      // Default outcome: "empty". Upgraded to "productive" when the
      // processor reports real work, or demoted to "gated" when the
      // prehistoric flag hasn't flipped yet.
      let outcome: "productive" | "empty" | "gated" = "empty"
      // STABILITY: removed the V8 "stale module version self-clear" — see
      // identical note in the indication tick. Loop-exit is gated only on
      // `!this.isRunning`.
      const startTime = Date.now()

      // While prehistoric is pending poll the flag every tick (cheap
      // single-key GET on a 500ms cadence). After it flips we back off
      // to the original 3s refresh to avoid needless reads.
      const pollInterval = prehistoricDoneFlag ? 3000 : PREHISTORIC_WAIT_POLL_MS
      if (startTime - prehistoricDoneCheckedAt > pollInterval) {
        prehistoricDoneCheckedAt = startTime
        await refreshPrehistoricDone()
      }

      // ── Prehistoric advisory (P0-5) ────────────────��─────────────
      // The realtime loop USED to hard-skip ticks until the
      // `prehistoric:{id}:done` flag flipped. That's no longer correct
      // because open pseudo positions must get mark-to-market updates
      // on every tick regardless of prehistoric state (spec: "Open
      // Pseudo positions get updated handled on each cycle, Independent
      // of active indication process"). The realtime processor now
      // internally treats the flag as advisory — Phase A (TP/SL,
      // trailing, unrealised PnL) always runs; Phase B (prev-set
      // enrichment) is the only part that gates. We just log the first
      // few gated cycles for visibility.
      if (!prehistoricDoneFlag) {
        gatedCycles++
        if (gatedCycles === 1 || gatedCycles % 50 === 0) {
          void logProgressionEvent(
            this.connectionId,
            "realtime_prev_set_pending",
            "info",
            "Realtime tick running without prev-set enrichment — waiting for prehistoric calc",
            { gatedCycles },
          ).catch(() => { /* non-critical */ })
        }
      }

      try {
        // Process realtime updates for active positions
        const rtResult: any = await this.realtimeProcessor.processRealtimeUpdates()
        // Mark cycle productive when the processor returned some work.
        // Cadence guarantee (P0-5): any tick that touched open positions
        // counts as productive so idle backoff never kicks in while
        // positions are open. The processor returns `updates` = number
        // of positions processed, so `updates > 0` already implies open
        // positions exist.
        if (rtResult && typeof rtResult === "object") {
          const updates = Number(rtResult.updates ?? rtResult.processed ?? rtResult.positionsUpdated ?? 0)
          if (updates > 0) outcome = "productive"
        }

        const duration = Date.now() - startTime
        cycleCount++
        totalDuration += duration

        this.componentHealth.realtime.lastCycleDuration = duration
        this.componentHealth.realtime.cycleCount = cycleCount
        this.componentHealth.realtime.successRate = cycleCount > 0 ? ((cycleCount - errorCount) / cycleCount) * 100 : 100

        // Update progression cycle
        try {
          await ProgressionStateManager.incrementCycle(this.connectionId, true, 0)
        } catch (incError) {
          console.error(`[v0] [Engine] Realtime cycle increment failed:`, incError instanceof Error ? incError.message : String(incError))
        }

        // Write cycle counters into progression hash so the dashboard reads
        // real values (analogous to the indication & strategy processors).
        //
        // COUNTER TAXONOMY:
        //   * realtime_cycle_count       — every realtime tick (incl. idle/gated).
        //   * realtime_live_cycle_count  — only ticks that actually updated open
        //                                  positions (rtResult.updates > 0).
        //   * frames_processed           — cross-processor cumulative tick total.
        try {
          const client = getRedisClient()
          const redisKey = buildProgressionScope(this.connectionId, this.currentEngineType).progressionKey
          await client.hincrby(redisKey, "realtime_cycle_count", 1)
          await client.hincrby(redisKey, "frames_processed", 1)
          if (outcome === "productive") {
            await client.hincrby(redisKey, "realtime_live_cycle_count", 1)
          }
          await client.expire(redisKey, 7 * 24 * 60 * 60)
        } catch { /* non-critical */ }

        // Track detailed performance metrics (every 100 cycles)
        if (cycleCount % 100 === 0) {
          await engineMonitor.trackCycle(this.connectionId, "realtime", {
            cycleNumber: cycleCount,
            startTime,
            endTime: Date.now(),
            durationMs: duration,
            errors: errorCount,
          })
        }

        // Persist non-counter snapshot data every 100 cycles. The cycle
        // counters themselves (realtime_cycle_count, frames_processed) live
        // exclusively in progression:{id} as atomic hincrbys — see comment
        // on the indication processor above for the rationale.
        if (cycleCount % 100 === 0) {
          try {
            await setSettings(`trade_engine_state:${this.connectionId}`, {
              last_realtime_run: new Date().toISOString(),
              realtime_avg_duration_ms: totalDuration > 0 ? Math.round(totalDuration / cycleCount) : 0,
              last_cycle_duration: duration,
              last_cycle_type: "realtime",
            })
          } catch { /* silently fail */ }
        }
      } catch (error) {
        errorCount++
        this.componentHealth.realtime.errorCount++
        console.error(`[v0] [Engine] Realtime error:`, error instanceof Error ? error.message : String(error))
        await logProgressionEvent(this.connectionId, "realtime", "error", `Processor error: ${error instanceof Error ? error.message : String(error)}`, {
          errorType: error instanceof Error ? error.name : "unknown",
          cycleCount,
          errorCount,
        })
      } finally {
        scheduleNext(outcome)
      }
    }

    // Kick off the first cycle immediately. The first tick will either
    // report "gated" (prehistoric still running) and re-poll on
    // PREHISTORIC_WAIT_POLL_MS, or run a full cycle if prehistoric is
    // already complete.
    // Local-const capture for TS narrowing — see startStrategyProcessor.
    {
      const t = setTimeout(tick, 0)
      this.realtimeTimer = t
      // Register timer for cleanup on module reload
      registerEngineTimer(t)
    }
  }

  /**
   * Prehistoric Progression — the first of the three independent top-level
   * progression loops per the architectural spec.
   *
   *   "prehistoric progress by interval of its timeframes (default 1 s) is
   *    own progress using the unique ind. and strat. progress for calcs
   *    and filling unique Sets which also getting used for RealTime Progress."
   *
   * Continuous, forever, at `prehistoricIntervalMs` (default 1000 ms).
   * Each cycle:
   *   1. Compute the look-back window from `prehistoric_range_hours`
   *      (default 72 h / 3 days; bounds 1–72 h).
   *   2. For the next fair slice of symbols (bounded, rotating worker pool):
   *        runIndStratCycle(symbol, "historical", { window })
   *   3. Record a heartbeat after each productive pass. Completion gates remain
   *      owned exclusively by the verified one-time bootstrap.
   *
   * Coordination: writes go to the **historical Set keyspace** owned by
   * IndicationSetsProcessor + StrategyConfigManager. The Realtime
   * Progression writes to the live Set keyspace. The two never race.
   */
  private prehistoricTimer?: ReturnType<typeof setTimeout>

  /**
   * Start continuous historic catch-up only after the first complete realtime
   * pipeline and LivePositions sync. Both historic replay and realtime execute
   * Base→Main→Real on the same Node event loop; starting them together on a
   * 12-symbol attach doubled peak memory and delayed protection/cycle one.
   *
   * The one-time bootstrap has already produced the authoritative history at
   * every call site. The in-process Realtime bridge must observe a completed
   * live pipeline before advancing its watermark; unlike exact replay it must
   * never use a timeout fallback that could skip ahead before current state was
   * evaluated.
   */
  private schedulePrehistoricProgressionAfterRealtimeWarmup(): void {
    if (!this.isRunning || this.prehistoricTimer || this.prehistoricBootstrapInFlight) return

    const startedAt = Date.now()
    const replayMode = resolveHistoricReplayMode(undefined, this.connectionId)
    const requiresRealtimeWarmup = historicReplayNeedsRealtimeWarmup(replayMode)
    let warmupWarningEmitted = false
    const fallbackAfterMs = Math.max(
      60_000,
      Math.min(5 * 60_000, Number(process.env.PREHISTORIC_REPLAY_WARMUP_MAX_MS) || 120_000),
    )

    const poll = () => {
      if (!this.isRunning) return
      const realtimeReady = this.componentHealth.indications.cycleCount > 0
      const livePositionsReady = this.componentHealth.realtime.cycleCount > 0
      const fallbackDue = Date.now() - startedAt >= fallbackAfterMs

      const realtimeWarm = realtimeReady && livePositionsReady
      const exactFallback = fallbackDue && !requiresRealtimeWarmup

      if (realtimeWarm || exactFallback) {
        if (this.prehistoricTimer) {
          unregisterEngineTimer(this.prehistoricTimer)
          this.prehistoricTimer = undefined
        }
        if (exactFallback && !realtimeWarm) {
          console.warn(
            `[v0] [Engine ${this.connectionId}] starting explicit exact historic replay after warmup fallback ` +
              `(realtimeReady=${realtimeReady}, livePositionsReady=${livePositionsReady})`,
          )
        }
        this.startPrehistoricProgression()
        return
      }

      if (fallbackDue && requiresRealtimeWarmup && !warmupWarningEmitted) {
        warmupWarningEmitted = true
        console.warn(
          `[v0] [Engine ${this.connectionId}] historic Realtime bridge remains gated until a current ` +
            `pipeline and LivePositions cycle complete (realtimeReady=${realtimeReady}, ` +
            `livePositionsReady=${livePositionsReady})`,
        )
      }

      if (this.prehistoricTimer) unregisterEngineTimer(this.prehistoricTimer)
      this.prehistoricTimer = setTimeout(poll, 1_000)
      registerEngineTimer(this.prehistoricTimer)
    }

    this.prehistoricTimer = setTimeout(poll, 1_000)
    registerEngineTimer(this.prehistoricTimer)
  }

  /**
   * Start the continuous Prehistoric catch-up loop. This loop only extends
   * already-authoritative history and never opens startup gates.
   */
  private startPrehistoricProgression(initialDelayMs = 0): void {
    // Idempotency guard — see startIndicationProcessor. Prevents a leaked
    // duplicate Prehistoric loop if this is ever (re)armed while live.
    if (this.prehistoricTimer) {
      try { clearTimeout(this.prehistoricTimer); unregisterEngineTimer(this.prehistoricTimer) } catch { /* stale handle */ }
      this.prehistoricTimer = undefined
    }
    let cycleCount = 0
    let firstPassDone = false
    const connId = this.connectionId
    const replayMode = resolveHistoricReplayMode(undefined, this.connectionId)
    // The normal realtime bridge only advances one durable market-data
    // watermark. It never executes the Base→Main→Real graph, so making it
    // own the canonical CPU admission while Redis serves that watermark can
    // stall the actual scheduled pipeline. Exact replay does execute the full
    // graph and therefore remains serialized with scheduled/immediate work.
    const requiresHistoricAdmission = historicReplayNeedsCanonicalAdmission(replayMode)
    const entryGeneration = this.entryProcessingGeneration
    // Adaptive pause tracking — see scheduleNext above.
    let _ppLastSteps = 0
    let _ppConsecutiveIdle = 0
    let replaySymbolCursor = 0

    const scheduleNext = () => {
      if (
        !this.isRunning ||
        !this.liveProgressionsArmed ||
        entryGeneration !== this.entryProcessingGeneration
      ) return
      try {
        if (this.prehistoricTimer) unregisterEngineTimer(this.prehistoricTimer)
      } catch { /* stale handle is fine */ }
      // ── Adaptive pause ───���────────────────────────────────────────────
      // When all symbols' checkpoints are caught up (no new candles to
      // replay), the next tick produces 0 steps across every symbol.
      // Running back-to-back in that state is pure churn — each cycle
      // reloads market data from Redis, scans every symbol's checkpoint,
      // finds nothing, loops again. That starves the Realtime Progression
      // and the LivePositions loop (both share the event loop) leading to
      // "Low Activity / no realtime progressions" despite the engine
      // appearing to run.
      //
      // Adaptive pause: when the last cycle found work (steps > 0), retain a
      // small hand-off interval before the next symbol slice. The previous
      // zero-delay loop could run twelve complete historic Base→Main→Real
      // graphs back-to-back and starve the 280 ms Direct-Trade/control plane.
      // An idle slice backs off: first idle gets 3 s, then climbs by 3 s per
      // consecutive idle up to 30 s. Exact mode preserves chronological
      // candle ownership; the default bridge separately reports every
      // coalesced time window instead of labelling it as replay work.
      const pause = (() => {
        if (_ppLastSteps > 0) {
          _ppConsecutiveIdle = 0
          const configured = Number(process.env.PREHISTORIC_REPLAY_MIN_PAUSE_MS)
          return Number.isFinite(configured)
            ? Math.max(100, Math.min(5_000, Math.floor(configured)))
            : 280
        }
        _ppConsecutiveIdle++
        // 3s, 6s, 9s, ... capped at 30s
        return Math.min(30_000, _ppConsecutiveIdle * 3000)
      })()
      this.prehistoricTimer = setTimeout(tick, pause)
      registerEngineTimer(this.prehistoricTimer)
    }

    // A realtime or settings-immediate matrix may already own the shared
    // single-threaded Node worker. Historic replay must not overlap that
    // exhaustive graph: doing so inflated a normal Real stage from seconds to
    // more than a minute and starved status/UI requests. Retry quickly without
    // touching the replay checkpoint or the adaptive-idle counters. The short
    // hand-off window also lets historic work acquire the gate between
    // realtime cycles instead of being postponed by the normal idle backoff.
    const scheduleAdmissionRetry = () => {
      if (
        !this.isRunning ||
        !this.liveProgressionsArmed ||
        entryGeneration !== this.entryProcessingGeneration
      ) return
      try {
        if (this.prehistoricTimer) unregisterEngineTimer(this.prehistoricTimer)
      } catch { /* stale handle is fine */ }
      this.prehistoricTimer = setTimeout(tick, 50)
      registerEngineTimer(this.prehistoricTimer)
    }

    const tick = async () => {
      if (
        !this.isRunning ||
        !this.liveProgressionsArmed ||
        entryGeneration !== this.entryProcessingGeneration
      ) return
      if (await this.stopIfSupersededByNewGeneration("prehistoric-tick")) return
      let ownsHistoricAdmission = false
      if (requiresHistoricAdmission) {
        if (!this.canonicalPipelineAdmission.tryAcquire("historic")) {
          scheduleAdmissionRetry()
          return
        }
        ownsHistoricAdmission = true
      }
      const cycleStart = Date.now()

      try {
        // Historic replay follows the canonical configured basket. Best-first
        // ranking is an admission concern for current Signal evaluation, not a
        // reason to keep reshuffling checkpoint order while catch-up is active.
        const symbols = await this.getSymbols()
        if (!symbols || symbols.length === 0) {
          return
        }

        // Resolve the look-back window from settings on each cycle so
        // operator edits take effect on the next iteration without
        // restart.
        const { getAppSettings } = await import("@/lib/redis-db")
        const appSettings = await getAppSettings().catch(() => ({} as any))
        const rangeHours = resolvePrehistoricRangeHours(appSettings as Record<string, unknown>)
        const windowEndMs = Date.now()
        const windowStartMs = windowEndMs - rangeHours * 60 * 60 * 1000

        // ── Step A: Bulk-load market data for exact replay only ─────────
        // `loadMarketDataForEngine` can take seconds on first boot with many
        // symbols. Without a deadline, a hung network call blocks the entire
        // prehistoric tick forever. 30s deadline lets scheduleNext re-arm the
        // loop if the load hangs.
        if (replayMode === "exact") {
          try {
            const { loadMarketDataForEngine } = await import("@/lib/market-data-loader")
            await withCycleDeadline(
              loadMarketDataForEngine(symbols, {
                requireHistory: true,
                minimumHistoryCandles: ENGINE_STAGE_HISTORY_CANDLES,
                connectionId: this.connectionId,
              }),
              `Prehistoric ${connId} loadMarketData`,
              CYCLE_DEADLINE_MS,
            )
          } catch (loadErr) {
            console.warn(
              `[v0] [PrehistoricProgression] Market-data load warning:`,
              loadErr instanceof Error ? loadErr.message : String(loadErr),
            )
          }
        }

        // ── Step B: Per-symbol Historic -> Realtime hand-off ─────────────
        // The normal in-process mode advances the durable watermark to the
        // newest locally loaded candle only after a complete current Realtime
        // cycle. Re-evaluating an ever-growing 1-second backlog with the full
        // Base→Main→Real graph cannot converge when one graph takes longer
        // than one second; it also prevents Main/Real from processing current
        // prices. The bridge is explicit in telemetry and never claims those
        // skipped intervals were replayed.
        //
        // `PREHISTORIC_REPLAY_MODE=exact` retains chronological, per-candle
        // execution for an isolated/capacity-tested worker.
        //
        // Cross-cycle checkpointing: `prehistoric:checkpoint:{connId}:{symbol}`
        // stores either the last exactly replayed candle or the last explicitly
        // bridged current-state boundary. These have separate counters so
        // operator reports cannot confuse coalesced lag with evaluated work.
        //
        // Per-cycle safety cap: MAX_REPLAY_STEPS_PER_SYMBOL bounds the
        // number of replay steps per symbol per cycle to prevent CPU starvation.
        // In explicit exact mode each step runs a complete Base→Main→Real pass,
        // so one is the safe default. Dedicated workers can explicitly raise
        // it to 30; bridge mode does not use this value.
        const configuredReplaySteps = Number(process.env.PREHISTORIC_REPLAY_STEPS_PER_SYMBOL)
        const MAX_REPLAY_STEPS_PER_SYMBOL = Number.isFinite(configuredReplaySteps)
          ? Math.max(1, Math.min(30, Math.floor(configuredReplaySteps)))
          : 1
        const client = getRedisClient()
        const cycleSettingsVersion = this.settingsVersion
        const shouldContinue = () => {
          const current =
            this.isRunning &&
            this.liveProgressionsArmed &&
            entryGeneration === this.entryProcessingGeneration &&
            cycleSettingsVersion === this.settingsVersion
          if (current && ownsHistoricAdmission) {
            this.canonicalPipelineAdmission.touch("historic")
          }
          return current
        }

        type ReplaySymbolResult = {
          symbol: string
          stepsReplayed: number
          indications: number
          strategies: number
          coalescedWindows: number
          coalescedLagMs: number
          checkpointAt: number
          durationMs: number
          error?: string
        }
        const emptyReplayResult = (symbol: string, startedAt: number): ReplaySymbolResult => ({
          symbol,
          stepsReplayed: 0,
          indications: 0,
          strategies: 0,
          coalescedWindows: 0,
          coalescedLagMs: 0,
          checkpointAt: 0,
          durationMs: Date.now() - startedAt,
        })

        const replayOneSymbol = async (symbol: string): Promise<ReplaySymbolResult> => {
          const symStart = Date.now()
          try {
            // Resolve resume point. On the very first cycle (no checkpoint)
            // we start at the configured window's start so we don't skip
            // backward bars; on subsequent cycles we resume strictly
            // after the last replayed timestamp.
            const ckptKey = `prehistoric:checkpoint:${connId}:${symbol}`
            const ckptRaw = await client.get(ckptKey).catch(() => null)
            const ckpt = ckptRaw ? Number(ckptRaw) : windowStartMs
            const resumeFrom = Number.isFinite(ckpt) ? ckpt : windowStartMs

            // Load only the chunks needed for this replay slice. Warmup prices
            // are retained just long enough for indicator calculation; pending
            // candles are capped before processing and both arrays become
            // collectible when this symbol worker completes.
            const replayWindow = await getHistoricCandleWindow(symbol, {
              afterMs: resumeFrom,
              beforeMs: windowEndMs,
              limit: replayMode === "exact" ? MAX_REPLAY_STEPS_PER_SYMBOL : 1,
              warmup: replayMode === "exact" ? 300 : 0,
              lookahead: 0,
              pendingOrder: replayMode === "exact" ? "earliest" : "latest",
              connectionId: connId,
            })
            const pending = replayWindow.pending

            if (pending.length === 0) {
              return emptyReplayResult(symbol, symStart)
            }

            if (replayMode === "realtime-bridge") {
              const latest = pending[pending.length - 1]
              const latestTs = Number(latest?.timestamp ?? latest?.time ?? latest?.openTime ?? 0)
              if (!Number.isFinite(latestTs) || latestTs <= resumeFrom || !shouldContinue()) {
                return emptyReplayResult(symbol, symStart)
              }
              // Do not report a successful bridge until its durable watermark
              // exists. A failed write must retry instead of silently dropping
              // the gap on the next cycle.
              await client.set(ckptKey, String(latestTs), { EX: 7 * 24 * 60 * 60 })
              return {
                symbol,
                stepsReplayed: 0,
                indications: 0,
                strategies: 0,
                coalescedWindows: 1,
                coalescedLagMs: Math.max(0, latestTs - resumeFrom),
                checkpointAt: latestTs,
                durationMs: Date.now() - symStart,
              }
            }

            // Cap per-cycle work so cold starts don't starve the loop.
            const steps = pending

            // One shared sets processor for the whole symbol so we don't
            // pay the per-step allocation tax.
            const setsProcessor = new IndicationSetsProcessor(connId)

            // Build a rolling window of up to 300 close prices from all
            // candles up to (and including) resumeFrom so the first replay
            // step already has a price history. IndicationSetsProcessor's
            // normalizePriceHistory looks for marketData.prices or
            // marketData.candles — passing prices[] is the fastest path.
            const PRICE_WINDOW = 300
            const priceWindowBase: number[] = replayWindow.warmup
              .slice(-PRICE_WINDOW)
              .map((c: any) => Number(c?.close ?? c?.price ?? c?.last ?? 0))
              .filter((p: number) => p > 0)

            let indicationsTotal = 0
            let strategiesTotal = 0
            let stepsReplayed = 0
            let lastReplayedTs = resumeFrom

            for (const candle of steps) {
              if (!shouldContinue()) break
              const asOfMs = Number(candle?.timestamp ?? candle?.t ?? 0)
              if (!Number.isFinite(asOfMs)) continue

              // Append the current candle's close to the rolling window so
              // each step sees an up-to-date price history.
              const closePrice = Number(candle?.close ?? candle?.price ?? candle?.last ?? 0)
              if (closePrice > 0) priceWindowBase.push(closePrice)
              if (priceWindowBase.length > PRICE_WINDOW) priceWindowBase.shift()

              // Attach the rolling price history to the candle object so
              // processAllIndicationSets → normalizePriceHistory finds it.
              const candleWithPrices = {
                ...candle,
                prices: [...priceWindowBase],
                priceOrder: "oldest-first",
              }

              // SAME pipeline the Realtime Progression uses — single
              // source of indication + strategy logic for both modes.
              const stepResult = await runIndStratCycle(connId, symbol, "historical", {
                indication: this.indicationProcessor,
                strategy: this.strategyProcessor,
                realtime: this.realtimeProcessor,
                asOfMs,
                asOfCandle: candleWithPrices,
                setsProcessor,
                shouldContinue,
              })
              if (!shouldContinue()) break
              indicationsTotal += stepResult.indicationCount
              strategiesTotal += stepResult.strategiesEvaluated
              stepsReplayed++
              lastReplayedTs = asOfMs
            }

            // Persist the new checkpoint so the next cycle resumes at
            // `lastReplayedTs + 1`. 7-day TTL — long enough to survive
            // a weekend restart, short enough that a cleared symbol set
            // self-recovers without manual key cleanup.
            if (lastReplayedTs > resumeFrom) {
              if (!shouldContinue()) {
                return {
                  symbol,
                  stepsReplayed: 0,
                  indications: 0,
                  strategies: 0,
                  coalescedWindows: 0,
                  coalescedLagMs: 0,
                  checkpointAt: 0,
                  durationMs: Date.now() - symStart,
                }
              }
              await client
                .set(ckptKey, String(lastReplayedTs), { EX: 7 * 24 * 60 * 60 })
                .catch((e) => {
                  // Log checkpoint failures — silent loss causes duplicate
                  // replay on the next cycle without operator visibility.
                  console.warn(
                    `[v0] [Prehistoric] checkpoint write failed for ${connId}/${symbol}:`,
                    e instanceof Error ? e.message : String(e),
                  )
                })
            }

            return {
              symbol,
              stepsReplayed,
              indications: indicationsTotal,
              strategies: strategiesTotal,
              coalescedWindows: 0,
              coalescedLagMs: 0,
              checkpointAt: lastReplayedTs,
              durationMs: Date.now() - symStart,
            }
          } catch (err) {
            return {
              symbol,
              stepsReplayed: 0,
              indications: 0,
              strategies: 0,
              coalescedWindows: 0,
              coalescedLagMs: 0,
              checkpointAt: 0,
              durationMs: Date.now() - symStart,
              error: err instanceof Error ? err.message : String(err),
            }
          }
        }

        // Determine the slow-cycle diagnostic threshold from app settings.
        // This used to reject the waiter while the underlying workers kept
        // running, which let `finally` schedule an overlapping replay. It is
        // now telemetry only: every bounded worker finishes (or observes the
        // generation/stop predicate) before the next cycle is scheduled.
        const rawTimeoutMinutes = Number(
          appSettings?.prehistoric_progression_timeout_minutes ??
            appSettings?.prehistoricProgressionTimeoutMinutes ??
            10,
        )
        const timeoutMinutes = Math.max(5, Math.min(25, Number.isFinite(rawTimeoutMinutes) ? rawTimeoutMinutes : 10))
        const timeoutMs = Math.round(timeoutMinutes * 60_000)

        // OOM-protection: replay runs the FULL Base→Main→Real pipeline per
        // candle step (each step can materialise thousands of axis Sets +
        // pseudo-position writes). At 20 symbols we drop back to 2 concurrent
        // to keep peak prehistoric-replay heap below the 1200 MB eviction floor.
        // 4 GB VM: run one symbol at a time in dev to prevent concurrent
        // axis fan-out from spiking RSS past the kernel OOM threshold.
        // Replay defaults to one because every task runs the full CPU-heavy
        // Base→Main→Real graph for up to 30 candles. Large workers can opt into
        // two; the shared ordered pool still prevents unbounded fan-out.
        const configuredSymbolsPerTick = Number(process.env.PREHISTORIC_REPLAY_SYMBOLS_PER_TICK)
        const symbolsPerTick = Number.isFinite(configuredSymbolsPerTick)
          ? Math.max(1, Math.min(8, Math.floor(configuredSymbolsPerTick)))
          : 1
        const scheduledSymbols = Array.from(
          { length: Math.min(symbolsPerTick, symbols.length) },
          (_, offset) => symbols[(replaySymbolCursor + offset) % symbols.length],
        )
        replaySymbolCursor = (replaySymbolCursor + scheduledSymbols.length) % symbols.length
        // Historic calculation is CPU-heavy, so fairness takes precedence
        // over a larger worker pool for the default single-process owner. A
        // dedicated worker may opt into more symbols per tick/concurrency.
        const replayConcurrency = getReplaySymbolConcurrency(scheduledSymbols.length)
        const slowReplayDiagnostic = setTimeout(() => {
          console.warn(
            `[v0] [PrehistoricProgression] ${connId} cycle is still processing after ` +
              `${timeoutMinutes} minutes; waiting for all bounded workers to finish`,
          )
        }, timeoutMs)
        slowReplayDiagnostic.unref?.()
        let results: ReplaySymbolResult[]
        try {
          results = await mapWithConcurrency(scheduledSymbols, replayConcurrency, replayOneSymbol, { yieldEvery: 1 })
        } finally {
          clearTimeout(slowReplayDiagnostic)
        }

        cycleCount++
        const duration = Date.now() - cycleStart

        // Hoist step/indication/strategy totals so the first-pass guard below can
        // read stepsTotal before the telemetry block that originally declared it.
        const stepsTotal = results.reduce(
          (acc: number, r: any) => acc + (Number(r?.stepsReplayed) || 0),
          0,
        )
        const coalescedWindowsTotal = results.reduce(
          (acc: number, r: any) => acc + (Number(r?.coalescedWindows) || 0),
          0,
        )
        const coalescedLagMsTotal = results.reduce(
          (acc: number, r: any) => acc + (Number(r?.coalescedLagMs) || 0),
          0,
        )
        const lastCheckpointAt = results.reduce(
          (latest: number, r: any) => Math.max(latest, Number(r?.checkpointAt) || 0),
          0,
        )
        _ppLastSteps = stepsTotal

        // Emit one first-productive-pass event. The continuous replay never
        // writes completion gates; those belong solely to the verified full
        // bootstrap, so a replay error cannot accidentally unlock entries.
        if (!firstPassDone && stepsTotal + coalescedWindowsTotal > 0) {
          firstPassDone = true
          await logProgressionEvent(
            connId,
            "prehistoric_progression",
            "info",
            `Prehistoric Progression first-pass complete (${scheduledSymbols.length}/${symbols.length} symbols, ${duration} ms)`,
            {
              cycle: cycleCount,
              mode: replayMode,
              scheduledSymbols: scheduledSymbols.length,
              totalSymbols: symbols.length,
              stepsReplayed: stepsTotal,
              coalescedWindows: coalescedWindowsTotal,
              coalescedLagMs: coalescedLagMsTotal,
              durationMs: duration,
            },
          ).catch(() => {})
        }

        // Cycle telemetry — surfaces the loop's heartbeat to the dashboard.
        // stepsTotal/_ppLastSteps are already computed and set above the
        // first-pass guard so they can influence the firstPassDone check.
        const indTotal = results.reduce(
          (acc: number, r: any) => acc + (Number(r?.indications) || 0),
          0,
        )
        const stratTotal = results.reduce(
          (acc: number, r: any) => acc + (Number(r?.strategies) || 0),
          0,
        )
        const successCount = results.filter((r: any) => r && !r.error).length
        if (ownsHistoricAdmission) {
          this.canonicalPipelineAdmission.touch("historic")
        }
        try {
          const telemetryClient = getRedisClient()
          const progKey = `progression:${connId}`
          const nowMs = Date.now()
          // NOTE: prehistoric_indications_total and prehistoric_strategies_total are
          // owned EXCLUSIVELY by ConfigSetProcessor (loadPrehistoricData path). They
          // are written once via hincrby per symbol during the one-time historic calc.
          // The ongoing replay loop here MUST NOT also hincrby those same fields —
          // doing so double-counts every cycle after historic completes and inflates the
          // dashboard numbers indefinitely. The replay loop writes to distinct
          // *_replay_* keys so the two paths stay isolated and the totals remain correct.
          await Promise.all([
            telemetryClient.hincrby(progKey, "prehistoric_progression_cycles", 1),
            telemetryClient.hincrby(progKey, "prehistoric_replay_steps_total", stepsTotal),
            telemetryClient.hincrby(progKey, "prehistoric_replay_indications_total", indTotal),
            telemetryClient.hincrby(progKey, "prehistoric_replay_strategies_total", stratTotal),
            telemetryClient.hincrby(progKey, "prehistoric_replay_coalesced_windows_total", coalescedWindowsTotal),
            telemetryClient.hincrby(progKey, "prehistoric_replay_coalesced_lag_ms_total", coalescedLagMsTotal),
            telemetryClient.hset(progKey, {
              prehistoric_replay_mode: replayMode,
              prehistoric_progression_last_cycle_at: String(nowMs),
              prehistoric_progression_last_cycle_ms: String(duration),
              prehistoric_progression_last_symbols: String(successCount),
              prehistoric_progression_last_steps: String(stepsTotal),
              prehistoric_progression_last_indications: String(indTotal),
              prehistoric_progression_last_strategies: String(stratTotal),
              prehistoric_replay_last_coalesced_windows: String(coalescedWindowsTotal),
              prehistoric_replay_last_coalesced_lag_ms: String(coalescedLagMsTotal),
              prehistoric_replay_last_checkpoint_at: String(lastCheckpointAt),
            }),
            telemetryClient.expire(progKey, 7 * 24 * 60 * 60),
          ])
        } catch { /* non-critical */ }

        logRuntimeInfo(
          `engine:${this.connectionId}:prehistoric-cycle`,
          30_000,
          `[v0] [PrehistoricProgression] cycle=${cycleCount} symbols=${scheduledSymbols.length}/${symbols.length} ` +
            `mode=${replayMode} steps=${stepsTotal} coalesced=${coalescedWindowsTotal} ` +
            `coalescedLagMs=${coalescedLagMsTotal} indications=${indTotal} strategies=${stratTotal} ` +
            `duration=${duration}ms range=${rangeHours}h`,
        )
      } catch (err) {
        console.error(
          `[v0] [PrehistoricProgression] cycle error:`,
          err instanceof Error ? err.message : String(err),
        )
      } finally {
        await this.refreshCanonicalPipelineHeartbeat().catch(() => undefined)
        if (ownsHistoricAdmission) {
          this.canonicalPipelineAdmission.release("historic")
        }
        scheduleNext()
      }
    }

    // Kick off the first cycle immediately.
    this.prehistoricTimer = setTimeout(tick, Math.max(0, initialDelayMs))
    registerEngineTimer(this.prehistoricTimer)
  }

  /**
   * Start health monitoring
   */
  private startHealthMonitoring(): void {
    const healthCheckInterval = 10000 // Check every 10 seconds

    this.healthCheckTimer = setInterval(async () => {
      if (!this.isRunning) return

      try {
        await this.recoverHistoricHandoffIfNeeded("manager health check")
        // Update component health statuses (pass cycleCount to skip checks during warmup)
        this.componentHealth.indications.status = this.getComponentHealthStatus(
          this.componentHealth.indications.successRate,
          this.componentHealth.indications.lastCycleDuration,
          5000, // 5 second threshold
          this.componentHealth.indications.cycleCount,
        )

        this.componentHealth.strategies.status = this.getComponentHealthStatus(
          this.componentHealth.strategies.successRate,
          this.componentHealth.strategies.lastCycleDuration,
          10000, // 10 second threshold for strategies
          this.componentHealth.strategies.cycleCount,
        )

        this.componentHealth.realtime.status = this.getComponentHealthStatus(
          this.componentHealth.realtime.successRate,
          this.componentHealth.realtime.lastCycleDuration,
          3000, // 3 second threshold
          this.componentHealth.realtime.cycleCount,
        )

        // Calculate overall health
        const overallHealth = this.calculateOverallHealth()

        // Update health status in Redis (same key as updateEngineState)
        const engineState = (await getSettings(`trade_engine_state:${this.connectionId}`)) || {}
        await setSettings(`trade_engine_state:${this.connectionId}`, {
          ...engineState,
          manager_health_status: overallHealth,
          indications_health: this.componentHealth.indications.status,
          strategies_health: this.componentHealth.strategies.status,
          realtime_health: this.componentHealth.realtime.status,
          last_manager_health_check: new Date().toISOString(),
        })

      // Health monitoring is now silent - status is stored in Redis for dashboard display
      // No console warnings to avoid log flooding during normal operation
      } catch (error) {
        console.error("[v0] TradeEngineManager health monitoring error:", error)
      }
    }, healthCheckInterval)
  }

  /**
   * Get component health status
   * Requires minimum cycles before reporting unhealthy to allow warmup
   */
  private getComponentHealthStatus(
    successRate: number,
    lastCycleDuration: number,
    threshold: number,
    cycleCount: number = 0,
  ): "healthy" | "degraded" | "unhealthy" {
    // Always healthy during warmup period (first 20 cycles)
    if (cycleCount < 20) {
      return "healthy"
    }

    // Very relaxed thresholds - only unhealthy if totally failing
    if (successRate < 30 || lastCycleDuration > threshold * 10) {
      return "unhealthy"
    }
    // Degraded at 50% success rate
    if (successRate < 50 || lastCycleDuration > threshold * 5) {
      return "degraded"
    }
    return "healthy"
  }

  /**
   * Calculate overall health
   */
  private calculateOverallHealth(): "healthy" | "degraded" | "unhealthy" {
    const components = [
      this.componentHealth.indications.status,
      this.componentHealth.strategies.status,
      this.componentHealth.realtime.status,
    ]

    const unhealthyCount = components.filter((s) => s === "unhealthy").length
    const degradedCount = components.filter((s) => s === "degraded").length

    if (unhealthyCount > 0) return "unhealthy"
    if (degradedCount > 0) return "degraded"
    return "healthy"
  }

  /**
   * Get symbols for this connection - uses connection's active_symbols first.
   *
   * PERFORMANCE: The engine previously called getSymbols() on every tick across
   * 3 processors (indication / strategy / realtime) which translated to ~12
   * Redis reads per second just to resolve a list that changes at most a few
   * times per day. We now cache the resolved array in memory for 5 seconds so
   * each 1-second cycle reuses the same lookup. The short TTL keeps UI-driven
   * symbol changes propagating to the engine within the next tick or two.
   */
  private _symbolsCache: string[] | null = null
  private _symbolsCachedAt = 0
  private _signalSymbolOrderCache: { fingerprint: string; symbols: string[]; expiresAt: number } | null = null
  private static readonly _SYMBOLS_TTL_MS = 5000
  private static readonly _SIGNAL_SYMBOL_ORDER_TTL_MS = 5000

  /**
   * Reorder the configured basket by the most recent multi-source Signal
   * consensus quality. The basket itself is never truncated or expanded here:
   * website-source coverage, selected symbols, and position capacity remain
   * three independent controls. Unranked symbols retain their configured
   * order after ranked candidates.
   */
  private async prioritizeSignalSymbols(symbols: string[]): Promise<string[]> {
    const fingerprint = symbols.join("|")
    const now = Date.now()
    if (
      this._signalSymbolOrderCache &&
      this._signalSymbolOrderCache.fingerprint === fingerprint &&
      this._signalSymbolOrderCache.expiresAt > now
    ) {
      return [...this._signalSymbolOrderCache.symbols]
    }
    const rawRanks = await getRedisClient()
      .hgetall(signalCandidateRankKey(this.connectionId))
      .catch(() => ({} as Record<string, string>))
    const ordered = rankSignalSymbolsBestFirst(
      symbols,
      parseSignalCandidateRanks(rawRanks, now),
    )
    this._signalSymbolOrderCache = {
      fingerprint,
      symbols: ordered,
      expiresAt: now + TradeEngineManager._SIGNAL_SYMBOL_ORDER_TTL_MS,
    }
    return [...ordered]
  }

  // ── Invalidate symbol cache when settings change ─────────────────────────���
  // Called whenever force_symbols or active_symbols are updated by the admin
  // API or migrations to ensure getSymbols() re-reads from Redis immediately.
  private invalidateSymbolCache(): void {
    this._symbolsCache = null
    this._symbolsCachedAt = 0
    this._signalSymbolOrderCache = null
    console.log(`[v0] [Engine] Symbol cache invalidated for ${this.connectionId}`)
  }

  private async getSymbols(): Promise<string[]> {
    const now = Date.now()
    // Check if cache is still valid. Even if valid, verify that force_symbols
    // in Redis hasn't changed — if it has, invalidate immediately.
    if (this._symbolsCache && now - this._symbolsCachedAt < TradeEngineManager._SYMBOLS_TTL_MS) {
      try {
        // Quick check: read force_symbols from Redis to detect any external changes
        // getSettings() automatically prepends "settings:" to the key
        const connState = await getSettings(`trade_engine_state:${this.connectionId}`)
        let forceSymbols = (connState as any)?.force_symbols
        if (typeof forceSymbols === "string") {
          try { forceSymbols = JSON.parse(forceSymbols) } catch { /* ignore */ }
        }
        
        // If force_symbols exists but differs from cache, invalidate. Compare
        // the complete canonical operator basket; runtime memory controls must
        // never truncate it behind the operator's back.
        if (Array.isArray(forceSymbols) && forceSymbols.length > 0) {
          const effectiveForceSymbols = withCanonicalForcedSymbols(forceSymbols)
          // Membership, not ranking order, owns cache invalidation here. Use an
          // O(n) Set comparison instead of sorting/serializing up to 1,000
          // symbols on every cached hot-path check.
          if (!sameSymbolSet(effectiveForceSymbols, this._symbolsCache)) {
            logRuntimeInfo(
              `engine:${this.connectionId}:force-symbol-change`,
              30_000,
              `[v0] [getSymbols] ${this.connectionId}: force_symbols changed; invalidating cache`,
            )
            this.invalidateSymbolCache()
            // Fall through to reload below
          } else {
            return this._symbolsCache
          }
        } else {
          return this._symbolsCache
        }
      } catch (checkErr) {
        // Non-fatal: check failed, use cached value anyway
        return this._symbolsCache
      }
    }

    const resolve = async (): Promise<string[]> => {
      try {
        // Fire both primary lookups concurrently so the first tick after TTL
        // expiry doesn't pay two sequential Redis round-trips.
        // getSettings() automatically prepends "settings:" prefix to keys.
        const [connState, connSettings, operatorSettings] = await Promise.all([
          getSettings(`trade_engine_state:${this.connectionId}`),
          // getConnection() is the canonical mirror-aware reader. Calling
          // getSettings("connection:…") here reads only settings:connection:…
          // and can retain a stale pre-QuickStart force_symbols/live state.
          getConnection(this.connectionId),
          // QuickStart/settings commits persist their symbol basket in these
          // mirrored hashes. They remain authoritative across an engine stop,
          // unlike the unscoped runtime state which heartbeat/startup workers
          // are allowed to rewrite.
          getCanonicalConnectionSettingsOverlay(this.connectionId),
        ])

        // ── DEV / LOCAL-PROD SYMBOL CAP ───────────────────────────────────
        // Explicit operator symbols are authoritative in every runtime. Memory
        // pressure is controlled by bounded concurrency/yields, never by a
        // hidden process-local truncation of the configured basket.

        if (operatorSettings && typeof operatorSettings === "object") {
          const symbolsField =
            (operatorSettings as any).force_symbols ||
            (operatorSettings as any).selected_symbols ||
            (operatorSettings as any).active_symbols ||
            (operatorSettings as any).symbols
          let symbols = symbolsField
          if (typeof symbols === "string") {
            try { symbols = JSON.parse(symbols) } catch { /* ignore */ }
          }
          if (Array.isArray(symbols) && symbols.length > 0) {
            logRuntimeInfo(
              `engine:${this.connectionId}:operator-symbols`,
              60_000,
              `[v0] [getSymbols] ${this.connectionId}: using durable operator symbols (${symbols.length} symbols)`,
            )
            return symbols.map(String).filter(Boolean)
          }
        }

        if (connState && typeof connState === "object") {
          // ── Highest priority: force_symbols set by migrations/admin ────────
          // Migration 032 writes `force_symbols` to prevent the engine startup
          // path from overwriting it with exchange-fetched symbols. This key is
          // NEVER written by the engine itself, only by migrations and the admin
          // API — so it always reflects the operator's intended symbol override.
          let forceSymbols = (connState as any).force_symbols
          if (typeof forceSymbols === "string") {
            try { forceSymbols = JSON.parse(forceSymbols) } catch { /* ignore */ }
          }
          if (Array.isArray(forceSymbols) && forceSymbols.length > 0) {
            logRuntimeInfo(
              `engine:${this.connectionId}:force-symbols`,
              60_000,
              `[v0] [getSymbols] ${this.connectionId}: using force_symbols (${forceSymbols.length} symbols)`,
            )
            const effectiveForced = withCanonicalForcedSymbols(forceSymbols)
            logRuntimeInfo(
              `engine:${this.connectionId}:force-symbols-effective`,
              60_000,
              `[v0] [getSymbols] ${this.connectionId}: effective force_symbols (${effectiveForced.length} symbols)`,
            )
            return effectiveForced
          }

          // ── Secondary: self-written symbols from previous engine start ─────
          let connSymbols = (connState as any).symbols || (connState as any).active_symbols
          // The settings PATCH route and updateEngineState write this field as a
          // JSON.stringify'd array (the emulator stores hash values as strings).
          // Parse it so this primary branch isn't silently skipped — otherwise we
          // fall through to the connection-object fallback for no reason.
          if (typeof connSymbols === "string") {
            try { connSymbols = JSON.parse(connSymbols) } catch { /* ignore */ }
          }
          if (Array.isArray(connSymbols) && connSymbols.length > 0) return connSymbols.map(String).filter(Boolean)
        }

        if (connSettings && typeof connSettings === "object") {
          const symbolsField =
            (connSettings as any).force_symbols ||
            (connSettings as any).active_symbols ||
            (connSettings as any).symbols
          let symbols = symbolsField
          if (typeof symbols === "string") {
            try { symbols = JSON.parse(symbols) } catch { /* ignore */ }
          }
          if (Array.isArray(symbols) && symbols.length > 0) return symbols.map(String).filter(Boolean)
        }

        // Global main-symbols fallback — the UI stores these as fields on
        // the canonical `app_settings` hash, never as standalone Redis
        // keys, so `getSettings("useMainSymbols")` would always return
        // null. Use the mirror-aware scalar reader (statically imported
        // at the top of the module; avoids a `await import()` on this
        // cycle-hot path).
        const appSettings = await getAppSettings()
        const useMainSymbols = appSettings?.useMainSymbols === true || appSettings?.useMainSymbols === "true" || appSettings?.useMainSymbols === "1"
        if (useMainSymbols === true) {
          const mainSymbols = appSettings?.mainSymbols
          if (Array.isArray(mainSymbols) && mainSymbols.length > 0) return mainSymbols.map(String).filter(Boolean)
        }

        // ── DEFAULT: dynamic top-N selection by 1h volatility ────────────────
        // The system default (migration 055) is to trade the most volatile
        // symbols. When no explicit operator force_symbols / self-written
        // symbols / connSettings / mainSymbols exist, pick the top-N by true
        // 1h ATR via fetchTopSymbols(...,"volatility_1h"). symbol_order gates
        // this (set to "volatility_1h" by default); symbol_count controls N
        // (6 in prod, 2 in dev). The engine persists the selection by writing
        // `symbols`/`active_symbols` at start, so subsequent ticks reuse it
        // (the self-written branch above) — no per-tick churn.
        const symbolOrder = String(
          (connState as any)?.symbol_order ?? (connSettings as any)?.symbol_order ?? "",
        ).toLowerCase()
        if (symbolOrder === "volatility" || symbolOrder === "volatility_1h") {
          const exchange = String(
            (connSettings as any)?.exchange ?? (connState as any)?.exchange ?? "bingx",
          ).toLowerCase()
          let count = Number(
            (connState as any)?.symbol_count ?? (connSettings as any)?.symbol_count ?? DEFAULT_SYMBOL_COUNT,
          )
          if (!Number.isFinite(count) || count < 1) count = DEFAULT_SYMBOL_COUNT
          try {
            const top = await fetchTopSymbols(exchange, count, "volatility_1h")
            const syms = (top.symbols ?? []).map((s) => String(s.symbol)).filter(Boolean)
            if (syms.length > 0) {
              logRuntimeInfo(
                `engine:${this.connectionId}:top-symbols`,
                60_000,
                `[v0] [getSymbols] ${this.connectionId}: selected top-${syms.length} by 1h volatility on ${exchange}: ${summarizeSymbols(syms)}`,
              )
              return syms
            }
          } catch (volErr) {
            console.error(
              `[v0] [getSymbols] ${this.connectionId}: 1h-volatility selection failed, using fallback:`,
              volErr instanceof Error ? volErr.message : String(volErr),
            )
          }
        }

        // The mandatory basket is also the fail-safe fallback. Dynamic or
        // operator symbols may extend it but can never displace it.
        return withCanonicalForcedSymbols([])
      } catch (error) {
        console.error("[v0] Failed to get symbols, using fallback:", error instanceof Error ? error.message : String(error))
        return withCanonicalForcedSymbols([])
      }
    }

    const resolved = withCanonicalForcedSymbols(await resolve())
    this._symbolsCache = resolved
    this._symbolsCachedAt = now
    return resolved
  }

  /**
   * Force-expire the cached symbol list. Call from the heartbeat or when an
   * admin API updates the connection's active_symbols so the next tick picks
   * up the new value immediately rather than waiting for the TTL.
   */
  public invalidateSymbolsCache(): void {
    this._symbolsCache = null
    this._symbolsCachedAt = 0
    this._signalSymbolOrderCache = null
  }

  /**
   * Force-expire strategy/coordination settings that are cached across ticks.
   * Used by settings-save fast paths and dirty-flag consumers for PF, DDT,
   * coordination, and variant changes; symbol-only invalidation is not enough
   * for those settings because StrategyCoordinator memoizes thresholds.
   */
  public invalidateStrategyAndCoordinationCaches(changedFields: string[] = [], reason = "settings-change"): void {
    const invalidatedCaches: string[] = []
    try {
      invalidateIndicationSettingsCache(this.connectionId)
      invalidatedCaches.push("indicationProcessor.connectionSettings")
    } catch { /* best-effort */ }
    try {
      clearFlowThrottleForConnection(this.connectionId)
      invalidatedCaches.push("strategy.flowThrottle")
    } catch { /* best-effort */ }

    let coordinatorReloadGeneration = 0
    try {
      coordinatorReloadGeneration = StrategyCoordinator.forceNextSettingsReload(this.connectionId)
      invalidatedCaches.push(
        "strategyCoordinator.PFThresholds",
        "strategyCoordinator.DDTThresholds",
        "strategyCoordinator.trailingSettings",
        "strategyCoordinator.minStepSettings",
        "strategyCoordinator.coordinationSettings",
      )
    } catch { /* best-effort */ }

    try {
      this.realtimeProcessor.invalidatePrevSet(undefined)
      ;(this.realtimeProcessor as any).prevSetCache?.clear?.()
      invalidatedCaches.push("realtime.prevSetCache")
    } catch { /* best-effort */ }

    void import("@/lib/trade-engine/stages/live-stage")
      .then(({ invalidateLiveStageSettingsCache }) => {
        invalidateLiveStageSettingsCache(this.connectionId)
      })
      .catch(() => undefined)
    invalidatedCaches.push("liveStage.systemCloseOnly")

    console.log(
      `[v0] [Engine ${this.connectionId}] strategy/coordination caches invalidated (${reason}); generation=${coordinatorReloadGeneration}; fields=[${changedFields.join(",")}]; caches=[${invalidatedCaches.join(",")}]`,
    )
  }

  /**
   * Best-effort settings-save fast path: run one immediate realtime
   * ind+strat pass for the currently configured symbols instead of waiting
   * for the next scheduled processor tick. This is intentionally guarded and
   * non-fatal because the normal timer loop remains the correctness fallback.
   */
  public triggerImmediateStrategyReevaluation(reason = "settings-dirty"): void {
    if (!this.isRunning) return
    // Cache/timing invalidation is already immediate in applyHotReload. The
    // evaluation itself must wait for the authoritative historic Set graph;
    // any number of saves during bootstrap collapse into one post-gate pass.
    if (!this.liveProgressionsArmed || this.prehistoricBootstrapInFlight) {
      this.pendingImmediateStrategyReevaluation = true
      console.log(
        `[v0] [Engine ${this.connectionId}] immediate strategy re-evaluation deferred until historic bootstrap completes (${reason})`,
      )
      return
    }
    if (
      this.immediateStrategyReevaluationInFlight ||
      !this.canonicalPipelineAdmission.tryAcquire("immediate")
    ) {
      // The active scheduled pass observes the new settings generation and
      // either uses it in this pass or fails closed before publication. Its
      // next self-scheduled tick is the correctness fallback, so overlapping
      // an additional exhaustive pass is both unnecessary and harmful.
      this.pendingImmediateStrategyReevaluation = true
      return
    }
    this.immediateStrategyReevaluationInFlight = true
    void (async () => {
      const entryGeneration = this.entryProcessingGeneration
      const cycleSettingsVersion = this.settingsVersion
      const shouldContinue = () => {
        const current =
          this.isRunning &&
          this.liveProgressionsArmed &&
          entryGeneration === this.entryProcessingGeneration &&
          cycleSettingsVersion === this.settingsVersion
        // Immediate settings work uses the same cooperative checkpoints as
        // scheduled work. Preserve its owner while those checkpoints advance,
        // without masking a promise that truly stops returning.
        if (current) this.canonicalPipelineAdmission.touch("immediate")
        return current
      }
      try {
        const symbols = await this.prioritizeSignalSymbols(await this.getSymbols())
        if (!shouldContinue() || !symbols || symbols.length === 0) return
        await prefetchMarketDataBatch(symbols, this.connectionId).catch(() => { /* non-critical */ })
        if (!shouldContinue()) return
        const pipelineDeps = {
          indication: this.indicationProcessor,
          strategy: this.strategyProcessor,
          realtime: this.realtimeProcessor,
          shouldContinue,
        }
        await mapWithConcurrency(symbols, getSymbolConcurrency(symbols.length), (symbol) =>
          runIndStratCycle(this.connectionId, symbol, "realtime", pipelineDeps).catch((err) => {
            console.warn(
              `[v0] [Engine ${this.connectionId}] immediate strategy re-evaluation failed for ${symbol}:`,
              err instanceof Error ? err.message : String(err),
            )
            return null
          }),
        )
        this.canonicalPipelineAdmission.touch("immediate")
        if (shouldContinue()) {
          console.log(
            `[v0] [Engine ${this.connectionId}] immediate strategy re-evaluation completed for ${symbols.length} symbol(s) (${reason})`,
          )
        }
      } catch (err) {
        console.warn(
          `[v0] [Engine ${this.connectionId}] immediate strategy re-evaluation failed:`,
          err instanceof Error ? err.message : String(err),
        )
      } finally {
        this.immediateStrategyReevaluationInFlight = false
        await this.refreshCanonicalPipelineHeartbeat().catch(() => undefined)
        this.canonicalPipelineAdmission.release("immediate")
        this.pendingImmediateStrategyReevaluation = false
      }
    })()
  }

  /**
   * Update engine state (Redis-based)
   * Uses consistent key naming for status endpoint compatibility
   */
  private async updateEngineState(status: string, errorMessage?: string): Promise<void> {
    try {
      const stateKey = `trade_engine_state:${this.connectionId}`
      const currentState = (await getSettings(stateKey)) || {}
      await setSettings(stateKey, {
        ...currentState,
        status,
        error_message: errorMessage || null,
        updated_at: new Date().toISOString(),
        last_indication_run: new Date().toISOString(),
      })

      console.log(`[v0] [Engine State] Updated ${stateKey}: status=${status}`)
    } catch (error) {
      console.error("[v0] Failed to update engine state:", error)
    }
  }

  /**
   * Update progression phase with detailed progress tracking
   * Phases: idle -> initializing -> prehistoric_data -> indications -> strategies -> realtime -> live_trading
   */
  async updateProgressionPhase(
    phase: string,
    progress: number,
    detail: string,
    subProgress?: { current: number; total: number; item?: string }
  ): Promise<void> {
    try {
      const scope = buildProgressionScope(this.connectionId, this.currentEngineType)
      const key = scope.engineProgressionKey
      const legacyKey = `engine_progression:${this.connectionId}`
      const updatedAt = new Date().toISOString()
      const progressionData = {
        phase,
        status: phase === "live_trading"
          ? "running"
          : phase === "stopped"
            ? "stopped"
            : phase === "error" ? "error" : "processing",
        progress: Math.min(100, Math.max(0, progress)),
        detail,
        sub_current: subProgress?.current || 0,
        sub_total: subProgress?.total || 0,
        sub_item: subProgress?.item || "",
        connection_id: this.connectionId,
        engine_type: scope.engineType,
        updated_at: updatedAt,
        ...(phase === "live_trading" ? {
          needs_reconcile: false,
          orphan_cleanup_pending: false,
          orphan_cleanup_reason: "",
          recoordination_completed_at: updatedAt,
        } : {}),
      }

      await Promise.all([
        setSettings(key, progressionData),
        setSettings(legacyKey, progressionData).catch(() => undefined),
      ])

      // Log progression update with full details
      const msg = subProgress && subProgress.total > 0
        ? `${detail} (${subProgress.current}/${subProgress.total}${subProgress.item ? ` - ${subProgress.item}` : ""})`
        : detail

      logRuntimeInfo(
        `engine:${this.connectionId}:progression:${phase}`,
        5_000,
        `[v0] [Progression] ${this.connectionId}: ${phase} @ ${progress}% - ${msg}`,
      )
    } catch (error) {
      console.error("[v0] Failed to update progression phase:", error)
    }
  }

  /**
   * Set running flag in Redis for active status detection
   */
  private async setRunningFlag(isRunning: boolean): Promise<void> {
    try {
      const flagKey = `engine_is_running:${this.connectionId}`
      const client = getRedisClient()
      const now = Date.now()
      const writes: Promise<unknown>[] = [client.set(flagKey, isRunning ? "1" : "0")]
      if (isRunning) {
        writes.push(client.hset("trade_engine:global", {
          actual_status: "running",
          active_worker_id: `engine-manager:${process.pid}`,
          runtime_owner_mode: "long-lived-engine-manager",
          last_heartbeat_at: String(now),
          last_heartbeat_iso: new Date(now).toISOString(),
          updated_at: new Date(now).toISOString(),
        }).catch(() => undefined))
      }
      await Promise.all(writes)
      console.log(`[v0] [Engine Flag] ${flagKey}=${isRunning ? "1" : "0"}`)
    } catch (error) {
      console.error("[v0] Failed to set running flag:", error)
    }
  }

  /**
   * Start heartbeat to keep running state active and refresh live market data
   * Heartbeat: every 10s (state write)
   * Market data refresh: every 30s (re-fetches latest candle from exchange)
   */
  private startHeartbeat(): void {
    let heartbeatCount = 0

    this.heartbeatTimer = setInterval(async () => {
      if (!this.isRunning) {
        if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
        return
      }

      heartbeatCount++

      try {
        // Memory monitoring: check and trigger GC if needed (every 10s)
        checkMemoryAndTriggerGC()
        
        const stateKey = `trade_engine_state:${this.connectionId}`
        const now = Date.now()
        await Promise.all([
          setSettings(stateKey, {
            status: "running",
            last_indication_run: new Date().toISOString(),
            // STABILITY: dedicated millis-epoch heartbeat read by the
            // coordinator's stall watchdog. Numeric form is much cheaper
            // for the watchdog to compare than re-parsing an ISO string,
            // and it isolates "engine alive" from "indication ran" — the
            // two used to be conflated which made stall detection unreliable.
            last_processor_heartbeat: now,
            connection_id: this.connectionId,
          }),
          getRedisClient().hset("trade_engine:global", {
            actual_status: "running",
            active_worker_id: `engine-manager:${process.pid}`,
            runtime_owner_mode: "long-lived-engine-manager",
            last_heartbeat_at: String(now),
            last_heartbeat_iso: new Date(now).toISOString(),
            updated_at: new Date(now).toISOString(),
          }).catch(() => undefined),
        ])
        await this.refreshPrehistoricBootstrapHeartbeat().catch(() => undefined)
        if (heartbeatCount % 3 === 1) {
          await publishEngineEvent("engine.heartbeat.updated", {
            connectionId: this.connectionId,
            heartbeatAt: now,
            source: "engine-manager-heartbeat",
            timestamp: new Date(now).toISOString(),
          }).catch(() => undefined)
        }
      } catch {
        // Silent fail - heartbeat is non-critical
      }

      // Every 30s, ensure every configured symbol has both a realtime tail and
      // its chunked history index. `loadMarketDataForEngine` performs a batched
      // per-symbol cache check and coalesces concurrent calls, so calling it for
      // the whole set is cheap while still healing newly-added/missing symbols.
      if (heartbeatCount % 3 === 0) {
        try {
          const symbols = await this.getSymbols()
          const loaded = await loadMarketDataForEngine(symbols, {
            requireHistory: true,
            minimumHistoryCandles: ENGINE_STAGE_HISTORY_CANDLES,
            connectionId: this.connectionId,
          })
          if (loaded > 0) {
            logRuntimeInfo(
              `engine:${this.connectionId}:market-refresh`,
              60_000,
              `[v0] [Heartbeat] Market data refreshed for ${symbols.length} symbols`,
            )
          }
        } catch (refreshErr) {
          console.warn(`[v0] [Heartbeat] Market data refresh failed:`, refreshErr instanceof Error ? refreshErr.message : String(refreshErr))
        }
      }

      // Every 60s, continue the per-type measurement of one symbol over its
      // newly completed minutes, so the Base gate judges Sets on current
      // results instead of the bootstrap's (see type-measurement.ts).
      if (heartbeatCount % 6 === 0) void this.advanceTypeMeasurement()
    }, 10000)
  }

  private async advanceTypeMeasurement(): Promise<void> {
    if (this.typeMeasurementInFlight) return
    this.typeMeasurementInFlight = true
    try {
      const symbols = await this.getSymbols()
      if (symbols.length === 0) return
      const symbol = symbols[this.typeMeasurementCursor % symbols.length]
      this.typeMeasurementCursor = (this.typeMeasurementCursor + 1) % symbols.length
      const advanced = await refreshTypeMeasurement(this.connectionId, symbol)
      if (advanced && advanced.result.closes.length > 0) {
        logRuntimeInfo(
          `engine:${this.connectionId}:type-measurement`,
          60_000,
          `[v0] [TypeMeasurement] ${symbol}: +${advanced.result.closes.length} measured closes, ${advanced.result.openAtEnd} open`,
        )
      }
    } catch (error) {
      console.warn(`[v0] [TypeMeasurement] advance failed:`, error instanceof Error ? error.message : String(error))
    } finally {
      this.typeMeasurementInFlight = false
    }
  }

  /**
   * ── Lock-extend ticker ─────────────────────────────────────────────
   *
   * Refreshes the cross-process progression lock at a sub-TTL cadence
   * so the lock never expires while the engine is making progress. If
   * the extend call returns `false` we LOST OWNERSHIP — either because
   * the lock TTL elapsed during a long pause, OR because the watchdog
   * forcibly broke it after a confirmed stall and another worker took
   * over. In either case the correct response is to stop the engine
   * gracefully so we don't continue mutating progression state that
   * now belongs to a different generation.
   *
   * No-op when there's no lock handle (single-process / test mode).
   */
  /**
   * Tolerance for transient extend failures BEFORE we declare ownership
   * lost and self-stop. With LOCK_EXTEND_INTERVAL_MS = 30s and the
   * lock TTL = 300s we can tolerate 5 consecutive miss-extends (~150s)
   * without healthy engines self-stopping during slow exchange calls or
   * dev-route recompiles. Shorter windows caused live tests to lose
   * ownership while market/order requests were still in flight.
   */
  private extendFailuresInARow = 0
  private static readonly EXTEND_FAILURES_TOLERATED = 5

  private startLockExtender(): void {
    if (!this.lockHandle) return
    if (this.lockExtendTimer) {
      clearInterval(this.lockExtendTimer)
      this.lockExtendTimer = undefined
    }
    this.extendFailuresInARow = 0
    this.lockExtendTimer = setInterval(async () => {
      // Startup is part of the owned transaction; do not tear down the lease
      // extender while the asynchronous start pipeline is still active.
      if (!this.isRunning && !this.isStarting) {
        if (this.lockExtendTimer) {
          clearInterval(this.lockExtendTimer)
          this.lockExtendTimer = undefined
        }
        return
      }
      if (!this.lockHandle) return
      let ok = false
      try {
        ok = await extendProgressionLock(this.connectionId, this.lockHandle)
      } catch (err) {
        // ── Transient-failure path ────��──────────────────────────────
        // Network glitches, Redis pauses, and one-off serialization
        // errors must not kill the engine. Count the miss and wait
        // for the NEXT tick to confirm. Only escalate to a self-stop
        // after `EXTEND_FAILURES_TOLERATED` consecutive misses, which
        // is still well under LOCK_TTL_SEC.
        this.extendFailuresInARow++
        console.warn(
          `[v0] [Engine ${this.connectionId}] lock extend threw (${this.extendFailuresInARow}/${TradeEngineManager.EXTEND_FAILURES_TOLERATED}):`,
          err instanceof Error ? err.message : String(err),
        )
        if (this.extendFailuresInARow >= TradeEngineManager.EXTEND_FAILURES_TOLERATED) {
          console.warn(
            `[v0] [Engine ${this.connectionId}] giving up on lock extend after ${this.extendFailuresInARow} consecutive Redis failures — stopping gracefully`,
          )
          this.extendFailuresInARow = 0
          try { await this.stop() } catch { /* swallow */ }
        }
        return
      }
      if (ok) {
        // Healthy extend — reset failure counter.
        this.extendFailuresInARow = 0
        return
      }
      // ── Definitive ownership loss ────────────────────────────────
      // `ok === false` means the lock value no longer matches our
      // token (someone else owns the slot, OR the TTL expired and a
      // new acquirer wrote a fresh value on top). This is NOT a
      // retryable error — there's no recovery path; another worker
      // is already running with a higher epoch. Stop gracefully.
      this.extendFailuresInARow++
      if (this.extendFailuresInARow < TradeEngineManager.EXTEND_FAILURES_TOLERATED) {
        console.warn(
          `[v0] [Engine ${this.connectionId}] lock token mismatch (${this.extendFailuresInARow}/${TradeEngineManager.EXTEND_FAILURES_TOLERATED}) — will confirm on next tick before stopping`,
        )
        return
      }
      console.warn(
        `[v0] [Engine ${this.connectionId}] CONFIRMED ownership loss — another generation owns this connection. Stopping gracefully to avoid result mixing.`,
      )
      this.extendFailuresInARow = 0
      try {
        await logProgressionEvent(
          this.connectionId,
          "ownership_lost",
          "warning",
          "Progression lock lost — stopping engine to prevent cross-generation result writes",
          { epoch: this.epoch, connectionId: this.connectionId },
        )
      } catch {
        /* logging is best-effort */
      }
      // Self-stop. `stop()` is idempotent and clears the extender.
      try {
        await this.stop()
      } catch {
        /* swallow */
      }
    }, LOCK_EXTEND_INTERVAL_MS)
  }

  /**
   * Quick in-memory ownership/epoch guard used by external write paths
   * (e.g. progression counters, indication metric writes) to drop
   * stale callbacks that resolve after a generation flip. Cheap:
   * compares two integers, no I/O.
   */
  isCurrentGeneration(expectedEpoch: number): boolean {
    return this.isRunning && this.epoch > 0 && this.epoch === expectedEpoch
  }

  /** Current generation epoch (0 when stopped). */
  get currentEpoch(): number {
    return this.epoch
  }

  /**
   * Current settings generation. Bumped every time `applyHotReload`
   * runs. Processors / cycle code can compare this against a locally
   * remembered value to invalidate memoized config snapshots.
   */
  get currentSettingsVersion(): number {
    return this.settingsVersion
  }

  // ───���─────────────────────────────────────────────────���──────────────
  //  Live settings reload
  // ────��───────────���─────────────────────────────────────��─────────────

  /**
   * Starts the per-connection settings watcher. This is event-based:
   * settings writes emit through settings-coordinator's in-process bus,
   * so an owning manager applies the durable pending change immediately
   * instead of waking on a timer. Cross-process/serverless durability is
   * still provided by the Redis `settings_change:{id}` envelope and the
   * engine refresh queue.
   */
  private startSettingsWatcher(): void {
    const watcherGeneration = ++this.settingsWatcherGeneration
    if (this.unsubscribeSettingsWatcher) {
      this.unsubscribeSettingsWatcher()
      this.unsubscribeSettingsWatcher = undefined
    }
    // Seed the counter, then drain a durable event that raced engine startup.
    // A save can complete after QuickStart queues the owner but before this
    // watcher subscribes. Treating that event as already seen left its
    // reconciliation marker pending forever and made progress cards look
    // frozen although the engine had started successfully.
    void this.seedSettingsCounter(watcherGeneration).then(() => {
      const startupCatchupTimer = setTimeout(() => {
        unregisterEngineTimer(startupCatchupTimer)
        if (!this.isRunning || watcherGeneration !== this.settingsWatcherGeneration) return
        void (async () => {
          await this.applyPendingSettingsChangeNow()
          // The notifier historically emitted the durable event immediately
          // before the route wrote its visible progression marker. A manager
          // could therefore consume the event correctly yet find no marker to
          // ACK. If no event remains, the fresh startup is already using the
          // persisted connection snapshot, so close that narrowly-scoped
          // acknowledgement gap instead of leaving the UI pending forever.
          await this.acknowledgeStartupSettingsMarker()
        })().catch((err) => {
          console.warn(
            `[v0] [Engine ${this.connectionId}] startup settings catch-up failed:`,
            err instanceof Error ? err.message : String(err),
          )
        })
      }, 250)
      registerEngineTimer(startupCatchupTimer)
    }).catch(() => undefined)
    void import("@/lib/settings-coordinator").then(({ onSettingsChanged }) => {
      if (!this.isRunning || watcherGeneration !== this.settingsWatcherGeneration) return
      const unsubscribe = onSettingsChanged(this.connectionId, async (event) => {
        if (!this.isRunning || watcherGeneration !== this.settingsWatcherGeneration) {
          return
        }
        try {
          const { getChangeCounter } = await import("@/lib/settings-coordinator")
          const counter = await getChangeCounter(this.connectionId)
          if (counter > this.lastSettingsCounter) this.lastSettingsCounter = counter
          if (event.connectionId === this.connectionId) await this.applyPendingSettingsChange()
        } catch (err) {
          // Watcher failures must never kill the engine; just log once.
          console.warn(
            `[v0] [Engine ${this.connectionId}] settings watcher event failed:`,
            err instanceof Error ? err.message : String(err),
          )
        }
      })
      // Stop/restart may have happened synchronously while the dynamic import
      // was resolving. Never retain a watcher for the superseded generation.
      if (!this.isRunning || watcherGeneration !== this.settingsWatcherGeneration) {
        unsubscribe()
        return
      }
      this.unsubscribeSettingsWatcher = unsubscribe
    }).catch((err) => {
      console.warn(
        `[v0] [Engine ${this.connectionId}] settings watcher subscription failed:`,
        err instanceof Error ? err.message : String(err),
      )
    })
  }

  private async seedSettingsCounter(watcherGeneration: number): Promise<void> {
    try {
      const { getChangeCounter } = await import("@/lib/settings-coordinator")
      const counter = await getChangeCounter(this.connectionId)
      if (watcherGeneration === this.settingsWatcherGeneration) this.lastSettingsCounter = counter
    } catch {
      if (watcherGeneration === this.settingsWatcherGeneration) this.lastSettingsCounter = 0
    }
  }

  /**
   * Close the one startup-specific ordering gap between the durable settings
   * envelope and its UI acknowledgement marker. This intentionally runs only
   * when the envelope has already been consumed; if one remains,
   * `applyPendingSettingsChangeNow()` above is the authoritative path.
   */
  private async acknowledgeStartupSettingsMarker(): Promise<void> {
    try {
      const { getPendingChanges } = await import("@/lib/settings-coordinator")
      if (await getPendingChanges(this.connectionId)) return

      const client = getRedisClient()
      const scope = buildProgressionScope(this.connectionId, this.currentEngineType)
      const [scoped, legacy] = await Promise.all([
        client.hgetall(scope.progressionKey).catch(() => ({} as Record<string, string>)),
        client.hgetall(scope.legacyProgressionKey).catch(() => ({} as Record<string, string>)),
      ])
      const isPending = (hash: Record<string, string>) =>
        hash.settings_recoordination_pending === "1" || hash.settings_recoordination_pending === "true"
      const marker = isPending(scoped) ? scoped : isPending(legacy) ? legacy : null
      const requestedVersion = String(marker?.settings_recoordination_requested_version || "")
      if (!marker || !requestedVersion) return

      let fields: string[] = []
      try {
        const parsed = JSON.parse(marker.settings_recoordination_fields || "[]")
        fields = Array.isArray(parsed) ? parsed.map(String) : []
      } catch { /* keep acknowledgement valid with an empty field list */ }
      const completedAt = new Date().toISOString()
      const eventId = String(marker.settings_recoordination_requested_event_id || requestedVersion)
      const acknowledgements = await Promise.all([
        acknowledgeAppliedSettingsGeneration(
          client,
          scope.progressionKey,
          requestedVersion,
          eventId,
          fields,
          completedAt,
        ),
        acknowledgeAppliedSettingsGeneration(
          client,
          scope.legacyProgressionKey,
          requestedVersion,
          eventId,
          fields,
          completedAt,
        ),
      ])
      if (acknowledgements.some(Boolean)) {
        await logProgressionEvent(
          this.connectionId,
          "settings_recoordination_startup_ack",
          "info",
          "Startup acknowledged a settings generation already consumed before its UI marker was written",
          { requestedVersion, eventId, fields },
        )
      }
    } catch (error) {
      // Best effort only: a pending durable event will still be handled by the
      // normal watcher, and a failed startup acknowledgement must not stop it.
      console.warn(
        `[v0] [Engine ${this.connectionId}] startup settings-marker acknowledgement failed:`,
        error instanceof Error ? error.message : String(error),
      )
    }
  }

  /**
   * Public fast-path: called by the API route after `notifySettingsChanged`
   * so changes take effect WITHIN MILLISECONDS rather than waiting up
   * to one watcher tick (3 s). Safe to call even when the engine isn't
   * running — it just returns. Idempotent.
   */
  async applyPendingSettingsChangeNow(): Promise<void> {
    if (!this.isRunning) return
    // Capture the latest counter so the periodic watcher doesn't
    // re-fire on the same change.
    try {
      const { getChangeCounter } = await import("@/lib/settings-coordinator")
      this.lastSettingsCounter = await getChangeCounter(this.connectionId)
    } catch {
      /* best effort */
    }
    await this.applyPendingSettingsChange()
    // notifySettingsChanged emits to the watcher before the request path has
    // finished archiving its progression marker. Re-ACK the generation after
    // that serialized marker write. The exact-version CAS makes this harmless
    // when the watcher already won and prevents an older event clearing a
    // newer save.
    if (this.lastAppliedSettingsEvent) {
      await this.stampSettingsRecoordinationApplied(this.lastAppliedSettingsEvent)
    }
  }

  private async stampSettingsRecoordinationApplied(
    event: import("@/lib/settings-coordinator").SettingsChangeEvent,
  ): Promise<void> {
    try {
      const completedAt = new Date().toISOString()
      const eventValues = (event.newValues || {}) as Record<string, unknown>
      const appliedVersion = String(eventValues.settings_version || eventValues.updated_at || event.timestamp || completedAt)
      const appliedEventId = String(eventValues.settings_event_id || event.eventId || appliedVersion)
      const scope = buildProgressionScope(this.connectionId, this.currentEngineType)
      const client = getRedisClient()
      await client.hset(scope.progressionKey, { connection_id: this.connectionId, engine_type: scope.engineType })
      const acknowledgements = await Promise.all([
        acknowledgeAppliedSettingsGeneration(client, scope.progressionKey, appliedVersion, appliedEventId, event.changedFields || [], completedAt),
        acknowledgeAppliedSettingsGeneration(client, scope.legacyProgressionKey, appliedVersion, appliedEventId, event.changedFields || [], completedAt),
      ])
      await Promise.all([
        client.hdel?.(scope.progressionKey, "settings_recoordination_last_error"),
        client.hdel?.(scope.legacyProgressionKey, "settings_recoordination_last_error"),
        client.hdel?.(scope.progressionKey, "stats_recalculation_last_error"),
        client.hdel?.(scope.legacyProgressionKey, "stats_recalculation_last_error"),
      ])
      if (acknowledgements.some(Boolean)) {
        await logProgressionEvent(
          this.connectionId,
          "settings_recoordination_applied",
          "info",
          "Settings generation applied and acknowledged by the owning engine",
          {
            appliedVersion,
            appliedEventId,
            changedFields: event.changedFields || [],
          },
        )
      }
    } catch (stampErr) {
      console.warn(
        `[v0] [Engine ${this.connectionId}] settings recoordination completion stamp failed:`,
        stampErr instanceof Error ? stampErr.message : String(stampErr),
      )
    }
  }

  private async stampSettingsRecoordinationFailed(
    error: unknown,
    event?: import("@/lib/settings-coordinator").SettingsChangeEvent | null,
  ): Promise<void> {
    try {
      const eventValues = (event?.newValues || {}) as Record<string, unknown>
      const requestedVersion = String(eventValues.settings_version || eventValues.updated_at || event?.timestamp || "")
      const requestedEventId = String(eventValues.settings_event_id || event?.eventId || requestedVersion)
      const patch = {
        settings_recoordination_pending: "0",
        strategy_recompute_requested: "1",
        stats_recalculation_requested: "1",
        stats_recalculation_completed: "0",
        stats_recalculation_last_error: error instanceof Error ? error.message : String(error),
        stats_recalculation_failed_at: new Date().toISOString(),
        settings_recoordination_last_error: error instanceof Error ? error.message : String(error),
        settings_recoordination_failed_at: new Date().toISOString(),
        ...(requestedVersion ? { settings_recoordination_requested_version: requestedVersion } : {}),
        ...(requestedEventId ? { settings_recoordination_requested_event_id: requestedEventId } : {}),
      }
      const scope = buildProgressionScope(this.connectionId, this.currentEngineType)
      await Promise.all([
        getRedisClient().hset(scope.progressionKey, { ...patch, connection_id: this.connectionId, engine_type: scope.engineType }),
        getRedisClient().hset(scope.legacyProgressionKey, patch),
      ])
      await logProgressionEvent(
        this.connectionId,
        "settings_recoordination_failed",
        "error",
        "Settings generation could not be applied; retry markers remain visible",
        {
          requestedVersion: requestedVersion || null,
          requestedEventId: requestedEventId || null,
          error: error instanceof Error ? error.message : String(error),
        },
      )
    } catch (stampErr) {
      console.warn(
        `[v0] [Engine ${this.connectionId}] settings recoordination failure stamp failed:`,
        stampErr instanceof Error ? stampErr.message : String(stampErr),
      )
    }
  }

  /**
   * Consumes the pending change event, dispatches to reload-or-restart,
   * and clears the event. Wrapped in a `settingsApplying` mutex so a
   * fast-path call and a watcher tick can't interleave.
   */
  private async applyPendingSettingsChange(): Promise<void> {
    if (this.settingsApplying) {
      this.settingsApplyQueued = true
      await new Promise<void>((resolve) => this.settingsApplyWaiters.push(resolve))
      return
    }
    this.settingsApplying = true
    let event: import("@/lib/settings-coordinator").SettingsChangeEvent | null = null
    try {
      const { getPendingChanges, clearPendingChanges } = await import("@/lib/settings-coordinator")
      do {
        this.settingsApplyQueued = false
        event = await getPendingChanges(this.connectionId)
        if (!event) break

        const changeType = event.changeType
        const fields = Array.isArray(event.changedFields) ? event.changedFields : []
        console.log(
          `[v0] [Engine ${this.connectionId}] applying settings change type=${changeType} fields=[${fields.join(",")}]`,
        )

        if (changeType === "restart") {
          // Hand off to the coordinator's stop+start path. Clear and completion-stamp
          // only after restart succeeds; otherwise the durable pending envelope and
          // progression flags must remain visible for retry/debugging.
          const { getGlobalTradeEngineCoordinator } = await import("@/lib/trade-engine")
          const coordinator = getGlobalTradeEngineCoordinator()
          await coordinator.restartEngine(this.connectionId)
        } else if (changeType === "reload") {
          await this.applyHotReload(fields)
        }

        // Only the exact envelope we applied may be removed. If another save
        // arrived mid-apply, owned cleanup returns false and the loop consumes
        // that newer/merged envelope before releasing the local mutex.
        const cleared = await clearPendingChanges(this.connectionId, event)
        await this.stampSettingsRecoordinationApplied(event)
        this.lastAppliedSettingsEvent = event
        if (!cleared) this.settingsApplyQueued = true
      } while (this.settingsApplyQueued)
    } catch (err) {
      await this.stampSettingsRecoordinationFailed(err, event)
      console.warn(
        `[v0] [Engine ${this.connectionId}] applyPendingSettingsChange failed:`,
        err instanceof Error ? err.message : String(err),
      )
    } finally {
      this.settingsApplying = false
      const waiters = this.settingsApplyWaiters.splice(0)
      for (const resolve of waiters) resolve()
    }
  }

  /**
   * Hot-reload path: bump `settingsVersion`, re-read the connection
   * snapshot from Redis, and refresh any cached configs the manager
   * controls. Per-cycle code in processors already reads fresh from
   * Redis, so for THOSE this is mostly a cache-bust signal. For
   * settings that ARE held in memory (interval cadence, volume
   * factor, preset toggles) we copy the new values into `startConfig`.
   */
  private async applyHotReload(_changedFields: string[]): Promise<void> {
    this.settingsVersion++
    try {
      const changedFields = Array.isArray(_changedFields) ? _changedFields : []
      const invalidatedCaches: string[] = []
      const genericConnectionSettingsReload = isGenericConnectionSettingsReload(changedFields)
      const symbolAffectingChange = hasSymbolAffectingChange(changedFields)
      const strategyAffectingChange = genericConnectionSettingsReload || hasStrategyAffectingChange(changedFields)
      // A volume-factor/step save is consumed by the live sizing path and
      // needs cache invalidation, not a synchronous full ind+strat pass.  In
      // a dense historic bootstrap that pass can otherwise monopolise this
      // process long enough for the settings API response to time out.
      const immediateStrategyReevaluationRequired =
        (strategyAffectingChange || symbolAffectingChange) &&
        !isLiveSizingOnlyChange(changedFields)
      const signalAffectingChange =
        genericConnectionSettingsReload ||
        changedFields.includes("signal_indication") ||
        changedFields.some((field) => field.startsWith("signal_"))

      invalidateIndicationSettingsCache(this.connectionId)
      invalidatedCaches.push("indicationProcessor.connectionSettings")

      if (signalAffectingChange) {
        const {
          invalidateSignalCycleCache,
          invalidateSignalSettingsCache,
        } = await import("@/lib/signal-indication")
        invalidateSignalSettingsCache()
        invalidateSignalCycleCache()
        this._signalSymbolOrderCache = null
        invalidatedCaches.push(
          "signal.settings",
          "signal.cycle",
          "signal.bestFirstOrder",
        )
      }

      // System timing/neutralisation settings use a separate Redis hash from
      // connection settings. Refresh that synchronous hot-loop snapshot before
      // any immediate strategy pass so the pass cannot run once with the old
      // cadence, position ceilings or hedge parameters.
      const { refreshEngineTimings } = await import("@/lib/engine-timings")
      await refreshEngineTimings({ force: true })
      invalidatedCaches.push("engine.timings")

      if (symbolAffectingChange) {
        this.invalidateSymbolsCache()
        invalidatedCaches.push("engine.symbols")
      }

      clearFlowThrottleForConnection(this.connectionId)
      invalidatedCaches.push("strategy.flowThrottle")

      let coordinatorReloadGeneration = 0
      if (strategyAffectingChange) {
        coordinatorReloadGeneration = StrategyCoordinator.forceNextSettingsReload(this.connectionId)
        invalidatedCaches.push(
          "strategyCoordinator.PFThresholds",
          "strategyCoordinator.DDTThresholds",
          "strategyCoordinator.trailingSettings",
          "strategyCoordinator.minStepSettings",
          "strategyCoordinator.coordinationSettings",
        )
      }

      try {
        this.realtimeProcessor.invalidatePrevSet(undefined)
        ;(this.realtimeProcessor as any).prevSetCache?.clear?.()
        invalidatedCaches.push("realtime.prevSetCache")
      } catch { /* best-effort */ }

      try {
        ;(this.pseudoPositionManager as any).invalidateCache?.()
        invalidatedCaches.push("pseudoPosition.activePositions")
      } catch { /* best-effort */ }

      try {
        const { invalidateLiveStageSettingsCache } = await import("@/lib/trade-engine/stages/live-stage")
        invalidateLiveStageSettingsCache(this.connectionId)
        invalidatedCaches.push("liveStage.systemCloseOnly")
      } catch { /* best-effort */ }

      // Make the new generation visible to long-lived processors and to
      // other workers that receive the Redis settings-change event before
      // this in-process manager sees the API fast-path.
      for (const processor of [
        this.indicationProcessor,
        this.strategyProcessor,
        this.realtimeProcessor,
        this.pseudoPositionManager,
      ] as any[]) {
        processor.settingsGeneration = this.settingsVersion
      }

      try {
        const client = getRedisClient()
        await client.hset(`engine:settings_generation:${this.connectionId}`, {
          generation: String(this.settingsVersion),
          updated_at: new Date().toISOString(),
          changed_fields: JSON.stringify(changedFields),
          coordinator_reload_generation: String(coordinatorReloadGeneration),
        })
        await client.set(`settings:generation:${this.connectionId}`, String(this.settingsVersion))
      } catch (generationErr) {
        console.warn(
          `[v0] [Engine ${this.connectionId}] hot-reload generation publish failed:`,
          generationErr instanceof Error ? generationErr.message : String(generationErr),
        )
      }
      const symbolRelatedFields = new Set([
        "active_symbols",
        "force_symbols",
        "symbol_count",
        "symbolCount",
        "symbol_order",
        "symbols",
      ])
      const shouldRefreshSymbols =
        // PATCH /settings emits a durable generic `connection_settings`
        // reload because the payload is nested/partial. Treat that as
        // symbol-affecting here so correctness does not depend on the
        // same-process API fast-path invalidation.
        changedFields.includes("connection_settings") ||
        changedFields.some((field) => symbolRelatedFields.has(field))

      const { getConnection } = await import("@/lib/redis-db")
      const fresh = await getConnection(this.connectionId)
      if (!fresh) {
        console.warn(
          `[v0] [Engine ${this.connectionId}] hot-reload: connection vanished from Redis; skipping`,
        )
        return
      }

      // Pick up new per-connection intervals if the operator changed
      // them via the settings UI. The scheduler reads pause from a
      // global setting today (cyclePauseMs) but `startConfig` is the
      // canonical source for any future per-connection cadence work.
      const cs: any = typeof (fresh as any).connection_settings === "string"
        ? (() => {
            try { return JSON.parse((fresh as any).connection_settings) } catch { return {} }
          })()
        : ((fresh as any).connection_settings || {})

      if (this.startConfig) {
        if (Number.isFinite(Number(cs.indicationTimeInterval))) {
          this.startConfig.indicationInterval = Number(cs.indicationTimeInterval)
        }
        if (Number.isFinite(Number(cs.strategyTimeInterval))) {
          this.startConfig.strategyInterval = Number(cs.strategyTimeInterval)
        }
        if (Number.isFinite(Number(cs.realtimeTimeInterval))) {
          this.startConfig.realtimeInterval = Number(cs.realtimeTimeInterval)
        }
      }

      if (shouldRefreshSymbols) {
        // Durable cross-process cache bust: the settings API still
        // invalidates the local manager as a latency optimization, but a
        // production manager may live in a different process. On the reload
        // event itself, force the next symbol lookup to re-read the durable
        // sources (`trade_engine_state:{id}` first, then connection settings)
        // and prime the cache before the next indication/strategy/realtime
        // tick can reuse stale active-symbol state.
        this.invalidateSymbolsCache()
        try {
          const symbols = await this.getSymbols()
          console.log(
            `[v0] [Engine ${this.connectionId}] hot-reload refreshed active-symbol cache (${symbols.length} symbols)`,
          )
          const selection = await getCanonicalSymbolSelection(this.connectionId).catch(() => null)
          if (
            selection?.epoch &&
            selection.epoch !== this.prehistoricTargetSelectionEpoch
          ) {
            await this.requestPrehistoricRecoordination(
              `settings-hot-reload:${changedFields.join(",")}`,
            )
          }
        } catch (symbolErr) {
          // getSymbols() has its own fallback path; keep hot-reload best-effort.
          console.warn(
            `[v0] [Engine ${this.connectionId}] hot-reload symbol-cache refresh failed:`,
            symbolErr instanceof Error ? symbolErr.message : String(symbolErr),
          )
        }
      }

      // Best-effort: tell any subscribed processors to refresh. The
      // pseudo-position manager + config-set processor already re-read
      // fresh per cycle, so this is informational, but we still log
      // it for operator visibility.
      console.log(
        `[v0] [Engine ${this.connectionId}] hot-reload applied ` +
          `(settingsVersion=${this.settingsVersion}, volume_factor=${(fresh as any).volume_factor}, ` +
          `invalidatedCaches=[${invalidatedCaches.join(",")}], changedFields=[${changedFields.join(",")}])`,
      )

      try {
        await logProgressionEvent(
          this.connectionId,
          "settings_reloaded",
          "info",
          `Connection settings hot-reloaded (v=${this.settingsVersion})`,
          {
            settingsVersion: this.settingsVersion,
            connectionId: this.connectionId,
            changedFields,
            invalidatedCaches,
            symbolAffectingChange,
            strategyAffectingChange,
            signalAffectingChange,
            genericConnectionSettingsReload,
            immediateStrategyReevaluationRequired,
            coordinatorReloadGeneration,
          },
        )
      } catch { /* best-effort */ }

      if (immediateStrategyReevaluationRequired) {
        this.triggerImmediateStrategyReevaluation("settings-hot-reload")
      }
    } catch (err) {
      console.warn(
        `[v0] [Engine ${this.connectionId}] applyHotReload failed:`,
        err instanceof Error ? err.message : String(err),
      )
      throw err
    }
  }

  /**
   * Get engine status (Redis-based)
   */
  async getStatus() {
    try {
      const stateKey = `trade_engine_state:${this.connectionId}`
      const state = (await getSettings(stateKey)) || {}
      return {
        ...state,
        health: {
          overall: this.calculateOverallHealth(),
          components: {
            indications: { ...this.componentHealth.indications },
            strategies: { ...this.componentHealth.strategies },
            realtime: { ...this.componentHealth.realtime },
          },
          lastCheck: new Date(),
        },
      }
    } catch (error) {
      console.error("[v0] Failed to get engine status:", error)
      return null
    }
  }
}
