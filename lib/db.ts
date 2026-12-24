/**
 * Database Module - Redis-backed SQL compatibility shim
 * All 52+ legacy files import from "@/lib/db" expecting SQL functions.
 * This shim routes SQL-style calls to Redis operations transparently.
 */

export { 
  getRedisClient, 
  initRedis,
  saveConnection,
  getConnection,
  getAllConnections,
  updateConnection,
  deleteConnection,
  saveIndication,
  getIndications,
  saveMarketData,
  getMarketData,
  setSettings,
  getSettings,
  deleteSettings,
  flushAll,
  isRedisConnected,
  getRedisStats,
  verifyRedisHealth,
  createConnection
} from "./redis-db"

export { 
  runMigrations,
  rollbackMigration,
  getMigrationStatus
} from "./redis-migrations"

import { getRedisClient, initRedis as initRedisDb, getAllConnections as redisGetAll, getSettings as redisGetSettings, setSettings as redisSetSettings, getConnection as redisGetConnection, getMarketData as redisGetMarketData, saveMarketData as redisSetMarketData } from "./redis-db"
import { scanRedisKeys } from "./redis-scan"
import { mapWithConcurrency } from "./bounded-concurrency"
import {
  encodeSqlValue,
  idsFromWhere,
  orderAndLimit,
  parseSqlInsert,
  parseSqlStatement,
  rowMatches,
  type SqlStatement,
  type SqlValue,
} from "./db-statement"
import { nanoid } from "nanoid"

// These former SQL event tables are intentionally aggregate-only. Routing
// every indication/Real-stage evaluation to one Redis hash minted more than
// 67k permanent keys in a two-minute 15-symbol production soak. Callers must
// use statistics-tracker's bounded hourly rollups instead.
const HIGH_FREQUENCY_ROLLUP_ONLY_TABLES = new Set(["indications", "strategies_real"])

// Owned by the Redis-native modules (redis-db, the engine, the settings store).
// Their live keys do not follow the shim's `table` + `table:{id}` layout, so a
// legacy SQL write must never be translated onto them: it is refused, loudly.
const NATIVE_STORE_TABLES = new Set([
  "connections", "connection", "exchange_connections",
  "settings", "config", "system_settings", "trade_engine_state",
  "market_data", "candles", "ohlcv",
])

// Written by the engine under its own key schemes; readable and insertable here,
// but an UPDATE or DELETE would only touch a stray copy.
const ENGINE_OWNED_TABLES = new Set(["trades", "positions", "orders", "indications", "strategies_real"])

const refusedStatements = new Set<string>()

/** Report a write that changed nothing. Once per table and kind: callers poll. */
function refuseWrite(upper: string): { rows: any[]; rowCount: number } {
  const label = upper.match(/^(UPDATE\s+\w+|DELETE\s+FROM\s+\w+|\w+)/)?.[1] || "statement"
  if (!refusedStatements.has(label)) {
    refusedStatements.add(label)
    console.warn(`[v0] [DB Shim] ${label} is not supported on Redis; no rows were changed`)
  }
  return { rows: [], rowCount: 0 }
}

async function readTableRows(client: any, statement: SqlStatement): Promise<any[]> {
  const { table } = statement
  const ids = idsFromWhere(statement.where) ?? await client.smembers(table)
  const rows = await mapWithConcurrency(ids as string[], 32, async (id) => {
    const row = await client.hgetall(`${table}:${id}`)
    return row && Object.keys(row).length > 0 ? { ...row, id } : null
  })
  return rows.filter((row) => row && rowMatches(row, statement.where))
}

async function runTableStatement(statement: SqlStatement): Promise<{ rows: any[]; rowCount: number }> {
  const client = getRedisClient() as any
  const { table } = statement
  const rows = await readTableRows(client, statement)
  if (statement.kind === "select") {
    const selected = orderAndLimit(rows, statement)
    return { rows: selected, rowCount: selected.length }
  }
  if (statement.kind === "delete") {
    await mapWithConcurrency(rows, 32, async (row) => {
      await client.del(`${table}:${row.id}`)
      await client.srem(table, row.id)
    })
    return { rows, rowCount: rows.length }
  }
  const assigned = statement.assignments.filter(({ column, value }) => column !== "id" && value !== undefined)
  const patch: Record<string, string> = {}
  const cleared: string[] = []
  for (const { column, value } of assigned) {
    if (value === null) cleared.push(column)
    else patch[column] = encodeSqlValue(value)
  }
  const updated = await mapWithConcurrency(rows, 32, async (row) => {
    const key = `${table}:${row.id}`
    if (Object.keys(patch).length > 0) await client.hset(key, patch)
    if (cleared.length > 0) await client.hdel(key, ...cleared)
    const next = { ...row, ...patch }
    for (const column of cleared) delete next[column]
    return next
  })
  return { rows: updated, rowCount: updated.length }
}

/** Always returns "redis" */
export function getDatabaseType(): string {
  return "redis"
}

export async function getClient(): Promise<any> {
  return getRedisClient()
}

export function resetDatabaseClients(): void {}

/**
 * Parse a SQL-like query and route to Redis. Connections, settings, market data,
 * orders, positions and logs map to their native stores (read only); every other
 * single-table statement runs on `<table>` (id set) + `<table>:{id}` (hash), see
 * lib/db-statement.ts for the supported subset. A write that cannot be carried
 * out returns `rowCount: 0` and warns: it never claims a change.
 */
async function routeQuery(queryText: string, params: any[] = []): Promise<{ rows: any[], rowCount: number }> {
  await initRedisDb()
  const q = queryText.trim().replace(/\s+/g, " ")
  const upper = q.toUpperCase()

  try {
    const statement = parseSqlStatement(queryText, params as SqlValue[])

    // ---- UPDATE / DELETE ----
    if (upper.startsWith("UPDATE") || upper.startsWith("DELETE")) {
      return statement && !NATIVE_STORE_TABLES.has(statement.table) && !ENGINE_OWNED_TABLES.has(statement.table)
        ? await runTableStatement(statement)
        : refuseWrite(upper)
    }

    // ---- SELECT FROM connections ----
    if (upper.includes("FROM CONNECTIONS") || upper.includes("FROM CONNECTION")) {
      if (upper.includes("WHERE") && params.length > 0) {
        const conn = await redisGetConnection(String(params[0]))
        return { rows: conn ? [conn] : [], rowCount: conn ? 1 : 0 }
      }
      const all = await redisGetAll()
      return { rows: all, rowCount: all.length }
    }

    // ---- SELECT FROM settings / config ----
    if (upper.includes("FROM SETTINGS") || upper.includes("FROM CONFIG") || upper.includes("FROM SYSTEM_SETTINGS")) {
      if (params.length > 0) {
        const val = await redisGetSettings(String(params[0]))
        if (val !== null && val !== undefined) {
          const row = typeof val === "object" ? val : { key: String(params[0]), value: val }
          return { rows: [row], rowCount: 1 }
        }
        return { rows: [], rowCount: 0 }
      }
      return { rows: [], rowCount: 0 }
    }

    // ---- SELECT FROM market_data / candles / ohlcv ----
    if (upper.includes("FROM MARKET_DATA") || upper.includes("FROM CANDLES") || upper.includes("FROM OHLCV")) {
      if (params.length >= 1) {
        const interval = params.length >= 2 ? String(params[1]) : "1m"
        const data = await redisGetMarketData(String(params[0]), interval)
        return { rows: data || [], rowCount: (data || []).length }
      }
      return { rows: [], rowCount: 0 }
    }

    // ---- SELECT FROM trades / positions / orders ----
    if (upper.includes("FROM TRADES") || upper.includes("FROM POSITIONS") || upper.includes("FROM ORDERS")) {
      const client = getRedisClient()
      const table = upper.includes("FROM TRADES") ? "trades" : upper.includes("FROM POSITIONS") ? "positions" : "orders"
      
      if (upper.includes("WHERE") && params.length > 0) {
        const key = `${table}:${params[0]}`
        const item = await client.hgetall(key)
        if (item && Object.keys(item).length > 0) {
          return { rows: [{ ...item, id: params[0] }], rowCount: 1 }
        }
        return { rows: [], rowCount: 0 }
      }
      
      const keys = await client.smembers(table)
      const items: any[] = []
      for (const k of keys.slice(0, 100)) {
        const item = await client.hgetall(`${table}:${k}`)
        if (item && Object.keys(item).length > 0) {
          items.push({ ...item, id: k })
        }
      }
      return { rows: items, rowCount: items.length }
    }

    // ---- SELECT FROM indications ----
    if (upper.includes("FROM INDICATIONS")) {
      const client = getRedisClient()
      
      if (upper.includes("WHERE") && params.length > 0) {
        // Get indications for a specific connection
        const connId = params[0]
        const keys = await scanRedisKeys(client, `indications:${connId}:*`, { count: 250 })
        const items: any[] = []
        for (const key of keys.slice(0, 100)) {
          const data = await client.get(key)
          if (data) {
            try {
              items.push(JSON.parse(data))
            } catch {
              items.push({ key, data })
            }
          }
        }
        return { rows: items, rowCount: items.length }
      }
      
      return { rows: [], rowCount: 0 }
    }

    // ---- Single-table SELECT ----
    if (
      statement?.kind === "select"
      && !NATIVE_STORE_TABLES.has(statement.table)
      && !["logs", "error_logs", "monitoring"].includes(statement.table)
    ) {
      const result = await runTableStatement(statement)
      if (result.rows.length > 0) return result
      // Rows written through the settings store keep their id lookup.
      const ids = idsFromWhere(statement.where)
      const settingsValue = ids?.length === 1 ? await redisGetSettings(`${statement.table}:${ids[0]}`) : null
      if (!settingsValue) return result
      const row = typeof settingsValue === "object" ? settingsValue : { key: ids![0], value: settingsValue }
      return rowMatches({ id: ids![0], ...row }, statement.where) ? { rows: [row], rowCount: 1 } : result
    }

    // ---- SELECT FROM logs / errors / monitoring ----
    if (upper.includes("FROM LOGS") || upper.includes("FROM ERROR_LOGS") || upper.includes("FROM MONITORING")) {
      const client = getRedisClient()
      const listKey = upper.includes("FROM ERROR_LOGS") ? "error_logs" : upper.includes("FROM MONITORING") ? "monitoring_logs" : "logs"
      const items = await client.lrange(listKey, 0, 99)
      const parsed = items.map((item: any) => {
        try { return typeof item === "string" ? JSON.parse(item) : item } catch { return { message: item } }
      })
      return { rows: parsed, rowCount: parsed.length }
    }

    // ---- AGGREGATE QUERIES (COUNT, SUM, AVG, GROUP BY) ----
    if ((upper.includes("SELECT COUNT") || upper.includes("SUM(") || upper.includes("AVG(") || upper.includes("GROUP BY")) && !upper.includes("*")) {
      const tableMatch = upper.match(/FROM\s+(\w+)/i)
      const groupByMatch = upper.match(/GROUP BY\s+(\w+)/i)
      
      if (tableMatch) {
        const client = getRedisClient()
        const table = tableMatch[1].toLowerCase()
        const groupByField = groupByMatch ? groupByMatch[1].toLowerCase() : null
        
        // Extract aggregate functions
        const aggregates: {fn: string, field: string, alias: string}[] = []
        const aggregateMatches = q.matchAll(/(COUNT|SUM|AVG)\(([^)]+)\)\s*(?:AS\s+(\w+))?/gi)
        for (const match of aggregateMatches) {
          aggregates.push({
            fn: match[1].toUpperCase(),
            field: match[2].trim(),
            alias: match[3] || match[2].trim()
          })
        }
        
        // Get all items from table
        const ids = await client.smembers(table)
        const items: any[] = []
        for (const id of ids) {
          const item = await client.hgetall(`${table}:${id}`)
          if (item && Object.keys(item).length > 0) {
            // Parse numeric values
            const parsed: any = { id }
            for (const [k, v] of Object.entries(item)) {
              if (typeof v === 'string' && !isNaN(Number(v))) {
                parsed[k] = Number(v)
              } else {
                parsed[k] = v
              }
            }
            items.push(parsed)
          }
        }
        
        // Apply WHERE date filter if present
        let filteredItems = items
        const dateFilterMatch = upper.match(/(\w+)\s*>\s*datetime\('now',\s*\?\)/i)
        if (dateFilterMatch && params.length > 0) {
          const dateField = dateFilterMatch[1].toLowerCase()
          const timeDelta = params[params.length - 1] as string
          
          // Parse time delta like "-24 hours"
          const hoursMatch = timeDelta.match(/-(\d+)\s+hours?/i)
          if (hoursMatch) {
            const hoursBack = parseInt(hoursMatch[1])
            const cutoffTime = Date.now() - (hoursBack * 60 * 60 * 1000)
            
            filteredItems = items.filter(item => {
              if (!item[dateField]) return false
              const itemTime = new Date(item[dateField]).getTime()
              return itemTime > cutoffTime
            })
          }
        }
        
        // Apply connection_id filter if present
        const connFilterMatch = upper.match(/connection_id\s*=\s*\?/i)
        if (connFilterMatch && params.length > 0) {
          const connectionId = params[0]
          filteredItems = filteredItems.filter(item => item.connection_id === connectionId)
        }
        
        // Group items if GROUP BY is specified
        const groups: Record<string, any[]> = {}
        if (groupByField) {
          for (const item of filteredItems) {
            const key = item[groupByField] || 'unknown'
            if (!groups[key]) groups[key] = []
            groups[key].push(item)
          }
        } else {
          groups['all'] = filteredItems
        }
        
        // Calculate aggregates for each group
        const results: any[] = []
        for (const [groupKey, groupItems] of Object.entries(groups)) {
          const result: any = {}
          
          if (groupByField) {
            result[groupByField] = groupKey
          }
          
          for (const agg of aggregates) {
            if (agg.fn === 'COUNT') {
              result[agg.alias] = groupItems.length
            } else if (agg.fn === 'SUM' && agg.field !== '*') {
              result[agg.alias] = groupItems.reduce((sum, item) => sum + (Number(item[agg.field]) || 0), 0)
            } else if (agg.fn === 'AVG' && agg.field !== '*') {
              const sum = groupItems.reduce((sum, item) => sum + (Number(item[agg.field]) || 0), 0)
              result[agg.alias] = groupItems.length > 0 ? sum / groupItems.length : 0
            }
          }
          
          results.push(result)
        }
        
        return { rows: results, rowCount: results.length }
      }
      
      return { rows: [{ count: 0 }], rowCount: 1 }
    }
    
    // ---- SELECT COUNT * ----
    if (upper.includes("SELECT COUNT(*)")) {
      const tableMatch = upper.match(/FROM\s+(\w+)/i)
      if (tableMatch) {
        const client = getRedisClient()
        const table = tableMatch[1].toLowerCase()
        const keys = await client.smembers(table)
        return { rows: [{ count: keys.length }], rowCount: 1 }
      }
      return { rows: [{ count: 0 }], rowCount: 1 }
    }

    // ---- INSERT INTO ----
    if (upper.startsWith("INSERT")) {
      const tableMatch = upper.match(/INTO\s+(\w+)/i)
      if (tableMatch) {
        const table = tableMatch[1].toLowerCase()
        if (HIGH_FREQUENCY_ROLLUP_ONLY_TABLES.has(table)) {
          return {
            rows: [{ id: `bounded-hourly-rollup:${table}`, created_at: new Date().toISOString() }],
            rowCount: 0,
          }
        }
        const client = getRedisClient()
        const insert = parseSqlInsert(queryText, params as SqlValue[])
        const data: Record<string, SqlValue> = {}
        insert?.columns.forEach((column, index) => { data[column] = insert.values[index] })
        // A caller that supplies the primary key reads the row back by it
        // (`SELECT ... WHERE id = $1`); storing it under a generated key made
        // that read empty, e.g. POST /api/presets answered with no body. A row
        // keyed by ON CONFLICT columns gets a stable id, so writing it again
        // updates it instead of adding a duplicate.
        const conflictKey = insert && insert.conflictColumns.length > 0
          && insert.conflictColumns.every((column) => data[column] !== null && data[column] !== undefined)
          ? insert.conflictColumns.map((column) => encodeURIComponent(encodeSqlValue(data[column]))).join(":")
          : ""
        const id = String(data.id ?? "").trim() || conflictKey || nanoid()

        if (table === "settings" || table === "config") {
          if (params.length >= 2) {
            await redisSetSettings(String(params[0]), params[1])
          }
          return { rows: [{ id, created_at: new Date().toISOString() }], rowCount: 1 }
        }
        if (!insert || NATIVE_STORE_TABLES.has(table)) return refuseWrite(upper)

        const key = `${table}:${id}`
        if (insert.onExisting === "ignore" && Number(await client.exists(key)) > 0) return { rows: [], rowCount: 0 }
        const row: Record<string, string> = { id }
        for (const [column, value] of Object.entries(data)) {
          if (column !== "id" && value !== null && value !== undefined) row[column] = encodeSqlValue(value)
        }
        if (!row.created_at) row.created_at = String((await client.hget(key, "created_at")) || new Date().toISOString())
        await client.hset(key, row)
        await client.sadd(table, id)
        return { rows: [row], rowCount: 1 }
      }
      return { rows: [], rowCount: 0 }
    }

    // ---- CREATE TABLE / ALTER TABLE / DROP ----
    if (upper.startsWith("CREATE") || upper.startsWith("ALTER") || upper.startsWith("DROP")) {
      return { rows: [], rowCount: 0 }
    }

    // Joins, aggregates over expressions and other SQL the shim cannot run.
    return { rows: [], rowCount: 0 }
  } catch (error) {
    console.error("[v0] [DB Shim] Error routing query:", error instanceof Error ? error.message : String(error))
    // A failed write must reach the caller; an empty read keeps the UI usable.
    if (/^(UPDATE|DELETE)/.test(upper)) throw error
  }

  return { rows: [], rowCount: 0 }
}

/** Compatibility wrapper for execute() */
export async function execute(queryText: string, params: any[] = []): Promise<{ rowCount: number }> {
  const result = await routeQuery(queryText, params)
  return { rowCount: result.rowCount }
}

/** Compatibility wrapper for insertReturning() */
export async function insertReturning(queryText: string, params: any[] = []): Promise<any> {
  const result = await routeQuery(queryText, params)
  return result.rows[0] || { id: nanoid(), created_at: new Date().toISOString(), updated_at: new Date().toISOString() }
}

/** Compatibility wrapper for query() */
export async function query<T = any>(queryText: string, params: any[] = []): Promise<T[]> {
  const result = await routeQuery(queryText, params)
  return result.rows as T[]
}

/** Compatibility wrapper for queryOne() */
export async function queryOne<T = any>(queryText: string, params: any[] = []): Promise<T | null> {
  const results = await query<T>(queryText, params)
  return results.length > 0 ? results[0] : null
}

/** Compatibility wrapper for sql tagged template */
export async function sql<T = any>(strings: TemplateStringsArray, ...values: any[]): Promise<T[]> {
  let queryText = strings[0]
  for (let i = 0; i < values.length; i++) {
    queryText += `$${i + 1}` + strings[i + 1]
  }
  return query<T>(queryText, values)
}

export function generateId(): string {
  return nanoid()
}

export function dbNow(): string {
  return new Date().toISOString()
}

export async function runStartupMigrations(): Promise<void> {
  try {
    const { initRedis } = await import("./redis-db")
    await initRedis()
  } catch (error) {
    console.warn("[v0] Startup migrations failed:", error)
  }
}
