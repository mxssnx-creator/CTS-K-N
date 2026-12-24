import { withoutImplicitVolumeReset } from "@/lib/connection-volume-guard"
import {
  ensureUniqueSiteInstanceWithClient,
  GLOBAL_SITE_INSTANCE_KEY,
  GLOBAL_SITE_INSTANCE_ID_KEY,
} from "./site-instance"
import {
  removeConnectionSecondaryIndexes,
  syncConnectionSecondaryIndexes,
} from "./database-indexes"
import { createKiloDatabaseQuery, hasKiloDatabaseBackend, resolveKiloDatabaseConfig, type KiloDatabaseMethod } from "./kilo-database-client"
import { matchesRedisGlob, scanRedisKeys } from "./redis-scan"
import { resolveRedisRuntimeRoot } from "./redis-runtime-root"
import { createRedisLockToken, releaseOwnedRedisLock } from "./redis-lock-utils"
import {
  getRuntimeBootstrapKeys,
  LATEST_REDIS_SCHEMA_VERSION,
  RUNTIME_BOOTSTRAP_MARKER_TTL_SECONDS,
} from "./redis-runtime-bootstrap"
import {
  archiveClosedLivePositionAnalytics,
  buildLivePositionAnalyticsSnapshot,
  liveClosedAnalyticsDataKey,
  liveClosedAnalyticsTimeKey,
} from "./live-position-analytics-archive"
import { marketDataKey } from "./market-data-keys"
import {
  LIVE_CLOSED_INDEX_LIMIT,
  LIVE_TERMINAL_RETENTION_SECONDS,
  liveRetentionSecondsForStatus,
} from "./redis-retention"
import { buildLivePositionCompatibilitySnapshot } from "./live-position-mirror"
import { logRuntimeError } from "./runtime-log-throttle"

/**
 * Redis Database Layer - High Performance Edition v3.0
 * In-memory Redis client for Next.js runtime
 * Handles all database operations for connections, trades, positions, settings
 * Optimized for 80K+ ops/sec with logging disabled
 * @version 3.0.0 - Cache rebuild forced
 *
 * IMPORTANT: This file must NOT import 'fs' or 'path' as it's used by client components
 */

// Force webpack cache invalidation
const REDIS_DB_VERSION = "3.1.0"
void REDIS_DB_VERSION

/**
 * Inline Redis memory policy. The limits are intentionally conservative and
 * independent of host RAM: a large VM must not silently authorize an
 * unbounded strategy/indication dataset. Protected live state is never evicted.
 */
export const INLINE_REDIS_MEMORY_POLICY = {
  maxTransientKeysPerSymbol: 180,
  maxTerminalPositionsPerConnection: 200,
  maxPseudoPositionMembersPerKey: 800,
  maxScanSessions: 64,
  maxScanSessionLifetimeMs: 120_000,
  maxSnapshotBytes: 256 * 1024 * 1024,
  maxWalBytes: 32 * 1024 * 1024,
  ttlSweepBatch: 2_000,
  cleanupIntervalMs: 15_000,
} as const

function finiteEnvNumber(name: string, fallback: number, min: number, max: number): number {
  const value = Number(process.env[name])
  return Number.isFinite(value) ? Math.max(min, Math.min(max, Math.floor(value))) : fallback
}

/**
 * Guard against a misconfigured `V0_REDIS_SNAPSHOT_PATH`. A bare relative
 * value (e.g. a typo like "refis" instead of a proper "redis" path) resolves
 * to a loose file directly inside the project working directory: inside the
 * dev server's watched tree (causing constant recompiles/restarts) and
 * inside the git working copy (risking huge runtime files getting committed
 * and blocking pushes). Reject any candidate whose directory would be the
 * project root itself and fall back to the safe `.v0-data/` default instead.
 */
function sanitizeSnapshotPathValue(
  raw: string | undefined,
  path: { resolve: (...s: string[]) => string; dirname: (s: string) => string },
  cwd: string,
): string | null {
  const trimmed = String(raw || "").trim()
  if (!trimmed) return null
  const resolved = path.resolve(cwd, trimmed)
  const resolvedCwd = path.resolve(cwd)
  if (path.dirname(resolved) === resolvedCwd) {
    console.warn(
      `[v0] [Redis] Ignoring V0_REDIS_SNAPSHOT_PATH="${trimmed}" — it resolves directly ` +
        `into the project working directory, which the dev server watches and git tracks. ` +
        `Falling back to the default .v0-data/redis-snapshot.json path.`,
    )
    return null
  }
  return resolved
}

function isKiloLocalPreviewRuntime(): boolean {
  if (
    process.env.KILO_LOCAL_PREVIEW_INLINE_REDIS !== "1" ||
    process.env.ALLOW_INLINE_REDIS_LIVE_TRADING === "1" ||
    !(
      process.env.KILO_DEPLOYMENT === "1" ||
      String(process.env.CTS_DEPLOYMENT_RUNTIME || "").toLowerCase() === "kilo-deploy"
    )
  ) return false
  try {
    const appUrl = String(process.env.NEXT_PUBLIC_APP_URL || process.env.DEPLOYMENT_URL || "")
    const hostname = new URL(appUrl).hostname
    return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1"
  } catch {
    return false
  }
}

interface SortedSetEntry {
  score: number
  member: string
}

interface SortedSetData {
  entries: SortedSetEntry[]
  memberIndex: Map<string, SortedSetEntry>
}

interface RedisData {
  strings: Map<string, string>
  hashes: Map<string, Record<string, string>>
  sets: Map<string, Set<string>>
  lists: Map<string, string[]>
  sorted_sets: Map<string, SortedSetData>
  ttl: Map<string, number> // key -> expiration timestamp in ms
  requestStats: {
    lastSecond: number
    requestCount: number
    operationsPerSecond: number
  }
}

// Process-owned storage survives Next.js server-route VM boundaries as well as
// ordinary hot reloads. Browser and Jest runtimes intentionally fall back to
// globalThis; see resolveRedisRuntimeRoot().
const globalForRedis = resolveRedisRuntimeRoot() as unknown as {
  __redis_data?: RedisData
  // In-flight guard for loadFromDisk — ensures concurrent initRedis() calls
  // from different module scopes share a single disk-read rather than racing
  // to overwrite each other's post-migration state.
  __redis_load_promise?: Promise<boolean>
  // In-flight guard for the CORE init (client construction + snapshot load +
  // ping), shared across module scopes. Migrations call ensureCoreRedis()
  // instead of initRedis() so the init→runMigrations→init cycle can't deadlock.
  __redis_core_promise?: Promise<void>
  // In-flight guard for the FULL init (core + migrations). All callers await
  // this single promise, so no request proceeds with un-migrated data — the
  // race that existed when isConnected flipped true before migrations ran.
  __redis_init_promise?: Promise<void>
  // True once the on-disk snapshot has been loaded (or confirmed absent) for
  // this process. Gated on its own flag — not on the presence of __redis_data —
  // because the constructor always creates the data maps, so a sync getter that
  // builds the instance early would otherwise make the loader think the
  // snapshot was already applied and skip it, booting with an empty store.
  __redis_snapshot_loaded?: boolean
  // Process-global snapshot state. Next production route bundles can evaluate
  // this module more than once inside one PID; class statics are therefore not
  // a sufficient mutex or generation counter.
  __redis_snapshot_save_promise?: Promise<boolean>
  __redis_snapshot_mutation_version?: number
  __redis_snapshot_persisted_version?: number
  __redis_snapshot_write_counter?: number
  __redis_persistence_tick_started?: boolean
  __redis_persistence_signals_attached?: boolean
  __redis_snapshot_last_error_warn?: number
  // Serialized append-only recovery journal for live-position lifecycle and
  // quantity mutations. The full Redis snapshot intentionally runs only once
  // per minute; this small WAL closes that crash window without serializing
  // the complete multi-megabyte database on every engine cycle.
  __redis_live_position_wal_promise?: Promise<boolean>
  __redis_live_position_wal_batch_scheduled?: Promise<boolean>
  __redis_live_position_wal_pending?: Map<string, {
    entry: string
    candidates: Array<{ dir: string; file: string }>
  }>
  __redis_live_position_wal_write_counter?: number
  // Global equivalent of the module-scoped `isConnected` flag. Allows fresh
  // Next.js dev route modules (which re-evaluate and get isConnected=false) to
  // see the real connected state without re-running initRedis/migrations.
  __redis_fully_connected?: boolean
  __redis_backend?: RedisBackend
  __redis_observed_rps?: { value: number; measuredAt: number }
  __redis_volatile_startup_cleanup_ran?: boolean
  __connection_state_queues?: Map<string, Promise<void>>
  __kilo_snapshot_revision?: number
  __kilo_snapshot_last_synced_at?: number
  __kilo_snapshot_schema_promise?: Promise<void>
  __kilo_snapshot_refresh_promise?: Promise<boolean>
  __kilo_database_query?: (
    sql: string,
    params: unknown[],
    method: KiloDatabaseMethod,
  ) => Promise<{ rows: unknown[] | unknown[][] }>
}

export type RedisBackend = "inline-local" | "redis-network" | "kilo-sqlite-snapshot"

// These Direct-Trade generation products are deterministic derivatives of
// the durable settings/history inputs. Persisting the maximum configuration
// grid made inline snapshots hundreds of megabytes large and allowed a stale
// generation to dominate restart time and heap. Runtime state (positions,
// order ownership, lifecycle ledgers and operator settings) remains durable;
// only the safely reconstructible calculation products are omitted.
const REBUILDABLE_DIRECT_TRADE_SNAPSHOT_KEYS = new Set([
  "direct_trade:configs",
  "direct_trade:configs:manifest",
  "direct_trade:execution-configs",
  "direct_trade:execution-index",
  "direct_trade:execution-signal-index",
  "direct_trade:active-signals",
  "direct_trade:calculation",
  "direct_trade:calculation-progress",
  "direct_trade:statistics-index",
])

function isRebuildableDirectTradeSnapshotKey(key: string): boolean {
  return REBUILDABLE_DIRECT_TRADE_SNAPSHOT_KEYS.has(key)
    || key.startsWith("direct_trade:configs:chunk:")
}

/**
 * Runtime outputs which are intentionally excluded from durable Inline Redis
 * snapshots. They are recreated by the next indication/Main cycle from
 * durable operator settings, market history, open positions and outcome
 * ledgers. Keeping them in a snapshot causes a cold restart to duplicate a
 * large calculation graph before the engine has a chance to rebuild it.
 *
 * Do not add live positions, order ownership, cooldowns, pending outcomes or
 * indication_set rows here: those remain authoritative restart state.
 */
function isRebuildableInlineSnapshotKey(key: string): boolean {
  return isRebuildableDirectTradeSnapshotKey(key) ||
    key.startsWith("indications_snapshot:") ||
    /^strategies:[^:]+:[^:]+:main:fp:v(?:2|3)$/.test(key)
}

const KILO_SNAPSHOT_TABLE = "cts_runtime_snapshot"

function hasKiloManagedDatabaseConfig(): boolean {
  return hasKiloDatabaseBackend()
}

async function executeKiloDatabaseQuery(
  sql: string,
  params: unknown[] = [],
  method: KiloDatabaseMethod = "all",
): Promise<any[]> {
  const { url, token } = resolveKiloDatabaseConfig()
  if ((!url || !token) && !hasKiloDatabaseBackend()) throw new Error("Kilo managed database credentials are not configured")

  if (!globalForRedis.__kilo_database_query) {
    globalForRedis.__kilo_database_query = createKiloDatabaseQuery({ url, token })
  }
  const payload = await globalForRedis.__kilo_database_query(sql, params, method)
  if (Array.isArray(payload?.rows)) return payload.rows as any[]
  return []
}

function databaseRowValue(row: any, name: string, index: number): unknown {
  if (row && !Array.isArray(row) && typeof row === "object") return row[name]
  if (Array.isArray(row)) return row[index]
  return undefined
}

async function ensureKiloSnapshotSchema(): Promise<void> {
  if (!hasKiloManagedDatabaseConfig()) return
  if (!globalForRedis.__kilo_snapshot_schema_promise) {
    globalForRedis.__kilo_snapshot_schema_promise = executeKiloDatabaseQuery(
      `CREATE TABLE IF NOT EXISTS ${KILO_SNAPSHOT_TABLE} (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        revision INTEGER NOT NULL DEFAULT 0,
        payload TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        lease_owner TEXT,
        lease_scope TEXT,
        lease_until INTEGER
      )`,
      [],
      "run",
    ).then(() => undefined).catch((error) => {
      globalForRedis.__kilo_snapshot_schema_promise = undefined
      throw error
    })
  }
  return globalForRedis.__kilo_snapshot_schema_promise
}

export function isSharedPersistenceBackend(
  backend: RedisBackend | string = getRedisBackend(),
): boolean {
  return backend === "redis-network" || backend === "kilo-sqlite-snapshot"
}

export function isKiloSnapshotBackend(
  backend: RedisBackend | string = getRedisBackend(),
): boolean {
  return backend === "kilo-sqlite-snapshot"
}

export interface RedisClientLike {
  ping(): Promise<string>
  info(): Promise<string>
  /** Close network resources for one-shot maintenance scripts. */
  close?(): Promise<void>
  type?(key: string): Promise<string>
  get(key: string): Promise<string | null>
  mget(...keys: string[]): Promise<Array<string | null>>
  set(key: string, value: string, options?: { EX?: number; PX?: number; NX?: boolean; XX?: boolean }): Promise<string | null>
  setex(key: string, seconds: number, value: string): Promise<void | string>
  incr(key: string): Promise<number>
  incrby(key: string, increment: number): Promise<number>
  del(...keys: string[]): Promise<number>
  flushDb(): Promise<void>
  hset(key: string, dataOrField: Record<string, string> | string, value?: string): Promise<number>
  hmset(...args: string[]): Promise<void>
  hgetall(key: string): Promise<Record<string, string>>
  hlen(key: string): Promise<number>
  hget(key: string, field: string): Promise<string | null>
  hmget?(key: string, ...fields: string[]): Promise<Array<string | null>>
  hdel(key: string, ...fields: string[]): Promise<number>
  hincrby(key: string, field: string, increment: number): Promise<number>
  hincrbyfloat(key: string, field: string, increment: number): Promise<number>
  sadd(key: string, ...members: string[]): Promise<number>
  scard(key: string): Promise<number>
  smembers(key: string): Promise<string[]>
  /** Bounded set-member scan used by retention repair; avoids SMEMBERS spikes. */
  sscan?(key: string, cursor: string | number, ...args: any[]): Promise<{ cursor: string; members: string[] } | [string, string[]]>
  sismember(key: string, member: string): Promise<number>
  srem(key: string, ...members: string[]): Promise<number>
  expire(key: string, seconds: number): Promise<number>
  persist(key: string): Promise<number>
  lpush(key: string, ...values: string[]): Promise<number>
  rpush(key: string, ...values: string[]): Promise<number>
  lrange(key: string, start: number, stop: number): Promise<string[]>
  ltrim(key: string, start: number, stop: number): Promise<void>
  llen(key: string): Promise<number>
  lrem(key: string, count: number, value: string): Promise<number>
  lpos(key: string, value: string): Promise<number | null>
  lpop(key: string): Promise<string | null>
  rpop(key: string): Promise<string | null>
  eval?(script: string, options: { keys: string[]; arguments: string[] }): Promise<any>
  dbSize(): Promise<number>
  keys(pattern: string): Promise<string[]>
  /**
   * Bounded diagnostic inventory. InlineLocalRedis implements this without
   * allocating a complete KEYS("*") result; network clients can omit it.
   */
  sampleKeys?(limit: number): Promise<string[]>
  scan?(cursor: string | number, ...args: any[]): Promise<{ cursor: string; keys: string[] } | [string, string[]]>
  zadd(key: string, score: number, member: string): Promise<number>
  zrangebyscore(key: string, min: number | string, max: number | string): Promise<string[]>
  zcount(key: string, min: number | string, max: number | string): Promise<number>
  zremrangebyscore(key: string, min: number | string, max: number | string): Promise<number>
  zremrangebyrank(key: string, start: number, stop: number): Promise<number>
  zrange(key: string, start: number, stop: number): Promise<string[]>
  zrevrange(key: string, start: number, stop: number): Promise<string[]>
  zscore(key: string, member: string): Promise<string | null>
  zcard(key: string): Promise<number>
  exists(key: string): Promise<number>
  ttl(key: string): Promise<number>
  multi(): { [k: string]: any; exec: () => Promise<any[]> }
  pipeline(): { [k: string]: any; exec: () => Promise<any[]> }
  saveToDisk(): Promise<boolean>
  loadFromDisk(): Promise<boolean>
  saveToDiskSync(): boolean
  persistNow(): Promise<boolean>
  persistLivePositionCheckpoint?(position: Record<string, unknown>): Promise<boolean>
  cleanupExpiredKeysPublic(): Promise<number>
  trackDatabaseOperation(limit: number): Promise<{ current: number; limit: number; exceeded: boolean }>
  getDatabaseOperationCount(): Promise<number>
}


export class InlineLocalRedis implements RedisClientLike {
  private data: RedisData
  /**
   * Active SCAN cursors for the in-process Redis adapter.
   *
   * Redis cursors are opaque. Keeping the backing Map iterators here lets one
   * cursor visit each key once instead of rebuilding and filtering the whole
   * keyspace for every page. Stable storage-type precedence removes duplicate
   * keys without retaining one `seen` entry per key: the old 2k seen-key budget
   * discarded an otherwise healthy cursor mid-scan, restarted it at page one,
   * and could leave historic marker cleanup running forever on a full matrix.
   */
  private scanSessions = new Map<string, {
    pattern: string
    regex: RegExp
    iterators: Array<Iterator<string>>
    collectionIndex: number
    remaining: number
    page: number
    expiresAt: number
  }>()
  private scanSessionCounter = 0
  /**
   * Active SSCAN cursors. Set iterators avoid Array.from(set) on every page;
   * this matters for the large connection/index sets used by retention and
   * monitoring. The captured size is a finite scan budget, matching the
   * bounded semantics of the local SCAN implementation.
   */
  private setScanSessions = new Map<string, {
    key: string
    pattern: string
    iterator: Iterator<string>
    remaining: number
    page: number
    expiresAt: number
  }>()
  private setScanSessionCounter = 0
  private ttlCleanupIterator: Iterator<[string, number]> | null = null

  private enforceScanSessionBudget(): void {
    const now = Date.now()
    for (const [cursor, session] of this.scanSessions) {
      if (session.expiresAt <= now) {
        this.scanSessions.delete(cursor)
      }
    }
    while (this.scanSessions.size > INLINE_REDIS_MEMORY_POLICY.maxScanSessions) {
      const oldest = this.scanSessions.keys().next().value as string | undefined
      if (!oldest) break
      this.scanSessions.delete(oldest)
    }
    while (this.setScanSessions.size > INLINE_REDIS_MEMORY_POLICY.maxScanSessions) {
      const oldest = this.setScanSessions.keys().next().value as string | undefined
      if (!oldest) break
      this.setScanSessions.delete(oldest)
    }
  }
  private ttlCleanupRemaining = 0

  constructor() {
    // Use global storage for persistence across hot reloads
    if (!globalForRedis.__redis_data) {
      // Initialize with defaults. Do NOT fire loadFromDisk() here — initRedis()
      // awaits it explicitly after construction when wasEmpty=true. Firing a
      // background load here races with initRedis() and overwrites migration
      // writes (ensureBaseConnections / migration 021) because the unawaited
      // Promise settles AFTER migrations have already set is_enabled_dashboard=1.
      globalForRedis.__redis_data = {
        strings: new Map(),
        hashes: new Map(),
        sets: new Map(),
        lists: new Map(),
        sorted_sets: new Map(),
        ttl: new Map(),
        requestStats: {
          lastSecond: Math.floor(Date.now() / 1000),
          requestCount: 0,
          operationsPerSecond: 0,
        },
      }
    }
    
    // Ensure ttl map exists for older data structures
    if (!globalForRedis.__redis_data.ttl) {
      globalForRedis.__redis_data.ttl = new Map()
    }
    
    this.data = globalForRedis.__redis_data
    
    // Run cleanup every 60 seconds to remove expired keys
    this.startTTLCleanup();
    
    // Schedule an atomic disk snapshot at least once per minute. Workerd has
    // no writable host filesystem; its explicit loopback-only acceptance mode
    // keeps state in this one disposable isolate and must not spawn a failing
    // fsync loop. Public deployments cannot satisfy this narrow predicate.
    if (!isKiloLocalPreviewRuntime()) this.startPersistence()
  }

  // ──────────────────────────────────────────────────────────────────────
  // Disk persistence (snapshot-based, single instance)
  // ─────────────────────────────────�������───────────────────────────────���────
  //
  // The "local Redis" is in-memory only, so without a snapshot every
  // deploy / container restart / serverless cold-start wipes EVERYTHING:
  // connections, settings, progression counters, prehistoric flags.
  //
  // This implementation does the simplest thing that survives a restart on
  // a single warm instance:
  //   • saveToDisk():       JSON-serialise data, write atomically (tmp + rename)
  //   • saveToDiskSync():   same, blocking — used in SIGTERM/SIGINT/beforeExit
  //   • loadFromDisk():     read + restore Maps/Sets; rename corrupt file aside
  //   • startPersistence(): once-per-process 60-second interval + signal handlers
  //
  // Notes:
  //   • Defaults to `<cwd>/.v0-data/redis-snapshot.json`, falls back to
  //     `/tmp/v0-redis-snapshot.json` if the cwd path is not writable
  //     (some ephemeral runtimes restrict writes outside `/tmp`).
  //   • This is NOT cross-instance durable. An ephemeral `/tmp` is local to
  //     one warm instance; a fresh instance starts empty and rebuilds via
  //     migrations. Production hosts therefore use the configured network
  //     Redis or the explicit durable CTS_DATA_DIR volume.
  //   • Browser builds: every entry point exits early via the `process`
  //     guard so client bundles never pull in `node:fs`. We use dynamic
  //     `await import("node:fs/promises")` to keep the file's "no static
  //     fs/path imports" contract (see header comment).
  //
  // Failure-mode philosophy: the in-memory store keeps working regardless
  // of disk failures — the only observable effect of a broken disk is a
  // single rate-limited warning per minute and no cross-restart recovery.

  private markDirty(): void {
    globalForRedis.__redis_snapshot_mutation_version = this.mutationVersion() + 1
  }

  private mutationVersion(): number {
    return globalForRedis.__redis_snapshot_mutation_version ?? 0
  }

  private persistedVersion(): number {
    return globalForRedis.__redis_snapshot_persisted_version ?? -1
  }

  private markPersisted(version: number): void {
    globalForRedis.__redis_snapshot_persisted_version = Math.max(this.persistedVersion(), version)
  }

  private nextWriteSuffix(): string {
    const counter = (globalForRedis.__redis_snapshot_write_counter ?? 0) + 1
    globalForRedis.__redis_snapshot_write_counter = counter
    return `${process.pid ?? "browser"}.${counter}.${Date.now()}`
  }

  private hasActiveInlineEngineOwner(): boolean {
    for (const [key, value] of this.data.strings.entries()) {
      if (key.startsWith("engine_is_running:") && ["1", "true", "running"].includes(String(value).trim().toLowerCase())) {
        return true
      }
      // The ownership lease is acquired before the manager can publish its
      // first heartbeat/running flag.  Treat that short bootstrap period as
      // active too: a minute snapshot or a full keyspace eviction in that gap
      // can otherwise block the very engine that is meant to establish the
      // heartbeat.
      if (key.startsWith("engine_lock:") && String(value).trim()) return true
    }
    const globalEngine = this.data.hashes.get("trade_engine:global")
    return ["running", "starting"].includes(String(globalEngine?.actual_status || "").toLowerCase())
  }

  /** Resolve snapshot path; honours `V0_REDIS_SNAPSHOT_PATH` env override. */
  private async resolveSnapshotPath(): Promise<{ dir: string; file: string } | null> {
    if (typeof process === "undefined" || !process.versions?.node) return null
    try {
      // Bare specifier (no `node:` URI scheme) — Webpack 5's bundler can
      // analyse this and Node's resolver maps it to the built-in. The
      // `node:path` form triggers `UnhandledSchemeError` on the Edge
      // build because Webpack's scheme handler doesn't recognise it.
      // Bare imports are aliased to `false` for the Edge runtime in
      // `next.config.mjs`, which short-circuits the load (the runtime
      // guard above already returns `null` before this line ever runs).
      const path = await import("path")
      const primary = path.join(process.cwd(), ".v0-data", "redis-snapshot.json")
      const explicit = sanitizeSnapshotPathValue(process.env.V0_REDIS_SNAPSHOT_PATH, path, process.cwd())
      if (explicit) {
        return { dir: path.dirname(explicit), file: explicit }
      }
      // Prefer cwd/.v0-data; fall back to /tmp in restricted environments.
      return { dir: path.dirname(primary), file: primary }
    } catch {
      return null
    }
  }

  /**
   * True only when the operator configured a valid (sanitized) explicit
   * snapshot path. A rejected/misconfigured value (see
   * `sanitizeSnapshotPathValue`) must behave exactly like "unconfigured" —
   * including still allowing the `/tmp` fallback candidate.
   */
  private async hasExplicitSnapshotPath(): Promise<boolean> {
    if (typeof process === "undefined" || !process.versions?.node) return false
    try {
      const path = await import("path")
      return sanitizeSnapshotPathValue(process.env.V0_REDIS_SNAPSHOT_PATH, path, process.cwd()) !== null
    } catch {
      return false
    }
  }

  /** Fallback: write to `/tmp` when the primary path is read-only. */
  private async tmpFallbackPath(): Promise<{ dir: string; file: string } | null> {
    if (typeof process === "undefined" || !process.versions?.node) return null
    try {
      // Bare specifier — see comment in `resolveSnapshotPath`.
      const path = await import("path")
      return { dir: "/tmp", file: path.join("/tmp", "v0-redis-snapshot.json") }
    } catch {
      return null
    }
  }

  /**
   * Build the legacy single-payload snapshot used by the managed shared
   * database adapter. Disk persistence uses the streaming v2 format below so
   * exhaustive indication/strategy grids never have to be duplicated into one
   * process-sized JSON string.
   */
  private buildSnapshot(): string {
    const d = this.data
    return JSON.stringify({
      v: 1,
      savedAt: Date.now(),
      strings: Array.from(d.strings.entries())
        .filter(([key]) => !isRebuildableInlineSnapshotKey(key)),
      hashes: Array.from(d.hashes.entries())
        .filter(([key]) => !isRebuildableInlineSnapshotKey(key)),
      sets: Array.from(d.sets.entries())
        .filter(([key]) => !isRebuildableInlineSnapshotKey(key))
        .map(([k, s]) => [k, Array.from(s)]),
      lists: Array.from(d.lists.entries())
        .filter(([key]) => !isRebuildableInlineSnapshotKey(key)),
      sorted_sets: Array.from(d.sorted_sets.entries())
        .filter(([key]) => !isRebuildableInlineSnapshotKey(key))
        .map(([k, z]) => [k, z.entries]),
      ttl: Array.from(d.ttl.entries())
        .filter(([key]) => !isRebuildableInlineSnapshotKey(key)),
      mutationVersion: this.mutationVersion(),
    })
  }

  /**
   * Yield a complete snapshot one Redis key at a time. Keeping each line
   * independently parseable avoids V8's maximum-string limit and bounds the
   * additional heap used while an exhaustive engine dataset is persisted.
   */
  private *snapshotV2Lines(snapshotVersion: number): Iterable<string> {
    const d = this.data
    yield JSON.stringify({ v: 2, savedAt: Date.now(), mutationVersion: snapshotVersion })
    // Map iterators include entries inserted after iteration began. The engine
    // writes new pipeline rows continuously, so iterating the live Maps here
    // could make a periodic snapshot chase a moving tail indefinitely. Capture
    // only the key plan at the declared mutation version. Values may change
    // while it is written; those mutations advance the global version and are
    // therefore included by the next snapshot instead of being falsely marked
    // durable by this one.
    const stringKeys = Array.from(d.strings.keys())
      .filter((key) => !isRebuildableInlineSnapshotKey(key))
    const hashKeys = Array.from(d.hashes.keys())
      .filter((key) => !isRebuildableInlineSnapshotKey(key))
    const setKeys = Array.from(d.sets.keys())
      .filter((key) => !isRebuildableInlineSnapshotKey(key))
    const listKeys = Array.from(d.lists.keys())
      .filter((key) => !isRebuildableInlineSnapshotKey(key))
    const sortedSetKeys = Array.from(d.sorted_sets.keys())
      .filter((key) => !isRebuildableInlineSnapshotKey(key))
    const ttlKeys = Array.from(d.ttl.keys())
      .filter((key) => !isRebuildableInlineSnapshotKey(key))

    for (const key of stringKeys) {
      if (d.strings.has(key)) yield JSON.stringify(["s", key, d.strings.get(key)])
    }
    for (const key of hashKeys) {
      const value = d.hashes.get(key)
      if (value) yield JSON.stringify(["h", key, value])
    }
    for (const key of setKeys) {
      const value = d.sets.get(key)
      if (value) yield JSON.stringify(["S", key, Array.from(value)])
    }
    for (const key of listKeys) {
      const value = d.lists.get(key)
      if (value) yield JSON.stringify(["l", key, value])
    }
    for (const key of sortedSetKeys) {
      const value = d.sorted_sets.get(key)
      if (value) yield JSON.stringify(["z", key, value.entries])
    }
    for (const key of ttlKeys) {
      if (d.ttl.has(key)) yield JSON.stringify(["t", key, d.ttl.get(key)])
    }
  }

  private async writeSnapshotV2(
    handle: { writeFile(data: string, options?: any): Promise<void> },
    snapshotVersion: number,
  ): Promise<void> {
    // Keep the buffered string deliberately small. A dense runtime can have
    // tens of thousands of JSON rows; accumulating a 1 MiB rope before the
    // next async write made the minute checkpoint monopolise the Node turn.
    const maxChunkBytes = 64 * 1024
    const maxSnapshotBytes = finiteEnvNumber(
      "CTS_REDIS_MAX_SNAPSHOT_BYTES",
      INLINE_REDIS_MEMORY_POLICY.maxSnapshotBytes,
      8 * 1024 * 1024,
      512 * 1024 * 1024,
    )
    let writtenBytes = 0
    const writeBounded = async (data: string): Promise<void> => {
      writtenBytes += Buffer.byteLength(data)
      if (writtenBytes > maxSnapshotBytes) {
        throw new Error(`Inline Redis snapshot exceeds ${maxSnapshotBytes} bytes`)
      }
      await handle.writeFile(data, "utf8")
    }
    // A full local snapshot can contain tens of thousands of strategy and
    // position keys. Writing it atomically must not monopolise Node's event
    // loop for an entire minute tick: health, protected cron and control-order
    // routes need a chance to run while the temp file is being streamed. The
    // snapshot version still represents the state captured at start; writes
    // that land while yielding advance the mutation version and are included
    // by the next snapshot instead of being falsely marked durable.
    // Inline snapshots can contain a full running Strategy/Direct-Trade
    // generation. Yield on a short wall-clock quantum, with a small row-count
    // ceiling as a backstop. Yielding after *every* row kept the control plane
    // responsive but made a 100+ MiB, ~35k-row durability barrier take more
    // than 30 seconds because it scheduled tens of thousands of setImmediate
    // callbacks. That in turn blocked the Settings/Volume dialog response on
    // its mandatory persistNow() barrier. A 32-row ceiling plus the existing
    // 1 ms time ceiling keeps synchronous slices bounded while reducing
    // scheduler churn by an order of magnitude. The file remains atomically
    // published and changes that land meanwhile belong to the next versioned
    // checkpoint.
    const cooperativeYieldEveryRows = 32
    const cooperativeYieldAfterMs = 1
    let chunk = ""
    let chunkBytes = 0
    let rowsSinceYield = 0
    let lastYieldAt = Date.now()
    for (const line of this.snapshotV2Lines(snapshotVersion)) {
      const framed = `${line}\n`
      const framedBytes = Buffer.byteLength(framed)
      if (chunk && chunkBytes + framedBytes > maxChunkBytes) {
        await writeBounded(chunk)
        chunk = ""
        chunkBytes = 0
      }
      if (framedBytes > maxChunkBytes) {
        await writeBounded(framed)
      } else {
        chunk += framed
        chunkBytes += framedBytes
      }
      rowsSinceYield++
      if (
        rowsSinceYield >= cooperativeYieldEveryRows ||
        Date.now() - lastYieldAt >= cooperativeYieldAfterMs
      ) {
        await new Promise<void>((resolve) => setImmediate(resolve))
        rowsSinceYield = 0
        lastYieldAt = Date.now()
      }
    }
    if (chunk) await writeBounded(chunk)
  }

  private writeSnapshotV2Sync(
    fsSync: typeof import("fs"),
    fd: number,
    snapshotVersion: number,
  ): void {
    const maxChunkBytes = 1024 * 1024
    const maxSnapshotBytes = finiteEnvNumber(
      "CTS_REDIS_MAX_SNAPSHOT_BYTES",
      INLINE_REDIS_MEMORY_POLICY.maxSnapshotBytes,
      8 * 1024 * 1024,
      512 * 1024 * 1024,
    )
    let chunk = ""
    let chunkBytes = 0
    let writtenBytes = 0
    const writeBounded = (data: string): void => {
      writtenBytes += Buffer.byteLength(data)
      if (writtenBytes > maxSnapshotBytes) {
        throw new Error(`Inline Redis snapshot exceeds ${maxSnapshotBytes} bytes`)
      }
      fsSync.writeFileSync(fd, data, "utf8")
    }
    for (const line of this.snapshotV2Lines(snapshotVersion)) {
      const framed = `${line}\n`
      const framedBytes = Buffer.byteLength(framed)
      if (chunk && chunkBytes + framedBytes > maxChunkBytes) {
        writeBounded(chunk)
        chunk = ""
        chunkBytes = 0
      }
      if (framedBytes > maxChunkBytes) {
        writeBounded(framed)
      } else {
        chunk += framed
        chunkBytes += framedBytes
      }
    }
    if (chunk) writeBounded(chunk)
  }

  /**
   * Restore a v2 NDJSON snapshot without reading the entire file into a
   * string. Data is staged in fresh maps and swapped in only after every line
   * validates, so a torn/corrupt file can never partially replace live state.
   * `null` means the file is a legacy v1 JSON snapshot.
   */
  private async applySnapshotV2File(file: string): Promise<boolean | null> {
    const getBuiltinModule = (process as any).getBuiltinModule as undefined | ((name: string) => any)
    let fsSync: typeof import("fs")
    try {
      if (typeof getBuiltinModule === "function") {
        fsSync = getBuiltinModule("fs")
      } else {
        fsSync = await import("fs")
      }
    } catch {
      return false
    }

    const strings = new Map<string, string>()
    const hashes = new Map<string, Record<string, string>>()
    const sets = new Map<string, Set<string>>()
    const lists = new Map<string, string[]>()
    const sortedSets = new Map<string, ReturnType<InlineLocalRedis["createSortedSet"]>>()
    const ttl = new Map<string, number>()
    let header: { v: number; mutationVersion?: number } | null = null
    let lineNumber = 0
    const stream = fsSync.createReadStream(file, { encoding: "utf8" })
    // Avoid importing `node:readline` in this shared server module. Next's dev
    // dependency scanner otherwise tries to resolve the builtin for browser
    // route graphs and emits a warning on every API compilation. This bounded
    // splitter preserves streaming restore semantics without loading the full
    // snapshot into memory.
    async function* lines(): AsyncGenerator<string> {
      let pending = ""
      for await (const chunk of stream) {
        pending += String(chunk)
        let newline = pending.indexOf("\n")
        while (newline >= 0) {
          const line = pending.slice(0, newline)
          pending = pending.slice(newline + 1)
          yield line.endsWith("\r") ? line.slice(0, -1) : line
          newline = pending.indexOf("\n")
        }
      }
      if (pending) yield pending.endsWith("\r") ? pending.slice(0, -1) : pending
    }

    try {
      for await (const rawLine of lines()) {
        const line = String(rawLine)
        if (!line.trim()) continue
        lineNumber++
        const parsed = JSON.parse(line)
        if (lineNumber === 1) {
          if (!parsed || parsed.v !== 2) {
            stream.destroy()
            return null
          }
          header = parsed
          continue
        }
        if (!Array.isArray(parsed) || typeof parsed[0] !== "string" || typeof parsed[1] !== "string") {
          throw new SyntaxError(`Invalid v2 snapshot record at line ${lineNumber}`)
        }
        const [type, key, value] = parsed
        switch (type) {
          case "s":
            strings.set(key, String(value ?? ""))
            break
          case "h":
            if (!value || typeof value !== "object" || Array.isArray(value)) {
              throw new SyntaxError(`Invalid hash record at line ${lineNumber}`)
            }
            hashes.set(key, value as Record<string, string>)
            break
          case "S":
            if (!Array.isArray(value)) throw new SyntaxError(`Invalid set record at line ${lineNumber}`)
            sets.set(key, new Set(value.map(String)))
            break
          case "l":
            if (!Array.isArray(value)) throw new SyntaxError(`Invalid list record at line ${lineNumber}`)
            lists.set(key, value.map(String))
            break
          case "z":
            if (!Array.isArray(value)) throw new SyntaxError(`Invalid sorted-set record at line ${lineNumber}`)
            sortedSets.set(key, this.createSortedSet(value as SortedSetEntry[]))
            break
          case "t": {
            const expiry = Number(value)
            if (!Number.isFinite(expiry)) throw new SyntaxError(`Invalid TTL record at line ${lineNumber}`)
            ttl.set(key, expiry)
            break
          }
          default:
            throw new SyntaxError(`Unknown v2 snapshot record at line ${lineNumber}`)
        }
      }
    } finally {
      stream.destroy()
    }

    if (!header) return false
    const d = this.data
    d.strings = strings
    d.hashes = hashes
    d.sets = sets
    d.lists = lists
    d.sorted_sets = sortedSets
    d.ttl = ttl
    globalForRedis.__redis_snapshot_mutation_version = Number(header.mutationVersion || 0)
    return true
  }

  /** Restore Maps/Sets from a parsed snapshot. Tolerant of partial files. */
  private applySnapshot(parsed: any): boolean {
    if (!parsed || typeof parsed !== "object") return false
    const d = this.data
    try {
      if (Array.isArray(parsed.strings))
        d.strings = new Map(parsed.strings)
      if (Array.isArray(parsed.hashes))
        d.hashes = new Map(parsed.hashes)
      if (Array.isArray(parsed.sets))
        d.sets = new Map(parsed.sets.map(([k, s]: [string, string[]]) => [k, new Set(s)]))
      if (Array.isArray(parsed.lists))
        d.lists = new Map(parsed.lists)
      if (Array.isArray(parsed.sorted_sets))
        d.sorted_sets = new Map(
          parsed.sorted_sets.map(([k, z]: [string, SortedSetEntry[] | { entries?: SortedSetEntry[] }]) => [
            k,
            this.createSortedSet(Array.isArray(z) ? z : z?.entries || []),
          ]),
        )
      if (Array.isArray(parsed.ttl))
        d.ttl = new Map(parsed.ttl)
      return true
    } catch {
      return false
    }
  }

  private async replayLivePositionWal(
    snapshotFile: string,
    fs: typeof import("fs/promises"),
  ): Promise<number> {
    const walFile = `${snapshotFile}.live-wal`
    let raw = ""
    try {
      raw = await fs.readFile(walFile, "utf8")
    } catch (error: any) {
      if (error?.code !== "ENOENT") this.warnRateLimited(`live-position WAL read failed (${walFile})`, error)
      return 0
    }

    // Keep only the newest valid record per position. A SIGKILL may leave one
    // partial final line; all earlier fsynced lines remain independently
    // parseable and the malformed tail is safely ignored.
    const newest = new Map<string, any>()
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue
      try {
        const entry = JSON.parse(line)
        const connectionId = String(entry?.connectionId || entry?.position?.connectionId || "").trim()
        const positionId = String(entry?.positionId || entry?.position?.id || "").trim()
        if (entry?.v !== 1 || !connectionId || !positionId || !entry?.position) continue
        const key = `${connectionId}\u0000${positionId}`
        const previous = newest.get(key)
        const nextVersion = Number(entry.position.version || 0)
        const previousVersion = Number(previous?.position?.version || 0)
        const nextUpdatedAt = Number(entry.position.updatedAt || entry.at || 0)
        const previousUpdatedAt = Number(previous?.position?.updatedAt || previous?.at || 0)
        if (
          !previous ||
          nextVersion > previousVersion ||
          (nextVersion === previousVersion && nextUpdatedAt >= previousUpdatedAt)
        ) {
          newest.set(key, entry)
        }
      } catch {
        // A torn final append is expected after an abrupt process kill.
      }
    }

    const terminalStatuses = new Set(["closed", "rejected", "cancelled", "canceled", "expired", "error"])
    let restored = 0
    for (const entry of newest.values()) {
      const position = entry.position as Record<string, unknown>
      const connectionId = String(entry.connectionId || position.connectionId || "").trim()
      const positionId = String(entry.positionId || position.id || "").trim()
      const hashKey = `live_positions:${connectionId}:${positionId}`
      const jsonKey = `live:position:${positionId}`
      const current = this.data.hashes.get(hashKey)
      const currentVersion = Number(current?.version || 0)
      const currentUpdatedAt = Number(current?.updatedAt || 0)
      const walVersion = Number(position.version || 0)
      const walUpdatedAt = Number(position.updatedAt || entry.at || 0)
      if (
        current &&
        (
          walVersion < currentVersion ||
          (walVersion === currentVersion && walUpdatedAt <= currentUpdatedAt)
        )
      ) {
        continue
      }

      this.data.hashes.set(hashKey, normalizeRedisHash(position))
      this.data.strings.set(
        jsonKey,
        JSON.stringify(buildLivePositionCompatibilitySnapshot(position)),
      )
      const terminalRetentionSeconds = liveRetentionSecondsForStatus(position.status)
      if (terminalRetentionSeconds !== null) {
        const expiresAt = Date.now() + terminalRetentionSeconds * 1000
        this.data.ttl.set(hashKey, expiresAt)
        this.data.ttl.set(jsonKey, expiresAt)
      } else {
        this.data.ttl.delete(hashKey)
        this.data.ttl.delete(jsonKey)
      }

      const openIndexKey = `live:positions:${connectionId}`
      const closedIndexKey = `live:positions:${connectionId}:closed`
      const openIds = (this.data.lists.get(openIndexKey) || []).filter((id) => id !== positionId)
      const closedIds = (this.data.lists.get(closedIndexKey) || []).filter((id) => id !== positionId)
      if (terminalStatuses.has(String(position.status || "").toLowerCase())) {
        this.data.lists.set(openIndexKey, openIds)
        this.data.lists.set(closedIndexKey, [positionId, ...closedIds].slice(0, LIVE_CLOSED_INDEX_LIMIT))
        const analytics = buildLivePositionAnalyticsSnapshot(position)
        if (analytics) {
          const analyticsDataKey = liveClosedAnalyticsDataKey(connectionId)
          const analyticsTimeKey = liveClosedAnalyticsTimeKey(connectionId)
          const analyticsRows = this.data.hashes.get(analyticsDataKey) || {}
          analyticsRows[positionId] = JSON.stringify(analytics)
          this.data.hashes.set(analyticsDataKey, analyticsRows)
          const zset = this.getSortedSet(analyticsTimeKey) || this.createSortedSet()
          const existing = zset.memberIndex.get(positionId)
          if (existing) {
            const existingIndex = this.insertionIndex(zset.entries, existing)
            if (zset.entries[existingIndex]?.member === positionId) {
              zset.entries.splice(existingIndex, 1)
            }
          }
          const entry = {
            score: Number(analytics.closedAt),
            member: positionId,
          }
          zset.memberIndex.set(positionId, entry)
          zset.entries.splice(this.insertionIndex(zset.entries, entry), 0, entry)
          this.data.sorted_sets.set(analyticsTimeKey, zset)
        }
      } else {
        this.data.lists.set(openIndexKey, [positionId, ...openIds])
        this.data.lists.set(closedIndexKey, closedIds)
      }
      this.data.ttl.delete(openIndexKey)
      this.data.ttl.delete(closedIndexKey)
      restored++
    }

    if (restored > 0) this.markDirty()
    return restored
  }

  private async compactLivePositionWalIfNeeded(
    walFile: string,
    fs: typeof import("fs/promises"),
  ): Promise<void> {
    // A complete Paper/Live position row can carry fills, trailing and lineage
    // diagnostics. Keep enough headroom for a dense restored book so a normal
    // initial recovery batch is not immediately compacted again for every
    // following checkpoint. The position cap remains the hard bound.
    const MAX_WAL_BYTES = 32 * 1024 * 1024
    const MAX_WAL_POSITIONS = 2_048
    const size = Number((await fs.stat(walFile)).size || 0)
    if (size <= MAX_WAL_BYTES) return

    const raw = await fs.readFile(walFile, "utf8")
    const newest = new Map<string, any>()
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue
      try {
        const entry = JSON.parse(line)
        const connectionId = String(entry?.connectionId || entry?.position?.connectionId || "").trim()
        const positionId = String(entry?.positionId || entry?.position?.id || "").trim()
        if (entry?.v !== 1 || !connectionId || !positionId || !entry?.position) continue
        const key = `${connectionId}\u0000${positionId}`
        const previous = newest.get(key)
        const entryAt = Number(entry.position.updatedAt || entry.at || 0)
        const previousAt = Number(previous?.position?.updatedAt || previous?.at || 0)
        if (!previous || entryAt >= previousAt) newest.set(key, entry)
      } catch {
        // Ignore a torn tail while compacting earlier durable records.
      }
    }
    const retained = Array.from(newest.values())
      .sort((a, b) => Number(b.position?.updatedAt || b.at || 0) - Number(a.position?.updatedAt || a.at || 0))
      .slice(0, MAX_WAL_POSITIONS)
      .reverse()
    const compacted = retained.map((entry) => JSON.stringify(entry)).join("\n") + (retained.length > 0 ? "\n" : "")
    const tmp = `${walFile}.${this.nextWriteSuffix()}.tmp`
    const handle = await fs.open(tmp, "w")
    try {
      await handle.writeFile(compacted, "utf8")
      await handle.sync()
    } finally {
      await handle.close()
    }
    await fs.rename(tmp, walFile)
  }

  async persistLivePositionCheckpoint(position: Record<string, unknown>): Promise<boolean> {
    if (isKiloLocalPreviewRuntime()) {
      // Workerd has no host filesystem. The disposable, loopback-only Kilo
      // acceptance runtime is forced to simulation and explicitly forbidden
      // from live exchange placement, so its in-isolate Redis row is the whole
      // paper checkpoint. Public Kilo deployments cannot enter this branch and
      // still require the managed database/shared persistence contract.
      this.markPersisted(this.mutationVersion())
      return true
    }
    if (hasKiloManagedDatabaseConfig()) return false
    const connectionId = String(position?.connectionId || position?.connection_id || "").trim()
    const positionId = String(position?.id || "").trim()
    if (!connectionId || !positionId) return false

    const primary = await this.resolveSnapshotPath()
    if (!primary) return false
    const candidates = (await this.hasExplicitSnapshotPath())
      ? [primary]
      : [primary, await this.tmpFallbackPath()].filter(Boolean) as Array<{ dir: string; file: string }>
    const entry = JSON.stringify({
      v: 1,
      at: Date.now(),
      connectionId,
      positionId,
      position,
    }) + "\n"

    // A restart can restore hundreds of Paper positions at once. Writing and
    // fsyncing every unchanged row independently serializes hundreds of disk
    // barriers, holds large closure chains, and can starve health/cron routes
    // during the exact period self-healing needs them most. Coalesce entries
    // during one event-loop turn, retaining only the newest checkpoint for an
    // individual position. Every caller still awaits the resulting batch fsync
    // before it observes success, so crash recovery remains durable.
    const pending =
      globalForRedis.__redis_live_position_wal_pending ??
      (globalForRedis.__redis_live_position_wal_pending = new Map())
    pending.set(`${connectionId}\u0000${positionId}`, { entry, candidates })

    let scheduled = globalForRedis.__redis_live_position_wal_batch_scheduled
    if (!scheduled) {
      scheduled = new Promise<boolean>((resolve) => {
        setImmediate(() => {
          const batch = globalForRedis.__redis_live_position_wal_pending || new Map()
          globalForRedis.__redis_live_position_wal_pending = new Map()
          delete globalForRedis.__redis_live_position_wal_batch_scheduled

          const previous = globalForRedis.__redis_live_position_wal_promise || Promise.resolve(true)
          const write = previous.catch(() => false).then(async () => {
            const checkpoints = [...batch.values()]
            if (checkpoints.length === 0) return true

            let lastError: unknown = new Error("No writable live-position WAL path")
            const batchCandidates = checkpoints[0].candidates
            const entries = checkpoints.map((checkpoint) => checkpoint.entry).join("")
            for (const candidate of batchCandidates) {
              const walFile = `${candidate.file}.live-wal`
              try {
                const fs = await import("fs/promises")
                await fs.mkdir(candidate.dir, { recursive: true })
                const handle = await fs.open(walFile, "a")
                try {
                  await handle.writeFile(entries, "utf8")
                  await handle.sync()
                } finally {
                  await handle.close()
                }
                await this.compactLivePositionWalIfNeeded(walFile, fs)
                globalForRedis.__redis_live_position_wal_write_counter =
                  Number(globalForRedis.__redis_live_position_wal_write_counter || 0) + checkpoints.length
                return true
              } catch (error) {
                lastError = error
              }
            }
            this.warnRateLimited("live-position WAL batch append failed", lastError)
            return false
          })
          globalForRedis.__redis_live_position_wal_promise = write
          void write.then(resolve).finally(() => {
            if (globalForRedis.__redis_live_position_wal_promise === write) {
              delete globalForRedis.__redis_live_position_wal_promise
            }
          })
        })
      })
      globalForRedis.__redis_live_position_wal_batch_scheduled = scheduled
    }

    return await scheduled
  }

  private isCleanForSharedRefresh(): boolean {
    return this.persistedVersion() >= this.mutationVersion()
  }

  /**
   * Load the latest cross-worker checkpoint from Kilo's managed SQLite
   * database. A warm isolate refreshes only while its local snapshot is clean;
   * silently replacing unpersisted writes would be worse than surfacing the
   * optimistic-concurrency conflict at the next persistence barrier.
   */
  async refreshFromSharedSnapshot(force = false): Promise<boolean> {
    if (!hasKiloManagedDatabaseConfig()) return false
    if (!force && !this.isCleanForSharedRefresh()) return false
    if (globalForRedis.__kilo_snapshot_refresh_promise) {
      return globalForRedis.__kilo_snapshot_refresh_promise
    }

    const refresh = (async () => {
      await ensureKiloSnapshotSchema()
      const rows = await executeKiloDatabaseQuery(
        `SELECT revision, payload, updated_at FROM ${KILO_SNAPSHOT_TABLE} WHERE id = 1`,
        [],
        "all",
      )
      const row = rows[0]
      if (!row) {
        globalForRedis.__kilo_snapshot_revision = 0
        globalForRedis.__kilo_snapshot_last_synced_at = Date.now()
        return false
      }

      const revision = Number(databaseRowValue(row, "revision", 0) || 0)
      const currentRevision = Number(globalForRedis.__kilo_snapshot_revision || 0)
      if (!force && revision <= currentRevision) {
        globalForRedis.__kilo_snapshot_last_synced_at = Date.now()
        return true
      }
      const raw = String(databaseRowValue(row, "payload", 1) || "")
      const parsed = JSON.parse(raw)
      if (!this.applySnapshot(parsed)) {
        throw new Error(`Kilo shared snapshot revision ${revision} has an invalid payload`)
      }
      if (currentRevision === 0) this.clearRestoredInlineProcessOwnership()
      globalForRedis.__kilo_snapshot_revision = revision
      globalForRedis.__kilo_snapshot_last_synced_at = Date.now()
      globalForRedis.__redis_snapshot_mutation_version = Number(parsed?.mutationVersion || 0)
      this.markPersisted(this.mutationVersion())
      return true
    })()
    globalForRedis.__kilo_snapshot_refresh_promise = refresh
    try {
      return await refresh
    } finally {
      if (globalForRedis.__kilo_snapshot_refresh_promise === refresh) {
        globalForRedis.__kilo_snapshot_refresh_promise = undefined
      }
    }
  }

  private async saveToSharedSnapshotUnlocked(): Promise<boolean> {
    if (!hasKiloManagedDatabaseConfig()) return false
    await ensureKiloSnapshotSchema()
    const expectedRevision = Number(globalForRedis.__kilo_snapshot_revision || 0)
    const snapshotVersion = this.mutationVersion()
    const payload = this.buildSnapshot()
    let rows = await executeKiloDatabaseQuery(
      `INSERT INTO ${KILO_SNAPSHOT_TABLE} (id, revision, payload, updated_at, lease_owner, lease_scope, lease_until)
       VALUES (1, 1, ?, ?, NULL, NULL, NULL)
       ON CONFLICT(id) DO UPDATE SET
         revision = ${KILO_SNAPSHOT_TABLE}.revision + 1,
         payload = excluded.payload,
         updated_at = excluded.updated_at
       WHERE ${KILO_SNAPSHOT_TABLE}.revision = ?
       RETURNING revision`,
      [payload, Date.now(), expectedRevision],
      "all",
    )
    // Some managed SQLite gateways execute RETURNING correctly but expose its
    // result through a `run`/changes envelope, or omit rows for statements
    // that changed data. A follow-up read is safe here: the revision check
    // below still rejects a lost CAS race and never treats an empty result as
    // a successful overwrite.
    if (rows.length === 0) {
      rows = await executeKiloDatabaseQuery(
        `SELECT revision FROM ${KILO_SNAPSHOT_TABLE} WHERE id = 1`,
        [],
        "all",
      )
    }
    const nextRevision = Number(databaseRowValue(rows[0], "revision", 0) || 0)
    if (!Number.isFinite(nextRevision) || nextRevision <= expectedRevision) {
      console.warn(
        `[v0] [Redis Persistence] Kilo snapshot CAS conflict at revision ${expectedRevision}; refusing stale overwrite`,
      )
      return false
    }
    globalForRedis.__kilo_snapshot_revision = nextRevision
    globalForRedis.__kilo_snapshot_last_synced_at = Date.now()
    this.markPersisted(snapshotVersion)
    return true
  }

  async acquireSharedSnapshotLease(scope: string, ttlMs = 70_000, waitMs = 8_000): Promise<string | null> {
    if (!hasKiloManagedDatabaseConfig()) return null
    await ensureKiloSnapshotSchema()
    const owner = `${scope}:${Date.now()}:${Math.random().toString(36).slice(2, 12)}`
    const deadline = Date.now() + Math.max(0, waitMs)
    do {
      const now = Date.now()
      let rows = await executeKiloDatabaseQuery(
        `UPDATE ${KILO_SNAPSHOT_TABLE}
         SET lease_owner = ?, lease_scope = ?, lease_until = ?
         WHERE id = 1 AND (lease_until IS NULL OR lease_until < ? OR lease_owner = ?)
         RETURNING lease_owner`,
        [owner, scope, now + ttlMs, now, owner],
        "all",
      )
      if (rows.length === 0) {
        rows = await executeKiloDatabaseQuery(
          `SELECT lease_owner FROM ${KILO_SNAPSHOT_TABLE} WHERE id = 1`,
          [],
          "all",
        )
      }
      if (String(databaseRowValue(rows[0], "lease_owner", 0) || "") === owner) return owner
      if (Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 40 + Math.floor(Math.random() * 40)))
    } while (Date.now() < deadline)
    return null
  }

  async releaseSharedSnapshotLease(owner: string): Promise<void> {
    if (!hasKiloManagedDatabaseConfig() || !owner) return
    await executeKiloDatabaseQuery(
      `UPDATE ${KILO_SNAPSHOT_TABLE}
       SET lease_owner = NULL, lease_scope = NULL, lease_until = NULL
       WHERE id = 1 AND lease_owner = ?`,
      [owner],
      "run",
    )
  }

  /**
   * A disk snapshot is restored by a brand-new process. InlineLocalRedis is
   * deliberately single-process, so runtime ownership from the previous PID
   * can never still be valid even when its saved heartbeat is only a few
   * milliseconds old. Preserve durable settings/progression/history, but drop
   * process leases and liveness proofs before startup reconciliation runs.
   */
  private clearRestoredInlineProcessOwnership(): void {
    const processOwnedPrefixes = ["engine_lock:", "engine_is_running:", "cron_lock:"]
    for (const key of Array.from(this.data.strings.keys())) {
      if (!processOwnedPrefixes.some((prefix) => key.startsWith(prefix))) continue
      this.data.strings.delete(key)
      this.data.ttl.delete(key)
    }

    for (const [key, hash] of this.data.hashes.entries()) {
      if (key === "trade_engine:global") {
        hash.actual_status = "stopped"
        hash.active_worker_id = ""
        hash.last_heartbeat_at = "0"
        hash.last_heartbeat_iso = ""
        hash.runtime_owner_mode = ""
        continue
      }
      if (!key.startsWith("trade_engine_state:") && !key.startsWith("settings:trade_engine_state:")) continue
      delete hash.last_processor_heartbeat
      delete hash.last_indication_run
      delete hash.active_worker_id
      delete hash.worker_id
      if (hash.status === "running" || hash.status === "starting") hash.status = "stopped"
    }
    this.markDirty()
  }

  /** Single rate-limited warning per minute so a broken disk doesn't spam logs. */
  private warnRateLimited(msg: string, err: unknown): void {
    const now = Date.now()
    if (now - (globalForRedis.__redis_snapshot_last_error_warn ?? 0) < 60_000) return
    globalForRedis.__redis_snapshot_last_error_warn = now
    const detail = err instanceof Error ? err.message : String(err)
    console.warn(`[v0] [Redis Persistence] ${msg}: ${detail}`)
  }

  async loadFromDisk(): Promise<boolean> {
    // ── Safety guard: prevent snapshot reload if engine is running ──
    // In dev mode, multiple Next.js workers each call initRedis()
    // independently. Each worker loads the snapshot, which can overwrite
    // lock values held by a live engine in a different worker. This causes
    // "ownership loss" crashes. Check the global flag published by the
    // trade-engine coordinator; if ANY engine is active, skip the reload.
    const globalCtx = globalThis as any
    const coordinator = globalCtx.__tradeEngineCoordinator
    const coordinatorHasEngines =
      coordinator &&
      typeof coordinator.getActiveEngineCount === "function" &&
      Number(coordinator.getActiveEngineCount()) > 0
    if (globalCtx.__engine_manager_instance?.isEngineRunning || coordinatorHasEngines) {
      console.log(`[v0] [Redis] Snapshot reload skipped: engine/coordinator running in this process`)
      return false
    }

    if (hasKiloManagedDatabaseConfig()) {
      return this.refreshFromSharedSnapshot(true)
    }

    const target = await this.resolveSnapshotPath()
    if (!target) return false
    // Bare specifier — see comment in `resolveSnapshotPath`. Type alias
    // also drops the `node:` prefix so the bundler doesn't analyse it.
    let fs: typeof import("fs/promises")
    try {
      fs = await import("fs/promises")
    } catch {
      return false
    }
    // An explicit path is an operator durability contract. Never silently
    // restore from `/tmp` when that path is configured: an ephemeral fallback
    // could resurrect a different/stale database and falsely report success.
    const candidates = (await this.hasExplicitSnapshotPath())
      ? [target]
      : [target, await this.tmpFallbackPath()].filter(Boolean) as Array<{ file: string }>
    for (const c of candidates) {
      try {
        const restoredV2 = await this.applySnapshotV2File(c.file)
        let restored = restoredV2 === true
        let parsed: any = null
        if (restoredV2 === null) {
          const raw = await fs.readFile(c.file, "utf8")
          parsed = JSON.parse(raw)
          restored = this.applySnapshot(parsed)
          if (restored) {
            globalForRedis.__redis_snapshot_mutation_version = Number(parsed?.mutationVersion || 0)
          }
        }
        if (restored) {
          this.markPersisted(this.mutationVersion())
          const restoredLivePositions = await this.replayLivePositionWal(c.file, fs)
          this.clearRestoredInlineProcessOwnership()
          const keys =
            this.data.strings.size + this.data.hashes.size + this.data.sets.size +
            this.data.lists.size + this.data.sorted_sets.size
          console.log(
            `[v0] [Redis Persistence] Restored ${keys} keys from ${c.file}` +
            (restoredLivePositions > 0 ? ` plus ${restoredLivePositions} newer live-position checkpoint(s)` : ""),
          )
          return true
        }
        // Parsed but didn't fit — quarantine and continue.
        try { await fs.rename(c.file, `${c.file}.corrupt-${Date.now()}`) } catch {}
      } catch (err: any) {
        if (err?.code === "ENOENT") continue // no snapshot yet
        if (err instanceof SyntaxError) {
          // Corrupt JSON — move it aside so we don't keep failing.
          try { await fs.rename(c.file, `${c.file}.corrupt-${Date.now()}`) } catch {}
          continue
        }
        // Other I/O error — try fallback.
        continue
      }
    }
    return false
  }

  async saveToDisk(): Promise<boolean> {
    if (isKiloLocalPreviewRuntime()) {
      this.markPersisted(this.mutationVersion())
      return true
    }
    // The same source module may be bundled/evaluated independently by several
    // Next route chunks in one process. Coordinate through globalThis so those
    // copies cannot write/rename the same snapshot concurrently.
    const existing = globalForRedis.__redis_snapshot_save_promise
    if (existing) return existing
    if (this.persistedVersion() >= this.mutationVersion()) return true
    const write = this.saveToDiskUnlocked()
    globalForRedis.__redis_snapshot_save_promise = write
    try {
      return await write
    } finally {
      if (globalForRedis.__redis_snapshot_save_promise === write) {
        delete globalForRedis.__redis_snapshot_save_promise
      }
    }
  }

  private async saveToDiskUnlocked(): Promise<boolean> {
    try {
      if (hasKiloManagedDatabaseConfig()) {
        return await this.saveToSharedSnapshotUnlocked()
      }
      const primary = await this.resolveSnapshotPath()
      if (!primary) return false
      // Bare specifier — see comment in `resolveSnapshotPath`.
      let fs: typeof import("fs/promises")
      try {
        fs = await import("fs/promises")
      } catch {
        return false
      }
      const snapshotVersion = this.mutationVersion()
      // With an explicit persistent-volume path, fail closed instead of
      // silently succeeding on ephemeral `/tmp`.
      const candidates = (await this.hasExplicitSnapshotPath())
        ? [primary]
        : [primary, await this.tmpFallbackPath()].filter(Boolean) as Array<{ dir: string; file: string }>
      for (const c of candidates) {
        try {
          await fs.mkdir(c.dir, { recursive: true })
          // Keep every physical attempt unique as an extra fail-safe for a
          // synchronous shutdown flush or another JS realm.
          const tmpPath = `${c.file}.${this.nextWriteSuffix()}.tmp`
          const handle = await fs.open(tmpPath, "w")
          try {
            await this.writeSnapshotV2(handle, snapshotVersion)
            await handle.sync()
          } finally {
            await handle.close()
          }
          // Atomic on POSIX — readers either see old or new, never partial.
          await fs.rename(tmpPath, c.file)
          // Persist the directory entry as well. Some filesystems can otherwise
          // lose a just-renamed file after a power loss even though file data was
          // fsynced. Unsupported directory fsync is harmless.
          try {
            const dirHandle = await fs.open(c.dir, "r")
            try { await dirHandle.sync() } finally { await dirHandle.close() }
          } catch {}
          this.markPersisted(snapshotVersion)
          return true
        } catch (err) {
          // Try next fallback. Only warn after we've exhausted everything.
          if (c === candidates[candidates.length - 1]) {
            this.warnRateLimited(`save failed (${c.file})`, err)
          }
          continue
        }
      }
      return false
    } catch (error) {
      this.warnRateLimited("snapshot save failed", error)
      return false
    }
  }

  /** Synchronous variant for SIGTERM / SIGINT / beforeExit handlers. */
  saveToDiskSync(): boolean {
    if (typeof process === "undefined" || !process.versions?.node) return false
    // Type aliases use bare specifiers so TypeScript's emitted .d.ts
    // (and any incremental compile cache) don't carry `node:` URIs that
    // could re-enter the bundler graph.
    let fsSync: typeof import("fs"), pathMod: typeof import("path")
    try {
      // `Function("return require")` breaks inside a production Webpack/Next
      // bundle because CommonJS require is module-scoped rather than global.
      // Node's getBuiltinModule bypasses the bundle safely and is available on
      // supported Node 20/22 runtimes. Keep the dynamic-require fallback for
      // early Node 20 patch releases.
      const getBuiltinModule = (process as any).getBuiltinModule as undefined | ((name: string) => any)
      if (typeof getBuiltinModule === "function") {
        fsSync = getBuiltinModule("fs")
        pathMod = getBuiltinModule("path")
      } else {
        const dynamicRequire = Function("m", "return require(m)") as (m: string) => any
        fsSync = dynamicRequire("fs")
        pathMod = dynamicRequire("path")
      }
    } catch {
      return false
    }
    const defaultFile = pathMod.join(process.cwd(), ".v0-data", "redis-snapshot.json")
    const explicit = sanitizeSnapshotPathValue(process.env.V0_REDIS_SNAPSHOT_PATH, pathMod, process.cwd())
    const primaryFile = explicit || defaultFile
    const tmpFile = pathMod.join("/tmp", "v0-redis-snapshot.json")
    if (this.persistedVersion() >= this.mutationVersion()) return true
    const snapshotVersion = this.mutationVersion()
    const candidates = explicit ? [primaryFile] : [primaryFile, tmpFile]
    for (const file of candidates) {
      try {
        const dir = pathMod.dirname(file)
        fsSync.mkdirSync(dir, { recursive: true })
        const tmp = `${file}.${this.nextWriteSuffix()}.tmp`
        const fd = fsSync.openSync(tmp, "w")
        try {
          this.writeSnapshotV2Sync(fsSync, fd, snapshotVersion)
          fsSync.fsyncSync(fd)
        } finally {
          fsSync.closeSync(fd)
        }
        fsSync.renameSync(tmp, file)
        try {
          const dirFd = fsSync.openSync(dir, "r")
          try { fsSync.fsyncSync(dirFd) } finally { fsSync.closeSync(dirFd) }
        } catch {}
        this.markPersisted(snapshotVersion)
        return true
      } catch {
        continue
      }
    }
    return false
  }

  async startPersistence(): Promise<boolean> {
    if (typeof process === "undefined" || !process.versions?.node) return false
    // Jest repeatedly tears down isolated module runtimes while the process
    // itself stays alive. A background snapshot timer created by one of those
    // runtimes would fire later and try to import Node built-ins through an
    // already-destroyed Jest environment. Persistence behaviour is exercised
    // explicitly through saveToDisk()/persistNow() tests; opt in only when a
    // test intentionally needs the periodic timer itself.
    if (
      process.env.JEST_WORKER_ID &&
      process.env.INLINE_REDIS_TEST_BACKGROUND_PERSISTENCE !== "1"
    ) return true
    if (globalForRedis.__redis_persistence_tick_started) return true
    globalForRedis.__redis_persistence_tick_started = true

    // ── Continuous session persistence ──
    // The default recovery checkpoint is exactly one minute in every runtime.
    // Critical order transitions still flush synchronously before exchange
    // mutation; this periodic checkpoint covers settings and recomputable
    // progression/stats state without putting disk I/O in every 200–300 ms
    // engine cycle. An explicit override may request a faster checkpoint, but
    // is capped at 60 seconds so persistence can never become less frequent.
    // unref() so this timer never holds the process open during a graceful exit.
    const configuredInterval = Number(process.env.INLINE_REDIS_SNAPSHOT_INTERVAL_MS)
    const defaultInterval = 60_000
    const snapshotIntervalMs = Number.isFinite(configuredInterval) && configuredInterval > 0
      ? Math.max(5_000, Math.min(60_000, Math.floor(configuredInterval)))
      : defaultInterval
    const t = setInterval(() => {
      // A full inline snapshot is intentionally a quiescent checkpoint. While
      // an engine is actively producing 280 ms Direct-Trade rows, the durable
      // live-position WAL records every lifecycle/quantity transition and a
      // full map walk can starve the shared HTTP control plane. The clean-stop
      // handler still writes the complete atomic snapshot, and the next idle
      // interval resumes periodic snapshots. Operators can opt in to the old
      // eager behaviour only after measuring their filesystem throughput.
      if (
        process.env.INLINE_REDIS_SNAPSHOT_WHILE_ENGINE_RUNNING !== "1" &&
        this.hasActiveInlineEngineOwner()
      ) return
      this.saveToDisk().catch(() => { /* warned inside saveToDisk */ })
    }, snapshotIntervalMs)
    if (typeof t.unref === "function") t.unref()

    // Flush-on-exit handlers (idempotent).
    if (!globalForRedis.__redis_persistence_signals_attached) {
      globalForRedis.__redis_persistence_signals_attached = true
      const flush = () => { try { this.saveToDiskSync() } catch {} }
      // setMaxListeners is a NodeEventEmitter API; guard for ts safety.
      try { (process as any).setMaxListeners?.(50) } catch {}
      process.on("SIGTERM", flush)
      process.on("SIGINT", flush)
      process.on("beforeExit", flush)
    }
    return true
  }
  

  async cleanupVolatileRuntimeState({
    mode,
    reason = "startup",
  }: { mode?: "activeOwnerSafe" | string; reason?: string } = {}): Promise<{ deleted: number; preserved: number }> {
    const staleMs = Number(process.env.VOLATILE_STATE_STALE_MS || process.env.REDIS_VOLATILE_STALE_MS || 6 * 60 * 60 * 1000)
    const ownerFreshMs = Number(process.env.VOLATILE_STATE_OWNER_FRESH_MS || process.env.PROCESSOR_HEARTBEAT_FRESH_MS || 90_000)
    const now = Date.now()
    let deleted = 0
    let preserved = 0
    const activeOwnerSafe = mode === "activeOwnerSafe"
    const activeOwnerCache = new Map<string, boolean>()

    const deleteKey = (key: string) => {
      const before = this.data.strings.has(key) || this.data.hashes.has(key) || this.data.sets.has(key) || this.data.lists.has(key) || this.data.sorted_sets.has(key)
      this.deleteKey(key)
      if (before) deleted++
    }
    const olderThanThreshold = (key: string, raw?: string | null): boolean => {
      const ttl = this.data.ttl?.get(key)
      if (ttl && ttl <= now) return true
      const timestamp = Number(raw || "")
      if (Number.isFinite(timestamp) && timestamp > 0 && now - timestamp > staleMs) return true
      return !ttl && !timestamp
    }
    const extractPipelineConnectionId = (key: string): string | null => {
      const prefixes = [
        "pseudo_position:",
        "pseudo_positions:",
        "settings:pseudo_position:",
        "settings:pseudo_positions:",
        "strategies:",
        "settings:strategies:",
        "indication_set:",
        "indication_outcomes_pending:",
      ]
      for (const prefix of prefixes) {
        if (!key.startsWith(prefix)) continue
        const rest = key.slice(prefix.length)
        const connectionId = rest.split(":")[0]
        return connectionId && connectionId !== "all" && connectionId !== "active" && connectionId !== "counter" && connectionId !== "metadata"
          ? connectionId
          : null
      }
      return null
    }
    const hasFreshOwner = (connectionId: string): boolean => {
      if (activeOwnerCache.has(connectionId)) return activeOwnerCache.get(connectionId)!
      const heartbeatFields = ["last_processor_heartbeat", "last_indication_run"]
      let freshest = 0
      for (const stateKey of [`trade_engine_state:${connectionId}`, `settings:trade_engine_state:${connectionId}`]) {
        const state = this.data.hashes.get(stateKey)
        if (!state) continue
        for (const field of heartbeatFields) {
          const raw = state[field]
          const numeric = Number(raw || "")
          const parsed = Number.isFinite(numeric) && numeric > 0 ? numeric : new Date(String(raw || "")).getTime()
          if (Number.isFinite(parsed) && parsed > freshest) freshest = parsed
        }
      }
      const fresh = freshest > 0 && now - freshest < ownerFreshMs
      activeOwnerCache.set(connectionId, fresh)
      return fresh
    }
    const isPipelineFamily = (key: string): boolean => {
      return key.startsWith("pseudo_position:") || key.startsWith("pseudo_positions:") ||
        key.startsWith("settings:pseudo_position") || key.startsWith("settings:pseudo_positions:") ||
        key.startsWith("indication_set:") || key.startsWith("indication_outcomes_pending:") ||
        key.startsWith("strategies:") || key.startsWith("settings:strategies")
    }
    const shouldDelete = (key: string, raw?: string | null): boolean => {
      // Volatile-state cleanup policy — same in all modes:
      // live:position:tracking:* and :moved: are transient indexes; always safe to drop.
      if (key.startsWith("live:position:") || key.startsWith("live:positions:") || key.startsWith("settings:live:")) {
        return key.startsWith("live:position:tracking:") || key.includes(":moved:")
      }
      // live:lock:* is a transient gate: delete only expired/old/missing-TTL locks.
      if (key.startsWith("live:lock:")) return olderThanThreshold(key, raw)
      // Prehistoric gates/progress are boot cache gates, not authoritative data.
      if (key.startsWith("prehistoric_loaded:") || key.startsWith("prehistoric:progress:")) return olderThanThreshold(key, raw)
      // Pipeline families are rebuilt each cycle. In production startup cleanup,
      // preserve them for connections with a fresh distributed processor owner.
      if (isPipelineFamily(key)) {
        const connectionId = extractPipelineConnectionId(key)
        if (activeOwnerSafe && connectionId && hasFreshOwner(connectionId)) return false
        return true
      }
      return false
    }

    for (const [key, value] of Array.from(this.data.strings.entries())) shouldDelete(key, value) ? deleteKey(key) : preserved++
    for (const key of Array.from(this.data.hashes.keys())) shouldDelete(key) ? deleteKey(key) : preserved++
    for (const key of Array.from(this.data.sets.keys())) shouldDelete(key) ? deleteKey(key) : preserved++
    for (const key of Array.from(this.data.lists.keys())) shouldDelete(key) ? deleteKey(key) : preserved++
    for (const key of Array.from(this.data.sorted_sets.keys())) shouldDelete(key) ? deleteKey(key) : preserved++

    if (deleted > 0) {
      console.log(`[v0] [Redis Memory] Volatile startup cleanup (${reason}): deleted ${deleted} keys, preserved ${preserved}`)
    }
    return { deleted, preserved }
  }

  private startTTLCleanup(): void {
    // TTL-based cleanup + LRU eviction when heap memory exceeds threshold.
    // In dev mode the InlineLocalRedis emulator holds the ENTIRE dataset on
    // the Node heap (in prod this lives in real Redis, off-heap). During live
    // trading the per-cycle pipeline writes thousands of `pseudo_position:*`
    // and `config_set:*` hashes plus a growing `pseudo_positions:{conn}` set
    // every second; left unchecked this drove heapUsed past the 4GB V8 ceiling
    // and OOM-killed next-server seconds after live trading began.
    const globalCleanup = globalThis as unknown as {
      __redis_cleanup_started?: boolean
      __redis_mem_limits?: { heapMB: number; rssSoftMB: number; rssHardMB: number; maxKeys: number }
    }

    // Unit tests construct short-lived isolated emulators and invoke cleanup
    // explicitly when that behaviour is under test.  A global periodic timer
    // there has no production value and can wake after Jest has torn down its
    // console, producing nondeterministic post-test work/logging.
    if (process.env.NODE_ENV === "test") return

    // ── Dynamic memory limits ────────────────────────────────────────────────
    // Computed BEFORE the startup guard so the thresholds update on every
    // HMR reload (the guard below only prevents the timer from being
    // registered twice, not the threshold computation from re-running).
    // Reads /proc/meminfo each time so values are always proportional to
    // the actual VM; fallback 4096 MB for unknown environments.
    {
      const _readVmTotalMB = (): number => {
        try {
          const fs = require("fs") as typeof import("fs")
          const raw = fs.readFileSync("/proc/meminfo", "utf8")
          const match = raw.match(/MemTotal:\s+(\d+)\s+kB/)
          return match ? Math.round(parseInt(match[1], 10) / 1024) : 4_096
        } catch {
          return 4_096
        }
      }
      const vmTotalMB   = _readVmTotalMB()
      // Reserve 1.5 GB for OS + other processes. On the 8.4 GB VM usable = 6.9 GB.
      // Kernel OOM on Linux typically fires at ~95% physical RAM consumption;
      // we keep a ~18% buffer (rssHard at 82%) so the EMERGENCY pause (×1.07)
      // fires at ~88%, well below kernel OOM. With SYMBOL_CONCURRENCY=1 and
      // exchange-close retries eliminated, working RSS is ~3-4 GB; the old
      // 75% rssHard (4769 MB) was tripping CRITICAL evictions on normal traffic.
      const usableMB    = Math.max(1_500, vmTotalMB - 1_500)
      // Heap trigger: 60% of usable (was 55%)
      const heapMB      = Math.round(usableMB * 0.60)
      // RSS soft: 72% of usable — force GC above this (was 65%).
      const rssSoftMB   = Math.round(usableMB * 0.72)
      // RSS hard: 82% of usable — critical eviction + sleep above this (was 75%).
      const rssHardMB   = Math.round(usableMB * 0.82)
      // Capacity has to cover the deterministic all-indicators configuration
      // matrix before it considers runtime pipeline rows. The shipped 17 × 26
      // × 27 configuration grid alone creates ~12k durable config keys, and a
      // 32-symbol historic run adds bounded result/index records. A 2.5–12k
      // ceiling treated that healthy durable state as a leak, repeatedly swept
      // it and could stall the Historic → Main hand-off. Transient families
      // remain independently capped below; heap/RSS pressure still overrides
      // this advisory key budget immediately.
      const maxKeys = finiteEnvNumber("CTS_REDIS_MAX_KEYS", 50_000, 2_000, 100_000)
      const prev = globalCleanup.__redis_mem_limits
      const changed = !prev || prev.rssHardMB !== rssHardMB
      globalCleanup.__redis_mem_limits = { heapMB, rssSoftMB, rssHardMB, maxKeys }
      if (changed) {
        console.log(
          `[v0] [Redis Memory] VM=${vmTotalMB}MB usable=${usableMB}MB ` +
          `→ heapTrigger=${heapMB}MB rssSoft=${rssSoftMB}MB rssHard=${rssHardMB}MB maxKeys=${maxKeys}`
        )
      }
    }

    if (globalCleanup.__redis_cleanup_started) return
    globalCleanup.__redis_cleanup_started = true

    const MEM = globalCleanup.__redis_mem_limits

    // Run an immediate targeted flush at startup to clear volatile key families
    // that accumulate across hot-reload cycles.
    void this.cleanupVolatileRuntimeState({ mode: "activeOwnerSafe", reason: "inline-startup" })

    // Keep the once-per-second timer cheap: memoryUsage() and Map.size reads are
    // O(1), while TTL expiry and eviction each scan key maps. Run those full
    // scans at a slower cadence during normal operation. In particular, a large
    // *protected* keyspace is not a reason to scan and force a V8 collection on
    // every timer tick: that used to starve HTTP liveness requests during a
    // large Direct-Trade replay even while heap/RSS had already stabilised.
    // Heap/RSS pressure still bypasses the cadence; only capacity pressure is
    // deferred because it is advisory until it becomes real memory pressure.
    const FULL_CLEANUP_INTERVAL_MS = finiteEnvNumber(
      "CTS_REDIS_CLEANUP_INTERVAL_MS",
      INLINE_REDIS_MEMORY_POLICY.cleanupIntervalMs,
      5_000,
      120_000,
    )
    const WARM_EVICTION_MIN_INTERVAL_MS = Math.max(2_000, Math.floor(FULL_CLEANUP_INTERVAL_MS / 3))
    let _lastFullCleanupMs = 0
    let _lastEvictionMs = 0

    // Throttle eviction log output: only print once per 60 s when stuck above
    // the threshold so the server log stays readable.
    let _lastEvictionLogMs = 0

    const ttlCleanupTimer = setInterval(() => {
      try {
        const now        = Date.now()
        const mem        = process.memoryUsage?.() || { heapUsed: 0, rss: 0 }
        const heapUsedMB = mem.heapUsed / 1024 / 1024
        const rssMB      = mem.rss      / 1024 / 1024
        const totalKeys  = this.data.strings.size + this.data.hashes.size +
                           this.data.sets.size + this.data.lists.size + this.data.sorted_sets.size

        // Always read the current thresholds from globalThis so HMR reloads
        // that update percentages are reflected immediately in the timer callback
        // without needing a process restart. Fallback to the module-level MEM
        // snapshot if the global was somehow cleared.
        const CMEM = (globalThis as any).__redis_mem_limits as typeof MEM | undefined ?? MEM

        // Three-tier pressure response:
        //   NORMAL              → TTL cleanup only on the slower full-scan cadence
        //   KEY CAPACITY         → bounded eviction cadence; no forced V8 GC
        //   HEAP/RSS WARM        → bounded eviction + GC at most every five seconds
    // CRITICAL RSS         → immediate volatile cleanup + 3× evict + GC
    const cleanupEnabled = process.env.CTS_REDIS_MEMORY_CLEANUP !== "0"
    const isCritical = rssMB > CMEM.rssHardMB
        const isMemoryWarm = heapUsedMB > CMEM.heapMB || rssMB > CMEM.rssSoftMB
        const hasKeyPressure = totalKeys > CMEM.maxKeys
        const activeEngineOwner = this.hasActiveInlineEngineOwner()
        // Expiry is cheaper and more urgent than LRU/capacity eviction. Process
        // one bounded TTL slice even while the engine owns the process so
        // one-second indication cooldowns cannot remain counted in dbSize,
        // snapshots, and heap until the engine stops. The iterator captures a
        // finite cycle budget and therefore never chases continuous writes.
        if (!cleanupEnabled) return
        this.cleanupExpiredKeys(
          finiteEnvNumber(
            "CTS_REDIS_TTL_SWEEP_BATCH",
            INLINE_REDIS_MEMORY_POLICY.ttlSweepBatch,
            100,
            20_000,
          ),
        )
        // Key-count pressure is advisory while an engine owns the process:
        // each full-map sweep is synchronous and may otherwise starve all HTTP
        // control routes while a high-frequency Direct-Trade batch is running.
        // Heap/RSS pressure remains non-negotiable and still triggers the
        // bounded reclamation path below.  The next idle minute performs the
        // deferred cleanup before any restart or background reconciliation.
        const deferAdvisorySweep = activeEngineOwner && !isMemoryWarm && !isCritical
        const needsEviction = isCritical || isMemoryWarm || (hasKeyPressure && !deferAdvisorySweep)
        const evictionIntervalMs = isCritical ? 0 : isMemoryWarm
          ? WARM_EVICTION_MIN_INTERVAL_MS
          : FULL_CLEANUP_INTERVAL_MS
        const evictionDue = needsEviction && now - _lastEvictionMs >= evictionIntervalMs
        const shouldRunFullCleanup = !deferAdvisorySweep && (
          isCritical || evictionDue || now - _lastFullCleanupMs >= FULL_CLEANUP_INTERVAL_MS
        )

        if (!shouldRunFullCleanup) return
        _lastFullCleanupMs = now

        // Never perform an unbounded TTL scan on the hot path. A full TTL map
        // walk can briefly retain every expired key and trigger the same heap
        // spike we are trying to prevent; continue with bounded slices only.
        if (!evictionDue) return
        _lastEvictionMs = now

        if (now - _lastEvictionLogMs > 60_000) {
          _lastEvictionLogMs = now
          const reason = isCritical
            ? `CRITICAL RSS=${rssMB.toFixed(0)}MB >hard ${CMEM.rssHardMB}MB`
            : rssMB > CMEM.rssSoftMB
              ? `RSS=${rssMB.toFixed(0)}MB >soft ${CMEM.rssSoftMB}MB`
              : heapUsedMB > CMEM.heapMB
                ? `Heap=${heapUsedMB.toFixed(0)}MB >${CMEM.heapMB}MB`
                : `Keys=${totalKeys} >${CMEM.maxKeys}`
          // Avoid a second full keyspace/value scan while already under memory
          // pressure. Key counts are enough to identify the event safely.
          console.warn(`[v0] [Redis Memory] ${reason} — bounded eviction started` )
        }

        if (isCritical) {
          // CRITICAL: purge volatile families first, then run 3 eviction passes
          // to maximally reclaim before the engine's next cycle can add more.
          void this.cleanupVolatileRuntimeState({ mode: "activeOwnerSafe", reason: "critical-rss" })
          this.evictOldRecords()
          this.evictOldRecords()
          this.evictOldRecords()
          ;(globalThis as any).gc?.()
        } else {
          this.evictOldRecords()
          // Key count is not heap pressure. A forced full GC for a largely
          // durable/protected Direct-Trade dataset causes long stop-the-world
          // pauses without releasing anything, so reserve it for actual
          // heap/RSS pressure only.
          if (isMemoryWarm) {
            ;(globalThis as any).gc?.()
          }
        }
      } catch {
        // Swallow errors so the cleanup timer never dies
      }
    }, 1_000)
    ttlCleanupTimer.unref?.()
  }
  
  /**
   * Diagnostic: histogram of key counts (and rough sizes for big sets/strings)
   * grouped by the first two `:`-separated segments. Lets the memory-pressure
   * log show exactly WHICH key families grow instead of guessing.
   */
  private describeKeyFamilies(): string {
    const counts = new Map<string, { n: number; approxBytes: number }>()
    const famOf = (k: string) => k.split(":").slice(0, 2).join(":")
    const bump = (k: string, bytes: number) => {
      const fam = famOf(k)
      const cur = counts.get(fam) || { n: 0, approxBytes: 0 }
      cur.n++
      cur.approxBytes += bytes
      counts.set(fam, cur)
    }
    try {
      for (const [k, v] of this.data.strings.entries()) bump(k, typeof v === "string" ? v.length : 64)
      for (const [k, h] of this.data.hashes.entries()) {
        let bytes = 0
        for (const f in h) bytes += f.length + (h[f]?.length ?? 0) + 32
        bump(k, bytes)
      }
      for (const [k, s] of this.data.sets.entries()) bump(k, s.size * 48)
      for (const [k, l] of this.data.lists.entries()) {
        let bytes = 0
        for (const item of l) bytes += (item?.length ?? 0) + 16
        bump(k, bytes)
      }
      for (const [k, z] of this.data.sorted_sets.entries()) bump(k, z.entries.length * 64)
      const top = [...counts.entries()]
        .sort((a, b) => b[1].approxBytes - a[1].approxBytes)
        .slice(0, 8)
        .map(([fam, c]) => `${fam}=${c.n}keys/${(c.approxBytes / 1048576).toFixed(1)}MB`)
      return top.join(" | ")
    } catch {
      return "unavailable"
    }
  }

  private cleanupExpiredKeys(limit = Number.MAX_SAFE_INTEGER): number {
    const now = Date.now()
    const ttlMap = this.data.ttl
    if (!ttlMap) return 0

    const bounded = Number.isFinite(limit) && limit < Number.MAX_SAFE_INTEGER
      ? Math.max(1, Math.floor(limit))
      : Number.MAX_SAFE_INTEGER
    let iterator: Iterator<[string, number]>
    if (bounded === Number.MAX_SAFE_INTEGER) {
      iterator = ttlMap.entries()
      this.ttlCleanupIterator = null
      this.ttlCleanupRemaining = 0
    } else {
      if (!this.ttlCleanupIterator || this.ttlCleanupRemaining <= 0) {
        this.ttlCleanupIterator = ttlMap.entries()
        this.ttlCleanupRemaining = ttlMap.size
      }
      iterator = this.ttlCleanupIterator
    }

    let cleaned = 0
    let examined = 0
    while (examined < bounded) {
      if (bounded !== Number.MAX_SAFE_INTEGER && this.ttlCleanupRemaining <= 0) {
        this.ttlCleanupIterator = null
        break
      }
      const next = iterator.next()
      if (next.done) {
        if (bounded !== Number.MAX_SAFE_INTEGER) this.ttlCleanupIterator = null
        this.ttlCleanupRemaining = 0
        break
      }
      examined++
      if (bounded !== Number.MAX_SAFE_INTEGER) this.ttlCleanupRemaining--
      const [key, expireAt] = next.value
      if (now >= expireAt) {
        this.deleteKey(key)
        cleaned++
      }
    }
    return cleaned
  }
  
  private evictOldRecords(): number {
    // LRU/FIFO eviction of the key families that accumulate unboundedly on the
    // Node heap in the dev emulator. In production these live in real Redis
    // (off-heap) so this is a dev-only safety net, but it is essential: during
    // live trading the pipeline creates thousands of these per minute.
    let evicted = 0

    // Keys that must NEVER be evicted by memory pressure — they are either
    // stateful operator decisions or live-position tracking records.
    //
    // IMPORTANT: "settings:*" was previously fully protected, but
    // "settings:pseudo_position*" and "settings:strategies*" are high-volume
    // transient pipeline data (not operator config) and must be evictable.
    // The protected guard is narrowed to the genuine operator sub-families only.
    const isProtected = (k: string): boolean => {
      // The complete indication configuration matrix, its bounded result
      // references, and the active historic-generation ledgers are durable
      // correctness state. Evicting them under generic key pressure can make a
      // completed bootstrap look partial or recount a retry. The explicit
      // completion cleanup removes generation markers once it is safe.
      if (/^indication:[^:]+:config:/.test(k)) return true
      if (/^indication:[^:]+:configs:index$/.test(k)) return true
      if (k.startsWith("historic:aggregate:") || k.startsWith("historic:aggregate-marker:")) return true
      // Strategy configuration documents are durable operator/calculation
      // definitions. Position/result lists retain their dedicated bounded
      // policy below rather than being accidentally protected by this prefix.
      if (/^strategy:[^:]+:config:[^:]+$/.test(k)) return true
      if (k.startsWith("live:position:"))    return true  // open/closed live positions
      if (k.startsWith("live:positions:"))   return true  // open/closed index LISTs
      if (k.startsWith("progression:"))      return true  // progression counters
      if (/^prehistoric:[^:]+$/.test(k))     return true  // prehistoric summary hash for stats
      if (/^prehistoric:[^:]+:symbols$/.test(k)) return true  // processed-symbol denominator set
      if (/^prehistoric:[^:]+:done$/.test(k)) return true  // realtime gate marker
      if (/^prehistoric:[^:]+:firstpass:done$/.test(k)) return true  // first-pass gate
      if (k.startsWith("connection:"))       return true  // exchange credentials
      if (k.startsWith("strategy_count:"))   return true  // strategy count totals
      if (k.startsWith("real_pi_acc:"))      return true  // real PI accumulation
      if (k.startsWith("axis_pos_acc:"))     return true  // axis position accumulation
      if (k.startsWith("strategy_pos_entry_ids:")) return true
      if (k.startsWith("strategy_set_entry_counts:")) return true
      if (k.startsWith("strategy_set_active_entry_counts:")) return true
      if (k.startsWith("strategy_set_closed_counts:")) return true
      if (k.startsWith("strategy_set_result_ring:")) return true
      if (k.startsWith("strategy_position_set_memberships:")) return true
      if (k.startsWith("strategy_position_join_marks:")) return true
      if (k.startsWith("strategy_set_keys:")) return true
      if (k.startsWith("strategy_active_set_keys:")) return true
      if (k.startsWith("strategy_closed_set_keys:")) return true
      if (k.startsWith("strategy_ledger_totals:")) return true
      if (k.startsWith("app_settings"))      return true  // global app settings
      if (k.startsWith("trade_engine:"))     return true  // engine state
      if (k.startsWith("_migration"))        return true  // migration markers
      if (k.startsWith("_schema_version"))   return true  // schema version
      if (k.startsWith("market_data:"))      return true  // candle blobs (separate cap)
      // strategies:{conn}:live:count — single small key used for dashboard display;
      // written once per cycle (not per symbol) and must survive the strategies:* cap.
      if (/^strategies:[^:]+:live:count$/.test(k)) return true
      // strategies:{conn}:*:total — per-stage set counts for the dashboard.
      if (/^strategies:[^:]+:[^:]+:total$/.test(k)) return true
      // Protect genuine operator settings but NOT transient pipeline families.
      // settings:pseudo_position* and settings:strategies* are written every
      // realtime cycle and must be subject to FIFO caps.
      if (k.startsWith("settings:")) {
        // Transient pipeline families — NOT protected
        if (k.startsWith("settings:pseudo_position")) return false
        if (k.startsWith("settings:strategies"))       return false
        return true  // all other settings: keys are protected operator config
      }
      return false
    }

    // ── Single-pass categorisation ────────────────────────────────────────────
    // The previous multi-pass approach iterated all keys once per family rule
    // (13 hash rules + 9 string rules + 1 candle rule + 1 list rule = 24 passes).
    // At 8000 keys that was 192,000 startsWith() comparisons per eviction run,
    // every 2 seconds. The new approach iterates each store ONCE and categorises
    // into named buckets in-place using early-exit prefix switching — O(N) total
    // with ~8× fewer comparisons per key (average 3 prefix checks vs 24).
    //
    // Bucket names mirror the old family rules, so the cap values are unchanged.
    // ── Dynamic per-symbol eviction caps ───────────────────────────��──────
    // Scale linearly with symbol count only — do NOT scale with RAM because
    // larger machines don't need more indication/strategy keys, they just have
    // more headroom before OOM. Scaling caps with RAM was the root cause of
    // the 5+ GB RSS on the 8 GB VM (indication_set floor was 5000 × large hashes).
    const _N = Math.max(1, parseInt(process.env.V0_DEV_SYMBOL_COUNT ?? "1", 10) || 1)
    const transientCap = finiteEnvNumber(
      "CTS_REDIS_TRANSIENT_KEYS_PER_SYMBOL",
      INLINE_REDIS_MEMORY_POLICY.maxTransientKeysPerSymbol,
      32,
      1_000,
    )

    const CAPS: Record<string, number> = {
      // Pseudo-positions: hard cap independent of RAM — 200 per symbol is plenty
      pseudo_position:              _N * transientCap,
      s_pseudo_position:            _N * Math.max(32, Math.floor(transientCap / 2)),
      // Strategy sets: tight cap; these are rebuilt every cycle
      strategies:                   Math.max(50, _N * Math.floor(transientCap / 9)),
      s_strategies:                 Math.max(10, _N * Math.floor(transientCap / 22)),
      config_set:                   Math.max(400, _N * 25),
      strategy_positions:           Math.max(200, _N * 15),
      strategy_detail:              Math.max(200, _N * 15),
      real_stage:                   Math.max(200, _N * 15),
      // Indication families — drastically reduced to prevent OOM
      indication:                   Math.max(100, _N * 25),
      indications:                  Math.max(50,  _N * 10),
      // indication_set: was 5000 floor, now tight — only need N_symbols × N_types × 2dirs
      // With 4 symbols × 6 types × 2 dirs = 48 max, keep 200 for headroom
      indication_set:               Math.max(200, _N * 50),
      indication_outcomes_pending:  Math.max(50,  _N * 5),
      axis_pos_acc:                 5,
      prehistoric:                  20,
      live_history:                 Math.max(200, _N * 15),
      // string-only
      indications_str:              Math.max(30,  _N * 8),
      dedup:                        Math.max(500, _N * 30),
      candle_cache:                 Math.max(10,  _N * 3),
      candles:                      Math.max(10,  _N * 3),
    }

    // Classify a key into a bucket name; returns null for protected/untracked keys.
    // The switch-ladder uses fast prefix tests ordered by probability of hit —
    // high-frequency pipeline keys first, protected-class checks last.
    const classify = (k: string): string | null => {
      if (isProtected(k)) return null
      // Transient pipeline families (highest write frequency)
      if (k.startsWith("pseudo_position:"))     return "pseudo_position"
      if (k.startsWith("settings:pseudo_position")) return "s_pseudo_position"
      if (k.startsWith("settings:strategies"))  return "s_strategies"
      if (k.startsWith("strategies:")) {
        if (k.startsWith("strategies:all") ||
            k.startsWith("strategies:counter") ||
            k.startsWith("strategies:metadata")) return null
        return "strategies"
      }
      if (k.startsWith("indication_set:"))                 return "indication_set"
      if (k.startsWith("indication_outcomes_pending:"))   return "indication_outcomes_pending"
      if (k.startsWith("axis_pos_acc:"))                  return "axis_pos_acc"
      if (k.startsWith("indication:"))                    return "indication"
      if (k.startsWith("indications:"))                   return "indications"
      if (k.startsWith("config_set:") ||
          k.includes(":config_set:"))            return "config_set"
      if (k.startsWith("strategy:")) {
        if (k.includes(":positions"))            return "strategy_positions"
        if (k.includes(":detail"))               return "strategy_detail"
        return null
      }
      if (k.startsWith("real_stage:") ||
          k.startsWith("realstage:"))            return "real_stage"
      if (k.startsWith("prehistoric:"))          return "prehistoric"
      if (k.startsWith("live_positions:") &&
          k.includes(":history"))                return "live_history"
      if (k.startsWith("strategy_detail:"))      return "strategy_detail"
      if (k.startsWith("candle_cache:") ||
          k.startsWith("market_data_cache:"))    return "candle_cache"
      if (k.startsWith("market_data:") &&
          k.endsWith(":candles"))                return "candles"
      if (k.includes(":exists:") ||
          k.includes(":dedup:"))                 return "dedup"
      return null
    }

    // Helper: trim a bucket array to its cap and evict.
    const trimBucket = (bucket: string[], cap: number): number => {
      if (bucket.length <= cap) return 0
      const drop = bucket.length - cap
      for (let i = 0; i < drop; i++) this.deleteKey(bucket[i])
      return drop
    }

    // ── HASH single-pass ─────────────────��────────────────────────────────
    const hashBuckets = new Map<string, string[]>()
    for (const [key] of this.data.hashes.entries()) {
      const bucket = classify(key)
      if (bucket === null) continue
      let arr = hashBuckets.get(bucket)
      if (!arr) { arr = []; hashBuckets.set(bucket, arr) }
      const cap = CAPS[bucket] ?? 0
      if (arr.length < cap + 1) arr.push(key)
      else this.deleteKey(arr.shift()!)
    }
    for (const [bucket, keys] of hashBuckets) {
      const cap = CAPS[bucket] ?? 0
      evicted += trimBucket(keys, cap)
    }

    // ── STRING single-pass ─────────��──────────────────────────────────────
    // indications:* string blobs get a lower string cap (vs hash cap) since
    // the blob format is larger than the hash representation.
    const strBuckets = new Map<string, string[]>()
    for (const [key] of this.data.strings.entries()) {
      const bucket = classify(key)
      if (bucket === null) continue
      // String-specific override for indications: lower cap.
      const strBucket = bucket === "indications" ? "indications_str" : bucket
      let arr = strBuckets.get(strBucket)
      if (!arr) { arr = []; strBuckets.set(strBucket, arr) }
      const cap = CAPS[strBucket] ?? 0
      if (arr.length < cap + 1) arr.push(key)
      else this.deleteKey(arr.shift()!)
    }
    for (const [bucket, keys] of strBuckets) {
      const cap = CAPS[bucket] ?? 0
      evicted += trimBucket(keys, cap)
    }

    // ── LIST single-pass ────────────��────────���──────────────────────────��─�����
    // strategies:* lists from strategy-evaluator — capped at 0 in dev.
    {
      const listCap = 50
      const listKeys: string[] = []
      for (const [key] of this.data.lists.entries()) {
        if (!isProtected(key) && key.startsWith("strategies:")) listKeys.push(key)
      }
      evicted += trimBucket(listKeys, listCap)
    }

    // ── Terminal live:position purge ─────────────────────────────────────
    // live:position:* hashes are globally protected (they must survive eviction
    // so open positions are never accidentally dropped). But this means terminal
    // (closed, rejected, cancelled) positions accumulate unboundedly. We trim
    // them here: keep the most-recent MAX_TERMINAL_POSITIONS per connection by
    // inspecting the "status" field of each hash. Open/placed positions are
    // NEVER touched.
    {
      const MAX_TERMINAL_POSITIONS = 200
      const TERMINAL_STATUSES = new Set(["closed","rejected","cancelled","expired","error"])
      // Group terminal position keys by connection id (first segment of the id field
      // or the key itself). Key format: live:position:<id> where id is like
      // "live:bingx-x01:BTCUSDT:long:123456".
      const terminalByConn = new Map<string, Array<[string, number]>>()
      for (const [key, fields] of this.data.hashes.entries()) {
        if (!key.startsWith("live:position:")) continue
        if (key.startsWith("live:position:tracking:")) continue
        // `fields` is a plain Record<string, string> — direct property access.
        const status = fields["status"] ?? ""
        if (!TERMINAL_STATUSES.has(status)) continue
        // Extract connection id from the position id embedded in the hash
        const posId: string = fields["id"] ?? key
        const connMatch = posId.match(/^live:([^:]+:[^:]+):/)
        const connKey = connMatch ? connMatch[1] : "unknown"
        const ts = Number(fields["closedAt"] ?? fields["updatedAt"] ?? 0)
        let arr = terminalByConn.get(connKey)
        if (!arr) { arr = []; terminalByConn.set(connKey, arr) }
        if (arr.length < MAX_TERMINAL_POSITIONS + 1) {
          arr.push([key, ts])
        } else {
          arr.sort((a, b) => b[1] - a[1])
          const oldest = arr.pop()
          if (oldest) this.deleteKey(oldest[0])
          arr.push([key, ts])
        }
      }
      for (const [, positions] of terminalByConn) {
        if (positions.length <= MAX_TERMINAL_POSITIONS) continue
        // Sort oldest-first, drop the excess old ones
        positions.sort((a, b) => a[1] - b[1])
        const drop = positions.length - MAX_TERMINAL_POSITIONS
        for (let i = 0; i < drop; i++) {
          this.data.hashes.delete(positions[i][0])
          evicted++
        }
      }
    }

    // ── Membership sets — prune oversized pseudo-position id sets ─────────
    const SET_MEMBER_CAP = finiteEnvNumber(
      "CTS_REDIS_PSEUDO_MEMBER_CAP",
      INLINE_REDIS_MEMORY_POLICY.maxPseudoPositionMembersPerKey,
      100,
      10_000,
    )
    for (const [key, members] of this.data.sets.entries()) {
      if (
        (key.startsWith("pseudo_positions:") || key.startsWith("real_pseudo_positions:")) &&
        members.size > SET_MEMBER_CAP
      ) {
        let removed = 0
        while (members.size > SET_MEMBER_CAP) {
          const oldest = members.values().next().value as string | undefined
          if (oldest === undefined) break
          members.delete(oldest)
          removed++
        }
        evicted += removed
      }
    }

    // TTL expiry is handled by the incremental bounded sweep in the timer.
    // Never scan the complete TTL map inside an eviction pass under pressure.

    // Most bucket removals go through deleteKey(), but terminal-position trims
    // and oversized membership-set replacement mutate their Maps directly.
    // Ensure every pressure-eviction pass is included in the next durable
    // snapshot even when it only used one of those direct paths.
    if (evicted > 0) this.markDirty()

    if (evicted > 10) {
      console.log(`[v0] [Redis Memory] Evicted ${evicted} old records to reduce memory pressure`)
      // Do not force a V8 collection here. This helper also runs for advisory
      // key-count pressure, where a full collection can pause the entire HTTP
      // server while protected Direct-Trade state is still retained. The
      // caller owns GC policy and invokes it only for actual heap/RSS pressure.
    }
    return evicted
  }
  
  private isExpired(key: string): boolean {
    const ttlMap = this.data.ttl
    if (!ttlMap) return false
    
    const expireAt = ttlMap.get(key)
    if (expireAt && Date.now() >= expireAt) {
      // Only delete expired keys during explicit cleanup operations
      // Not on every read operation!
      // this.deleteKey(key)
      // ttlMap.delete(key)
      return true
    }
    return false
  }
  
  private deleteKey(key: string): void {
    const existed = this.data.strings.has(key) || this.data.hashes.has(key) ||
      this.data.sets.has(key) || this.data.lists.has(key) ||
      this.data.sorted_sets.has(key) || this.data.ttl?.has(key)
    this.cleanupSecondaryIndexesForDeletedKey(key)
    this.data.strings.delete(key)
    this.data.hashes.delete(key)
    this.data.sets.delete(key)
    this.data.lists.delete(key)
    this.data.sorted_sets.delete(key)
    this.data.ttl?.delete(key)
    if (existed) this.markDirty()
  }

  private cleanupSecondaryIndexesForDeletedKey(key: string): void {
    const removeFromConnectionIndexes = (prefix: string, id: string) => {
      for (const [setKey, members] of this.data.sets.entries()) {
        if (setKey.startsWith(prefix)) {
          members.delete(id)
          if (members.size === 0) this.data.sets.delete(setKey)
        }
      }
    }

    if (key.startsWith("position:")) {
      const id = key.slice("position:".length)
      this.data.sets.get("idx:positions")?.delete(id)
      removeFromConnectionIndexes("idx:positions:connection:", id)
    } else if (key.startsWith("trade:")) {
      const id = key.slice("trade:".length)
      this.data.sets.get("idx:trades")?.delete(id)
      removeFromConnectionIndexes("idx:trades:connection:", id)
    } else if (key.startsWith("indication:")) {
      const id = key.slice("indication:".length)
      this.data.sets.get("idx:indications")?.delete(id)
    } else if (key.startsWith("strategy:")) {
      const id = key.slice("strategy:".length)
      this.data.sets.get("idx:strategies")?.delete(id)
    }
  }

  private compareSortedSetEntries(a: SortedSetEntry, b: SortedSetEntry): number {
    return a.score - b.score || a.member.localeCompare(b.member)
  }

  private createSortedSet(entries: SortedSetEntry[] = []): SortedSetData {
    const memberIndex = new Map<string, SortedSetEntry>()
    const sortedEntries: SortedSetEntry[] = []

    for (const entry of entries) {
      if (!entry || typeof entry.member !== "string") continue
      const normalized = { score: Number(entry.score), member: entry.member }
      if (!Number.isFinite(normalized.score)) continue
      memberIndex.set(normalized.member, normalized)
    }

    sortedEntries.push(...memberIndex.values())
    sortedEntries.sort((a, b) => this.compareSortedSetEntries(a, b))
    return { entries: sortedEntries, memberIndex }
  }

  private getSortedSet(key: string): SortedSetData | undefined {
    const zset = this.data.sorted_sets.get(key)
    if (!zset) return undefined

    // Tolerate in-memory data created by older module versions during hot reload.
    if (Array.isArray(zset)) {
      const migrated = this.createSortedSet(zset)
      this.data.sorted_sets.set(key, migrated)
      return migrated
    }

    if (!zset.memberIndex) {
      const rebuilt = this.createSortedSet(zset.entries || [])
      this.data.sorted_sets.set(key, rebuilt)
      return rebuilt
    }

    return zset
  }

  private lowerBoundByScore(entries: SortedSetEntry[], score: number): number {
    let low = 0
    let high = entries.length
    while (low < high) {
      const mid = (low + high) >>> 1
      if (entries[mid].score < score) low = mid + 1
      else high = mid
    }
    return low
  }

  private upperBoundByScore(entries: SortedSetEntry[], score: number): number {
    let low = 0
    let high = entries.length
    while (low < high) {
      const mid = (low + high) >>> 1
      if (entries[mid].score <= score) low = mid + 1
      else high = mid
    }
    return low
  }

  private insertionIndex(entries: SortedSetEntry[], entry: SortedSetEntry): number {
    let low = 0
    let high = entries.length
    while (low < high) {
      const mid = (low + high) >>> 1
      if (this.compareSortedSetEntries(entries[mid], entry) < 0) low = mid + 1
      else high = mid
    }
    return low
  }

  private parseSortedSetScore(value: number | string, fallbackInfinity: number): number {
    if (value === "-inf") return Number.NEGATIVE_INFINITY
    if (value === "+inf") return Number.POSITIVE_INFINITY
    const parsed = Number(value)
    return Number.isNaN(parsed) ? fallbackInfinity : parsed
  }
  
  private setKeyTTL(key: string, seconds: number): void {
    if (!this.data.ttl) {
      this.data.ttl = new Map()
    }
    this.data.ttl.set(key, Date.now() + seconds * 1000)
    this.markDirty()
  }

  private trackOperation(): void {
    // Lightweight: just increment the counter. Rate is computed lazily on read.
    const stats = this.data.requestStats
    const nowSec = Math.floor(Date.now() / 1000)
    if (nowSec !== stats.lastSecond) {
      // New second window: snapshot ops/sec from previous window and reset
      stats.operationsPerSecond = stats.requestCount
      stats.requestCount = 0
      stats.lastSecond = nowSec
    }
    stats.requestCount++
  }

  async ping() {
    return "PONG"
  }

  async info(): Promise<string> {
    const totalKeys = await this.dbSize()
    return [`redis_version:local-inline`, `db0:keys=${totalKeys}`, `uptime_in_seconds:${Math.floor(process.uptime())}`].join("\n")
  }

  async close(): Promise<void> {}

  async type(key: string): Promise<string> {
    if (this.isExpired(key)) return "none"
    if (this.data.strings.has(key)) return "string"
    if (this.data.hashes.has(key)) return "hash"
    if (this.data.sets.has(key)) return "set"
    if (this.data.lists.has(key)) return "list"
    if (this.data.sorted_sets.has(key)) return "zset"
    return "none"
  }

  async get(key: string): Promise<string | null> {
    this.trackOperation()
    if (this.isExpired(key)) return null
    return this.data.strings.get(key) ?? null
  }

  async mget(...keys: string[]): Promise<Array<string | null>> {
    this.trackOperation()
    return keys.map((key) => {
      if (this.isExpired(key)) return null
      return this.data.strings.get(key) ?? null
    })
  }

  /**
   * Set a string value with optional TTL and atomic-acquire semantics.
   *
   * Returns `"OK"` on success, `null` when `NX` was requested and the key
   * already existed (Redis-standard). The previous `Promise<void>`
   * signature could not represent the "not acquired" case, which made it
   * impossible to build atomic locks on top of `client.set` —
   * `acquireLock`, the cron sweep guard, and other check-then-act
   * locations all silently raced because they had no way to learn
   * whether they actually won the slot.
   *
   * Options:
   *   - `EX`: TTL seconds (matches existing usage everywhere).
   *   - `NX`: only set if the key does NOT already exist. Combined with
   *     `EX` this is the canonical "atomic acquire-or-fail" primitive
   *     (`SET key val NX EX ttl`). When the key is already present we
   *     return `null` and DO NOT touch the value or refresh the TTL.
   *   - `XX`: only set if the key DOES exist (mirror of NX, for
   *     symmetry with the real Redis API surface).
   */
  async set(
    key: string,
    value: string,
    options?: { EX?: number; PX?: number; NX?: boolean; XX?: boolean },
  ): Promise<string | null> {
    this.trackOperation()
    if (options?.NX || options?.XX) {
      // Honour TTL on the existence-check too — an expired key counts
      // as "does not exist" for NX, and as "exists" for XX.
      const exists = !this.isExpired(key) && this.data.strings.has(key)
      if (options.NX && exists) return null
      if (options.XX && !exists) return null
    }
    this.data.strings.set(key, value)
    this.markDirty()
    if (options?.EX) {
      this.setKeyTTL(key, options.EX)
    } else if (options?.PX && Number.isFinite(options.PX) && options.PX > 0) {
      this.data.ttl.set(key, Date.now() + options.PX)
      this.markDirty()
    }
    return "OK"
  }
  
  async setex(key: string, seconds: number, value: string): Promise<void> {
    this.data.strings.set(key, value)
    this.markDirty()
    this.setKeyTTL(key, seconds)
  }

  async incr(key: string): Promise<number> {
    return this.incrby(key, 1)
  }

  async incrby(key: string, increment: number): Promise<number> {
    if (this.isExpired(key)) {
      this.data.strings.set(key, String(increment))
      this.markDirty()
      return increment
    }
    const current = parseInt(this.data.strings.get(key) || "0", 10)
    const newValue = current + increment
    this.data.strings.set(key, String(newValue))
    this.markDirty()
    return newValue
  }

  async del(...keys: string[]): Promise<number> {
    let count = 0
    for (const key of keys) {
      const exists = this.data.strings.has(key) ||
        this.data.hashes.has(key) ||
        this.data.sets.has(key) ||
        this.data.lists.has(key) ||
        this.data.sorted_sets.has(key)

      if (exists) {
        this.deleteKey(key)
        count++
      }
    }
    return count
  }

  async flushDb(): Promise<void> {
    const hadData = await this.dbSize() > 0 || (this.data.ttl?.size || 0) > 0
    this.data.strings.clear()
    this.data.hashes.clear()
    this.data.sets.clear()
    this.data.lists.clear()
    this.data.sorted_sets.clear()
    this.data.ttl?.clear()
    if (hadData) this.markDirty()
  }

  /**
   * Root-cause fix for "data still remaining after Reset DB".
   *
   * The previous clear-progressions route deleted keys from in-memory Maps
   * via `client.del(...)` but never updated the snapshot file on disk.
   * The next HTTP request triggers `loadFromDisk()` which restored all
   * deleted keys from the stale snapshot, making the reset appear to have
   * no effect. This method atomically deletes from memory AND overwrites
   * the snapshot so both layers stay consistent after a reset.
   *
   * Deletes all keys whose prefix is NOT in `protectedPrefixes`.
   * `forceClearPrefixes` overrides protection for runtime caches that
   * share a protected namespace (e.g. `connection:test:*`).
   */
  async flushRuntimeKeys(
    protectedPrefixes: readonly string[],
    forceClearPrefixes: readonly string[] = [],
  ): Promise<{ deleted: number; protected: number; buckets: Record<string, number> }> {
    const checkProtected = (key: string): boolean => {
      for (const fc of forceClearPrefixes) {
        if (key.startsWith(fc)) return false
      }
      for (const p of protectedPrefixes) {
        if (key.startsWith(p)) return true
      }
      return false
    }
    const bucketOf = (key: string): string => {
      const idx = key.indexOf(":")
      return idx > 0 ? key.slice(0, idx) + ":*" : key
    }
    const allKeys = new Set<string>([
      ...this.data.strings.keys(),
      ...this.data.hashes.keys(),
      ...this.data.sets.keys(),
      ...this.data.lists.keys(),
      ...this.data.sorted_sets.keys(),
    ])
    let deleted = 0
    let protectedCount = 0
    // Build bucket summary BEFORE deletion so the response reflects what
    // was actually removed — not what survived.
    const buckets: Record<string, number> = {}
    for (const key of allKeys) {
      if (checkProtected(key)) {
        protectedCount++
      } else {
        const b = bucketOf(key)
        buckets[b] = (buckets[b] || 0) + 1
        this.deleteKey(key)
        deleted++
      }
    }
    if (this.data.ttl) {
      for (const key of this.data.ttl.keys()) {
        if (!checkProtected(key)) this.data.ttl.delete(key)
      }
    }
    // Immediately overwrite the snapshot so loadFromDisk() on the next
    // cold-start or hot-reload only restores protected keys. Without this
    // step, a hot-reload or cold-start resurrects the deleted runtime data.
    await this.saveToDisk()
    return { deleted, protected: protectedCount, buckets }
  }

  /**
   * Flush the in-memory state to disk without any deletions.
   * Call this after any batch of writes that MUST be durable before the
   * next request (e.g. after connection-flag resets in clear-progressions).
   */
  async persistNow(): Promise<boolean> {
    const requiredVersion = this.mutationVersion()
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline) {
      const inFlight = globalForRedis.__redis_snapshot_save_promise
      if (inFlight) {
        const remainingMs = Math.max(0, deadline - Date.now())
        if (remainingMs === 0) return false
        const completedWithinDeadline = await Promise.race([
          inFlight.then(() => true, () => true),
          new Promise<boolean>((resolve) => {
            setTimeout(() => resolve(false), remainingMs)
          }),
        ])
        if (!completedWithinDeadline) return false
      }
      if (this.persistedVersion() >= requiredVersion) return true
      await this.saveToDisk()
      if (this.persistedVersion() >= requiredVersion) return true
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    return false
  }

  async hset(key: string, dataOrField: Record<string, string> | string, value?: string): Promise<number> {
    this.trackOperation()
    const existing = this.data.hashes.get(key) || {}
    // Support both hset(key, { field: value }) and hset(key, "field", "value")
    if (typeof dataOrField === "string" && value !== undefined) {
      this.data.hashes.set(key, { ...existing, [dataOrField]: redisHashScalar(value) })
      this.markDirty()
      return 1
    }
    const data = normalizeRedisHash(dataOrField as Record<string, unknown>)
    const updates = Object.keys(data).length
    this.data.hashes.set(key, { ...existing, ...data })
    if (updates > 0) this.markDirty()
    return updates
  }

  async hmset(...args: string[]): Promise<void> {
    this.trackOperation()
    if (args.length < 3) return
    const key = args[0]
    const obj: Record<string, string> = {}
    for (let i = 1; i < args.length; i += 2) {
      obj[String(args[i])] = redisHashScalar(args[i + 1])
    }
    this.data.hashes.set(key, { ...this.data.hashes.get(key), ...obj })
    if (Object.keys(obj).length > 0) this.markDirty()
  }

  async hgetall(key: string): Promise<Record<string, string>> {
    this.trackOperation()
    // REAL REDIS SEMANTICS: node-redis hGetAll returns {} for missing keys,
    // never null. The previous null return deviated from that and caused an
    // entire class of "Cannot read properties of null" crashes in callers
    // that (correctly, per redis docs) did not null-check.
    // Also return a SHALLOW COPY — returning the live hash reference let
    // callers that mutate the result silently corrupt the in-memory store.
    if (this.isExpired(key)) return {}
    const hash = this.data.hashes.get(key)
    return hash ? { ...hash } : {}
  }

  async hlen(key: string): Promise<number> {
    const hash = this.data.hashes.get(key)
    return hash ? Object.keys(hash).length : 0
  }

  async hget(key: string, field: string): Promise<string | null> {
    if (this.isExpired(key)) return null
    const hash = this.data.hashes.get(key)
    return hash?.[field] ?? null
  }

  async hmget(key: string, ...fields: string[]): Promise<Array<string | null>> {
    if (this.isExpired(key)) return fields.map(() => null)
    const hash = this.data.hashes.get(key)
    return fields.map((field) => hash?.[field] ?? null)
  }

  async hdel(key: string, ...fields: string[]): Promise<number> {
    const hash = this.data.hashes.get(key)
    if (!hash) return 0
    let deleted = 0
    for (const field of fields) {
      if (field in hash) {
        delete hash[field]
        deleted++
      }
    }
    if (Object.keys(hash).length === 0) {
      this.data.hashes.delete(key)
    }
    if (deleted > 0) this.markDirty()
    return deleted
  }

  async hincrby(key: string, field: string, increment: number): Promise<number> {
    const hash = this.data.hashes.get(key) || {}
    const currentValue = parseInt(hash[field] || "0", 10)
    const newValue = currentValue + increment
    hash[field] = String(newValue)
    this.data.hashes.set(key, hash)
    this.markDirty()
    return newValue
  }

  async hincrbyfloat(key: string, field: string, increment: number): Promise<number> {
    const hash = this.data.hashes.get(key) || {}
    const currentValue = parseFloat(hash[field] || "0")
    const newValue = currentValue + increment
    hash[field] = String(newValue)
    this.data.hashes.set(key, hash)
    this.markDirty()
    return newValue
  }

  async sadd(key: string, ...members: string[]): Promise<number> {
    this.trackOperation()
    const set = this.data.sets.get(key) || new Set()
    const sizeBefore = set.size
    for (const member of members) {
      if (member) set.add(member)
    }
    this.data.sets.set(key, set)
    const added = set.size - sizeBefore
    if (added > 0) this.markDirty()
    return added
  }

  async scard(key: string): Promise<number> {
    if (this.isExpired(key)) return 0
    return this.data.sets.get(key)?.size ?? 0
  }

  async smembers(key: string): Promise<string[]> {
    this.trackOperation()
    if (this.isExpired(key)) return []
    return Array.from(this.data.sets.get(key) || new Set())
  }

  async sscan(key: string, cursor: string | number, ...args: any[]): Promise<[string, string[]]> {
    this.trackOperation()
    if (this.isExpired(key)) return ["0", []]
    const options = normalizeScanOptions(args)
    const count = Math.max(1, Number(options.COUNT || 10))
    const pattern = String(options.MATCH || "*")
    const now = Date.now()
    for (const [id, session] of this.setScanSessions) {
      if (session.expiresAt <= now) this.setScanSessions.delete(id)
    }
    this.enforceScanSessionBudget()

    const cursorToken = String(cursor ?? "0")
    let cursorId = cursorToken === "0" ? "0" : cursorToken.split(".", 1)[0]
    let session = cursorId === "0" ? undefined : this.setScanSessions.get(cursorId)
    if (!session || session.key !== key || session.pattern !== pattern) {
      const set = this.data.sets.get(key)
      if (!set || set.size === 0) return ["0", []]
      cursorId = String(++this.setScanSessionCounter)
      session = {
        key,
        pattern,
        iterator: set.values(),
        remaining: set.size,
        page: 0,
        expiresAt: now + INLINE_REDIS_MEMORY_POLICY.maxScanSessionLifetimeMs,
      }
      while (this.setScanSessions.size >= INLINE_REDIS_MEMORY_POLICY.maxScanSessions) {
        const oldest = this.setScanSessions.keys().next().value as string | undefined
        if (!oldest) break
        this.setScanSessions.delete(oldest)
      }
      this.setScanSessions.set(cursorId, session)
    }

    const page: string[] = []
    let examined = 0
    while (examined < count && session.remaining > 0) {
      const next = session.iterator.next()
      if (next.done) {
        session.remaining = 0
        break
      }
      examined++
      session.remaining--
      const member = String(next.value)
      if (matchesRedisGlob(member, pattern)) page.push(member)
    }

    session.expiresAt = now + INLINE_REDIS_MEMORY_POLICY.maxScanSessionLifetimeMs
    const complete = session.remaining <= 0
    if (complete) {
      this.setScanSessions.delete(cursorId)
      return ["0", page]
    }
    session.page++
    return [cursorId + "." + session.page, page]
  }

  async sismember(key: string, member: string): Promise<number> {
    if (this.isExpired(key)) return 0
    const set = this.data.sets.get(key)
    return set?.has(member) ? 1 : 0
  }

  async srem(key: string, ...members: string[]): Promise<number> {
    const set = this.data.sets.get(key)
    if (!set) return 0
    let removed = 0
    for (const member of members) {
      if (set.delete(member)) removed++
    }
    if (set.size === 0) this.data.sets.delete(key)
    else this.data.sets.set(key, set)
    if (removed > 0) this.markDirty()
    return removed
  }

  async expire(key: string, seconds: number): Promise<number> {
    const exists = this.data.strings.has(key) || 
                   this.data.hashes.has(key) || 
                   this.data.sets.has(key) ||
                   this.data.lists.has(key) ||
                   this.data.sorted_sets.has(key)
    if (exists) {
      this.setKeyTTL(key, seconds)
      return 1
    }
    return 0
  }

  async persist(key: string): Promise<number> {
    if (this.isExpired(key)) return 0
    const exists = this.data.strings.has(key) ||
      this.data.hashes.has(key) ||
      this.data.sets.has(key) ||
      this.data.lists.has(key) ||
      this.data.sorted_sets.has(key)
    if (!exists || !this.data.ttl.delete(key)) return 0
    this.markDirty()
    return 1
  }

  async lpush(key: string, ...values: string[]): Promise<number> {
    const list = this.data.lists.get(key) || []
    // Redis LPUSH applies values from left to right, so LPUSH key a b leaves
    // the list as [b, a, ...previous]. Repeating Array#unshift for a historic
    // batch has O(batch × list) behaviour and, with tens of thousands of
    // backtest rows, can monopolise the server event loop long enough to make
    // health/cron/control-order requests time out. Reverse the incoming batch
    // once and concatenate: same Redis ordering, linear work, and no mutation
    // of the caller-owned array.
    const updated = values.length > 0 ? values.slice().reverse().concat(list) : list
    this.data.lists.set(key, updated)
    if (values.length > 0) this.markDirty()
    return updated.length
  }

  async rpush(key: string, ...values: string[]): Promise<number> {
    const list = this.data.lists.get(key) || []
    list.push(...values)
    this.data.lists.set(key, list)
    if (values.length > 0) this.markDirty()
    return list.length
  }

  async lrange(key: string, start: number, stop: number): Promise<string[]> {
    if (this.isExpired(key)) return []
    const list = this.data.lists.get(key) || []
    const len = list.length
    const normalizedStart = start < 0 ? Math.max(0, len + start) : start
    const normalizedStop = stop < 0 ? len + stop : stop
    return list.slice(normalizedStart, normalizedStop + 1)
  }

  async ltrim(key: string, start: number, stop: number): Promise<void> {
    const list = this.data.lists.get(key)
    if (!list) return
    const len = list.length
    const normalizedStart = start < 0 ? Math.max(0, len + start) : start
    const normalizedStop = stop < 0 ? len + stop : stop
    const trimmed = list.slice(normalizedStart, normalizedStop + 1)
    this.data.lists.set(key, trimmed)
    if (trimmed.length !== list.length) this.markDirty()
  }

  async llen(key: string): Promise<number> {
    if (this.isExpired(key)) return 0
    return this.data.lists.get(key)?.length ?? 0
  }

  /**
   * Remove `count` occurrences of `value` from the list at `key`.
   * Semantics match Redis `LREM`:
   *   count > 0 — remove head��tail
   *   count < 0 — remove tail→head
   *   count = 0 — remove every occurrence
   *
   * Previously this method didn't exist on the in-memory adapter, which made
   * `live-stage.savePosition()` throw `TypeError: client.lrem is not a function`
   * on every position close and prevented the closed-index bookkeeping from
   * running. That in turn made `getLivePositions` re-scan terminal rows
   * forever and is visible in the server logs at live-stage.ts:156.
   */
  async lrem(key: string, count: number, value: string): Promise<number> {
    if (this.isExpired(key)) return 0
    const list = this.data.lists.get(key)
    if (!list || list.length === 0) return 0
    let removed = 0
    const wantAll = count === 0
    const target = Math.abs(count)
    if (count >= 0) {
      for (let i = 0; i < list.length; ) {
        if (list[i] === value && (wantAll || removed < target)) {
          list.splice(i, 1)
          removed++
        } else {
          i++
        }
      }
    } else {
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i] === value && (wantAll || removed < target)) {
          list.splice(i, 1)
          removed++
        }
      }
    }
    if (list.length === 0) {
      this.data.lists.delete(key)
    } else {
      this.data.lists.set(key, list)
    }
    if (removed > 0) this.markDirty()
    return removed
  }

  /**
   * Return the zero-based index of the first matching list element, or null.
   * Mirrors Redis LPOS for the subset of behavior used by live position
   * archive deduplication.
   */
  async lpos(key: string, value: string): Promise<number | null> {
    if (this.isExpired(key)) return null
    const list = this.data.lists.get(key)
    if (!list || list.length === 0) return null
    const index = list.indexOf(value)
    return index >= 0 ? index : null
  }

  /**
   * Pop and return the first element of the list at `key`. Returns null when
   * the list is empty or missing. Added for parity with `lpush`/`rpush` so
   * upstream callers that move items between queues don't blow up.
   */
  async lpop(key: string): Promise<string | null> {
    if (this.isExpired(key)) return null
    const list = this.data.lists.get(key)
    if (!list || list.length === 0) return null
    const head = list.shift() ?? null
    if (list.length === 0) this.data.lists.delete(key)
    if (head !== null) this.markDirty()
    return head
  }

  async rpop(key: string): Promise<string | null> {
    if (this.isExpired(key)) return null
    const list = this.data.lists.get(key)
    if (!list || list.length === 0) return null
    const tail = list.pop() ?? null
    if (list.length === 0) this.data.lists.delete(key)
    if (tail !== null) this.markDirty()
    return tail
  }

  async dbSize(): Promise<number> {
    return this.data.strings.size + this.data.hashes.size + this.data.sets.size + this.data.lists.size + this.data.sorted_sets.size
  }

  private matchKeys(pattern: string): string[] {
    const regex = this.scanPatternRegex(pattern)

    const uniqueKeys = new Set<string>()
    const keyCollections = [
      this.data.strings.keys(),
      this.data.hashes.keys(),
      this.data.sets.keys(),
      this.data.lists.keys(),
      this.data.sorted_sets.keys(),
    ]

    for (const collection of keyCollections) {
      for (const key of collection) {
        if (this.isExpired(key)) continue
        if (regex.test(key)) uniqueKeys.add(key)
      }
    }

    return Array.from(uniqueKeys)
  }

  /**
   * Inline storage keeps five backing Maps. Redis itself allows only one type
   * per key, but historic compatibility data can temporarily leave the same
   * name in more than one Map. Give the earliest storage family precedence so
   * SCAN remains duplicate-free without a keyspace-sized `seen` Set.
   */
  private scanKeyBelongsToCollection(key: string, collectionIndex: number): boolean {
    const visible = (present: boolean) => present && !this.isExpired(key)
    if (collectionIndex > 0 && visible(this.data.strings.has(key))) return false
    if (collectionIndex > 1 && visible(this.data.hashes.has(key))) return false
    if (collectionIndex > 2 && visible(this.data.sets.has(key))) return false
    if (collectionIndex > 3 && visible(this.data.lists.has(key))) return false
    return true
  }

  private scanPatternRegex(pattern: string): RegExp {
    const regexPattern = pattern
      .replace(/\*/g, ".*")
      .replace(/\?/g, ".")
    return new RegExp(`^${regexPattern}$`)
  }

  async keys(pattern: string): Promise<string[]> {
    // Keep the legacy API surface, but do not materialize the complete backing
    // maps before returning. The SCAN implementation yields bounded pages and
    // applies the same expiration filtering while preserving key coverage.
    return scanRedisKeys(this, pattern, { count: 500 })
  }

  /**
   * Return a bounded, type-balanced key inventory for diagnostics.  Calling
   * KEYS("*") and slicing afterwards still materialises every key and made
   * the monitoring route allocate a second large key array during max-symbol
   * processing. This method walks the five backing Maps round-robin and stops
   * at the requested limit, so its allocations remain strictly bounded.
   */
  async sampleKeys(limit: number): Promise<string[]> {
    const maximum = Math.max(0, Math.floor(Number(limit) || 0))
    if (maximum === 0) return []

    const keys: string[] = []
    const seen = new Set<string>()
    const iterators = [
      this.data.strings.keys(),
      this.data.hashes.keys(),
      this.data.sets.keys(),
      this.data.lists.keys(),
      this.data.sorted_sets.keys(),
    ]
    const active = new Set(iterators)

    while (keys.length < maximum && active.size > 0) {
      for (const iterator of Array.from(active)) {
        const next = iterator.next()
        if (next.done) {
          active.delete(iterator)
          continue
        }
        const key = String(next.value)
        if (this.isExpired(key) || seen.has(key)) continue
        seen.add(key)
        keys.push(key)
        if (keys.length >= maximum) break
      }
    }
    return keys
  }

  async scan(cursor: string | number, ...args: any[]): Promise<[string, string[]]> {
    const options = normalizeScanOptions(args)
    const count = Math.max(1, Number(options.COUNT || 10))
    const pattern = String(options.MATCH || "*")
    const now = Date.now()

    // Abandoned cursors must not retain Map iterators indefinitely. A complete
    // application scan advances much faster than this; the TTL only protects
    // callers that intentionally stop after a bounded result limit.
    for (const [id, existing] of this.scanSessions) {
      if (existing.expiresAt <= now) this.scanSessions.delete(id)
    }
    this.enforceScanSessionBudget()

    const cursorToken = String(cursor ?? "0")
    // Return a changing opaque token on every page, like Redis does. The
    // numeric prefix identifies the iterator session; the suffix prevents
    // generic SCAN guards from treating a healthy multi-page scan as a stuck
    // repeated cursor when several sparse pages contain no matches.
    let cursorId = cursorToken === "0" ? "0" : cursorToken.split(".", 1)[0]
    let session = cursorId === "0" ? undefined : this.scanSessions.get(cursorId)
    if (!session || session.pattern !== pattern) {
      cursorId = String(++this.scanSessionCounter)
      const collections = [
        this.data.strings,
        this.data.hashes,
        this.data.sets,
        this.data.lists,
        this.data.sorted_sets,
      ]
      session = {
        pattern,
        regex: this.scanPatternRegex(pattern),
        iterators: collections.map((collection) => collection.keys()),
        collectionIndex: 0,
        // Capture a finite upper bound. JavaScript Map iterators can observe
        // appended entries; without a budget, a continuously-writing engine
        // could keep one diagnostic scan alive forever.
        remaining: collections.reduce((sum, collection) => sum + collection.size, 0),
        page: 0,
        expiresAt: now + INLINE_REDIS_MEMORY_POLICY.maxScanSessionLifetimeMs,
      }
      if (this.scanSessions.size >= 64) {
        const oldest = this.scanSessions.keys().next().value
        if (oldest !== undefined) this.scanSessions.delete(oldest)
      }
      this.scanSessions.set(cursorId, session)
    }

    const keys: string[] = []
    let examined = 0
    while (
      examined < count &&
      session.remaining > 0 &&
      session.collectionIndex < session.iterators.length
    ) {
      const collectionIndex = session.collectionIndex
      const iterator = session.iterators[collectionIndex]
      const next = iterator.next()
      if (next.done) {
        session.collectionIndex++
        continue
      }

      examined++
      session.remaining--
      const key = String(next.value)
      if (!this.scanKeyBelongsToCollection(key, collectionIndex)) continue
      if (!this.isExpired(key) && session.regex.test(key)) keys.push(key)
    }

    session.expiresAt = now + INLINE_REDIS_MEMORY_POLICY.maxScanSessionLifetimeMs
    const complete = session.remaining <= 0 || session.collectionIndex >= session.iterators.length
    if (complete) {
      this.scanSessions.delete(cursorId)
      return ["0", keys]
    }
    session.page++
    return [`${cursorId}.${session.page}`, keys]
  }

  async zadd(key: string, score: number, member: string): Promise<number> {
    const zset = this.getSortedSet(key) || this.createSortedSet()
    const existing = zset.memberIndex.get(member)
    const entry = { score, member }

    if (existing) {
      const existingIndex = this.insertionIndex(zset.entries, existing)
      if (zset.entries[existingIndex]?.member === member) {
        zset.entries.splice(existingIndex, 1)
      }
      zset.memberIndex.set(member, entry)
      zset.entries.splice(this.insertionIndex(zset.entries, entry), 0, entry)
      this.data.sorted_sets.set(key, zset)
      this.markDirty()
      return 0
    }

    zset.memberIndex.set(member, entry)
    zset.entries.splice(this.insertionIndex(zset.entries, entry), 0, entry)
    this.data.sorted_sets.set(key, zset)
    this.markDirty()
    return 1
  }

  async zrangebyscore(key: string, min: number | string, max: number | string): Promise<string[]> {
    if (this.isExpired(key)) return []
    const entries = this.getSortedSet(key)?.entries || []
    const minValue = this.parseSortedSetScore(min, Number.NEGATIVE_INFINITY)
    const maxValue = this.parseSortedSetScore(max, Number.POSITIVE_INFINITY)
    const start = this.lowerBoundByScore(entries, minValue)
    const end = this.upperBoundByScore(entries, maxValue)
    return entries.slice(start, end).map((entry) => entry.member)
  }

  /** Return the number of sorted-set members in the inclusive score range. */
  async zcount(key: string, min: number | string, max: number | string): Promise<number> {
    if (this.isExpired(key)) return 0
    const entries = this.getSortedSet(key)?.entries || []
    const minValue = this.parseSortedSetScore(min, Number.NEGATIVE_INFINITY)
    const maxValue = this.parseSortedSetScore(max, Number.POSITIVE_INFINITY)
    return this.upperBoundByScore(entries, maxValue) - this.lowerBoundByScore(entries, minValue)
  }

  async zremrangebyscore(key: string, min: number | string, max: number | string): Promise<number> {
    const zset = this.getSortedSet(key)
    if (!zset) return 0
    const minValue = this.parseSortedSetScore(min, Number.NEGATIVE_INFINITY)
    const maxValue = this.parseSortedSetScore(max, Number.POSITIVE_INFINITY)
    const start = this.lowerBoundByScore(zset.entries, minValue)
    const end = this.upperBoundByScore(zset.entries, maxValue)
    const removed = zset.entries.slice(start, end)
    if (removed.length === 0) return 0
    for (const entry of removed) zset.memberIndex.delete(entry.member)
    zset.entries.splice(start, removed.length)
    if (zset.entries.length === 0) this.data.sorted_sets.delete(key)
    else this.data.sorted_sets.set(key, zset)
    this.markDirty()
    return removed.length
  }

  /** Remove sorted-set members by ascending rank, inclusive. */
  async zremrangebyrank(key: string, start: number, stop: number): Promise<number> {
    const zset = this.getSortedSet(key)
    if (!zset || zset.entries.length === 0) return 0
    const first = start < 0 ? Math.max(0, zset.entries.length + start) : Math.max(0, start)
    const last = stop < 0 ? zset.entries.length + stop : Math.min(zset.entries.length - 1, stop)
    if (first > last || first >= zset.entries.length) return 0
    const removed = zset.entries.slice(first, last + 1)
    for (const entry of removed) zset.memberIndex.delete(entry.member)
    zset.entries.splice(first, removed.length)
    if (zset.entries.length === 0) this.data.sorted_sets.delete(key)
    else this.data.sorted_sets.set(key, zset)
    this.markDirty()
    return removed.length
  }

  /** Return members in ascending score order between indices start and stop (inclusive). */
  async zrange(key: string, start: number, stop: number): Promise<string[]> {
    if (this.isExpired(key)) return []
    const entries = this.getSortedSet(key)?.entries || []
    const end = stop < 0 ? entries.length + stop + 1 : stop + 1
    return entries.slice(start < 0 ? Math.max(0, entries.length + start) : start, end).map(e => e.member)
  }

  /** Return members in descending score order between indices start and stop (inclusive). */
  async zrevrange(key: string, start: number, stop: number): Promise<string[]> {
    if (this.isExpired(key)) return []
    const entries = this.getSortedSet(key)?.entries || []
    const reversed = [...entries].reverse()
    const end = stop < 0 ? reversed.length + stop + 1 : stop + 1
    return reversed.slice(start < 0 ? Math.max(0, reversed.length + start) : start, end).map(e => e.member)
  }

  /** Return the score of a member in a sorted set. */
  async zscore(key: string, member: string): Promise<string | null> {
    if (this.isExpired(key)) return null
    const entry = this.getSortedSet(key)?.memberIndex.get(member)
    return entry !== undefined ? String(entry.score) : null
  }

  /** Return the cardinality (number of members) of a sorted set. */
  async zcard(key: string): Promise<number> {
    if (this.isExpired(key)) return 0
    return (this.getSortedSet(key)?.entries || []).length
  }

  async trackDatabaseOperation(limit: number): Promise<{ current: number; limit: number; exceeded: boolean }> {
    const globalTracker = globalThis as unknown as { __db_ops_tracker?: { timestamp: number; count: number } }
    const now = Date.now()
    
    if (!globalTracker.__db_ops_tracker) {
      globalTracker.__db_ops_tracker = { timestamp: now, count: 0 }
    }
    
    const tracker = globalTracker.__db_ops_tracker
    const windowStart = now - 60000
    
    if (tracker.timestamp < windowStart) {
      tracker.timestamp = now
      tracker.count = 0
    }
    
    tracker.count++
    tracker.timestamp = now
    
    return {
      current: tracker.count,
      limit: limit,
      exceeded: limit > 0 && tracker.count > limit,
    }
  }

  async getDatabaseOperationCount(): Promise<number> {
    const globalTracker = globalThis as unknown as { __db_ops_tracker?: { timestamp: number; count: number } }
    if (!globalTracker.__db_ops_tracker) return 0
    
    const now = Date.now()
    const windowStart = now - 60000
    
    if (globalTracker.__db_ops_tracker.timestamp < windowStart) {
      return 0
    }
    
    return globalTracker.__db_ops_tracker.count
  }

  async load(): Promise<void> {
    // No-op: data is already in global memory
  }

  async cleanupExpiredKeysPublic(): Promise<number> {
    return this.cleanupExpiredKeys()
  }

  async exists(key: string): Promise<number> {
    const exists = this.data.strings.has(key) || 
                   this.data.hashes.has(key) || 
                   this.data.sets.has(key) ||
                   this.data.lists.has(key) ||
                   this.data.sorted_sets.has(key)
    return exists ? 1 : 0
  }

  async ttl(key: string): Promise<number> {
    const ttlMap = this.data.ttl
    if (!ttlMap || !ttlMap.has(key)) {
      const existsResult = await this.exists(key)
      if (existsResult === 0) return -2
      return -1
    }
    
    const expireAt = ttlMap.get(key)!
    const now = Date.now()
    if (now >= expireAt) {
      return -2
    }
    
    return Math.floor((expireAt - now) / 1000)
  }

  /**
   * Pipeline / MULTI compatibility shim.
   *
   * The in-memory `InlineLocalRedis` has zero network round-trips — every
   * op resolves in microseconds against a `Map`. Real pipelining (batching
   * commands into one RTT) is therefore meaningless for this backend.
   * BUT several call sites (and every real Upstash/ioredis client in the
   * wild) expect a chainable `client.multi()` that queues commands and
   * executes them on `.exec()`. Without a compatible shim here, callers
   * crash with "client.multi is not a function" and — because most of
   * those call sites wrap in try/catch that swallow errors — the failures
   * go undetected (e.g. prefetchMarketDataBatch, close-path pipelines).
   *
   * This shim records `(method, args)` pairs and dispatches them
   * sequentially on `.exec()` via the real method on the same instance,
   * returning an array of results in order — same contract as upstash's
   * and ioredis's pipeline APIs. Sequential execution is correct (Map
   * ops are synchronous) and still zero-RTT. If this project ever swaps
   * in a network Redis client, the caller code is already shaped for a
   * real pipeline.
   */
  multi(): {
    [k: string]: any
    exec: () => Promise<any[]>
  } {
    const ops: Array<{ method: string; args: any[] }> = []
    const self = this as unknown as Record<string, any>
    const queue = new Proxy(
      {},
      {
        get: (_target, prop: string) => {
          if (prop === "exec") {
            return async (): Promise<any[]> => {
              const results: any[] = []
              for (const { method, args } of ops) {
                const fn = self[method]
                if (typeof fn !== "function") {
                  // Unknown command: push a null result so caller index
                  // alignment isn't broken.
                  results.push(null)
                  continue
                }
                try {
                  results.push(await fn.apply(self, args))
                } catch (err) {
                  // Match upstash/ioredis: include the error per-slot.
                  results.push(err)
                }
              }
              return results
            }
          }
          // Chainable command recorder.
          return (...args: any[]) => {
            ops.push({ method: prop, args })
            return queue
          }
        },
      },
    ) as { [k: string]: any; exec: () => Promise<any[]> }
    return queue
  }

  /**
   * Alias for `multi()` — upstash-redis's client exposes both names. Keeps
   * any caller that happened to standardize on `pipeline()` working.
   */
  pipeline(): ReturnType<InlineLocalRedis["multi"]> {
    return this.multi()
  }
}


function hasSharedRedisConfig(): boolean {
  return Boolean(
    process.env.REDIS_URL ||
      process.env.KV_URL ||
      (process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN) ||
      (process.env.KV_REST_API_URL && process.env.KV_REST_API_TOKEN) ||
      hasKiloManagedDatabaseConfig(),
  )
}

function getMissingProductionRedisError(): string {
  return (
    "Production/preview Redis configuration missing: configure one shared Redis option " +
    "(REDIS_URL, KV_URL, UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN, or " +
    "KV_REST_API_URL + KV_REST_API_TOKEN), or Kilo managed DB_URL + DB_TOKEN. " +
    "A known single-process paper deployment may opt in explicitly with " +
    "ALLOW_PROD_INLINE_REDIS=1; multi-worker coordinators require shared Redis."
  )
}

function isProdInlineRedisAllowed(): boolean {
  // InlineLocalRedis is process-local. Production must opt in explicitly and
  // may only use it for a known single-process deployment. This does NOT opt
  // into live exchange order placement; that remains gated separately by
  // ALLOW_INLINE_REDIS_LIVE_TRADING.
  const workerPaperFallback = (globalThis as typeof globalThis & {
    __cts_kilo_paper_fallback_active?: boolean
  }).__cts_kilo_paper_fallback_active
  if (workerPaperFallback === true) return true
  return process.env.ALLOW_PROD_INLINE_REDIS === "1"
}

function normalizeScanOptions(args: any[]): { MATCH?: string; COUNT?: number } {
  if (args.length === 1 && args[0] && typeof args[0] === "object" && !Array.isArray(args[0])) {
    const options = args[0] as { MATCH?: string; match?: string; COUNT?: number; count?: number }
    return {
      MATCH: options.MATCH ?? options.match,
      COUNT: Number(options.COUNT ?? options.count) || undefined,
    }
  }

  const options: { MATCH?: string; COUNT?: number } = {}
  for (let i = 0; i < args.length; i += 2) {
    const name = String(args[i] ?? "").toUpperCase()
    const value = args[i + 1]
    if (name === "MATCH") options.MATCH = String(value)
    if (name === "COUNT") options.COUNT = Number(value) || undefined
  }
  return options
}

class NodeRedisClientAdapter implements RedisClientLike {
  private client: any | null = null
  private connectPromise: Promise<any> | null = null
  constructor(private readonly url: string) {}
  private async c(): Promise<any> {
    if (this.client) return this.client
    if (!this.connectPromise) {
      this.connectPromise = import("redis").then(async ({ createClient }) => {
        const client = createClient({ url: this.url })
        client.on?.("error", (err: unknown) => logRuntimeError(
          "redis:network-client-error",
          60_000,
          "[v0] [Redis] network client error:",
          err instanceof Error ? err.message : String(err),
        ))
        await client.connect()
        this.client = client
        return client
      }).finally(() => { this.connectPromise = null })
    }
    return this.connectPromise
  }
  async ping() { return String(await (await this.c()).ping()) }
  async info() { return String(await (await this.c()).info()) }
  async close(): Promise<void> {
    const client = this.client
    this.client = null
    this.connectPromise = null
    if (!client) return
    try {
      if (client.isOpen && typeof client.quit === "function") await client.quit()
      else if (typeof client.disconnect === "function") client.disconnect()
    } catch {
      try { client.disconnect?.() } catch { /* best effort during one-shot shutdown */ }
    }
  }
  async type(key: string) { return String(await (await this.c()).type(key)) }
  async get(key: string) { return await (await this.c()).get(key) }
  async mget(...keys: string[]) { return await (await this.c()).mGet(keys) }
  async set(key: string, value: string, options?: { EX?: number; PX?: number; NX?: boolean; XX?: boolean }) { return await (await this.c()).set(key, value, options as any) }
  async setex(key: string, seconds: number, value: string) { return await (await this.c()).setEx(key, seconds, value) }
  async incr(key: string) { return await (await this.c()).incr(key) }
  async incrby(key: string, increment: number) { return await (await this.c()).incrBy(key, increment) }
  async del(...keys: string[]) { return await (await this.c()).del(keys) }
  async flushDb() { await (await this.c()).flushDb() }
  async hset(key: string, dataOrField: Record<string, string> | string, value?: string) { return typeof dataOrField === "string" ? await (await this.c()).hSet(key, dataOrField, redisHashScalar(value)) : await (await this.c()).hSet(key, normalizeRedisHash(dataOrField as Record<string, unknown>)) }
  async hmset(...args: string[]) { const [key, ...rest] = args; const obj: Record<string, string> = {}; for (let i = 0; i < rest.length; i += 2) obj[String(rest[i])] = redisHashScalar(rest[i + 1]); await this.hset(key, obj) }
  async hgetall(key: string) { return await (await this.c()).hGetAll(key) }
  async hlen(key: string) { return await (await this.c()).hLen(key) }
  async hget(key: string, field: string) { return await (await this.c()).hGet(key, field) }
  async hmget(key: string, ...fields: string[]) { return await (await this.c()).hmGet(key, fields) }
  async hdel(key: string, ...fields: string[]) { return await (await this.c()).hDel(key, fields) }
  async hincrby(key: string, field: string, increment: number) { return await (await this.c()).hIncrBy(key, field, increment) }
  async hincrbyfloat(key: string, field: string, increment: number) { return await (await this.c()).hIncrByFloat(key, field, increment) }
  async sadd(key: string, ...members: string[]) { return await (await this.c()).sAdd(key, members) }
  async scard(key: string) { return await (await this.c()).sCard(key) }
  async smembers(key: string) { return await (await this.c()).sMembers(key) }
  async sscan(key: string, cursor: string | number, ...args: any[]) {
    const options = normalizeScanOptions(args)
    return await (await this.c()).sScan(key, String(cursor), options)
  }
  async sismember(key: string, member: string) { return await (await this.c()).sIsMember(key, member) ? 1 : 0 }
  async srem(key: string, ...members: string[]) { return await (await this.c()).sRem(key, members) }
  async expire(key: string, seconds: number) { return await (await this.c()).expire(key, seconds) }
  async persist(key: string) { return await (await this.c()).persist(key) }
  async lpush(key: string, ...values: string[]) { return await (await this.c()).lPush(key, values) }
  async rpush(key: string, ...values: string[]) { return await (await this.c()).rPush(key, values) }
  async lrange(key: string, start: number, stop: number) { return await (await this.c()).lRange(key, start, stop) }
  async ltrim(key: string, start: number, stop: number) { await (await this.c()).lTrim(key, start, stop) }
  async llen(key: string) { return await (await this.c()).lLen(key) }
  async lrem(key: string, count: number, value: string) { return await (await this.c()).lRem(key, count, value) }
  async lpos(key: string, value: string) { return await (await this.c()).lPos(key, value) }
  async lpop(key: string) { return await (await this.c()).lPop(key) }
  async rpop(key: string) { return await (await this.c()).rPop(key) }
  async eval(script: string, options: { keys: string[]; arguments: string[] }) { return await (await this.c()).eval(script, options) }
  async dbSize() { return await (await this.c()).dbSize() }
  // Legacy callers still receive a complete array, but the network operation
  // is now incremental SCAN rather than a blocking Redis KEYS command.
  async keys(pattern: string) { return await scanRedisKeys(this, pattern, { count: 500 }) }
  async scan(cursor: string | number, ...args: any[]) {
    const options = normalizeScanOptions(args)
    return await (await this.c()).scan(String(cursor), options)
  }
  async zadd(key: string, score: number, member: string) { return await (await this.c()).zAdd(key, { score, value: member }) }
  async zrangebyscore(key: string, min: number | string, max: number | string) { return await (await this.c()).zRangeByScore(key, min as any, max as any) }
  async zcount(key: string, min: number | string, max: number | string) { return await (await this.c()).zCount(key, min as any, max as any) }
  async zremrangebyscore(key: string, min: number | string, max: number | string) { return await (await this.c()).zRemRangeByScore(key, min as any, max as any) }
  async zremrangebyrank(key: string, start: number, stop: number) { return await (await this.c()).zRemRangeByRank(key, start, stop) }
  async zrange(key: string, start: number, stop: number) { return await (await this.c()).zRange(key, start, stop) }
  async zrevrange(key: string, start: number, stop: number) { return await (await this.c()).zRange(key, start, stop, { REV: true } as any) }
  async zscore(key: string, member: string) { const score = await (await this.c()).zScore(key, member); return score == null ? null : String(score) }
  async zcard(key: string) { return await (await this.c()).zCard(key) }
  async exists(key: string) { return await (await this.c()).exists(key) }
  async ttl(key: string) { return await (await this.c()).ttl(key) }
  async saveToDisk() { return false }
  async loadFromDisk() { return false }
  saveToDiskSync() { return false }
  async persistNow() { return false }
  async cleanupExpiredKeysPublic() { return 0 }
  async trackDatabaseOperation(limit: number) { return { current: 0, limit, exceeded: false } }
  async getDatabaseOperationCount() { return 0 }
  multi() {
    const ops: Array<{ method: string; args: any[] }> = []
    const self = this as unknown as Record<string, any>
    const queue = new Proxy({}, {
      get: (_target, prop: string) => {
        if (prop === "exec") {
          return async () => {
            const client = await this.c()
            if (typeof client.multi === "function") {
              const tx = client.multi()
              const txMethodAliases: Record<string, string> = {
                mget: "mGet",
                setex: "setEx",
                incrby: "incrBy",
                hset: "hSet",
                hmset: "hSet",
                hget: "hGet",
                hmget: "hmGet",
                hgetall: "hGetAll",
                hlen: "hLen",
                hdel: "hDel",
                hincrby: "hIncrBy",
                hincrbyfloat: "hIncrByFloat",
                lpush: "lPush",
                rpush: "rPush",
                lrange: "lRange",
                ltrim: "lTrim",
                llen: "lLen",
                lrem: "lRem",
                lpos: "lPos",
                lpop: "lPop",
                rpop: "rPop",
                zadd: "zAdd",
                zrange: "zRange",
                zrevrange: "zRange",
                zrangebyscore: "zRangeByScore",
                zremrangebyscore: "zRemRangeByScore",
                zremrangebyrank: "zRemRangeByRank",
                zcount: "zCount",
                zscore: "zScore",
                zcard: "zCard",
                sadd: "sAdd",
                scard: "sCard",
                srem: "sRem",
                sismember: "sIsMember",
                smembers: "sMembers",
                sscan: "sScan",
              }
              for (const { method, args } of ops) {
                const txMethod = typeof tx[method] === "function" ? method : txMethodAliases[method]
                if (!txMethod || typeof tx[txMethod] !== "function") {
                  // Dropping an unsupported command shifts every subsequent
                  // result and leaves counters/lists unwritten. Reject the
                  // whole queue before EXEC so callers can safely retry.
                  throw new Error(`Unsupported native Redis transaction command: ${method}`)
                }
                let nativeArgs = args
                if (method === "mget" || method === "del") {
                  nativeArgs = [args]
                } else if (["sadd", "srem", "lpush", "rpush", "hdel", "hmget"].includes(method)) {
                  nativeArgs = [args[0], args.slice(1)]
                } else if (method === "hset") {
                  nativeArgs = typeof args[1] === "string"
                    ? [args[0], args[1], redisHashScalar(args[2])]
                    : [args[0], normalizeRedisHash(args[1])]
                } else if (method === "hmset") {
                  const values: Record<string, string> = {}
                  for (let index = 1; index < args.length; index += 2) {
                    values[String(args[index])] = redisHashScalar(args[index + 1])
                  }
                  nativeArgs = [args[0], values]
                } else if (method === "zadd") {
                  nativeArgs = [args[0], { score: args[1], value: args[2] }]
                } else if (method === "zrevrange") {
                  nativeArgs = [args[0], args[1], args[2], { REV: true }]
                } else if (method === "scan") {
                  nativeArgs = [String(args[0]), normalizeScanOptions(args.slice(1))]
                } else if (method === "sscan") {
                  nativeArgs = [args[0], String(args[1]), normalizeScanOptions(args.slice(2))]
                }
                tx[txMethod](...nativeArgs)
              }
              const results = await tx.exec()
              return results.map((value: any, index: number) => {
                if (ops[index].method === "sismember") return value ? 1 : 0
                if (ops[index].method === "zscore") return value == null ? null : String(value)
                return value
              })
            }
            const results: any[] = []
            for (const { method, args } of ops) {
              if (typeof self[method] !== "function") {
                throw new Error(`Unsupported native Redis transaction command: ${method}`)
              }
              results.push(await self[method](...args))
            }
            return results
          }
        }
        return (...args: any[]) => { ops.push({ method: prop, args }); return queue }
      },
    }) as { [k: string]: any; exec: () => Promise<any[]> }
    return queue
  }
  pipeline() { return this.multi() }
}


class UpstashRestRedisClient implements RedisClientLike {
  constructor(private readonly url: string, private readonly token: string) {}
  private async executeCommands(commands: Array<Array<string | number>>): Promise<any[]> {
    const response = await fetch(this.url.replace(/\/$/, "") + "/pipeline", {
      method: "POST",
      headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
      body: JSON.stringify(commands),
    })
    if (!response.ok) throw new Error(`Upstash Redis command failed: ${response.status} ${response.statusText}`)
    const payload = await response.json()
    const items = Array.isArray(payload) ? payload : [payload]
    return commands.map((_command, index) => {
      const item = items[index]
      return item?.error ? new Error(String(item.error)) : item?.result
    })
  }
  private async command<T = any>(command: Array<string | number>): Promise<T> {
    const item = (await this.executeCommands([command]))[0]
    if (item instanceof Error) throw item
    return item as T
  }
  private pipelineCommand(method: string, args: any[]): Array<string | number> {
    const normalizedMethod = method.toLowerCase()
    if (normalizedMethod === "eval" && args[1] && typeof args[1] === "object") {
      const options = args[1] as { keys?: unknown[]; arguments?: unknown[] }
      const keys = Array.isArray(options.keys) ? options.keys.map(redisHashScalar) : []
      const scriptArguments = Array.isArray(options.arguments)
        ? options.arguments.map(redisHashScalar)
        : []
      return ["EVAL", redisHashScalar(args[0]), keys.length, ...keys, ...scriptArguments]
    }
    if (normalizedMethod === "hset" && args[1] && typeof args[1] === "object" && !Array.isArray(args[1])) {
      const command: Array<string | number> = ["HSET", String(args[0])]
      for (const [field, value] of Object.entries(normalizeRedisHash(args[1]))) {
        command.push(field, value)
      }
      return command
    }
    if (normalizedMethod === "set" && args[2] && typeof args[2] === "object") {
      const options = args[2] as { EX?: number; PX?: number; NX?: boolean; XX?: boolean }
      const command: Array<string | number> = ["SET", String(args[0]), redisHashScalar(args[1])]
      if (options.NX) command.push("NX")
      if (options.XX) command.push("XX")
      if (options.EX) command.push("EX", options.EX)
      else if (options.PX) command.push("PX", options.PX)
      return command
    }
    return [normalizedMethod.toUpperCase(), ...args.map((value) => redisHashScalar(value))]
  }
  private pipelineResult(method: string, result: any): any {
    if (result instanceof Error) return result
    if (method.toLowerCase() === "hgetall" && Array.isArray(result)) {
      const object: Record<string, string> = {}
      for (let index = 0; index < result.length; index += 2) {
        object[String(result[index])] = String(result[index + 1])
      }
      return object
    }
    return result
  }
  async ping() { return String(await this.command(["PING"])) }
  async info() { return "redis_version:upstash-rest" }
  async close(): Promise<void> {}
  async type(key: string) { return await this.command<string>(["TYPE", key]) }
  async get(key: string) { return await this.command<string | null>(["GET", key]) }
  async mget(...keys: string[]) { return await this.command<Array<string | null>>(["MGET", ...keys]) }
  async set(key: string, value: string, options?: { EX?: number; PX?: number; NX?: boolean; XX?: boolean }) { const cmd: Array<string | number> = ["SET", key, value]; if (options?.NX) cmd.push("NX"); if (options?.XX) cmd.push("XX"); if (options?.EX) cmd.push("EX", options.EX); else if (options?.PX) cmd.push("PX", options.PX); return await this.command<string | null>(cmd) }
  async setex(key: string, seconds: number, value: string) { await this.command(["SETEX", key, seconds, value]) }
  async incr(key: string) { return await this.command<number>(["INCR", key]) }
  async incrby(key: string, increment: number) { return await this.command<number>(["INCRBY", key, increment]) }
  async del(...keys: string[]) { return await this.command<number>(["DEL", ...keys]) }
  async flushDb() { await this.command(["FLUSHDB"]) }
  async hset(key: string, dataOrField: Record<string, string> | string, value?: string) { const cmd: Array<string | number> = ["HSET", key]; if (typeof dataOrField === "string") cmd.push(dataOrField, redisHashScalar(value)); else for (const [f, v] of Object.entries(normalizeRedisHash(dataOrField as Record<string, unknown>))) cmd.push(f, v); return await this.command<number>(cmd) }
  async hmset(...args: string[]) { await this.command(["HSET", ...args.map((value) => redisHashScalar(value))]) }
  async hgetall(key: string) { const result = await this.command<any>(["HGETALL", key]); if (!Array.isArray(result)) return result || {}; const obj: Record<string, string> = {}; for (let i = 0; i < result.length; i += 2) obj[String(result[i])] = String(result[i + 1]); return obj }
  async hlen(key: string) { return await this.command<number>(["HLEN", key]) }
  async hget(key: string, field: string) { return await this.command<string | null>(["HGET", key, field]) }
  async hmget(key: string, ...fields: string[]) { return await this.command<Array<string | null>>(["HMGET", key, ...fields]) }
  async hdel(key: string, ...fields: string[]) { return await this.command<number>(["HDEL", key, ...fields]) }
  async hincrby(key: string, field: string, increment: number) { return await this.command<number>(["HINCRBY", key, field, increment]) }
  async hincrbyfloat(key: string, field: string, increment: number) { return await this.command<number>(["HINCRBYFLOAT", key, field, increment]) }
  async sadd(key: string, ...members: string[]) { return await this.command<number>(["SADD", key, ...members]) }
  async scard(key: string) { return await this.command<number>(["SCARD", key]) }
  async smembers(key: string) { return await this.command<string[]>(["SMEMBERS", key]) }
  async sscan(key: string, cursor: string | number, ...args: any[]) {
    const options = normalizeScanOptions(args)
    const command: Array<string | number> = ["SSCAN", key, cursor]
    if (options.MATCH) command.push("MATCH", options.MATCH)
    if (options.COUNT) command.push("COUNT", options.COUNT)
    const result = await this.command<any>(command)
    return Array.isArray(result) ? [String(result[0] ?? "0"), (result[1] || []) as string[]] : result
  }
  async sismember(key: string, member: string) { return await this.command<number>(["SISMEMBER", key, member]) }
  async srem(key: string, ...members: string[]) { return await this.command<number>(["SREM", key, ...members]) }
  async expire(key: string, seconds: number) { return await this.command<number>(["EXPIRE", key, seconds]) }
  async persist(key: string) { return await this.command<number>(["PERSIST", key]) }
  async lpush(key: string, ...values: string[]) { return await this.command<number>(["LPUSH", key, ...values]) }
  async rpush(key: string, ...values: string[]) { return await this.command<number>(["RPUSH", key, ...values]) }
  async lrange(key: string, start: number, stop: number) { return await this.command<string[]>(["LRANGE", key, start, stop]) }
  async ltrim(key: string, start: number, stop: number) { await this.command(["LTRIM", key, start, stop]) }
  async llen(key: string) { return await this.command<number>(["LLEN", key]) }
  async lrem(key: string, count: number, value: string) { return await this.command<number>(["LREM", key, count, value]) }
  async lpos(key: string, value: string) { return await this.command<number | null>(["LPOS", key, value]) }
  async lpop(key: string) { return await this.command<string | null>(["LPOP", key]) }
  async rpop(key: string) { return await this.command<string | null>(["RPOP", key]) }
  async eval(script: string, options: { keys: string[]; arguments: string[] }) { return await this.command<any>(["EVAL", script, options.keys.length, ...options.keys, ...options.arguments]) }
  async dbSize() { return await this.command<number>(["DBSIZE"]) }
  // Legacy callers still receive a complete array, but avoid issuing the
  // blocking KEYS command against a production keyspace.
  async keys(pattern: string) { return await scanRedisKeys(this, pattern, { count: 500 }) }
  async scan(cursor: string | number, ...args: any[]) {
    const options = normalizeScanOptions(args)
    const cmd: Array<string | number> = ["SCAN", cursor]
    if (options.MATCH) cmd.push("MATCH", options.MATCH)
    if (options.COUNT) cmd.push("COUNT", options.COUNT)
    const result = await this.command<any>(cmd)
    return Array.isArray(result) ? [String(result[0] ?? "0"), (result[1] || []) as string[]] : result
  }
  async zadd(key: string, score: number, member: string) { return await this.command<number>(["ZADD", key, score, member]) }
  async zrangebyscore(key: string, min: number | string, max: number | string) { return await this.command<string[]>(["ZRANGEBYSCORE", key, min, max]) }
  async zcount(key: string, min: number | string, max: number | string) { return await this.command<number>(["ZCOUNT", key, min, max]) }
  async zremrangebyscore(key: string, min: number | string, max: number | string) { return await this.command<number>(["ZREMRANGEBYSCORE", key, min, max]) }
  async zremrangebyrank(key: string, start: number, stop: number) { return await this.command<number>(["ZREMRANGEBYRANK", key, start, stop]) }
  async zrange(key: string, start: number, stop: number) { return await this.command<string[]>(["ZRANGE", key, start, stop]) }
  async zrevrange(key: string, start: number, stop: number) { return await this.command<string[]>(["ZREVRANGE", key, start, stop]) }
  async zscore(key: string, member: string) { const score = await this.command<string | number | null>(["ZSCORE", key, member]); return score == null ? null : String(score) }
  async zcard(key: string) { return await this.command<number>(["ZCARD", key]) }
  async exists(key: string) { return await this.command<number>(["EXISTS", key]) }
  async ttl(key: string) { return await this.command<number>(["TTL", key]) }
  async saveToDisk() { return false }
  async loadFromDisk() { return false }
  saveToDiskSync() { return false }
  async persistNow() { return false }
  async cleanupExpiredKeysPublic() { return 0 }
  async trackDatabaseOperation(limit: number) { return { current: 0, limit, exceeded: false } }
  async getDatabaseOperationCount() { return 0 }
  multi() {
    const ops: Array<{ method: string; args: any[] }> = []
    const queue = new Proxy({}, {
      get: (_target, prop: string) => {
        if (prop === "exec") {
          return async () => {
            if (ops.length === 0) return []
            const results = await this.executeCommands(
              ops.map(({ method, args }) => this.pipelineCommand(method, args)),
            )
            return results.map((result, index) => this.pipelineResult(ops[index].method, result))
          }
        }
        return (...args: any[]) => {
          ops.push({ method: prop, args })
          return queue
        }
      },
    }) as { [k: string]: any; exec: () => Promise<any[]> }
    return queue
  }
  pipeline() { return this.multi() }
}

function createRedisInstance(): RedisClientLike {
  const url = process.env.REDIS_URL || process.env.KV_URL
  if (url) {
    globalForRedis.__redis_backend = "redis-network"
    return new NodeRedisClientAdapter(url)
  }
  if (process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN) {
    globalForRedis.__redis_backend = "redis-network"
    return new UpstashRestRedisClient(process.env.UPSTASH_REDIS_REST_URL, process.env.UPSTASH_REDIS_REST_TOKEN)
  }
  if (process.env.KV_REST_API_URL && process.env.KV_REST_API_TOKEN) {
    globalForRedis.__redis_backend = "redis-network"
    return new UpstashRestRedisClient(process.env.KV_REST_API_URL, process.env.KV_REST_API_TOKEN)
  }
  if (hasKiloManagedDatabaseConfig()) {
    globalForRedis.__redis_backend = "kilo-sqlite-snapshot"
    return new InlineLocalRedis()
  }
  if (isProductionEnvironment() && !hasSharedRedisConfig()) {
    if (!isProdInlineRedisAllowed()) {
      throw new Error(getMissingProductionRedisError())
    }
    console.warn(
      "[v0] [Redis] Explicit ALLOW_PROD_INLINE_REDIS=1 is active; using InlineLocalRedis in production/preview. " +
        "This is intended for single-process/local deployments and is not shared across multiple workers.",
    )
  }
  globalForRedis.__redis_backend = "inline-local"
  return new InlineLocalRedis()
}

export function getRedisBackend(): RedisBackend {
  return globalForRedis.__redis_backend || (redisInstance instanceof InlineLocalRedis ? "inline-local" : "redis-network")
}

async function persistRedisBackendDiagnostic(): Promise<void> {
  try {
    const { recordRedisBackend } = await import("@/lib/startup-diagnostics")
    await recordRedisBackend(getRedisBackend())
  } catch {
    // Diagnostics must never make Redis initialization fail.
  }
}

let redisInstance: RedisClientLike | null = null
let isConnected = false          // FULLY ready: core + migrations complete
let coreInitialized = false      // core ready: client constructed + snapshot loaded + ping ok
let connectionsInitialized = false
let migrationsRan = false

function isNextBuildPhase(): boolean {
  const lifecycle = process.env.npm_lifecycle_event || ""
  const argv = process.argv.join(" ")
  return (
    process.env.NEXT_PHASE === "phase-production-build" ||
    lifecycle === "build" ||
    /\bnext(\.js)?\s+build\b/.test(argv)
  )
}

/**
 * Ensure the CORE Redis client is ready: instance constructed, on-disk
 * snapshot loaded, and ping verified. This deliberately does NOT run
 * migrations.
 *
 * `runMigrations()` (in redis-migrations.ts) calls THIS — never initRedis() —
 * to bring the store up. That breaks what would otherwise be a deadlock:
 * initRedis() awaits a shared promise whose body awaits runMigrations(); if
 * runMigrations() awaited initRedis() it would await the very promise it is
 * running inside. Splitting core init out removes the cycle entirely.
 *
 * Idempotent and concurrency-safe: a single core-init promise is shared
 * across all callers/module scopes via globalForRedis.
 */
export async function ensureCoreRedis(): Promise<void> {
  if (coreInitialized && redisInstance) return
  if (globalForRedis.__redis_core_promise) return globalForRedis.__redis_core_promise

  globalForRedis.__redis_core_promise = (async () => {
    // Ensure the instance exists. A sync getter (getRedisClient/getClient) may
    // have constructed it already; the constructor only initialises empty Maps
    // and never loads the snapshot — that is done explicitly below.
    if (!redisInstance) {
      redisInstance = createRedisInstance()
    }

    // Load the on-disk snapshot EXACTLY ONCE per process, gated on the global
    // snapshot flag. If a sync getter built the instance and callers already
    // wrote data before initRedis(), do not reload from disk over those live
    // writes; mark the snapshot as handled instead. This keeps tests and
    // pre-init bootstrap code from having settings overwritten by a stale
    // dev snapshot while still loading snapshots for truly empty instances.
    if (!globalForRedis.__redis_snapshot_loaded) {
      const existingKeys = await redisInstance.dbSize().catch(() => 0)
      if (existingKeys > 0) {
        globalForRedis.__redis_snapshot_loaded = true
      } else {
        if (!globalForRedis.__redis_load_promise) {
          globalForRedis.__redis_load_promise = redisInstance instanceof InlineLocalRedis ? redisInstance
            .loadFromDisk()
            .then((ok) => { globalForRedis.__redis_snapshot_loaded = true; return ok })
            .catch(() => { globalForRedis.__redis_snapshot_loaded = true; return false }) : Promise.resolve(false).then((ok) => { globalForRedis.__redis_snapshot_loaded = true; return ok })
          globalForRedis.__redis_load_promise.finally(() => {
            globalForRedis.__redis_load_promise = undefined
          })
        }
        await globalForRedis.__redis_load_promise
      }
    }

    const pong = await redisInstance.ping()
    if (pong !== "PONG") {
      console.error("[v0] [Redis] Connection test failed")
    }
    await persistRedisBackendDiagnostic()
    coreInitialized = true
  })()

  try {
    await globalForRedis.__redis_core_promise
  } finally {
    // Always clear: on success coreInitialized guards the fast path; on failure
    // the next caller must be able to retry from scratch.
    globalForRedis.__redis_core_promise = undefined
  }
}


export async function cleanupVolatileRuntimeState({
  mode,
  reason = "startup",
}: { mode?: "activeOwnerSafe" | string; reason?: string } = {}): Promise<{ deleted: number; preserved: number }> {
  const client = getRedisClient()
  // Next dev and standalone route bundles can evaluate redis-db.ts in
  // independent module runtimes while sharing one network Redis. Module/global
  // flags therefore cannot prevent every route's first init from deleting
  // rebuildable pipeline keys. Claim one distributed startup-cleanup lease;
  // later module instances and completeStartup reuse the already-clean store.
  if (reason === "initRedis" || reason === "completeStartup") {
    const claimed = await client.set(
      "runtime:volatile_cleanup:startup_claim",
      `${process.pid}:${reason}:${Date.now()}`,
      { NX: true, EX: 30 * 60 },
    ).catch(() => null)
    if (claimed !== "OK" && (claimed as unknown) !== true) {
      return { deleted: 0, preserved: 0 }
    }
  }
  if (typeof (client as any).cleanupVolatileRuntimeState === "function") {
    return (client as any).cleanupVolatileRuntimeState({ mode, reason })
  }

  const staleMs = Number(process.env.VOLATILE_STATE_STALE_MS || process.env.REDIS_VOLATILE_STALE_MS || 6 * 60 * 60 * 1000)
  const ownerFreshMs = Number(process.env.VOLATILE_STATE_OWNER_FRESH_MS || process.env.PROCESSOR_HEARTBEAT_FRESH_MS || 90_000)
  const now = Date.now()
  let preserved = 0
  let deleted = 0
  const activeOwnerSafe = mode === "activeOwnerSafe"
  const activeOwnerCache = new Map<string, boolean>()

  const staleStringKey = async (key: string) => {
    const [raw, ttl] = await Promise.all([
      client.get(key).catch(() => null),
      typeof (client as any).ttl === "function" ? (client as any).ttl(key).catch(() => -1) : Promise.resolve(-1),
    ])
    const ts = Number(raw || "")
    return ttl === -2 || (!Number.isFinite(ts) || ts <= 0 ? ttl < 0 : now - ts > staleMs)
  }
  const extractPipelineConnectionId = (key: string): string | null => {
    const prefixes = [
      "pseudo_position:",
      "pseudo_positions:",
      "settings:pseudo_position:",
      "settings:pseudo_positions:",
      "strategies:",
      "settings:strategies:",
      "indication_set:",
      "indication_outcomes_pending:",
    ]
    for (const prefix of prefixes) {
      if (!key.startsWith(prefix)) continue
      const rest = key.slice(prefix.length)
      const connectionId = rest.split(":")[0]
      return connectionId && connectionId !== "all" && connectionId !== "active" && connectionId !== "counter" && connectionId !== "metadata"
        ? connectionId
        : null
    }
    return null
  }
  const hasFreshOwner = async (connectionId: string): Promise<boolean> => {
    if (activeOwnerCache.has(connectionId)) return activeOwnerCache.get(connectionId)!
    const heartbeatFields = ["last_processor_heartbeat", "last_indication_run"]
    const [raw, settings] = await Promise.all([
      client.hgetall(`trade_engine_state:${connectionId}`).catch(() => ({} as Record<string, string>)),
      client.hgetall(`settings:trade_engine_state:${connectionId}`).catch(() => ({} as Record<string, string>)),
    ])
    let freshest = 0
    for (const src of [raw, settings]) {
      for (const field of heartbeatFields) {
        const value = src?.[field]
        const numeric = Number(value || "")
        const parsed = Number.isFinite(numeric) && numeric > 0 ? numeric : new Date(String(value || "")).getTime()
        if (Number.isFinite(parsed) && parsed > freshest) freshest = parsed
      }
    }
    const fresh = freshest > 0 && now - freshest < ownerFreshMs
    activeOwnerCache.set(connectionId, fresh)
    return fresh
  }

  // The old fallback called KEYS("*") and retained the complete production
  // keyspace in one Node array. At 860k keys that alone can consume hundreds
  // of MB and block Redis while the app is trying to boot. Stream SCAN pages
  // and release each deletion batch before reading the next page.
  const scanCount = finiteEnvNumber("CTS_REDIS_STARTUP_SCAN_COUNT", 500, 100, 2_000)
  let cursor = "0"
  let pages = 0
  const visitedCursors = new Set<string>()
  do {
    if (visitedCursors.has(cursor)) break
    visitedCursors.add(cursor)
    let page: { cursor: string; keys: string[] }
    if (typeof client.scan === "function") {
      const result = await client.scan(cursor, "MATCH", "*", "COUNT", scanCount)
      page = Array.isArray(result)
        ? { cursor: String(result[0] ?? "0"), keys: Array.isArray(result[1]) ? result[1].map(String) : [] }
        : { cursor: String(result?.cursor ?? "0"), keys: Array.isArray(result?.keys) ? result.keys.map(String) : [] }
    } else {
      // All production adapters expose SCAN. Keep a bounded compatibility
      // fallback for minimal third-party/test clients rather than silently
      // materialising an unbounded deletion queue.
      const fallbackKeys = await client.keys("*").catch(() => [] as string[])
      page = { cursor: "0", keys: fallbackKeys.slice(0, scanCount).map(String) }
    }

    const toDelete: string[] = []
    for (const key of page.keys) {
      let shouldDelete = false
      if (key.startsWith("live:position:") || key.startsWith("live:positions:") || key.startsWith("settings:live:")) {
        shouldDelete = key.startsWith("live:position:tracking:") || key.includes(":moved:")
      } else if (key.startsWith("live:lock:") || key.startsWith("prehistoric_loaded:") || key.startsWith("prehistoric:progress:")) {
        shouldDelete = await staleStringKey(key)
      } else if (
        key.startsWith("pseudo_position:") || key.startsWith("pseudo_positions:") ||
        key.startsWith("settings:pseudo_position") || key.startsWith("settings:pseudo_positions:") ||
        key.startsWith("indication_set:") || key.startsWith("indication_outcomes_pending:") ||
        key.startsWith("strategies:") || key.startsWith("settings:strategies")
      ) {
        const connectionId = extractPipelineConnectionId(key)
        shouldDelete = !(activeOwnerSafe && connectionId && await hasFreshOwner(connectionId))
      }
      if (shouldDelete) toDelete.push(key)
      else preserved++
    }
    if (toDelete.length > 0) {
      deleted += await client.del(...toDelete).catch(() => 0)
    }
    cursor = page.cursor
    pages++
    if (cursor !== "0" && pages % 8 === 0) {
      await new Promise<void>((resolve) => {
        if (typeof setImmediate === "function") setImmediate(resolve)
        else setTimeout(resolve, 0)
      })
    }
  } while (cursor !== "0")
  if (deleted > 0) console.log(`[v0] [Redis] Volatile startup cleanup (${reason}): deleted ${deleted} keys, preserved ${preserved}`)
  return { deleted, preserved }
}

const SHARED_VOLATILE_CLEANUP_LOCK_SECONDS = 60
const SHARED_VOLATILE_CLEANUP_WAIT_MS = 65_000

async function hasSharedRuntimeMarker(
  client: RedisClientLike,
  kind: "base" | "ready",
): Promise<boolean> {
  const keys = getRuntimeBootstrapKeys()
  const markerKey = kind === "base" ? keys.baseMarker : keys.readyMarker
  const markerValue = kind === "base" ? keys.baseMarkerValue : keys.readyMarkerValue
  const [schemaVersion, marker] = await Promise.all([
    client.get("_schema_version").catch(() => null),
    client.get(markerKey).catch(() => null),
  ])
  return Number(schemaVersion || 0) === LATEST_REDIS_SCHEMA_VERSION && marker === markerValue
}

async function ensureSharedVolatileStartupCleanup(client: RedisClientLike): Promise<boolean> {
  const keys = getRuntimeBootstrapKeys()
  // Redis command failures are different from lock contention. Let command
  // failures escape immediately so initRedis() can remain available and retry
  // cleanup on the next call; silently converting them to `null` made every
  // affected worker spin for the full 65-second contention window.
  if ((await client.get(keys.cleanupMarker)) === keys.cleanupMarkerValue) {
    return true
  }

  const deadline = Date.now() + SHARED_VOLATILE_CLEANUP_WAIT_MS
  while (Date.now() < deadline) {
    const token = createRedisLockToken("volatile-startup-cleanup")
    const acquired = await client.set(keys.cleanupLock, token, {
      NX: true,
      EX: SHARED_VOLATILE_CLEANUP_LOCK_SECONDS,
    })
    if (acquired === "OK") {
      try {
        if ((await client.get(keys.cleanupMarker)) === keys.cleanupMarkerValue) {
          return true
        }
        await cleanupVolatileRuntimeState({
          mode: "activeOwnerSafe",
          reason: "runtime-bootstrap-owner",
        })
        await Promise.all([
          client.set(keys.cleanupMarker, keys.cleanupMarkerValue, {
            EX: RUNTIME_BOOTSTRAP_MARKER_TTL_SECONDS,
          }),
          // Retain compatibility with completeStartup's existing immediate
          // second-call guard; the boot-scoped marker above owns correctness.
          client.set("runtime:volatile_cleanup:startup_claim", keys.cleanupMarkerValue, {
            EX: 30 * 60,
          }),
        ])
        globalForRedis.__redis_volatile_startup_cleanup_ran = true
        return true
      } finally {
        await releaseOwnedRedisLock(client, keys.cleanupLock, token).catch(() => false)
      }
    }
    if ((await client.get(keys.cleanupMarker)) === keys.cleanupMarkerValue) {
      globalForRedis.__redis_volatile_startup_cleanup_ran = true
      return true
    }
    await new Promise((resolve) => setTimeout(resolve, 75))
  }
  return false
}

async function markSharedRuntimeReady(client: RedisClientLike): Promise<void> {
  const keys = getRuntimeBootstrapKeys()
  await client.set(keys.readyMarker, keys.readyMarkerValue, {
    EX: RUNTIME_BOOTSTRAP_MARKER_TTL_SECONDS,
  })
}

/**
 * Full initialisation: core Redis + schema migrations. `isConnected` only
 * becomes true AFTER migrations have completed, and every caller awaits the
 * SAME shared promise. This closes the cold-start race where isConnected
 * flipped true before migrations ran, letting concurrent route handlers read
 * un-migrated data. Identical behaviour in dev (`next dev`) and production
 * (`next start` / hosted runtime) — both invoke instrumentation.register() which calls
 * this, and every server action / route guards on it via ensureRedisInitialized.
 */
export async function initRedis(): Promise<void> {
  // Build/deploy builders import route modules while collecting page data.
  // Runtime Redis hydration/migrations are not needed for static analysis and
  // can exceed hosted builder deadlines (kilo.ai). Provide an empty, connected
  // in-memory client for build-time reads and defer real migrations to runtime.
  if (isNextBuildPhase()) {
    if (!redisInstance) {
      globalForRedis.__redis_backend = "inline-local"
      redisInstance = new InlineLocalRedis()
      await persistRedisBackendDiagnostic()
    }
    isConnected = true
    coreInitialized = true
    connectionsInitialized = true
    migrationsRan = true
    globalForRedis.__redis_snapshot_loaded = true
    globalForRedis.__redis_fully_connected = true
    return
  }

  // Next.js dev can re-evaluate this module for a newly compiled route while
  // keeping the InlineLocalRedis data on globalThis. In that case the
  // module-scoped `isConnected` / `migrationsRan` flags reset to false even
  // though another module instance has already completed core init +
  // migrations. Honour the global ready marker only when the persisted schema
  // is at the current migration bundle. This keeps dev hot-reload and long-lived
  // production workers from trusting a stale in-memory readiness flag after a
  // code deploy adds new migrations.
  if (globalForRedis.__redis_fully_connected || isConnected) {
    isConnected = true
    coreInitialized = true
    connectionsInitialized = true
    migrationsRan = true
    try {
      await ensureCoreRedis()
      if (await hasSharedRuntimeMarker(redisInstance!, "ready")) {
        if (isKiloSnapshotBackend() && redisInstance instanceof InlineLocalRedis) {
          await redisInstance.refreshFromSharedSnapshot()
        }
        return
      }
      // A database reset, restore, code/schema update, or incomplete cleanup
      // invalidates the shared ready marker. Fall through to the full guarded
      // path; the Base marker still avoids loading the migration bundle when
      // only cleanup needs a retry.
      isConnected = false
      migrationsRan = false
      globalForRedis.__redis_fully_connected = false
    } catch (error) {
      isConnected = false
      migrationsRan = false
      globalForRedis.__redis_fully_connected = false
      throw error
    }
  }

  if (globalForRedis.__redis_init_promise) return globalForRedis.__redis_init_promise

  globalForRedis.__redis_init_promise = (async () => {
    await ensureCoreRedis()

    // The first worker performs migrations/Base repair and publishes a
    // boot-scoped marker. Peer route workers can prove the same schema and skip
    // importing/evaluating the 8k-line migration bundle entirely.
    if (!migrationsRan && await hasSharedRuntimeMarker(getRedisClient(), "base")) {
      migrationsRan = true
    }

    if (!migrationsRan) {
      // runMigrations() calls ensureCoreRedis() internally (NOT initRedis), so
      // there is no re-entrancy with the promise we are currently inside.
      //
      // SAFETY: Wrap migrations with a runtime deadline, but never mark Redis
      // connected if the deadline/error fires. The old path swallowed the error
      // and continued with a partially migrated schema, which is exactly how
      // production ended up with missing progress containers, stalled counts,
      // and zombie running flags after deploy/restart. Build-time imports are
      // already short-circuited above, so runtime must prefer correctness and
      // retryability over serving on an incomplete schema.
      const { runMigrations, resetMigrationRunState } = await import("@/lib/redis-migrations")
      const MIGRATIONS_DEADLINE_MS = isProductionEnvironment() ? 180_000 : 60_000
      let migrationTimer: ReturnType<typeof setTimeout> | undefined
      // SAFETY: Wrap blocking schema migrations with a runtime deadline. Heavy
      // production coverage repair is scheduled after initRedis() succeeds and
      // no longer counts against this critical startup path. Keep a deadline for
      // real migration deadlocks (e.g. by calling initRedis() internally, which awaits THIS very
      // promise), the race rejects at the configured deadline so the next
      // request can retry from a clean migration state. The migration runner also has its own
      // per-migration 30-second deadline for individual migrations.
      try {
        await Promise.race([
          import("@/lib/startup-diagnostics")
            .then(({ recordStartupPhase }) => recordStartupPhase("migrations_running"))
            .catch(() => null)
            .then(() => runMigrations()),
          new Promise<never>((_, reject) => {
            migrationTimer = setTimeout(
              () => reject(new Error(`runMigrations() exceeded ${MIGRATIONS_DEADLINE_MS}ms global deadline — retrying on next request`)),
              MIGRATIONS_DEADLINE_MS,
            )
          }),
        ])
        await import("@/lib/startup-diagnostics")
          .then(({ recordStartupPhase }) => recordStartupPhase("migrations_complete"))
          .catch(() => null)
        migrationsRan = true
      } catch (migErr) {
        await import("@/lib/startup-diagnostics")
          .then(({ recordStartupError }) => recordStartupError(migErr, "runMigrations"))
          .catch(() => null)
        console.error("[v0] [Redis] runMigrations deadline/error:", migErr instanceof Error ? migErr.message : migErr)
        resetMigrationRunState()
        migrationsRan = false
        throw migErr
      } finally {
        if (migrationTimer) clearTimeout(migrationTimer)
      }
    }

    connectionsInitialized = true

    // Startup volatile cleanup: clear stale locks, transient indexes, and
    // rebuildable pipeline families after the official core init + successful
    // migration path has completed, but before exposing Redis as fully ready.
    const cleanupCompleted = await ensureSharedVolatileStartupCleanup(getRedisClient()).catch((error) => {
      console.warn(
        "[v0] [Redis] Shared volatile startup cleanup will retry on the next init:",
        error instanceof Error ? error.message : error,
      )
      return false
    })

    if (isKiloSnapshotBackend() && redisInstance instanceof InlineLocalRedis) {
      const persisted = await redisInstance.persistNow()
      if (!persisted) {
        throw new Error("Kilo managed runtime snapshot could not be initialized without overwriting a newer revision")
      }
    }
    if (cleanupCompleted) await markSharedRuntimeReady(getRedisClient())
    isConnected = true
    globalForRedis.__redis_fully_connected = true
  })()

  try {
    await globalForRedis.__redis_init_promise
  } catch (error) {
    // Runtime must never continue on a partially migrated schema. Log, reset
    // retry state, and propagate the failure so the current route/startup path
    // does not serve stale or missing progression containers. The next caller
    // gets a fresh attempt because the shared promise is cleared below.
    console.error("[v0] [Redis] initialization error (will retry on next call):", error)
    migrationsRan = false
    throw error
  } finally {
    // Clear the shared promise unless we fully succeeded, so retries get a
    // fresh run. Once isConnected is true the top-of-function guard short-
    // circuits and the promise is never consulted again.
    if (!isConnected) {
      globalForRedis.__redis_init_promise = undefined
    }
  }
}

// NOTE: these sync getters intentionally do NOT set isConnected/coreInitialized.
// Flipping isConnected here was a latent hazard: if a getter ran before
// initRedis() (e.g. import-time code), initRedis() would early-return and SKIP
// MIGRATIONS and the snapshot load entirely. They now only guarantee a non-null
// client; ensureCoreRedis()/initRedis() own readiness state and snapshot load.
export function getClient(): RedisClientLike {
  if (!redisInstance) {
    redisInstance = createRedisInstance()
  }
  return redisInstance
}

export function getRedisClient(): RedisClientLike {
  if (!redisInstance) {
    redisInstance = createRedisInstance()
  }
  return redisInstance
}

export async function ensureRedisInitialized(): Promise<void> {
  if (!isConnected || !redisInstance) {
    await initRedis()
  }
}

export function isRedisConnected(): boolean {
  // The module-scoped `isConnected` is false in freshly-evaluated Next.js dev
  // route modules that never called initRedis() in their own scope. Fall back
  // to the globalThis flag which is set by the engine's full init path and
  // survives across module re-evaluations.
  return isConnected || !!globalForRedis.__redis_fully_connected
}

// ========== Helpers ==========

function convertToString(value: any): string {
  if (value === true) return "1"
  if (value === false) return "0"
  if (value === null || value === undefined) return ""
  return String(value)
}

// Redis hashes only accept scalar command arguments. Settings and connection
// routes legitimately pass arrays/objects, so every adapter must serialize
// those values at the final persistence boundary. Without this, node-redis
// rejects a whole HSET with an opaque `arguments[n] must be string | Buffer`
// error and the UI reports a generic settings-save failure.
function redisHashScalar(value: unknown): string {
  if (value === undefined || value === null) return ""
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value)
  const serialized = JSON.stringify(value)
  return serialized === undefined ? "" : serialized
}

function normalizeRedisHash(value: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(value || {}).map(([field, entry]) => [String(field), redisHashScalar(entry)]),
  )
}

function isEnabledFlag(value: unknown): boolean {
  return value === true || value === 1 || value === "1" || value === "true"
}

function flattenForHmset(obj: Record<string, any>): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined && value !== null) {
      if (typeof value === "object" && !Array.isArray(value)) {
        result[key] = JSON.stringify(value)
      } else if (Array.isArray(value)) {
        result[key] = JSON.stringify(value)
      } else {
        result[key] = convertToString(value)
      }
    }
  }
  return result
}

function parseHashValue(value: unknown): unknown {
  // Guard against undefined/null
  if (value === undefined || value === null) return null
  
  // CRITICAL: Must be string to use string methods - fixes "value.startsWith is not a function"
  if (typeof value !== "string") {
    // Return non-string values as-is (numbers, booleans, objects already parsed)
    return value
  }
  
  // Now value is guaranteed to be a string
  const strValue: string = value
  
  if (strValue === "") return ""
  
  // Try to parse as JSON first (only for strings that look like JSON)
  if ((strValue.startsWith("{") && strValue.endsWith("}")) || 
      (strValue.startsWith("[") && strValue.endsWith("]"))) {
    try {
      return JSON.parse(strValue)
    } catch {
      return strValue
    }
  }
  
  // Check for boolean-like values
  if (strValue === "1" || strValue === "true") return true
  if (strValue === "0" || strValue === "false") return false
  
  // Check for numeric values
  if (/^-?\d+$/.test(strValue)) return parseInt(strValue, 10)
  if (/^-?\d+\.\d+$/.test(strValue)) return parseFloat(strValue)
  
  return strValue
}

// Fields that are genuinely numeric but whose raw Redis values are "1", "2",
// etc. — strings that `parseHashValue` would coerce to boolean `true` because
// of the "1"→true shorthand.  For these fields we force a Number() parse so
// the UI slider/input always receives an integer, not `true`/`false`.
const NUMERIC_HASH_FIELDS = new Set([
  "symbol_count", "symbolCount",
  "block_max_stack", "blockMaxStack",
  "block_volume_ratio", "blockVolumeRatio",
  "block_profit_factor_ratio", "blockProfitFactorRatio",
  "block_pause_count_ratio", "blockPauseCountRatio",
  "max_concurrent_trades", "maxConcurrentTrades",
  "prev_pos_min_count", "prevPosMinCount",
  "prev_pos_window", "prevPosWindow",
  "main_eval_pos_count", "mainEvalPosCount",
  "real_eval_pos_count", "realEvalPosCount",
  "live_eval_pos_count", "liveEvalPosCount",
  "block_row_live_volume_ratio", "blockRowLiveVolumeRatio",
  "block_row_live_profit_factor_ratio", "blockRowLiveProfitFactorRatio",
  "block_row_live_max_stack", "blockRowLiveMaxStack",
  "block_row_live_pause_count_ratio", "blockRowLivePauseCountRatio",
  "min_step", "minStep",
  "trailing_min_step", "trailingMinStep",
  "leverage_percentage", "leveragePercentage",
  "live_volume_factor", "preset_volume_factor", "signal_volume_factor",
  "base_volume_factor", "volume_factor", "volume_factor_live", "volume_factor_preset", "volume_factor_signal",
  "mainTradeVolumeFactor", "presetTradeVolumeFactor", "signalTradeVolumeFactor",
  "volume_step_ratio",
  "average_count", "averageCount",
  "max_spread_pips", "maxSpreadPips",
  "lot_size", "lotSize",
  "position_cost_percent", "positionCostPercent",
  "spread_buffer_pips", "spreadBufferPips",
  "spread_multiplier", "spreadMultiplier",
  "positions_average", "positionsAverage",
  "default_leverage", "default_volume",
  "maxPositionsLong", "maxPositionsShort",
  "presetTpStep", "presetSlStep", "presetTrailStartStep", "presetTrailStopStep",
  "presetBlockVolumeRatio", "presetBlockPauseCountRatio",
  "axis_prev_max_window", "axisPrevMaxWindow",
  "axis_last_max_window", "axisLastMaxWindow",
  "axis_cont_max_window", "axisContMaxWindow",
  "axis_pause_max_window", "axisPauseMaxWindow",
  "base_profit_factor", "baseProfitFactor",
  "main_profit_factor", "mainProfitFactor",
  "real_profit_factor", "realProfitFactor",
  "live_profit_factor", "liveProfitFactor",
  "max_drawdown_time_main_hours", "maxDrawdownTimeMainHours",
  "max_drawdown_time_real_hours", "maxDrawdownTimeRealHours",
  "max_drawdown_time_live_hours", "maxDrawdownTimeLiveHours",
  "stage_min_pos_count_base", "stageMinPosCountBase",
  "stage_min_pos_count_main", "stageMinPosCountMain",
  "stage_min_pos_count_real", "stageMinPosCountReal",
  "specialMinStep", "specialMaxStep", "specialStepSize", "specialActiveWindow",
  "specialMinimumEvidence", "specialMinimumAgreement", "specialMinimumMarketChangePct",
  "specialMinimumScore", "specialNoiseFilterPct", "specialMomentumWeight",
  "specialActivityWeight", "specialVolatilityWeight", "specialMarketChangeSpeedWeight",
  "specialMinimumMarketChangeSpeedRatio", "specialMaximumMarketChangeSpeedPctPerSecond",
  "specialScenarioWeight", "specialScenarioMinimumScore", "specialPastActivityPersistenceMinimum",
  "specialActivityBreakoutRatio", "specialReversalAccelerationMinimumPct",
  "specialActivityLookback", "specialMinimumActivityRatio", "specialMarketActivityFadeRatio",
  "specialMaximumVolatilityPct", "specialVolatilityTargetPct",
  "specialMinimumVolatilityVolumeScale", "specialOrderFlowWeight",
  "specialMinimumDirectionalOrderFlow", "specialMaximumSpreadBps",
  "specialMinimumHoldingSteps", "specialMaximumHoldingSteps", "specialMinimumHoldingSeconds",
  "specialTargetHoldingSeconds", "specialMaximumHoldingSeconds",
  "specialMinimumTimeframeConfirmations", "specialMinimumCombinedScoreMargin",
  "specialTimeframe15sWeight", "specialTimeframe1mWeight", "specialTimeframe15mWeight",
  "specialTimeframe30mWeight", "specialMaxPositionsPerDirection",
  "specialAdditionalPositionStepPositionCostRatio", "specialVolumeIncrementRatio",
  "specialMaxVolumeRatio", "specialTakeProfitMinPositionCostRatio",
  "specialTakeProfitMaxPositionCostRatio", "specialTakeProfitVolatilityMultiplier",
  "specialTakeProfitMarketChangeMultiplier", "specialStopLossMinPositionCostRatio",
  "specialStopLossVolatilityMultiplier", "specialStopLossMaxTakeProfitRatio",
  "specialTrailingVolatilityAdaptationWeight", "specialTrailingSpeedAdaptationWeight",
  "specialTrailingActivityAdaptationWeight", "specialTrailingScenarioAdaptationWeight",
  "specialTrailingActivationTakeProfitRatio", "specialTrailingDistanceTakeProfitRatio",
  "specialTrailingStepTakeProfitRatio", "specialRoundTripCostPct",
  "specialMinimumTakeProfitAfterCostsRatio", "specialBacktestMinimumTrades",
  "specialBacktestMinimumTradesPerDirection", "specialBacktestMinimumTradesPerSymbol",
  "specialBacktestMinimumStableProfitFactor", "specialBacktestMaximumDrawdownPct",
  "specialWalkForwardFolds", "specialWalkForwardPurgeSteps",
  "specialWalkForwardMaximumFoldLossPct",
])

export function parseHash(hash: Record<string, string> | null): Record<string, any> | null {
  // Empty hash → null. Real Redis hGetAll returns {} for missing keys (the
  // emulator now matches that), but getSettings' contract is `any | null`
  // and every caller relies on `getSettings(...) || fallback` to detect
  // "no value". A truthy {} here broke those fallbacks (e.g. /api/orders
  // crashed calling .slice on {} instead of the [] default).
  if (!hash || Object.keys(hash).length === 0) return null
  const result: Record<string, any> = {}
  for (const [key, value] of Object.entries(hash)) {
    if (NUMERIC_HASH_FIELDS.has(key) && typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value)) {
      // Force numeric parse — these fields legitimately hold numbers like "1",
      // "2", "0.1" that parseHashValue would wrongly coerce to true/false/0.
      result[key] = value.includes(".") ? parseFloat(value) : parseInt(value, 10)
    } else {
      result[key] = parseHashValue(value)
    }
  }
  return result
}


const SECONDARY_INDEX_KEYS = {
  positions: "idx:positions",
  trades: "idx:trades",
  indications: "idx:indications",
  strategies: "idx:strategies",
} as const

function positionConnectionIndexKey(connectionId: string): string {
  return `idx:positions:connection:${connectionId}`
}

function tradeConnectionIndexKey(connectionId: string): string {
  return `idx:trades:connection:${connectionId}`
}

function getRecordConnectionId(record: Record<string, any> | null | undefined): string {
  return String(record?.connectionId ?? record?.connection_id ?? "").trim()
}

async function readIndexedHashes(client: RedisClientLike, indexKey: string, keyPrefix: string): Promise<any[]> {
  const ids = await client.smembers(indexKey).catch(() => [] as string[])
  if (ids.length === 0) return []

  const hashes = await Promise.all(
    ids.map((id) => client.hgetall(`${keyPrefix}${id}`).catch(() => ({} as Record<string, string>))),
  )

  const records: any[] = []
  const staleIds: string[] = []
  for (let i = 0; i < ids.length; i++) {
    const hash = hashes[i]
    if (!hash || Object.keys(hash).length === 0) {
      staleIds.push(ids[i])
      continue
    }
    const parsed = parseHash(hash)
    if (parsed) records.push(parsed)
  }

  if (staleIds.length > 0) {
    await client.srem(indexKey, ...staleIds).catch(() => 0)
  }

  return records
}

async function updatePositionIndexes(client: RedisClientLike, id: string, position: Record<string, any>): Promise<void> {
  const key = `position:${id}`
  const previous = await client.hgetall(key).catch(() => ({} as Record<string, string>))
  const previousConnectionId = getRecordConnectionId(previous)
  const nextConnectionId = getRecordConnectionId(position)
  await client.sadd(SECONDARY_INDEX_KEYS.positions, id)
  if (previousConnectionId && previousConnectionId !== nextConnectionId) {
    await client.srem(positionConnectionIndexKey(previousConnectionId), id).catch(() => 0)
  }
  if (nextConnectionId) {
    await client.sadd(positionConnectionIndexKey(nextConnectionId), id)
  }
}

async function removePositionIndexes(client: RedisClientLike, id: string): Promise<void> {
  const existing = await client.hgetall(`position:${id}`).catch(() => ({} as Record<string, string>))
  const connectionId = getRecordConnectionId(existing)
  await client.srem(SECONDARY_INDEX_KEYS.positions, id).catch(() => 0)
  if (connectionId) await client.srem(positionConnectionIndexKey(connectionId), id).catch(() => 0)
}

async function updateTradeIndexes(client: RedisClientLike, id: string, trade: Record<string, any>): Promise<void> {
  const key = `trade:${id}`
  const previous = await client.hgetall(key).catch(() => ({} as Record<string, string>))
  const previousConnectionId = getRecordConnectionId(previous)
  const nextConnectionId = getRecordConnectionId(trade)
  await client.sadd(SECONDARY_INDEX_KEYS.trades, id)
  if (previousConnectionId && previousConnectionId !== nextConnectionId) {
    await client.srem(tradeConnectionIndexKey(previousConnectionId), id).catch(() => 0)
  }
  if (nextConnectionId) {
    await client.sadd(tradeConnectionIndexKey(nextConnectionId), id)
  }
}

async function removeTradeIndexes(client: RedisClientLike, id: string): Promise<void> {
  const existing = await client.hgetall(`trade:${id}`).catch(() => ({} as Record<string, string>))
  const connectionId = getRecordConnectionId(existing)
  await client.srem(SECONDARY_INDEX_KEYS.trades, id).catch(() => 0)
  if (connectionId) await client.srem(tradeConnectionIndexKey(connectionId), id).catch(() => 0)
}

export class DatabaseWriteRateLimitError extends Error {
  readonly code = "DATABASE_WRITE_RATE_LIMIT_EXCEEDED"
  readonly operationName: string
  readonly scope: "second" | "minute"
  readonly current: number
  readonly limit: number

  constructor(operationName: string, scope: "second" | "minute", current: number, limit: number) {
    super(`Database write budget exceeded for ${operationName}: ${current}/${limit} per ${scope}`)
    this.name = "DatabaseWriteRateLimitError"
    this.operationName = operationName
    this.scope = scope
    this.current = current
    this.limit = limit
  }
}

type DatabaseWriteBudgetOptions = { optional?: boolean }
type DatabaseWriteBudgetResult = { allowed: boolean; reason?: DatabaseWriteRateLimitError }

const DATABASE_WRITE_LIMIT_LOG_INTERVAL_MS = 60_000

function parseDatabaseLimit(value: unknown): number {
  const parsed = Number(value ?? 0)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0
}

function warnDatabaseWriteBudgetExceeded(error: DatabaseWriteRateLimitError, optional: boolean): void {
  const globalBudget = globalThis as unknown as { __db_write_budget_last_warn?: Record<string, number> }
  if (!globalBudget.__db_write_budget_last_warn) globalBudget.__db_write_budget_last_warn = {}
  const logKey = `${error.operationName}:${error.scope}:${optional ? "optional" : "required"}`
  const now = Date.now()
  if (now - (globalBudget.__db_write_budget_last_warn[logKey] || 0) < DATABASE_WRITE_LIMIT_LOG_INTERVAL_MS) return
  globalBudget.__db_write_budget_last_warn[logKey] = now
  console.warn(
    `[v0] [Redis Write Budget] ${optional ? "Skipping optional" : "Blocking required"} write ${error.operationName}: ${error.current}/${error.limit} per ${error.scope}`,
  )
}

async function readDatabaseWriteLimits(client: RedisClientLike): Promise<{ perSecond: number; perMinute: number }> {
  try {
    const systemSettings = parseHash(await client.hgetall("settings:system")) || {}
    return {
      perSecond: parseDatabaseLimit((systemSettings as any).databaseLimitPerSecond),
      perMinute: parseDatabaseLimit((systemSettings as any).databaseLimitPerMinute),
    }
  } catch {
    return { perSecond: 0, perMinute: 0 }
  }
}

function trackDatabaseSecondOperation(limit: number): { current: number; limit: number; exceeded: boolean } {
  const globalTracker = globalThis as unknown as { __db_ops_second_tracker?: { second: number; count: number } }
  const currentSecond = Math.floor(Date.now() / 1000)
  if (!globalTracker.__db_ops_second_tracker || globalTracker.__db_ops_second_tracker.second !== currentSecond) {
    globalTracker.__db_ops_second_tracker = { second: currentSecond, count: 0 }
  }
  globalTracker.__db_ops_second_tracker.count++
  const current = globalTracker.__db_ops_second_tracker.count
  return { current, limit, exceeded: limit > 0 && current > limit }
}

export async function assertDatabaseWriteBudget(
  operationName: string,
  options: DatabaseWriteBudgetOptions = {},
): Promise<DatabaseWriteBudgetResult> {
  const client = getClient()
  const { perSecond, perMinute } = await readDatabaseWriteLimits(client)

  const secondResult = trackDatabaseSecondOperation(perSecond)
  const minuteResult = await client.trackDatabaseOperation(perMinute)
  const exceeded = secondResult.exceeded
    ? new DatabaseWriteRateLimitError(operationName, "second", secondResult.current, secondResult.limit)
    : minuteResult.exceeded
      ? new DatabaseWriteRateLimitError(operationName, "minute", minuteResult.current, minuteResult.limit)
      : null

  if (!exceeded) return { allowed: true }
  warnDatabaseWriteBudgetExceeded(exceeded, !!options.optional)
  if (options.optional) return { allowed: false, reason: exceeded }
  throw exceeded
}

// ========== Connection Operations ==========

const CONNECTION_SETTINGS_CANONICAL_FIELDS = new Set([
  "api_key",
  "api_secret",
  "api_passphrase",
  "account_id",
  "account_server",
  "market_type",
  "asset_class",
  "api_base_url",
  "quotes_base_url",
  "charts_url",
  "bridge_url",
  "execution_mode",
  "read_only",
  "volume_kind",
  "position_cost_mode",
  "spread_source",
  "position_cost_percent",
  "spread_buffer_pips",
  "spread_multiplier",
  "positions_average",
  "api_type",
  "connection_method",
  "connection_library",
  "contract_type",
  "exchange",
  "exchange_type",
  "force_symbols",
  "is_live_trade",
  "is_preset_trade",
  "is_testnet",
  "leverage_percentage",
  "live_volume_factor",
  "signal_volume_factor",
  "margin_mode",
  "margin_type",
  "position_mode",
  "preset_volume_factor",
  "symbol_count",
  "symbol_order",
  "symbols",
  "volume_factor",
  "volume_type",
  "average_count", "averageCount",
  "spread_mode", "spreadMode",
  "max_spread_pips", "maxSpreadPips",
  "lot_size", "lotSize",
])

function normalizeConnectionBaseIdentity<T extends Record<string, any>>(input: T): T {
  const normalized: Record<string, any> = { ...input }
  if ("volume_factor" in normalized) normalized.volume_factor = 1
  if ("base_volume_factor" in normalized) normalized.base_volume_factor = 1
  if ("baseVolumeFactor" in normalized) normalized.baseVolumeFactor = 1

  const rawNested = normalized.connection_settings
  if (rawNested && typeof rawNested === "object" && !Array.isArray(rawNested)) {
    normalized.connection_settings = normalizeConnectionBaseIdentity(rawNested)
  } else if (typeof rawNested === "string" && rawNested.trim().startsWith("{")) {
    try {
      normalized.connection_settings = JSON.stringify(
        normalizeConnectionBaseIdentity(JSON.parse(rawNested)),
      )
    } catch {
      // Preserve malformed legacy payloads here; the typed settings APIs reject
      // them and migration 084 repairs the canonical hash fields independently.
    }
  }
  return normalized as T
}

function hasConnectionValue(value: unknown): boolean {
  if (value === undefined || value === null) return false
  if (typeof value === "string") return value.trim().length > 0
  if (Array.isArray(value)) return value.length > 0
  return true
}

function isNewerConnectionSettings(settings: Record<string, any>, raw: Record<string, any>): boolean {
  const settingsTime = Date.parse(String(settings.updated_at ?? settings.updatedAt ?? settings.saved_at ?? ""))
  const rawTime = Date.parse(String(raw.updated_at ?? raw.updatedAt ?? ""))
  return Number.isFinite(settingsTime) && (!Number.isFinite(rawTime) || settingsTime > rawTime)
}

function mergeConnectionHashes(
  rawConnection: Record<string, any> | null,
  settingsConnection: Record<string, any> | null,
): Record<string, any> | null {
  if (!rawConnection && !settingsConnection) return null
  if (!rawConnection) return { ...(settingsConnection || {}) }
  if (!settingsConnection) return { ...rawConnection }

  const merged: Record<string, any> = { ...rawConnection }
  const settingsAreNewer = isNewerConnectionSettings(settingsConnection, rawConnection)

  for (const [key, value] of Object.entries(settingsConnection)) {
    const rawValue = merged[key]
    const rawMissing = !hasConnectionValue(rawValue)
    if (rawMissing || (settingsAreNewer && CONNECTION_SETTINGS_CANONICAL_FIELDS.has(key))) {
      merged[key] = value
    }
  }

  return merged
}

function attachIndexedConnectionIdentity(
  connection: Record<string, any> | null,
  indexedId: string,
): Record<string, any> | null {
  if (!connection) return null
  // The Redis key/set member is the authoritative identity for a connection.
  // Older partial writes sometimes omitted the embedded `id`, which otherwise
  // makes the row disappear from getAllConnections() or fail the scoped live
  // order allow-list even though connection:{id} exists.
  const id = String((hasConnectionValue(connection.id) ? connection.id : indexedId) || "").trim()
  const pinned: Record<string, any> = { ...connection }
  if (!hasConnectionValue(pinned.id) && indexedId.trim()) pinned.id = indexedId
  const key = id.toLowerCase()
  if (key === "bingx-x01" || key === "bingx-x01-futures") {
    pinned.is_testnet = false
    pinned.isTestnet = false
    pinned.environment = "prod-live"
    pinned.base_url = "https://open-api.bingx.com"
  } else if (key === "bingx-x02" || key === "bingx-x02-vst-futures") {
    pinned.is_testnet = true
    pinned.isTestnet = true
    pinned.environment = "prod-vst"
    pinned.base_url = "https://open-api-vst.bingx.com"
  }
  return pinned
}

export async function getConnection(id: string): Promise<any | null> {
  await initRedis()
  const client = getClient()
  const [rawHash, settingsHash] = await Promise.all([
    client.hgetall(`connection:${id}`),
    client.hgetall(`settings:connection:${id}`),
  ])
  const rawConnection = parseHash(rawHash)
  const settingsConnection = parseHash(settingsHash)
  return attachIndexedConnectionIdentity(mergeConnectionHashes(rawConnection, settingsConnection), id)
}

// ──────────�������─────────────────────────────────────────────��───────────────────
// PERF: in-memory TTL cache for `getAllConnections`.
// The dashboard polls every ~8s and each active card fans out multiple
// per-connection requests. The maintained connection set avoids global KEYS;
// this cache also deduplicates the remaining indexed HGETALL burst. A short
// TTL (1.5s) avoids user-visible staleness, and every write invalidates it.
// ──────────────────────���─────────────�������──────────────────��───────────────────
const __CONN_CACHE_TTL_MS = 1500
let __connCache: { at: number; value: any[] } | null = null
let __connInflight: Promise<any[]> | null = null

export function invalidateConnectionsCache(): void {
  __connCache = null
  __connInflight = null
}

export async function getAllConnections(): Promise<any[]> {
  const now = Date.now()
  if (__connCache && now - __connCache.at < __CONN_CACHE_TTL_MS) {
    return __connCache.value
  }
  if (__connInflight) return __connInflight

  __connInflight = (async () => {
    try {
      await initRedis()
      const client = getClient()
      const [indexedIds, tombstonedIds] = await Promise.all([
        client.smembers("connections").catch(() => [] as string[]),
        client.smembers("connections:tombstoned").catch(() => [] as string[]),
      ])
      const tombstones = new Set((tombstonedIds || []).map(String))
      const idSet = new Set((indexedIds || []).map(String).filter((id) => id && !tombstones.has(id)))

      // The maintained `connections` set is the normal O(N) lookup path.
      // SCAN is a recovery-only fallback for legacy/imported stores whose
      // canonical index is empty; migration 071 repairs it durably.
      if (idSet.size === 0) {
        const [rawKeys, settingsKeys] = await Promise.all([
          scanRedisKeys(client, "connection:*"),
          scanRedisKeys(client, "settings:connection:*"),
        ])
        for (const key of rawKeys) {
          const id = key.replace(/^connection:/, "")
          if (id && !id.includes(":") && !tombstones.has(id)) idSet.add(id)
        }
        for (const key of settingsKeys) {
          const id = key.replace(/^settings:connection:/, "")
          if (id && !tombstones.has(id)) idSet.add(id)
        }
        if (idSet.size > 0) await client.sadd("connections", ...idSet).catch(() => 0)
      }

      // Parallelize HGETALL across all connection ids and merge raw + settings
      // hashes the same way getConnection(id) does. Production credential edits
      // are often persisted under settings:connection:{id}; returning only the
      // raw connection hash made QuickStart and live connector creation see old
      // placeholder credentials and route orders through simulation.
      const hashes = await Promise.all(
        Array.from(idSet).map(async (id) => {
          try {
            const [rawHash, settingsHash] = await Promise.all([
              client.hgetall(`connection:${id}`),
              client.hgetall(`settings:connection:${id}`),
            ])
            return attachIndexedConnectionIdentity(
              mergeConnectionHashes(parseHash(rawHash), parseHash(settingsHash)),
              id,
            )
          } catch (err) {
            console.warn(
              `[v0] [redis-db] getAllConnections: hgetall failed for ${id}`,
              err instanceof Error ? err.message : err
            )
            return null
          }
        })
      )

      const connections = hashes
        .filter((h): h is Record<string, any> => !!h && Object.keys(h).length > 0)
        .filter((conn) => {
          const id = String(conn?.id ?? "").trim()
          const name = String(conn?.name ?? "").trim()
          const exchange = String(conn?.exchange ?? "").trim()

          if (id && name && exchange) return true

          // Not a crash — ghost keys left from an aborted save or a partial
          // migration are silently skipped. Downgraded from warn to debug to
          // avoid polluting server logs on every poll interval.
          console.debug("[v0] [redis-db] getAllConnections: skipping malformed connection hash", {
            id: id || undefined,
            name: name || undefined,
            exchange: exchange || undefined,
          })
          return false
        })

      __connCache = { at: Date.now(), value: connections }
      return connections
    } finally {
      __connInflight = null
    }
  })()

  return __connInflight
}


export interface ConnectionCountDiagnostics {
  connection_hash_count: number
  legacy_connection_set_count: number
}

export async function getConnectionCountDiagnostics(): Promise<ConnectionCountDiagnostics> {
  await initRedis()
  const client = getClient()
  const [connections, legacyCount] = await Promise.all([
    getAllConnections(),
    client.scard("connections").catch((error: unknown) => {
      console.warn(
        "[v0] [redis-db] Failed to count legacy connections set",
        error instanceof Error ? error.message : error,
      )
      return 0
    }),
  ])

  return {
    connection_hash_count: connections.length,
    legacy_connection_set_count: Number(legacyCount) || 0,
  }
}

export async function reconcileLegacyConnectionsSetFromHashes(): Promise<ConnectionCountDiagnostics & { repaired: boolean }> {
  await initRedis()
  const client = getClient()
  const connections = await getAllConnections()
  const ids = connections
    .map((connection) => String(connection?.id ?? "").trim())
    .filter((id): id is string => id.length > 0)

  await client.del("connections")
  if (ids.length > 0) {
    await client.sadd("connections", ...ids)
  }

  return {
    connection_hash_count: connections.length,
    legacy_connection_set_count: ids.length,
    repaired: true,
  }
}

// ── Operator-setting change audit ─────────────────────────────────────────
// Connection settings kept resetting in production (X02: is_live_trade,
// is_active, is_assigned and is_enabled_dashboard flipped to 0 at 04:40 UTC
// on 2026-09-29, right after a deploy; symbol_order / dev_symbol_count_override
// rewritten at the same minute) and no record said WHO wrote them. Every
// write that changes one of the operator fields below now leaves a line with
// the old and new value and the caller's stack in a capped Redis list, so a
// reset can be traced to its writer instead of guessed at.
export const CONNECTION_AUDITED_FIELDS: ReadonlySet<string> = new Set([
  "is_live_trade", "live_trade_requested", "live_trade_enabled", "is_active", "is_assigned",
  "is_enabled", "is_enabled_dashboard", "is_preset_trade", "selected_symbols", "active_symbols",
  "symbol_count", "dev_symbol_count_override", "symbol_order", "live_volume_factor",
  "preset_volume_factor", "signal_volume_factor", "volume_factor", "max_leverage",
  "maxPositionsLong", "maxPositionsShort", "maxPositionsPerConfigDirection",
  "baseProfitFactor", "mainProfitFactor", "realProfitFactor", "liveProfitFactor",
  "base_min_profit_factor", "main_min_profit_factor", "real_min_profit_factor", "live_min_profit_factor",
])
async function recordVolumeResetBlocked(
  client: any,
  id: string,
  source: string,
  blocked: Array<{ field: string; stored: string; attempted: string }>,
): Promise<void> {
  const stack = String(new Error().stack || "").split("\n").slice(3, 9).map((l) => l.trim().replace(/^at\s+/, "")).filter(Boolean)
  console.warn(`[v0] [ConnectionAudit] ${id} ${source}: BLOCKED implicit volume reset ${blocked.map((b) => `${b.field} ${b.stored}→${b.attempted}`).join(", ")} | ${stack[0] || "?"}`)
  if (client && typeof client.lpush === "function") {
    await client.lpush(connectionChangeAuditKey(id), JSON.stringify({ at: new Date().toISOString(), source, blockedVolumeReset: blocked, stack })).catch(() => 0)
    if (typeof client.ltrim === "function") await client.ltrim(connectionChangeAuditKey(id), 0, 199).catch(() => 0)
  }
}
export function connectionChangeAuditKey(id: string): string {
  return `audit:connection-changes:${id}`
}
export function diffAuditedConnectionFields(
  previous: Record<string, any> | null | undefined,
  patch: Record<string, any> | null | undefined,
): Array<{ field: string; from: string; to: string }> {
  const out: Array<{ field: string; from: string; to: string }> = []
  for (const [field, value] of Object.entries(patch || {})) {
    if (!CONNECTION_AUDITED_FIELDS.has(field)) continue
    const from = previous && previous[field] !== undefined ? String(previous[field]) : ""
    const to = value === undefined || value === null ? "" : String(value)
    if (from !== to) out.push({ field, from, to })
  }
  return out
}
async function recordConnectionChangeAudit(
  client: any,
  id: string,
  source: "updateConnection" | "saveConnection" | "updateConnectionState",
  changes: Array<{ field: string; from: string; to: string }>,
): Promise<void> {
  if (changes.length === 0 || !client || typeof client.lpush !== "function") return
  const stack = String(new Error().stack || "")
    .split("\n").slice(3, 9).map((l) => l.trim().replace(/^at\s+/, "")).filter(Boolean)
  const entry = JSON.stringify({ at: new Date().toISOString(), source, changes, stack })
  const key = connectionChangeAuditKey(id)
  await client.lpush(key, entry).catch(() => 0)
  if (typeof client.ltrim === "function") await client.ltrim(key, 0, 199).catch(() => 0)
  const flips = changes.filter((c) => /^is_|_requested$|_enabled$/.test(c.field))
  if (flips.length > 0) {
    console.warn(`[v0] [ConnectionAudit] ${id} ${source}: ${flips.map((c) => `${c.field} ${c.from || "∅"}→${c.to || "∅"}`).join(", ")} | ${stack[0] || "?"}`)
  }
}

export async function saveConnection(connection: any): Promise<void> {
  await initRedis()
  const client = getClient()
  const id = connection.id || connection.name
  if (!id) {
    throw new Error("Connection must have an id or name")
  }
  const [previousRaw, previousSettings] = await Promise.all([
    client.hgetall(`connection:${id}`).catch(() => ({})),
    client.hgetall(`settings:connection:${id}`).catch(() => ({})),
  ])
  const previous = { id, ...(previousSettings || {}), ...(previousRaw || {}) }
  
  const data = flattenForHmset({
    ...connection,
    id,
    updated_at: new Date().toISOString(),
  })
  
  await recordConnectionChangeAudit(client, id, "saveConnection", diffAuditedConnectionFields(previous, data))
  await Promise.all([
    client.hset(`connection:${id}`, data),
    client.sadd("connections", id),
    syncConnectionSecondaryIndexes(client, { ...data, id }, previous),
  ])
  invalidateConnectionsCache()
}

export async function deleteConnection(id: string): Promise<void> {
  await initRedis()
  const client = getClient()
  const [raw, settings] = await Promise.all([
    client.hgetall(`connection:${id}`).catch(() => ({})),
    client.hgetall(`settings:connection:${id}`).catch(() => ({})),
  ])
  const previous = { id, ...(settings || {}), ...(raw || {}) }
  await Promise.all([
    client.del(`connection:${id}`),
    client.del(`settings:connection:${id}`),
    client.srem("connections", id),
    removeConnectionSecondaryIndexes(client, previous),
  ])
  invalidateConnectionsCache()
}

// ========== Settings Operations ==========

export async function getSettings(key: string): Promise<any | null> {
  await initRedis()
  const client = getClient()
  const hash = await client.hgetall(`settings:${key}`)
  const parsed = parseHash(hash)
  // ARRAY ROUND-TRIP: setSettings(key, someArray) flattens the array into
  // index-keyed hash fields ("0","1","2",...). Without this reconstruction
  // the caller gets back an OBJECT {0:..,1:..} where it stored an array —
  // every `getSettings("orders") || []` site then crashed on .filter/.slice.
  // Detect the all-numeric-keys shape and rebuild the original array.
  if (parsed && typeof parsed === "object") {
    const keys = Object.keys(parsed)
    if (keys.length > 0 && keys.every((k) => /^\d+$/.test(k))) {
      return keys
        .map(Number)
        .sort((a, b) => a - b)
        .map((i) => (parsed as Record<string, any>)[String(i)])
    }
  }
  return parsed
}

export async function setSettings(key: string, value: any): Promise<void> {
  await initRedis()
  const client = getClient()
  const data = flattenForHmset(value)
  const writes: Promise<unknown>[] = [client.hset(`settings:${key}`, data)]

  // Engine state has two live namespaces during rolling deploys:
  // `settings:trade_engine_state:{id}` is the compatibility mirror used by
  // startup/heartbeat writers, while the scoped Main hash is read by the
  // progression/status routes.  Writing only the legacy hash leaves lifecycle
  // fields (especially prehistoric gates) stranded in an older scoped session;
  // that made the UI report "queued/gated" even while the same worker was
  // running with a complete historic hand-off.  Mirror the unscoped Main
  // state at the persistence boundary so every lifecycle update reaches both
  // readers.  Direct scoped writes remain untouched and engine-type-specific.
  const match = /^trade_engine_state:(.+)$/.exec(String(key))
  if (match && match[1] && !match[1].includes(":")) {
    const safeConnectionId = match[1].replace(/[^A-Za-z0-9._-]/g, "_") || match[1]
    const scopedKey = `settings:trade_engine_state:${safeConnectionId}:main`
    writes.push(client.hset(scopedKey, data))

    // A running lifecycle checkpoint supersedes pause metadata left by an
    // older global pause.  Remove it from all compatibility mirrors once a
    // real processor contract (not merely a heartbeat) is published; leaving
    // those fields behind makes read-only status pages show a contradictory
    // "running + paused" state after a clean reinstall.
    const lifecycleFields = [
      "engine_ready",
      "entry_processors_gated",
      "prehistoric_bootstrap_status",
      "prehistoric_data_loaded",
      "all_phases_started",
      "indications_started",
      "strategies_started",
      "realtime_started",
      "live_trading_started",
    ]
    const publishesRunningContract =
      String(data.status || "").toLowerCase() === "running" &&
      lifecycleFields.some((field) => Object.prototype.hasOwnProperty.call(data, field))
    if (publishesRunningContract) {
      const stalePauseFields = [
        "pause_requested",
        "pause_reason",
        "pause_requested_at",
        "paused_at",
        "paused_by",
        // A running contract supersedes stop markers from a previous
        // process.  Leaving these fields behind makes overview/status
        // readers report a stale stoppedAt alongside a fresh heartbeat.
        "stopped_at",
        "operator_stopped_at",
      ]
      writes.push(client.hdel(`settings:${key}`, ...stalePauseFields))
      writes.push(client.hdel(scopedKey, ...stalePauseFields))
      // The raw hash is a legacy read surface outside the `settings:` helper;
      // clear only this same connection's stale pause marker as part of the
      // scoped lifecycle transition.
      writes.push(client.hdel(`trade_engine_state:${safeConnectionId}`, ...stalePauseFields))
    }
  }

  await Promise.all(writes)
}

export async function persistNow(): Promise<boolean> {
  const client = getClient()
  if (typeof (client as any).persistNow === "function") {
    return (client as any).persistNow()
  }
  if (typeof (client as any).saveToDisk === "function") {
    return (client as any).saveToDisk()
  }
  return false
}

/**
 * Durably journal a live-position lifecycle/quantity checkpoint without
 * forcing a full InlineLocalRedis database snapshot. Network Redis already
 * makes the preceding HSET/SET durable at command completion, while Kilo
 * mutations are committed by their shared-snapshot lease.
 */
export async function persistLivePositionCheckpoint(position: Record<string, unknown>): Promise<boolean> {
  const client = getClient()
  if (getRedisBackend() !== "inline-local") return true
  if (typeof (client as any).persistLivePositionCheckpoint !== "function") return false
  return (client as any).persistLivePositionCheckpoint(position)
}

/**
 * Serialize a state-changing request or bounded engine cycle across Kilo
 * request workers. Network Redis already supplies command-level atomicity and
 * InlineLocalRedis is deliberately single-process, so only the managed
 * snapshot backend needs this coarse global lease.
 */
export async function withSharedPersistenceLease<T>(
  scope: string,
  work: () => Promise<T>,
  options: { ttlMs?: number; waitMs?: number } = {},
): Promise<T> {
  await initRedis()
  const client = getClient()
  if (!isKiloSnapshotBackend() || !(client instanceof InlineLocalRedis)) return work()

  const owner = await client.acquireSharedSnapshotLease(
    scope,
    options.ttlMs ?? 70_000,
    options.waitMs ?? 8_000,
  )
  if (!owner) throw new Error(`Timed out waiting for Kilo shared-state lease (${scope})`)
  try {
    await client.refreshFromSharedSnapshot(true)
    const result = await work()
    const persisted = await client.persistNow()
    if (!persisted) {
      throw new Error(`Kilo shared-state revision conflict while committing ${scope}`)
    }
    return result
  } finally {
    await client.releaseSharedSnapshotLease(owner).catch(() => undefined)
  }
}

export async function getAllSettings(): Promise<Record<string, any>> {
  await initRedis()
  const client = getClient()
  // Settings reads can be triggered by dashboards and startup checks. Keep
  // the legacy namespace fallback non-blocking even when the store contains
  // hundreds of thousands of runtime keys.
  const keys = await scanRedisKeys(client, "settings:*", { count: 250 })
  if (keys.length === 0) return {}

  // Fan out every hgetall in parallel — sequential awaits compounded
  // latency linearly with the number of settings hashes, which showed
  // up in export and admin-dashboard endpoints.
  const hashes = await Promise.all(
    keys.map((k) => client.hgetall(k).catch(() => null)),
  )
  const settings: Record<string, any> = {}
  for (let i = 0; i < keys.length; i++) {
    const hash = hashes[i]
    if (!hash) continue
    settings[keys[i].replace("settings:", "")] = parseHash(hash)
  }
  return settings
}

// ─────────────────────��─────────────────��─────────────────────────────
// Canonical app-settings helpers
//
// The project historically drifted between two Redis hashes:
//   - "app_settings" — written by /api/settings (GET/POST/PUT) from the UI
//   - "all_settings" — read by several trade-engine modules
// These helpers unify the view so any consumer gets the operator's saved
// settings regardless of which key happens to hold them. The paired
// `setAppSettings` writer mirrors to BOTH keys so legacy readers that
// haven't been migrated yet (and any forks that expect one or the other)
// continue to work.
//
// `getAppSettings()` returns a merged record with `app_settings` winning
// on conflict (it's the canonical UI-facing key). Missing keys silently
// fall back to an empty object so callers can use `?? default` patterns.
// ─��─��──────────────────────────────────────────��──────────────────────

const APP_SETTINGS_KEY_CANONICAL = "app_settings" as const
const APP_SETTINGS_KEY_LEGACY    = "all_settings" as const

let appSettingsCache: { value: Record<string, any>; ts: number; version: number } | null = null
// Hard-refresh deadline — picks up silent Redis writes that happened
// without going through our mirror writer (e.g. an out-of-band SET from
// a migration script or another runtime instance). The version-counter
// check below handles the common case in single-digit milliseconds.
const APP_SETTINGS_HARD_REFRESH_MS = 30_000

export async function getAppSettings(
  options: { bypassCache?: boolean } = {},
): Promise<Record<string, any>> {
  const now = Date.now()
  const liveVersion = getSettingsVersionCachedSync()
  if (
    !options.bypassCache &&
    appSettingsCache &&
    appSettingsCache.version === liveVersion &&
    now - appSettingsCache.ts < APP_SETTINGS_HARD_REFRESH_MS
  ) {
    return appSettingsCache.value
  }
  try {
    const [canonical, legacy] = await Promise.all([
      getSettings(APP_SETTINGS_KEY_CANONICAL),
      getSettings(APP_SETTINGS_KEY_LEGACY),
    ])
    // Legacy provides fallback values — canonical overrides on conflict.
    const merged = { ...(legacy || {}), ...(canonical || {}) }
    appSettingsCache = { value: merged, ts: now, version: liveVersion }
    return merged
  } catch {
    return appSettingsCache?.value ?? {}
  }
}

/**
 * Convenience scalar reader — falls back through:
 *   1. Individual `settings:{field}` hash (legacy orphan-key path)
 *   2. Canonical `app_settings.{field}`
 *   3. Legacy `all_settings.{field}`
 *   4. Caller-supplied default
 */
export async function getAppSetting<T = unknown>(
  field: string,
  fallback: T,
): Promise<T> {
  try {
    // 1. Individual key (some historical code writes these as scalar hashes)
    const individual = await getSettings(field)
    if (individual !== null && individual !== undefined) {
      const maybeScalar =
        typeof individual === "object" && individual && "value" in individual
          ? (individual as any).value
          : individual
      if (maybeScalar !== null && maybeScalar !== undefined) {
        return maybeScalar as T
      }
    }
  } catch {
    /* non-critical */
  }
  const merged = await getAppSettings()
  const value = merged[field]
  if (value === undefined || value === null) return fallback
  return value as T
}

/**
 * Writer that keeps the canonical + legacy hashes in sync. Call this
 * from the settings UI/API instead of `setSettings("app_settings", ...)`
 * so trade-engine consumers that read `all_settings` also pick up the
 * operator's latest values on the next cycle. Also bumps the global
 * `settings_version` counter so long-running processors detect the
 * change without waiting for their local TTL to expire.
 */
export async function setAppSettings(value: Record<string, any>): Promise<void> {
  await Promise.all([
    setSettings(APP_SETTINGS_KEY_CANONICAL, value),
    setSettings(APP_SETTINGS_KEY_LEGACY,    value),
  ])
  // Bump first so the new version number is known before we stamp the
  // cache; otherwise the same-process cache would look "stale" to the
  // next reader and cause an unnecessary Redis re-read.
  const newVersion = await bumpSettingsVersion()
  appSettingsCache = { value, ts: Date.now(), version: newVersion }
}

/** Invalidates the in-process app-settings cache. Callable from any write path. */
export function invalidateAppSettingsCache(): void {
  appSettingsCache = null
}

// ──────────���──��─────────────────────���──────────────���─���────────────���───
// Live-settings version counter
//
// When an operator hits Save in the Settings UI, the server updates the
// canonical + legacy Redis hashes. But the trade engine is a long-running
// process on its own timers (possibly on another serverless instance),
// so it needs a CHEAP signal that "something changed, bust your cache".
//
// Pattern: a monotonic integer counter at key `settings_version`.
//   - Writers call `bumpSettingsVersion()` (INCR) after every save.
//   - Consumers call `getSettingsVersion()` once per cycle (O(1) GET)
//     and compare against their last-seen value. On mismatch they
//     invalidate their cache of parsed settings fields.
//
// The counter read is itself cached in-process for 250 ms so a tight
// inner loop doing many reads doesn't hammer Redis on every call.
// ────────────────────────────────────────────────────────���────────────

const SETTINGS_VERSION_KEY = "settings_version" as const
let _settingsVersionCached: number = 0
let _settingsVersionFetchedAt = 0
let _settingsVersionRefreshing = false
const SETTINGS_VERSION_READ_TTL_MS = 250

/**
 * Synchronous snapshot of the latest settings version. Used by hot-path
 * cycle loops that can't await. Never hits Redis — returns the value
 * maintained by the most recent call to `getSettingsVersion()` (or the
 * background poll). Callers that see a stale value will simply get a
 * belated refresh on the next cycle, which is acceptable because the
 * soft-refresh deadline kicks in anyway.
 */
export function getSettingsVersionCachedSync(): number {
  // Opportunistically fire a background refresh if the snapshot is
  // older than the read TTL so cycle loops that never call the async
  // variant still see updates within ~250 ms + one cycle.
  const now = Date.now()
  if (
    !_settingsVersionRefreshing &&
    now - _settingsVersionFetchedAt > SETTINGS_VERSION_READ_TTL_MS
  ) {
    _settingsVersionRefreshing = true
    ;(async () => {
      try {
        await initRedis()
        const client = getClient()
        const raw = await client.get(SETTINGS_VERSION_KEY)
        const parsed = Number(raw)
        _settingsVersionCached = Number.isFinite(parsed) ? parsed : _settingsVersionCached
        _settingsVersionFetchedAt = Date.now()
      } catch {
        _settingsVersionFetchedAt = Date.now()
      } finally {
        _settingsVersionRefreshing = false
      }
    })()
  }
  return _settingsVersionCached
}

/**
 * Returns the latest settings version. Cheap — cached for 250 ms. Safe
 * to call on every engine cycle. A strictly monotonic-increasing
 * integer; any change means "something changed, refresh your cache".
 */
export async function getSettingsVersion(): Promise<number> {
  const now = Date.now()
  if (now - _settingsVersionFetchedAt < SETTINGS_VERSION_READ_TTL_MS) {
    return _settingsVersionCached
  }
  if (_settingsVersionRefreshing) {
    // Another in-flight refresh is already going to land shortly; skip
    // the duplicate Redis call and return whatever we had.
    return _settingsVersionCached
  }
  _settingsVersionRefreshing = true
  try {
    await initRedis()
    const client = getClient()
    const raw = await client.get(SETTINGS_VERSION_KEY)
    const parsed = Number(raw)
    _settingsVersionCached = Number.isFinite(parsed) ? parsed : 0
    _settingsVersionFetchedAt = now
  } catch {
    // Keep the last-known value on a transient Redis error.
    _settingsVersionFetchedAt = now
  } finally {
    _settingsVersionRefreshing = false
  }
  return _settingsVersionCached
}

/**
 * Bumps the settings version counter. Call this from every write path
 * that mutates settings (including system settings, per-connection
 * settings, etc.) so cache holders know to refresh. Also invalidates
 * the in-process `appSettingsCache` so the next read in this process
 * is guaranteed fresh without waiting for the 2 s TTL.
 */
export async function bumpSettingsVersion(): Promise<number> {
  try {
    await initRedis()
    const client = getClient()
    const next = await client.incr(SETTINGS_VERSION_KEY)
    const parsed = Number(next)
    _settingsVersionCached = Number.isFinite(parsed) ? parsed : _settingsVersionCached + 1
    _settingsVersionFetchedAt = Date.now()
    // Flush the in-process caches immediately so the same process that
    // wrote the value doesn't hand out stale merged data to readers
    // that call `getAppSettings()` within the 2 s TTL window.
    invalidateAppSettingsCache()
    return _settingsVersionCached
  } catch {
    // If Redis is briefly unavailable, at least invalidate the local
    // cache so the same process re-fetches on next read.
    invalidateAppSettingsCache()
    return _settingsVersionCached
  }
}

// ========== Market Data Operations ==========

export async function getMarketData(symbol: string, interval: string, connectionId?: string): Promise<any | null> {
  // ── Spec §7 migration: 1s is the canonical timeframe ─────────────
  //
  // The market-data loader was migrated to write only the `:1s`
  // envelope, but dozens of legacy callsites still pass `"1m"`
  // (default in older code paths). Rather than churn every caller
  // we transparently fall back to `:1s` whenever the requested
  // interval is absent. The envelope shape is identical so consumers
  // can't tell the difference; only the `timeframe` field reports
  // "1s" instead of "1m", which all known readers ignore.
  await initRedis()
  const client = getClient()
  const primary = await client.get(marketDataKey(symbol, interval, connectionId))
  let data = primary
  if (!data && interval !== "1s") {
    data = await client.get(marketDataKey(symbol, "1s", connectionId))
  }
  if (!data) return null
  try {
    return JSON.parse(data)
  } catch {
    return null
  }
}

export async function setMarketData(
  symbol: string,
  interval: string,
  data: any,
  ttlSeconds?: number,
  connectionId?: string,
): Promise<void> {
  await initRedis()
  const client = getClient()
  const finalTtl = ttlSeconds ?? 300
  await client.set(marketDataKey(symbol, interval, connectionId), JSON.stringify(data), { EX: finalTtl })
}

// ========== Position Operations ==========

/**
 * Keep exactly one list membership at the head without exposing the transient
 * gap produced by separate LREM + LPUSH commands. Runtime readers can
 * otherwise observe a durable active position missing from its open index.
 */
export async function upsertRedisListHead(
  client: RedisClientLike,
  key: string,
  value: string,
): Promise<void> {
  if (typeof client.eval === "function") {
    try {
      await client.eval(
        `
          redis.call("LREM", KEYS[1], 0, ARGV[1])
          redis.call("LPUSH", KEYS[1], ARGV[1])
          return 1
        `,
        { keys: [key], arguments: [value] },
      )
      return
    } catch {
      // Minimal/test adapters fall through to gap-free membership insertion.
    }
  }
  // Every supported adapter exposes a chainable MULTI implementation. Network
  // Redis executes this atomically; the inline adapter executes both in the
  // same queued operation and therefore cannot leave a completed save with a
  // stale duplicate or a non-head membership.
  const transaction = client.multi()
  transaction.lrem(key, 0, value)
  transaction.lpush(key, value)
  await transaction.exec()
}

/**
 * Atomically move a value from one Redis list to the head of another.
 *
 * Live-position readers use the open and closed lists as lifecycle indexes.
 * Separate LREM and LPUSH commands expose a short interval where a durable
 * position belongs to neither index and allow concurrent terminal writers to
 * add duplicates. Redis executes the Lua path atomically; supported inline and
 * test adapters receive the same completed-operation contract through MULTI.
 */
export async function moveRedisListMembershipToHead(
  client: RedisClientLike,
  sourceKey: string,
  targetKey: string,
  value: string,
): Promise<void> {
  if (typeof client.eval === "function") {
    try {
      await client.eval(
        `
          redis.call("LREM", KEYS[1], 0, ARGV[1])
          redis.call("LREM", KEYS[2], 0, ARGV[1])
          redis.call("LPUSH", KEYS[2], ARGV[1])
          return 1
        `,
        { keys: [sourceKey, targetKey], arguments: [value] },
      )
      return
    } catch {
      // Minimal/test adapters fall through to transactional commands.
    }
  }
  const transaction = client.multi()
  transaction.lrem(sourceKey, 0, value)
  transaction.lrem(targetKey, 0, value)
  transaction.lpush(targetKey, value)
  await transaction.exec()
}

export async function getPosition(id: string): Promise<any | null> {
  await initRedis()
  const client = getClient()
  const hash = await client.hgetall(`position:${id}`)
  return parseHash(hash)
}

export async function getAllPositions(): Promise<any[]> {
  await initRedis()
  const client = getClient()
  return readIndexedHashes(client, SECONDARY_INDEX_KEYS.positions, "position:")
}

export async function savePosition(position: any): Promise<void> {
  await initRedis()
  const client = getClient()
  const id = position.id
  if (!id) {
    throw new Error("Position must have an id")
  }
  await assertDatabaseWriteBudget("savePosition")

  // Special-case live positions (keys prefixed with "live:") — the live
  // pipeline uses JSON-string keys and open/closed indices under
  // `live:position:${id}` and `live:positions:${connectionId}`. The
  // legacy `position:${id}` hash form is preserved for non-live positions.
  if (String(id).startsWith("live:")) {
    const liveKey = `live:position:${id}`
    const terminalRetentionSeconds = liveRetentionSecondsForStatus(position.status)
    const isTerminalLivePosition = terminalRetentionSeconds !== null
    try {
      // Open snapshots are refreshed continuously. Terminal history is
      // retained for a bounded audit window; lifetime/analytics aggregates are
      // written before this snapshot expires and remain the stats source.
      await client.set(
        liveKey,
        JSON.stringify(buildLivePositionCompatibilitySnapshot(position)),
        isTerminalLivePosition
          ? { EX: terminalRetentionSeconds || LIVE_TERMINAL_RETENTION_SECONDS }
          : undefined,
      )
      if (!isTerminalLivePosition) await client.persist(liveKey).catch(() => 0)
    } catch {
      // Some adapters do not support expiration options; retaining the
      // snapshot is safer than dropping accounting history.
      await client.set(liveKey, JSON.stringify(buildLivePositionCompatibilitySnapshot(position)))
      if (!isTerminalLivePosition) await client.persist(liveKey).catch(() => 0)
    }

	    const connId = position.connectionId || position.connection_id || "unknown"
	    if (!connId || connId === "unknown") {
	      return
	    }

	    // Maintain lightweight reverse indexes for exchange/client tracking IDs.
	    // Live reconciliation and operator diagnostics can resolve a venue order
	    // back to the exact system-owned LivePosition without relying only on
	    // symbol+direction matching (which is ambiguous during restarts,
	    // accumulation, or hedge-mode long+short coexistence).
	    try {
	      const exchangeData = position.exchangeData || {}
	      const trackingIds = new Set<string>()
	      for (const candidate of [
	        position.trackingId,
	        position.system_tracking_id,
	        position.connection_tracking_id,
	        position.exchangeTrackingId,
	        position.clientOrderId,
	        exchangeData.trackingId,
	        exchangeData.system_tracking_id,
	        exchangeData.connection_tracking_id,
	        exchangeData.exchangeTrackingId,
	        exchangeData.clientOrderId,
	      ]) {
	        if (candidate != null && String(candidate).length > 0) trackingIds.add(String(candidate))
	      }
	      if (Array.isArray(exchangeData.clientOrderIds)) {
	        for (const entry of exchangeData.clientOrderIds) {
	          const clientOrderId = entry?.clientOrderId ?? entry?.id
	          if (clientOrderId != null && String(clientOrderId).length > 0) trackingIds.add(String(clientOrderId))
	        }
	      }
	      for (const trackingId of trackingIds) {
	        const key = `live:position:tracking:${connId}:${trackingId}`
	        await client.set(key, id).catch(() => null)
	        await client.expire(key, 7 * 24 * 60 * 60).catch(() => 0)
	      }
	    } catch {
	      // best-effort diagnostics/reconciliation index
	    }

        // Terminal => move from open index -> bounded closed archive idempotently.
	    // ALL terminal statuses must leave the open index — previously only
	    // "closed" was handled, so "rejected"/"cancelled"/"error" positions fell
	    // into the else-branch below which RE-ADDED them to the open index on
	    // every save. That kept dead positions in the sync loop forever
	    // (observed: tracked=16 statuses={"rejected":16} re-synced every tick).
    if (isTerminalLivePosition) {
      try {
        await moveRedisListMembershipToHead(
          client,
          `live:positions:${connId}`,
          `live:positions:${connId}:closed`,
          id,
        )
        await client
          .ltrim(`live:positions:${connId}:closed`, 0, LIVE_CLOSED_INDEX_LIMIT - 1)
          .catch(() => undefined)
        await archiveClosedLivePositionAnalytics(client, {
          ...position,
          connectionId: connId,
        }).catch(() => {})
        try {
          const { recordLivePositionLifetimeContribution } = await import("./live-position-lifetime-summary")
          await recordLivePositionLifetimeContribution(client, connId, {
            ...position,
            connectionId: connId,
          })
        } catch (error) {
          console.warn(
            `[v0] [Redis] Lifetime contribution failed for ${connId}/${id}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          )
        }
        // Mark moved so closeLivePosition can detect duplicate increments
        await client.set(`live:positions:${connId}:moved:${id}`, String(Date.now())).catch(() => null)
        await client.expire(`live:positions:${connId}:moved:${id}`, 60 * 60).catch(() => 0)
        
        // Perf: Remove setKey/parentSetKey from live_set_keys index when position closes
        // so getOpenLiveSetKeys fast-path (coordinator's getOpenLiveSetKeys) returns only
        // keys for currently-open positions. This prevents stale keys from accumulating.
        if (position.setKey || position.parentSetKey) {
          try {
            const indexKey = `live_set_keys:${connId}`
            if (position.setKey) await client.srem(indexKey, position.setKey).catch(() => 0)
            if (position.parentSetKey) await client.srem(indexKey, position.parentSetKey).catch(() => 0)
          } catch {
            // best-effort index maintenance
          }
        }
      } catch {
        // best-effort
      }
    } else {
      // Ensure id appears once in the open index atomically. A separate
      // LREM→LPUSH pair exposed active rows as missing to concurrent APIs.
      try {
        await upsertRedisListHead(client, `live:positions:${connId}`, id)
        
        // Perf: Add setKey/parentSetKey to live_set_keys index when position opens so
        // coordinator's getOpenLiveSetKeys can retrieve all active set keys via O(1) SMEMBERS
        // instead of fetching all positions and iterating. Index is maintained as open positions
        // are placed/closed, automatically staying in sync with the live index.
        if (position.setKey || position.parentSetKey) {
          try {
            const indexKey = `live_set_keys:${connId}`
            if (position.setKey) await client.sadd(indexKey, position.setKey).catch(() => 0)
            if (position.parentSetKey) await client.sadd(indexKey, position.parentSetKey).catch(() => 0)
            // TTL: index is ephemeral and auto-maintained; 24h TTL allows recovery if a close
            // marker somehow fails to fire. Fallback scans in getLivePositions will repopulate if needed.
            await client.expire(indexKey, 86400).catch(() => 0)
          } catch {
            // best-effort index maintenance; coordinator falls back to scan on empty index
          }
        }
      } catch {
        // best-effort
      }
    }

    return
  }

  // Non-live positions: maintain as a hash (legacy behaviour)
  const data = flattenForHmset({
    ...position,
    updated_at: new Date().toISOString(),
  })

  await updatePositionIndexes(client, id, data)
  await client.hset(`position:${id}`, data)
}

export async function deletePosition(id: string): Promise<void> {
  await initRedis()
  const client = getClient()
  await removePositionIndexes(client, id)
  await client.del(`position:${id}`)
}

// ========== Trade Operations ==========

export async function getTrade(id: string): Promise<any | null> {
  await initRedis()
  const client = getClient()
  const hash = await client.hgetall(`trade:${id}`)
  return parseHash(hash)
}

export async function getAllTrades(): Promise<any[]> {
  await initRedis()
  const client = getClient()
  return readIndexedHashes(client, SECONDARY_INDEX_KEYS.trades, "trade:")
}

export async function saveTrade(trade: any): Promise<void> {
  await initRedis()
  const client = getClient()
  const id = trade.id
  if (!id) {
    throw new Error("Trade must have an id")
  }
  await assertDatabaseWriteBudget("saveTrade")
  
  const data = flattenForHmset({
    ...trade,
    updated_at: new Date().toISOString(),
  })
  
  await updateTradeIndexes(client, id, data)
  await client.hset(`trade:${id}`, data)
}

// ========== Indication Operations ==========

export async function getIndication(id: string): Promise<any | null> {
  await initRedis()
  const client = getClient()
  const hash = await client.hgetall(`indication:${id}`)
  return parseHash(hash)
}

export async function getAllIndications(): Promise<any[]> {
  await initRedis()
  const client = getClient()
  return readIndexedHashes(client, SECONDARY_INDEX_KEYS.indications, "indication:")
}

export async function saveIndication(indication: any): Promise<void> {
  await initRedis()
  const client = getClient()
  const id = indication.id
  if (!id) {
    throw new Error("Indication must have an id")
  }
  const budget = await assertDatabaseWriteBudget("saveIndication", { optional: true })
  if (!budget.allowed) return
  
  const data = flattenForHmset({
    ...indication,
    updated_at: new Date().toISOString(),
  })
  
  const key = `indication:${id}`
  await client.sadd(SECONDARY_INDEX_KEYS.indications, id)
  await client.hset(key, data)
  // Bound retention: prehistoric/realtime can mint hundreds of thousands
  // of these. Without a TTL the in-process Redis snapshot grows
  // unbounded (observed 295k keys / 39MB after a few quickstart runs)
  // and dev memory blows past the 6GB heap. 24h is plenty for any
  // dashboard/debug consumer; the `indications:{connId}:*` lists
  // (lib/indication-evaluator.ts) are the durable view.
  await client.expire(key, 86400).catch(() => 0)
}

// ========== Strategy Operations ==========

export async function getStrategy(id: string): Promise<any | null> {
  await initRedis()
  const client = getClient()
  const hash = await client.hgetall(`strategy:${id}`)
  return parseHash(hash)
}

export async function getAllStrategies(): Promise<any[]> {
  await initRedis()
  const client = getClient()
  return readIndexedHashes(client, SECONDARY_INDEX_KEYS.strategies, "strategy:")
}

export async function saveStrategy(strategy: any): Promise<void> {
  await initRedis()
  const client = getClient()
  const id = strategy.id
  if (!id) {
    throw new Error("Strategy must have an id")
  }
  await assertDatabaseWriteBudget("saveStrategy")
  
  const data = flattenForHmset({
    ...strategy,
    updated_at: new Date().toISOString(),
  })
  
  await client.sadd(SECONDARY_INDEX_KEYS.strategies, id)
  await client.hset(`strategy:${id}`, data)
}

// ========== Connection State Helpers ==========

export function getConnectionStates(connection: any): {
  base_enabled: boolean
  base_inserted: boolean
  main_enabled: boolean
  main_assigned: boolean
  is_active: boolean
} {
  return {
    base_enabled: isEnabledFlag(connection.is_enabled),
    base_inserted: isEnabledFlag(connection.is_inserted),
    main_enabled: isEnabledFlag(connection.is_enabled_dashboard),
    main_assigned:
      isEnabledFlag(connection.is_assigned) ||
      isEnabledFlag(connection.is_active_inserted) ||
      isEnabledFlag(connection.is_dashboard_inserted),
    is_active:
      (isEnabledFlag(connection.is_assigned) ||
        isEnabledFlag(connection.is_active_inserted) ||
        isEnabledFlag(connection.is_dashboard_inserted)) &&
      isEnabledFlag(connection.is_enabled_dashboard),
  }
}

export function isConnectionAssignedToMain(connection: any): boolean {
  return (
    isEnabledFlag(connection.is_assigned) ||
    isEnabledFlag(connection.is_active_inserted) ||
    isEnabledFlag(connection.is_dashboard_inserted)
  )
}

export function isConnectionMainEnabled(connection: any): boolean {
  return isConnectionAssignedToMain(connection) && isEnabledFlag(connection.is_enabled_dashboard)
}

async function syncMainEnabledConnectionIndex(client: RedisClientLike, connection: any): Promise<void> {
  await syncConnectionSecondaryIndexes(client, connection)
}

export function isConnectionProcessingEnabled(connection: any): boolean {
  return isEnabledFlag(connection.is_enabled_dashboard)
}

export function isConnectionBaseEnabled(connection: any): boolean {
  return isEnabledFlag(connection.is_enabled)
}

export function buildMainConnectionEnableUpdate(_connection: any): any {
  return {
    is_assigned: "1",
    is_enabled_dashboard: "1",
    is_dashboard_inserted: "1",
    is_active_inserted: "1",
    is_active: "1",
    updated_at: new Date().toISOString(),
  }
}

export function buildMainConnectionDisableUpdate(_connection: any): any {
  return {
    is_assigned: "1",
    is_enabled_dashboard: "0",
    is_active: "0",
    updated_at: new Date().toISOString(),
  }
}

export function buildMainConnectionRemoveUpdate(_connection: any): any {
  return {
    is_assigned: "0",
    is_active_inserted: "0",
    is_dashboard_inserted: "0",
    is_enabled_dashboard: "0",
    is_active: "0",
    updated_at: new Date().toISOString(),
  }
}

export function buildBaseConnectionEnableUpdate(_connection: any): any {
  return {
    is_enabled: "1",
    is_inserted: "1",
    updated_at: new Date().toISOString(),
  }
}

// ========== Stats Operations ==========

export async function closeRedis(): Promise<void> {
  isConnected = false
  globalForRedis.__redis_fully_connected = false
}

export function getRedisRequestsPerSecond(): number {
  const data = globalForRedis.__redis_data
  if (!data || !data.requestStats) return 0
  const stats = data.requestStats
  // If still within the current second, return running count; otherwise return last completed second
  const nowSec = Math.floor(Date.now() / 1000)
  if (nowSec === stats.lastSecond) {
    return stats.requestCount
  }
  return stats.operationsPerSecond
}

/**
 * Read the authoritative Redis command rate when a network Redis backend is
 * active. InlineLocalRedis keeps its own zero-allocation counter, but a
 * production Node/Upstash client lives outside that Map and previously made
 * dashboard metrics falsely report 0 req/s despite active database traffic.
 *
 * Native Redis exposes `instantaneous_ops_per_sec` in INFO stats. Cache the
 * observation for one short sampling window so monitoring polls do not add
 * meaningful load to the database they are measuring.
 */
export async function getObservedRedisRequestsPerSecond(): Promise<number> {
  const localRate = getRedisRequestsPerSecond()
  if (getRedisBackend() !== "redis-network") return localRate

  const now = Date.now()
  const cached = globalForRedis.__redis_observed_rps
  if (cached && now - cached.measuredAt < 900) return Math.max(localRate, cached.value)

  let observed = 0
  try {
    const info = await getRedisClient().info()
    const match = info.match(/(?:^|\r?\n)instantaneous_ops_per_sec:(\d+)/)
    if (match) observed = Number(match[1]) || 0
  } catch {
    // Monitoring remains available with the local process counter when INFO
    // is disabled by a managed provider or temporarily unavailable.
  }
  globalForRedis.__redis_observed_rps = { value: observed, measuredAt: now }
  return Math.max(localRate, observed)
}

export function getConnectionState(id: string): { isRunning: boolean } {
  // Simple state check based on global tracking
  const globalEngineState = globalThis as unknown as { __engine_states?: Map<string, boolean> }
  if (!globalEngineState.__engine_states) {
    globalEngineState.__engine_states = new Map()
  }
  return { isRunning: globalEngineState.__engine_states.get(id) ?? false }
}

export function setConnectionRunningState(id: string, isRunning: boolean): void {
  const globalEngineState = globalThis as unknown as { __engine_states?: Map<string, boolean> }
  if (!globalEngineState.__engine_states) {
    globalEngineState.__engine_states = new Map()
  }
  globalEngineState.__engine_states.set(id, isRunning)
}

// ========== Migration State Management ==========

const globalMigrationState = resolveRedisRuntimeRoot() as unknown as { __migrations_run?: boolean }

/**
 * Check if migrations have run — uses in-memory state. Returns true if we've
 * already cached that migrations ran; false otherwise.
 * The actual durability check (reading Redis) happens during runMigrations,
 * which compares Redis schema_version against code's max. The in-memory state
 * here just avoids re-running migrations multiple times in the same process.
 */
export function haveMigrationsRun(): boolean {
  return globalMigrationState.__migrations_run ?? false
}

export function setMigrationsRun(value: boolean): void {
  globalMigrationState.__migrations_run = value
  // Also write to Redis for durability across process restart
  try {
    const client = getRedisClient()
    if (client && value) {
      // Non-blocking fire-and-forget Redis write
      client.set("_migrations_run", "true").catch(() => {
        // Ignore write failure — we have the in-memory state as fallback
      })
    }
  } catch {
    // Ignore Redis errors — in-memory state is sufficient fallback
  }
}

/**
 * Returns true when running in a production or CI validation environment.
 * Used to decide whether to run expensive "complete coverage" repair passes
 * on every cold start (required for correct migration state + non-zero counts).
 */
export function isProductionEnvironment(): boolean {
  if (typeof process === "undefined") return false
  const env = process.env.NODE_ENV
  if (env === "production") return true
  if (process.env.CI === "true") return true
  return false
}

/**
 * Global Unique Site / Project / Page Instance
 * 
 * The COMPLETE SITE (independent of any individual connection) must be one
 * single unique continuous instance.
 * 
 * - Created exactly once (first ever boot or after explicit full reset).
 * - Every page refresh, new tab, independent open, cron, etc. reuses the
 *   exact same site_session_id.
 * - Prevents "starting new Overall Progression / Instances" on every visit.
 * - "Just Unique" for the whole project.
 */
export async function ensureUniqueSiteInstance(): Promise<{ siteSessionId: string; isNew: boolean }> {
  // This helper is called from production migration coverage while initRedis()
  // is already awaiting runMigrations(). Calling initRedis() again from that
  // path deadlocks on the in-flight global init promise. During an init run the
  // core client is already ready, so use ensureCoreRedis() and proceed; outside
  // init we still run the full init path for normal callers.
  if (globalForRedis.__redis_init_promise && !isConnected) {
    await ensureCoreRedis()
  } else {
    await initRedis()
  }
  const client = getRedisClient()
  if (!client) {
    return { siteSessionId: "fallback-" + Date.now(), isNew: true }
  }

  const result = await ensureUniqueSiteInstanceWithClient(client)
  if (result.isNew) {
    console.log(`[v0] [SiteInstance] Created the one unique site/project instance: ${result.siteSessionId}`)
  }
  return { siteSessionId: result.siteSessionId, isNew: result.isNew }
}

export async function getCurrentSiteInstanceId(): Promise<string | null> {
  await initRedis()
  const client = getRedisClient()
  if (!client) return null
  const durableId = await client.get(GLOBAL_SITE_INSTANCE_ID_KEY).catch(() => null)
  if (durableId) return durableId
  const data = await client.hgetall(GLOBAL_SITE_INSTANCE_KEY).catch(() => null)
  return data?.site_session_id || null
}

// ========== Engine Connection Operations ==========

export async function getActiveConnectionsForEngine(): Promise<any[]> {
  const client = getRedisClient()
  const indexedIds = await client.smembers("connections:main:enabled").catch(() => [] as string[])
  const connections: any[] = []

  if (indexedIds.length > 0) {
    await Promise.all(indexedIds.map(async (id) => {
      const data = await client.hgetall(`connection:${id}`).catch(() => ({}))
      const connection = { id, ...data }
      if (data && Object.keys(data).length > 0 && isConnectionMainEnabled(connection)) {
        connections.push(connection)
      } else {
        await client.srem("connections:main:enabled", id).catch(() => 0)
      }
    }))
    return connections
  }

  const ids = await client.smembers("connections").catch(() => [] as string[])
  for (const id of ids) {
    const data = await client.hgetall(`connection:${id}`)
    if (data && Object.keys(data).length > 0) {
      const connection = {
        id,
        ...data,
      }
      if (isConnectionMainEnabled(connection)) {
        connections.push(connection)
        await client.sadd("connections:main:enabled", id).catch(() => 0)
      }
    }
  }

  return connections
}

export async function getAllConnectionsWithStatus(): Promise<any[]> {
  return getAllConnections()
}

// ========== Additional CRUD Operations ==========

export async function createConnection(data: any): Promise<any> {
  await initRedis()
  const client = getRedisClient()
  const normalizedData = normalizeConnectionBaseIdentity({
    ...data,
    volume_factor: 1,
  })
  const id = normalizedData.id || `conn_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`

  // Check if connection already exists to prevent duplicates — if it
  // does, update it in place rather than producing a conflicting
  // second row. This is the behaviour the orphan block below was
  // trying to express before it was accidentally left outside the
  // function body (which broke the build with "Return statement is
  // not allowed here" at the module top level).
  const existingConnection = await client.hgetall(`connection:${id}`)
  if (existingConnection && Object.keys(existingConnection).length > 0) {
    console.log(`[v0] [Redis] Connection already exists with id ${id}, updating instead of creating duplicate`)
    const merged = {
      ...normalizedData,
      id,
      updated_at: new Date().toISOString(),
    }
    await Promise.all([
      client.hset(`connection:${id}`, merged),
      client.sadd("connections", id),
      syncConnectionSecondaryIndexes(client, merged, { id, ...existingConnection }),
    ])
    invalidateConnectionsCache()
    return merged
  }

  const connectionData = {
    ...normalizedData,
    id,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }
  await Promise.all([
    client.hset(`connection:${id}`, connectionData),
    client.sadd("connections", id),
    syncMainEnabledConnectionIndex(client, connectionData),
  ])
  invalidateConnectionsCache()
  return connectionData
}

export async function updateConnection(id: string, updates: any): Promise<any> {
  const client = getRedisClient()
  const existing = await client.hgetall(`connection:${id}`)
  if (!existing || Object.keys(existing).length === 0) {
    return null
  }
  const updatedAt = new Date().toISOString()
  const normalizedUpdates = normalizeConnectionBaseIdentity(updates || {})
  const connectionPatch = Object.entries(normalizedUpdates).reduce<Record<string, any>>(
    (patch, [key, value]) => {
      // `undefined` means "not supplied" for every settings/switch route. Do
      // not stringify it into Redis or accidentally clear a sibling setting.
      if (value !== undefined) patch[key] = value
      return patch
    },
    { updated_at: updatedAt },
  )
  const canonicalSettingsPatch = Object.entries(connectionPatch).reduce<Record<string, string>>(
    (patch, [key, value]) => {
      if (CONNECTION_SETTINGS_CANONICAL_FIELDS.has(key) && value !== undefined && value !== null) {
        patch[key] = typeof value === "string" ? value : JSON.stringify(value)
      }
      return patch
    },
    { updated_at: updatedAt },
  )

  // Write only changed fields. The former read/merge/full-HSET sequence lost
  // concurrent edits to unrelated fields because the last stale snapshot won.
  // Redis HSETs on disjoint fields now compose safely; same-field switches keep
  // normal last-writer semantics and are ordered by state_switch_version.
  {
    const guarded = withoutImplicitVolumeReset(existing, connectionPatch)
    if (guarded.blocked.length > 0) {
      for (const b of guarded.blocked) { delete (connectionPatch as any)[b.field]; delete (canonicalSettingsPatch as any)[b.field] }
      await recordVolumeResetBlocked(client, id, "updateConnection", guarded.blocked)
    }
  }
  await recordConnectionChangeAudit(client, id, "updateConnection", diffAuditedConnectionFields(existing, connectionPatch))
  await Promise.all([
    client.hset(`connection:${id}`, connectionPatch),
    // Keep the canonical settings mirror in the same write barrier. Readers
    // intentionally merge this hash with connection:{id}; leaving an older
    // mirror behind can override a newly enabled live-trade flag or symbol
    // basket and silently route a requested live run through simulation.
    client.hset(`settings:connection:${id}`, canonicalSettingsPatch),
  ])
  const updated = await client.hgetall(`connection:${id}`)
  await syncConnectionSecondaryIndexes(client, updated, { id, ...existing })
  invalidateConnectionsCache()
  return updated
}

export interface ConnectionStatePatchResult {
  applied: boolean
  connection: Record<string, any> | null
}

export interface ConnectionStateRelatedHashPatch {
  key: string
  patch: Record<string, unknown>
}

function redisHashValue(value: unknown): string {
  if (typeof value === "string") return value
  if (value === null) return ""
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value)
  return JSON.stringify(value)
}

/**
 * Atomically commit a runtime switch generation if it is newer than the
 * generation currently stored on the connection.
 *
 * Shared Redis uses one Lua compare-and-HSET across the connection and its
 * canonical settings mirror. Inline preview uses a global per-connection
 * promise queue. Returning `applied:false` lets route handlers stop before
 * publishing/queuing work for an obsolete user action.
 */
export async function updateConnectionState(
  id: string,
  updates: Record<string, any>,
  stateSwitchVersion: string | number,
  options: { relatedHashPatches?: ConnectionStateRelatedHashPatch[] } = {},
): Promise<ConnectionStatePatchResult> {
  const client = getRedisClient()
  const existing = await client.hgetall(`connection:${id}`)
  if (!existing || Object.keys(existing).length === 0) return { applied: false, connection: null }

  const proposedVersion = Number(stateSwitchVersion)
  if (!Number.isSafeInteger(proposedVersion) || proposedVersion < 0) {
    throw new Error(`Invalid state switch generation for ${id}: ${stateSwitchVersion}`)
  }
  const updatedAt = new Date().toISOString()
  const connectionPatch = Object.entries({
    ...updates,
    state_switch_version: String(proposedVersion),
    updated_at: updates.updated_at || updatedAt,
  }).reduce<Record<string, string>>((patch, [key, value]) => {
    if (value !== undefined) patch[key] = redisHashValue(value)
    return patch
  }, {})
  {
    // Same rule as updateConnection: only the operator's volume control may lower a
    // channel volume factor to the minimum (see lib/connection-volume-guard.ts).
    const guarded = withoutImplicitVolumeReset(existing, connectionPatch)
    if (guarded.blocked.length > 0) {
      for (const b of guarded.blocked) delete connectionPatch[b.field]
      await recordVolumeResetBlocked(client, id, "updateConnectionState", guarded.blocked)
    }
  }
  // The dashboard's enable / live / assign switches write through this function
  // (versioned state switch), not updateConnection — X02's re-enabling at 07:46
  // UTC left no audit line for exactly that reason.
  await recordConnectionChangeAudit(client, id, "updateConnectionState", diffAuditedConnectionFields(existing, connectionPatch))
  const canonicalSettingsPatch = Object.entries(connectionPatch).reduce<Record<string, string>>(
    (patch, [key, value]) => {
      if (key === "updated_at" || CONNECTION_SETTINGS_CANONICAL_FIELDS.has(key)) patch[key] = value
      return patch
    },
    {},
  )
  const relatedHashPatches = (options.relatedHashPatches || [])
    .filter((item) => item?.key && Object.keys(item.patch || {}).length > 0)
    .map((item) => ({
      key: item.key,
      patch: Object.entries(item.patch).reduce<Record<string, string>>((out, [field, value]) => {
        if (value !== undefined) out[field] = redisHashValue(value)
        return out
      }, {}),
    }))

  let applied = false
  if (getRedisBackend() === "redis-network") {
    if (typeof client.eval !== "function") {
      throw new Error("Shared Redis adapter does not support atomic state transitions")
    }
    const connectionEntries = Object.entries(connectionPatch)
    const settingsEntries = Object.entries(canonicalSettingsPatch)
    const relatedEntries = relatedHashPatches.map((item) => ({ key: item.key, entries: Object.entries(item.patch) }))
    const script = `
      if redis.call('EXISTS', KEYS[1]) == 0 then return -1 end
      local current = tonumber(redis.call('HGET', KEYS[1], 'state_switch_version') or '0') or 0
      local proposed = tonumber(ARGV[1])
      if (not proposed) or proposed <= current then return 0 end
      local index = 2
      local connectionCount = tonumber(ARGV[index]); index = index + 1
      for i = 1, connectionCount do
        redis.call('HSET', KEYS[1], ARGV[index], ARGV[index + 1])
        index = index + 2
      end
      local settingsCount = tonumber(ARGV[index]); index = index + 1
      for i = 1, settingsCount do
        redis.call('HSET', KEYS[2], ARGV[index], ARGV[index + 1])
        index = index + 2
      end
      local relatedCount = tonumber(ARGV[index]); index = index + 1
      for relatedIndex = 1, relatedCount do
        local fieldCount = tonumber(ARGV[index]); index = index + 1
        for fieldIndex = 1, fieldCount do
          redis.call('HSET', KEYS[relatedIndex + 2], ARGV[index], ARGV[index + 1])
          index = index + 2
        end
      end
      return 1
    `
    const result = await client.eval(script, {
      keys: [`connection:${id}`, `settings:connection:${id}`, ...relatedEntries.map((item) => item.key)],
      arguments: [
        String(proposedVersion),
        String(connectionEntries.length),
        ...connectionEntries.flatMap(([field, value]) => [field, value]),
        String(settingsEntries.length),
        ...settingsEntries.flatMap(([field, value]) => [field, value]),
        String(relatedEntries.length),
        ...relatedEntries.flatMap((item) => [
          String(item.entries.length),
          ...item.entries.flatMap(([field, value]) => [field, value]),
        ]),
      ],
    })
    applied = Number(result) === 1
  } else {
    const queues = globalForRedis.__connection_state_queues || new Map<string, Promise<void>>()
    globalForRedis.__connection_state_queues = queues
    const previous = queues.get(id) || Promise.resolve()
    const current = previous.catch(() => undefined).then(async () => {
      const latest = await client.hgetall(`connection:${id}`)
      if (!latest || Object.keys(latest).length === 0) return
      const currentVersion = Number(latest?.state_switch_version ?? 0)
      if (Number.isFinite(currentVersion) && proposedVersion <= currentVersion) return
      await Promise.all([
        client.hset(`connection:${id}`, connectionPatch),
        client.hset(`settings:connection:${id}`, canonicalSettingsPatch),
        ...relatedHashPatches.map((item) => client.hset(item.key, item.patch)),
      ])
      applied = true
    })
    queues.set(id, current)
    try {
      await current
    } finally {
      if (queues.get(id) === current) queues.delete(id)
    }
  }

  const connection = await client.hgetall(`connection:${id}`)
  if (applied) await syncMainEnabledConnectionIndex(client, connection)
  invalidateConnectionsCache()
  return { applied, connection }
}

export async function createPosition(data: any): Promise<any> {
  const client = getRedisClient()
  const id = data.id || `pos_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`
  const positionData = {
    ...data,
    id,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }
  // ── Memory safety: expire positions after 30 days ──────────────────
  // Without TTL, positions accumulate indefinitely, consuming RAM.
  // 30 days is a reasonable retention window for trade history.
  const POSITION_TTL_SEC = 30 * 24 * 60 * 60
  await Promise.all([
    updatePositionIndexes(client, id, positionData),
    client.hset(`position:${id}`, positionData),
    client.expire(`position:${id}`, POSITION_TTL_SEC),
    client.sadd("positions:all", id),
  ])
  return positionData
}

export async function getIndications(connectionId?: string, symbol?: string): Promise<any[]> {
  const client = getRedisClient()
  const indications: any[] = []
  
  try {
    // Canonical storage is one complete, current JSON snapshot per symbol.
    // Historical per-configuration rings live under `indication_set:*` and
    // may be compacted independently; the current snapshot is never top-N
    // sliced because Strategy/Base must observe every qualified tuple.
    if (connectionId && symbol) {
      const snapshot = await client.get(`indications_snapshot:${connectionId}:${symbol}`)
      if (snapshot) {
        try {
          const parsed = typeof snapshot === "string" ? JSON.parse(snapshot) : snapshot
          if (Array.isArray(parsed)) return parsed
        } catch {
          // Continue into the legacy repair path.
        }
      }

      // Legacy symbol LIST fallback. Read the complete value once; the
      // previous 500-row LRANGE was an unintended current-processing ceiling.
      const listKey = `indications:${connectionId}:${symbol}`
      const listData = await client.lrange(listKey, 0, -1).catch(() => [])
      if (listData && listData.length > 0) {
        for (const item of listData) {
          try {
            const parsed = typeof item === "string" ? JSON.parse(item) : item
            indications.push(parsed)
          } catch (e) {
            // Skip malformed entries
          }
        }
        return indications
      }
    }
    
    // If no symbol is specified, use the maintained snapshot index rather
    // than a hot-path KEYS scan.
    if (connectionId) {
      const indexedSymbols = await client
        .smembers(`indications_snapshot:index:${connectionId}`)
        .catch(() => [])
      if (indexedSymbols.length > 0) {
        const snapshots = await Promise.all(
          indexedSymbols.map((indexedSymbol) =>
            client.get(`indications_snapshot:${connectionId}:${indexedSymbol}`).catch(() => null),
          ),
        )
        for (const snapshot of snapshots) {
          if (!snapshot) continue
          try {
            const parsed = typeof snapshot === "string" ? JSON.parse(snapshot) : snapshot
            if (Array.isArray(parsed)) indications.push(...parsed)
          } catch {
            // Ignore one malformed/stale symbol without dropping siblings.
          }
        }
        if (indications.length > 0) return indications
      }

      // Upgrade fallback for pre-snapshot installations.
      const pattern = `indications:${connectionId}:*`
      const keys = await scanRedisKeys(client, pattern, { count: 250 })
      
      for (const key of keys) {
        // Only process keys that are symbol-specific lists: indications:{connectionId}:{symbol}
        // Skip auxiliary keys: indications:{connectionId}:{symbol}:type, :latest, etc.
        // Pattern: key should end after symbol, no more colons
        const keyPattern = /^indications:[^:]+:[^:]+$/
        const isSymbolKey = keyPattern.test(key) && !key.includes(":type:") && !key.includes(":latest:")
        
        if (isSymbolKey) {
          // This is a symbol-specific list, fetch with LRANGE
          const listData = await client.lrange(key, 0, -1).catch(() => [])
          if (listData && listData.length > 0) {
            for (const item of listData) {
              try {
                const parsed = typeof item === "string" ? JSON.parse(item) : item
                indications.push(parsed)
              } catch (e) {
                // Skip malformed entries
              }
            }
          }
        }
      }
      
      if (indications.length > 0) {
        return indications
      }
    }
    
    // Final fallback: no indications found
    return []
  } catch (e) {
    console.warn(`[v0] Error reading indications for ${connectionId}/${symbol}:`, e)
    return []
  }
}

// ── Legacy aggregate `indications:{connectionId}` ─────────────────────────────────────────────────────────────────
// One JSON array holding the last 2,500 indications of the connection (read by the position-readiness diagnostic).
// It used to be read, parsed, extended, serialised and written back by EVERY symbol on EVERY cycle: about 2.4 MB each
// way per call with 12 symbols, several times a second. That was the largest single JSON cost of the engine (9 % of its
// busy time in a 40 s CPU profile, plus the garbage of two 2.4 MB strings per call) and a lost-update race between the
// symbols of one pass. Appends are queued in memory (newest 2,500 per key) and written with ONE read-modify-write per
// key at most every INDICATION_AGGREGATE_FLUSH_MS, in the order they were queued. The aggregate therefore lags the
// engine by at most that long, and a process that stops loses at most that much of it; the canonical per-symbol
// snapshots, the per-type keys and every counter are still written on every call.
const INDICATION_AGGREGATE_MAX = 2500
const INDICATION_AGGREGATE_FLUSH_MS = 2_000

interface IndicationAggregateBuffer {
  pending: any[]
  timer: ReturnType<typeof setTimeout> | null
  writing: Promise<void> | null
}
const indicationAggregateBuffers = new Map<string, IndicationAggregateBuffer>()

function armIndicationAggregateFlush(key: string, buffer: IndicationAggregateBuffer): void {
  if (buffer.timer) return
  buffer.timer = setTimeout(() => {
    buffer.timer = null
    void flushIndicationAggregate(key)
  }, INDICATION_AGGREGATE_FLUSH_MS)
  // A pending aggregate write must never keep a process (or a test worker) alive.
  ;(buffer.timer as { unref?: () => void }).unref?.()
}

function queueIndicationAggregate(key: string, indications: any[]): void {
  let buffer = indicationAggregateBuffers.get(key)
  if (!buffer) {
    buffer = { pending: [], timer: null, writing: null }
    indicationAggregateBuffers.set(key, buffer)
  }
  buffer.pending = buffer.pending.length === 0 ? indications.slice(-INDICATION_AGGREGATE_MAX) : buffer.pending.concat(indications)
  if (buffer.pending.length > INDICATION_AGGREGATE_MAX) buffer.pending = buffer.pending.slice(-INDICATION_AGGREGATE_MAX)
  if (!buffer.writing) armIndicationAggregateFlush(key, buffer)
}

async function writeIndicationAggregate(key: string, batch: any[]): Promise<void> {
  try {
    const client = getRedisClient()
    let combined = batch
    if (batch.length < INDICATION_AGGREGATE_MAX) {
      const raw = await client.get(key)
      let existing: any[] = []
      if (raw) {
        try {
          const parsed = JSON.parse(typeof raw === "string" ? raw : JSON.stringify(raw))
          if (Array.isArray(parsed)) existing = parsed
        } catch { existing = [] }
      }
      combined = existing.length > 0 ? existing.concat(batch) : batch
    }
    // Keep latest 2500 (250 per symbol × 10 symbols typical)
    if (combined.length > INDICATION_AGGREGATE_MAX) combined = combined.slice(-INDICATION_AGGREGATE_MAX)
    await client.set(key, JSON.stringify(combined), { EX: 3600 } as any)
  } catch (error) {
    console.error(`[v0] Error storing indication aggregate for ${key}:`, error)
  }
}

async function flushIndicationAggregate(key: string): Promise<void> {
  const buffer = indicationAggregateBuffers.get(key)
  if (!buffer) return
  if (buffer.timer) {
    clearTimeout(buffer.timer)
    buffer.timer = null
  }
  // One read-modify-write per key at a time; what arrives meanwhile is written by the next flush.
  if (buffer.writing) return buffer.writing
  const batch = buffer.pending
  buffer.pending = []
  if (batch.length === 0) {
    indicationAggregateBuffers.delete(key)
    return
  }
  buffer.writing = writeIndicationAggregate(key, batch).finally(() => {
    buffer.writing = null
    if (buffer.pending.length > 0) armIndicationAggregateFlush(key, buffer)
    else if (indicationAggregateBuffers.get(key) === buffer) indicationAggregateBuffers.delete(key)
  })
  return buffer.writing
}

/** Write every queued legacy aggregate now (shutdown paths and tests). */
export async function flushIndicationAggregates(): Promise<void> {
  for (let round = 0; round < 8 && indicationAggregateBuffers.size > 0; round++) {
    await Promise.all([...indicationAggregateBuffers.keys()].map((key) => flushIndicationAggregate(key)))
  }
}

/**
 * Store indications for a connection - HIGH FREQUENCY OPTIMIZED
 * Maintains independent sets per configuration type for optimal performance
 */
export async function storeIndications(
  connectionId: string,
  symbol: string,
  indications: any[],
  options: { preserveTimestamps?: boolean } = {},
): Promise<void> {
  if (!indications || indications.length === 0) return
  
  const client = getRedisClient()
  const mainKey = `indications:${connectionId}`
  
  try {
    // Stamp new live indications with metadata. Historical replay snapshots
    // retain their simulated candle timestamp so ordering is stable and does
    // not masquerade as a fresh realtime indication in a separate namespace.
    const ts = new Date().toISOString()
    const newIndications = indications.map(ind => ({
      ...ind,
      symbol,
      connectionId,
      timestamp:
        options.preserveTimestamps && ind?.timestamp !== undefined && ind?.timestamp !== null
          ? ind.timestamp
          : ts,
      configSet: getConfigurationSet(ind.type, ind.value),
    }))

    // ── Canonical complete current snapshot ───────────────────────────────
    // This is intentionally separate from bounded historical rings. It is
    // overwritten atomically each cycle and therefore has no growth problem
    // and no configuration-count ceiling.
    const snapshotKey = `indications_snapshot:${connectionId}:${symbol}`
    const snapshotIndexKey = `indications_snapshot:index:${connectionId}`

    // ── Legacy aggregate compatibility ────────────────────────────────────
    // Queued, not written here: see `queueIndicationAggregate`.
    queueIndicationAggregate(mainKey, newIndications)

    // ── Per-type keys: group by type in ONE O(N) pass, NOT O(N²) ─────────
    // The previous implementation called `indications.filter(i => i.type === ind.type)`
    // inside a `for (const ind of indications)` loop — O(N²). For a batch of N
    // indications that happens P times per second this is N × P string comparisons/s.
    // Group once into a Map<type, indication[]> so each type key is written once.
    const byType = new Map<string, any[]>()
    for (const ind of newIndications) {
      const t = ind.type as string
      let bucket = byType.get(t)
      if (!bucket) { bucket = []; byType.set(t, bucket) }
      bucket.push(ind)
    }

    // Fan out all writes in parallel — single await instead of sequential loop.
    await Promise.all([
      client.set(snapshotKey, JSON.stringify(newIndications), { EX: 3600 } as any),
      client.sadd(snapshotIndexKey, symbol),
      client.expire(snapshotIndexKey, 24 * 60 * 60),
      ...Array.from(byType.entries()).map(([type, typeInds]) =>
        client.set(`indications:${connectionId}:${type}`, JSON.stringify(typeInds), { EX: 3600 } as any)
      ),
    ])
  } catch (error) {
    console.error(`[v0] Error storing indications for ${connectionId}:`, error)
  }
}

/**
 * Determine configuration set based on indication parameters
 * Used for organizing independent sets per configuration combination
 */
function getConfigurationSet(type: string, value: any): string {
  // Map indication characteristics to configuration sets for independent tracking
  // This allows parallel processing of different configuration combinations
  if (!value || typeof value !== "object") return "config:default"
  
  const stepCount = value.stepCount || 10
  const drawdown = value.drawdownRatio || 0.2
  const activity = value.activityRatio || 0.05
  const rangeRatio = value.rangeRatio || 0.2
  
  // Create configuration hash to group similar configs together
  const configHash = Math.abs(
    ((stepCount * 7) ^ (Math.round(drawdown * 100) * 11) ^ 
     (Math.round(activity * 1000) * 13) ^ (Math.round(rangeRatio * 100) * 17)) % 1000
  )
  
  return `config:${type}:${configHash}`
}

export async function verifyRedisHealth(): Promise<{ healthy: boolean; latency: number; error?: string }> {
  const start = Date.now()
  try {
    const client = getRedisClient()
    // Simple ping test
    await client.set("health:check", Date.now().toString())
    const result = await client.get("health:check")
    const latency = Date.now() - start
    return {
      healthy: result !== null,
      latency,
    }
  } catch (error) {
    return {
      healthy: false,
      latency: Date.now() - start,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

// ========== Connection Position and Trade Operations ==========

export async function getConnectionPositions(connectionId: string): Promise<any[]> {
  const client = getRedisClient()
  return readIndexedHashes(client, positionConnectionIndexKey(connectionId), "position:")
}

export async function getConnectionTrades(connectionId: string): Promise<any[]> {
  const client = getRedisClient()
  return readIndexedHashes(client, tradeConnectionIndexKey(connectionId), "trade:")
}

export async function getProgressionLogs(connectionId: string, limit: number = 50): Promise<any[]> {
  const client = getRedisClient()
  // Get logs from sorted set or list
  const logsKey = `progression:${connectionId}:logs`
  const logsList = await client.lrange(logsKey, 0, limit - 1)
  
  const logs: any[] = []
  for (const logStr of logsList) {
    try {
      const log = typeof logStr === "string" ? JSON.parse(logStr) : logStr
      logs.push(log)
    } catch {
      logs.push({ message: logStr, timestamp: new Date().toISOString() })
    }
  }
  
  return logs
}

export async function logProgressionEvent(
  connectionId: string,
  phase: string,
  level: "info" | "warning" | "error",
  message: string,
  metadata?: Record<string, any>
): Promise<void> {
  const client = getRedisClient()
  const budget = await assertDatabaseWriteBudget("logProgressionEvent", { optional: true })
  if (!budget.allowed) return
  const logsKey = `progression:${connectionId}:logs`
  
  const logEntry = JSON.stringify({
    timestamp: new Date().toISOString(),
    phase,
    level,
    message,
    ...metadata,
  })
  
  // Add to list (prepend for newest first)
  await client.lpush(logsKey, logEntry)
  // Keep only last 100 logs
  await client.ltrim(logsKey, 0, 99)
  // Set TTL of 7 days
  await client.expire(logsKey, 7 * 24 * 60 * 60)
}

// ========== Connection Filter Functions ==========

export async function getEnabledConnections(): Promise<any[]> {
  const allConnections = await getAllConnections()
  return allConnections.filter(conn => isEnabledFlag(conn.is_enabled) || isEnabledFlag(conn.enabled))
}

export async function getAssignedAndEnabledConnections(): Promise<any[]> {
  return getActiveConnectionsForEngine()
}

export async function getConnectionsByExchange(exchange: string): Promise<any[]> {
  const allConnections = await getAllConnections()
  return allConnections.filter(conn => 
    conn.exchange?.toLowerCase() === exchange.toLowerCase() ||
    conn.exchange_name?.toLowerCase() === exchange.toLowerCase()
  )
}

// ========== Missing Exports for db.ts compatibility ==========

export async function deleteSettings(key: string): Promise<void> {
  const client = getRedisClient()
  await client.del(`settings:${key}`)
}

/**
 * Key prefixes that belong to other projects sharing this Redis database and
 * must survive every CTS-K-N reset/flush. The production host runs CTS-G on
 * the same instance and the same logical DB (prefix `cts-ga:`), so a bare
 * FLUSHDB would destroy that project's state. Override with a comma-separated
 * `CTS_REDIS_PROTECTED_PREFIXES`; an empty override protects nothing.
 */
export function protectedRedisKeyPrefixes(): string[] {
  const raw = process.env.CTS_REDIS_PROTECTED_PREFIXES
  const source = raw === undefined ? "cts-ga:,cts-g:" : raw
  return source
    .split(",")
    .map((prefix) => prefix.trim())
    .filter((prefix) => prefix.length > 0)
}

export interface OwnedKeyFlushResult {
  deleted: number
  protected: number
  protectedPrefixes: string[]
  batches: number
}

const OWNED_FLUSH_BATCH_SIZE = 500

/**
 * Delete every key owned by CTS-K-N in the current logical DB while leaving
 * keys of co-located projects untouched. This replaces FLUSHDB for all reset
 * and flush routes: it is the only wipe that is safe on a shared instance.
 * Keys are removed in bounded batches so a large keyspace never becomes one
 * giant command, and in-process caches are invalidated afterwards so stale
 * connections or settings cannot be served after the wipe.
 */
export async function flushOwnedKeys(
  client: Pick<RedisClientLike, "keys" | "del"> = getRedisClient(),
): Promise<OwnedKeyFlushResult> {
  const prefixes = protectedRedisKeyPrefixes()
  const all = await client.keys("*")
  const owned: string[] = []
  let protectedCount = 0
  for (const key of all) {
    if (prefixes.some((prefix) => key.startsWith(prefix))) protectedCount++
    else owned.push(key)
  }
  let deleted = 0
  let batches = 0
  for (let index = 0; index < owned.length; index += OWNED_FLUSH_BATCH_SIZE) {
    const batch = owned.slice(index, index + OWNED_FLUSH_BATCH_SIZE)
    deleted += await client.del(...batch)
    batches++
  }
  invalidateConnectionsCache()
  invalidateAppSettingsCache()
  return { deleted, protected: protectedCount, protectedPrefixes: prefixes, batches }
}

/**
 * Historical name kept for the reset/flush routes. It no longer issues
 * FLUSHDB: on the shared production instance that wiped CTS-G as well.
 */
export async function flushAll(): Promise<OwnedKeyFlushResult> {
  return flushOwnedKeys()
}

// Cache getRedisStats for 5 s. The key count comes from `client.dbSize()`
// rather than `client.keys("*")`, so this health/stat path avoids
// materializing the full key list while still protecting polling dashboards
// from repeatedly hitting Redis.
let _redisStatsCache: {
  value: { connected: boolean; memoryUsage: number; keyCount: number; uptime: number; operationsPerSecond: number }
  ts: number
} | null = null
const REDIS_STATS_CACHE_TTL_MS = 5000

export async function getRedisStats(): Promise<{
  connected: boolean
  memoryUsage: number
  keyCount: number
  uptime: number
  operationsPerSecond: number
}> {
  const now = Date.now()
  if (_redisStatsCache && now - _redisStatsCache.ts < REDIS_STATS_CACHE_TTL_MS) {
    return _redisStatsCache.value
  }
  try {
    const client = getRedisClient()
    const [keyCount, operationsPerSecond] = await Promise.all([
      client.dbSize(),
      getObservedRedisRequestsPerSecond(),
    ])
    const value = {
      connected: true,
      memoryUsage: 0, // In-memory implementation doesn't track this
      keyCount,
      uptime: Date.now() - (globalThis as any).__redis_start_time || 0,
      operationsPerSecond,
    }
    _redisStatsCache = { value, ts: now }
    return value
  } catch {
    const value = {
      connected: false,
      memoryUsage: 0,
      keyCount: 0,
      uptime: 0,
      operationsPerSecond: 0,
    }
    // Cache failures briefly too so a broken Redis doesn't pin the CPU
    // retrying connection on every polling request. Shorter TTL so
    // recovery is still detected quickly.
    _redisStatsCache = { value, ts: now - (REDIS_STATS_CACHE_TTL_MS - 1000) }
    return value
  }
}

export async function saveMarketData(symbol: string, timeframe: string, data: any, connectionId?: string): Promise<void> {
  const client = getRedisClient()
  const key = marketDataKey(symbol, timeframe, connectionId)
  await client.set(key, JSON.stringify(data))
  // Set 24 hour TTL for market data
  await client.expire(key, 86400)
}

// ===========================================================================
// EXPLICIT PERSISTENCE FUNCTIONS
// ===========================================================================

export async function saveDatabaseSnapshot(): Promise<boolean> {
  const client = getRedisClient()
  await client.saveToDisk()
  return true
}

export async function loadDatabaseSnapshot(): Promise<boolean> {
  const client = getRedisClient()
  await client.loadFromDisk()
  return true
}

export function saveDatabaseSnapshotSync(): boolean {
  const client = getRedisClient()
  client.saveToDiskSync()
  return true
}

/**
 * Verify that a position was created by this system using system_tracking_id.
 * Prevents modifications to manually-entered or foreign orders.
 * @returns true if position has valid sys-* tracking ID, false otherwise
 */
export function isSystemCreatedPosition(position: Record<string, string> | null | undefined): boolean {
  if (!position) return false
  const trackingId = String(position.system_tracking_id || "").trim()
  // System tracking IDs follow format: sys-{connId}-{timestamp}-{random}
  return trackingId.startsWith("sys-") && trackingId.length > 10
}
