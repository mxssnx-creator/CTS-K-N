import { NextResponse } from "next/server"
import { initRedis, getRedisClient, getAllConnections, protectedRedisKeyPrefixes } from "@/lib/redis-db"
import { getGlobalTradeEngineCoordinator } from "@/lib/trade-engine"
import { SystemLogger } from "@/lib/system-logger"
import { allocateStateSwitchVersion } from "@/lib/engine-refresh-queue"
import { authorizeAdminRequest } from "@/lib/admin-auth"
import { scanRedisKeys } from "@/lib/redis-scan"
import {
  DIRECT_TRADE_CONNECTION_INDEX_KEY,
  directTradeKeyspace,
  normalizeDirectTradeConnectionId,
} from "@/lib/direct-trade-keyspace"
import { buildDirectTradeOpenPositionStage } from "@/lib/direct-trade-position-stage"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/**
 * POST /api/admin/clear-progressions
 *
 * Targeted "Soft Reset DB" surface for the QuickStart panel.
 *
 * The existing `/api/admin/reset-and-init` flushes the entire Redis
 * keyspace and re-runs migrations — that is too destructive for the
 * common operator workflow ("I want to clear runtime state and start
 * a clean QuickStart run without losing my exchange credentials").
 *
 * This endpoint instead performs a *surgical* clear:
 *   • STOPS every running engine via the coordinator so no producer
 *     can race the deletion (otherwise a tick mid-flight could re-
 *     create the keys we just deleted).
 *   • DELETES all runtime keys: each connection's progression hashes and
 *     logs, set caches, indication and strategy snapshots, tracking
 *     entries, engine state/metrics, cycle counters and the variant
 *     fingerprint cache.
 *   • PRESERVES: connection records (`connection:*`), settings
 *     (`settings:*`, `app_settings:*`), migration markers, strategy
 *     coordination framework (axis_pos_acc, real_pi_acc, global progression
 *     metadata, strategy_count), position history structure, the real
 *     trading records (live position rows, their indexes and the results
 *     ledger) and keys of co-located projects (protectedRedisKeyPrefixes).
 *
 * The coordination framework is preserved so new strategy progression
 * runs can start fresh without rebuilding the infrastructure. All
 * runtime strategy data and positions are cleared.
 *
 * Returns a per-pattern breakdown of how many keys were removed so the
 * UI can show a useful confirmation toast.
 */

// ── ALLOWLIST CLEAR MODEL ─────────────────────────────────────────────
// Operator report: "after resetting db, db keys still showing same high
// number of keys." The previous implementation walked an INCLUDE list of
// 28 patterns. Anything outside that list (engine_session:*, scheduler:*,
// last_*, queue:*, lock:*, idem:*, fp:*, ratelimit:*, pubsub:*, etc.)
// would silently survive the reset.
//
// New strategy: scan the ENTIRE keyspace via `KEYS *` (one call,
// chunked DEL afterwards), then DELETE every key whose prefix is NOT
// on the protected list. This guarantees that any ephemeral/runtime
// key namespace — present today or added in a future code path — is
// captured by the reset without us having to remember to update an
// include list.
//
// Buckets are still surfaced in the response for operator visibility:
// after the protected/safe split we group safe keys by their first
// `:` segment so the UI can show "Cleared 1247 keys across 14 buckets".
//
// Keys that share a protected prefix with a runtime concept (e.g. a
// hypothetical `connection:test:*` cache) are handled by adding the
// runtime concept to the FORCE-CLEAR list below — it overrides the
// protected match. Order: PROTECTED → unless FORCE_CLEAR_PREFIXES says
// otherwise → delete.

const PROTECTED_PREFIXES = [
  "connection:",          // Exchange credentials & per-connection config
  // The flat per-connection settings hash is the coordinator's durable
  // settings mirror. It must survive a progression reset; deleting it makes
  // production readiness degrade and can strand an enabled engine after the
  // next coordinator restart.
  "connection_settings:",
  "connections:tombstoned", // Operator delete decisions (must outlive reset)
  "settings:",            // Operator settings
  "app_settings",         // Canonical settings hash
  "all_settings",         // Legacy settings hash
  "migration:",           // Schema migration markers
  "_migration",           // Migration internal flags (`_migrations_run`, `_schema_version`)
  "_schema_version",
  "predefinitions:",      // Operator-defined predefined sets
  "system:base_connections_seeded", // Idempotency guard for seeder
  "auth:",                // Auth sessions & tokens
  "session:",             // User session data
  "api_key:",             // Stored API keys
  "axis_pos_acc:",        // Axis position accumulation ledger (coordination framework)
  "real_pi_acc:",         // Real PI accumulation (coordination framework)
  "strategy_pos_entry_ids:", // Idempotent confirmed-fill identities
  "strategy_set_entry_counts:", // Exact Set lifetime entry ledger
  "strategy_set_active_entry_counts:", // Exact Set active memberships
  "strategy_set_closed_counts:", // Exact Set terminal result counts
  "strategy_set_result_ring:", // Exact Set bounded PF/DDT history
  "strategy_position_set_memberships:", // Open-position exact Set ownership
  "strategy_position_join_marks:", // Price at which open positions joined lane Sets
  "strategy_set_keys:",   // Exact Set listing index
  "strategy_active_set_keys:", // Active exact Set listing index
  "strategy_closed_set_keys:", // Closed exact Set listing index
  "strategy_ledger_totals:", // O(1) exact/axis/active/closed totals
  // Global progression metadata (coordination framework). Each connection's
  // own progression hashes and logs are cleared explicitly below.
  "progression:",
  "strategy_count:",      // Strategy count tracking (coordination framework)
  "pi_history:",          // Position history structure (coordination framework - base structure only, data will be cleared separately)
  // ── Live positions — MUST survive a DB clear ──────────────────────
  // When the operator clears progressions with open exchange positions,
  // the new engine session adopts them via orphan-adoption on the first
  // live-stage sync cycle. If these keys are deleted, the engine has no
  // record of the open positions and the exchange holds them abandoned.
  // Keeping them means a fresh engine start finds and tracks them.
  "live:position:",       // Per-position JSON store (live:position:{id})
  "live:positions:",      // Open/closed index LISTs (live:positions:{connId}, live:positions:{connId}:closed)
  // The authoritative position rows those indexes point at. Deleting them
  // while the indexes survived left the open/closed lists pointing at
  // missing rows, and real trading records must outlive a progression reset.
  "live_positions:",      // Durable position hashes (live_positions:{connId}:{id})
  "results:ledger:",      // Results ledger: complete trade history and its indexes
  // Exchange-only Set results (lib/live-set-outcomes.ts): settled real closes
  // the coordinator judges live Sets by — trading records, not runtime state.
  "strategy_set_live_ring:",
  "strategy_set_live_close_ids:",
  "strategy_set_live_closed_counts:",
] as const

// Keys of co-located projects on the same Redis DB (cts-ga:, cts-g:; see
// protectedRedisKeyPrefixes) are never CTS-K-N runtime state.
function protectedPrefixes(): string[] {
  return [...PROTECTED_PREFIXES, ...protectedRedisKeyPrefixes()]
}

// FORCE-CLEAR: prefixes that LOOK like they're protected but are pure
// runtime caches that must be wiped on reset. Add here only if the
// runtime cache is NOT recoverable from a fresh start.
const FORCE_CLEAR_PREFIXES = [
  "connection:test:",              // Test result cache (safe to lose; tests re-run)
  "connection:test:history:",      // Test history ring buffer
  "connection:rate_limit:",        // Rate-limit tracker (5-min window)
] as const

function isProtected(key: string, prefixes: readonly string[]): boolean {
  // Force-clear overrides protection.
  for (const fc of FORCE_CLEAR_PREFIXES) {
    if (key.startsWith(fc)) return false
  }
  for (const prefix of prefixes) {
    if (key.startsWith(prefix)) return true
  }
  return false
}

// Group a key into a "bucket" name for the per-bucket count summary
// surfaced to the UI. We use the first `:` segment, falling back to
// the literal key for top-level singletons.
function bucketOf(key: string): string {
  const idx = key.indexOf(":")
  return idx > 0 ? key.slice(0, idx) + ":*" : key
}

export async function POST(request: Request) {
  const authorization = await authorizeAdminRequest(request)
  if (!authorization.ok) {
    return NextResponse.json(
      { success: false, error: authorization.error },
      { status: authorization.status },
    )
  }

  const startedAt = Date.now()
  try {
    console.log("[v0] [ClearProgressions] === starting targeted runtime clear ===")
    await initRedis()
    const client = getRedisClient()

    // Capture only Direct-Trade recovery-critical state before the broad
    // runtime clear. Closed paper/history rows, calculations, indexes, leases
    // and statistics are reset; open/opening positions retain their exact
    // venue order IDs and control-order state. Every captured worker is marked
    // disabled first so its supervisor cannot reopen processing during reset.
    const scopedStateKeys = await scanRedisKeys(
      client,
      "direct_trade:connection:*:state",
      { count: 250 },
    ).catch(() => [] as string[])
    const legacyStateExists = await client.exists(directTradeKeyspace().state).catch(() => 0)
    const directStateKeys = [
      ...(legacyStateExists ? [directTradeKeyspace().state] : []),
      ...scopedStateKeys,
    ]
    const directRecoveryScopes: Array<{
      connectionId: string | null
      keys: ReturnType<typeof directTradeKeyspace>
      state: Record<string, any>
      positions: any[]
    }> = []
    for (const stateKey of directStateKeys) {
      const encodedConnectionId = stateKey === directTradeKeyspace().state
        ? null
        : stateKey.replace(/^direct_trade:connection:/, "").replace(/:state$/, "")
      let namespaceConnectionId: string | null = null
      try {
        namespaceConnectionId = encodedConnectionId == null
          ? null
          : normalizeDirectTradeConnectionId(decodeURIComponent(encodedConnectionId))
      } catch {
        continue
      }
      const keys = directTradeKeyspace(namespaceConnectionId)
      const [stateRaw, positionsRaw] = await Promise.all([
        client.get(keys.state).catch(() => null),
        client.get(keys.positions).catch(() => null),
      ])
      if (typeof stateRaw !== "string") continue
      try {
        const state = JSON.parse(stateRaw) as Record<string, any>
        const positions = typeof positionsRaw === "string"
          ? JSON.parse(positionsRaw)
          : []
        const recoveryPositions = Array.isArray(positions)
          ? positions.filter((position: any) => position?.status === "open" || position?.status === "opening")
          : []
        const stoppedState = {
          ...state,
          enabled: false,
          resetRecoveryPending: recoveryPositions.length > 0,
          resetAt: new Date().toISOString(),
        }
        await client.set(keys.state, JSON.stringify(stoppedState))
        directRecoveryScopes.push({
          connectionId: namespaceConnectionId || normalizeDirectTradeConnectionId(state.connectionId),
          keys,
          state: stoppedState,
          positions: recoveryPositions,
        })
      } catch {
        // Do not transform malformed recovery data. It remains visible in the
        // pre-reset backup/snapshot and will not be mistaken for a safe state.
      }
    }

    // ── 1. Stop every running engine first ──────────────────────────────
    // We do this BEFORE deleting keys so a tick mid-flight cannot re-
    // create progression rows / position records under our feet.
    // Failure here is non-fatal — we still continue with the clear so a
    // crashed coordinator doesn't permanently block the operator from
    // resetting state. The errors are surfaced in the response.
    let engineStopError: string | null = null
    try {
      const coordinator = getGlobalTradeEngineCoordinator()
      if (coordinator?.stopAll) {
        await coordinator.stopAll()
        console.log("[v0] [ClearProgressions] coordinator.stopAll() OK")
      }
    } catch (err) {
      engineStopError = err instanceof Error ? err.message : String(err)
      console.warn("[v0] [ClearProgressions] coordinator.stopAll() failed:", engineStopError)
    }

    // ── 2. Delete all runtime keys + flush snapshot to disk ──────────
    // Root-cause fix: the previous implementation used chunked `DEL`
    // commands which correctly cleared the in-memory Maps but never
    // updated the snapshot file on disk. The next HTTP request (or
    // hot-reload) calls `loadFromDisk()`, restoring every deleted key
    // from the stale snapshot and making the reset appear to have no
    // effect. We now use `flushRuntimeKeys()` which deletes from memory
    // AND immediately overwrites the snapshot with the survivor-only
    // data, so both layers are consistent after the reset.
    const startingKeyCount = typeof (client as any).dbSize === "function"
      ? await (client as any).dbSize()
      : 0
    console.log(`[v0] [ClearProgressions] Starting with ${startingKeyCount} keys`)

    let totalDeleted = 0
    let protectedSkippedCount = 0
    const removed: Record<string, number> = {}
    const keepPrefixes = protectedPrefixes()

    // Each connection's progression hashes (legacy progression:{id} and the
    // engine-scoped progression:{id}:{engine}), logs and session history are
    // runtime state although `progression:` stays protected. Keeping them
    // left high cycle counters next to an empty overview after a reset.
    const progressionKeys = new Set<string>()
    for (const connection of await getAllConnections().catch(() => [] as any[])) {
      const id = String(connection?.id || "").trim()
      if (!id) continue
      progressionKeys.add(`progression:${id}`)
      for (const key of await scanRedisKeys(client, `progression:${id}:*`, { count: 250 }).catch(() => [] as string[])) {
        progressionKeys.add(key)
      }
    }
    let progressionKeysCleared = 0
    for (const key of progressionKeys) {
      progressionKeysCleared += Number(await client.del(key).catch(() => 0)) || 0
    }
    if (progressionKeysCleared > 0) {
      totalDeleted += progressionKeysCleared
      removed["progression:*"] = progressionKeysCleared
    }

    // Use `flushRuntimeKeys` on the InlineLocalRedis instance directly
    // when available (it lives on the same global singleton). For any
    // other adapter (Upstash, actual Redis) fall through to the chunked
    // DEL path.
    if (typeof (client as any).flushRuntimeKeys === "function") {
      const result = await (client as any).flushRuntimeKeys(
        keepPrefixes,
        FORCE_CLEAR_PREFIXES,
      ) as { deleted: number; protected: number; buckets: Record<string, number> }
      totalDeleted += result.deleted
      protectedSkippedCount = result.protected
      // Use the bucket breakdown returned from flushRuntimeKeys — it was
      // built BEFORE deletion so it accurately reflects what was removed
      // (not what survived, which was the previous incorrect approach).
      Object.assign(removed, result.buckets)
      console.log(
        `[v0] [ClearProgressions] flushRuntimeKeys: deleted=${totalDeleted} protected=${protectedSkippedCount} buckets=${Object.keys(removed).length}`,
      )
    } else {
      // Fallback for external Redis adapters: scan BEFORE deletion so the
      // bucket summary is accurate, then chunked DEL.
      const allKeys = await scanRedisKeys(client, "*", { count: 500 }).catch(() => [] as string[])
      const safeKeys = allKeys.filter((k) => typeof k === "string" && !isProtected(k, keepPrefixes))
      protectedSkippedCount = allKeys.length - safeKeys.length
      // Build bucket summary from keys TO DELETE (before deletion).
      for (const k of safeKeys) {
        const bucket = bucketOf(k)
        removed[bucket] = (removed[bucket] || 0) + 1
      }
      const CHUNK = 500
      for (let i = 0; i < safeKeys.length; i += CHUNK) {
        const slice = safeKeys.slice(i, i + CHUNK)
        try {
          const n = await client.del(...slice)
          totalDeleted += typeof n === "number" ? n : slice.length
        } catch {
          for (const k of slice) {
            try { await client.del(k); totalDeleted++ } catch { /* skip */ }
          }
        }
      }
      // Attempt persistence flush for adapters that support it.
      const persistFn = (client as any).bgsave || (client as any).save || (client as any).persistNow
      if (typeof persistFn === "function") {
        await persistFn.call(client).catch(() => null)
      }
    }

    const endingKeyCountBeforeStep3 = typeof (client as any).dbSize === "function"
      ? await (client as any).dbSize()
      : 0
    console.log(
      `[v0] [ClearProgressions] After deletion: deleted=${totalDeleted} starting=${startingKeyCount} ending=${endingKeyCountBeforeStep3} protected=${protectedSkippedCount}`,
    )

    // Restore the stopped Direct-Trade scopes and only their non-terminal
    // exchange positions. The next explicit Start causes venue reconciliation
    // before new entries; calculations and performance histories stay cleared.
    for (const recovery of directRecoveryScopes) {
      await client.set(recovery.keys.state, JSON.stringify(recovery.state))
      await client.set(recovery.keys.positions, JSON.stringify(recovery.positions))
      await client.set(
        recovery.keys.openPositionStage,
        JSON.stringify(buildDirectTradeOpenPositionStage(recovery.positions, new Date().toISOString())),
      )
      if (recovery.connectionId) {
        await client.sadd(DIRECT_TRADE_CONNECTION_INDEX_KEY, recovery.connectionId)
      }
    }

    // ── 3. Reset per-connection runtime flags on connection records ───
    // The connection row itself is preserved (protected prefix), but ALL
    // transient flags (paused-by-global, dashboard-active, live-trade,
    // enabled-dashboard) reset so the operator gets a clean stopped slate.
    // AUTO-START DISABLED: base connections are no longer special-cased to
    // preserve is_enabled_dashboard="1". A DB reset gives a truly clean slate;
    // the operator must re-enable connections manually after a reset.
    try {
      const { getAllConnections, updateConnectionState } = await import("@/lib/redis-db")
      const conns = await getAllConnections()
      for (const c of conns) {
        // Preserve is_live_trade and is_preset_trade so the engine can
        // continue monitoring open positions on the next start. Also preserve
        // is_active_inserted / is_assigned so the connection stays visible
        // in the main panel after the reset (operator re-enables via Start).
        const stateSwitchVersion = await allocateStateSwitchVersion(c.id, c)
        await updateConnectionState(c.id, {
          is_enabled_dashboard: "0",
          is_active: "0",
          paused_by_global: "0",
          paused_preset_by_global: "0",
          state_switch_version: stateSwitchVersion,
          state_switch_action: "clear_progressions",
          updated_at: new Date().toISOString(),
          // NOTE: is_live_trade, is_preset_trade, is_active_inserted,
          // is_assigned are INTENTIONALLY preserved so:
          //   • Live positions can be adopted on the next engine start.
          //   • The connection card remains visible in the main panel.
        }, stateSwitchVersion)
      }
      console.log(`[v0] [ClearProgressions] reset runtime flags on ${conns.length} connections (all disabled)`)
      // Second persist — captures the connection-flag resets so they are
      // durable on disk, not just in-memory. Without this, a Next.js
      // hot-reload between the reset and the next request restores the
      // pre-reset connection flags from the snapshot written in step 2.
      if (typeof (client as any).persistNow === "function") {
        await (client as any).persistNow().catch(() => null)
      } else if (typeof (client as any).saveToDisk === "function") {
        await (client as any).saveToDisk().catch(() => null)
      }
    } catch (err) {
      console.warn(
        "[v0] [ClearProgressions] connection flag reset failed:",
        err instanceof Error ? err.message : String(err),
      )
    }

    // ── 4. Re-initialise trade_engine:global to stopped ──────────────
    // Ensures the status API returns "stopped" immediately after reset
    // instead of keeping the last "running" value. Also clears any
    // coordinator-ready flag so the engine won't auto-restart until
    // the operator explicitly clicks Start in the QuickStart panel.
    try {
      await client.hset("trade_engine:global", {
        status: "stopped",
        stopped_at: new Date().toISOString(),
        coordinator_ready: "false",
      })
    } catch { /* non-critical */ }

    const endingKeyCount = typeof (client as any).dbSize === "function"
      ? await (client as any).dbSize()
      : 0

    // ── 5. Log + respond ─────────────────────────────────────────────
    await SystemLogger.logTradeEngine(
      `Reset DB: cleared ${totalDeleted} runtime keys ` +
      `(starting=${startingKeyCount}, ending=${endingKeyCount}, protected=${protectedSkippedCount})`,
      "info",
      { removed, protectedSkipped: protectedSkippedCount, engineStopError, startingKeyCount, endingKeyCount },
    )

    console.log(
      `[v0] [ClearProgressions] === done in ${Date.now() - startedAt}ms — ` +
      `cleared ${totalDeleted}, starting=${startingKeyCount}, ending=${endingKeyCount} ===`,
    )

    return NextResponse.json({
      success: true,
      message:
        `Cleared ${totalDeleted} runtime keys. ` +
        `${protectedSkippedCount} protected (credentials/settings/migrations) preserved.`,
      totalRemoved: totalDeleted,
      removed,
      protectedSkipped: protectedSkippedCount,
      progressionKeysCleared,
      startingKeyCount,
      endingKeyCount,
      engineStopError,
      directTradeRecoveryScopes: directRecoveryScopes.length,
      directTradeOpenPositionsPreserved: directRecoveryScopes.reduce(
        (total, scope) => total + scope.positions.length,
        0,
      ),
      durationMs: Date.now() - startedAt,
    })
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : "Unknown error"
    console.error("[v0] [ClearProgressions] FATAL:", error)
    await SystemLogger.logError(error, "api", "POST /api/admin/clear-progressions")
    return NextResponse.json(
      {
        success: false,
        error: "Failed to clear progressions",
        details: errorMessage,
      },
      { status: 500 },
    )
  }
}
