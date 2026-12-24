import { type NextRequest, NextResponse } from "next/server"
import { initRedis, getRedisClient } from "@/lib/redis-db"
import { iterateRedisKeys } from "@/lib/redis-scan"

export const dynamic = "force-dynamic"

const TEXT_FIELDS = new Set(["id", "preset_id", "connection_id", "status", "error_message"])
const LIST_FIELDS = new Set(["symbols", "tested_symbols"])

/** The hash stores text; the page formats numbers and reads the symbol list. */
function parseResult(row: Record<string, string>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(row).map(([field, value]) => {
    if (LIST_FIELDS.has(field)) {
      try { return [field, JSON.parse(value)] } catch { return [field, []] }
    }
    const number = Number(value)
    return [field, TEXT_FIELDS.has(field) || value === "" || !Number.isFinite(number) ? value : number]
  }))
}

export async function GET(request: NextRequest) {
  try {
    const searchParams = request.nextUrl.searchParams
    const presetId = searchParams.get("presetId")
    const connectionId = searchParams.get("connectionId")
    const status = searchParams.get("status")

    await initRedis()
    const client = getRedisClient()

    // Get all backtest result keys from Redis
    const results: Array<Record<string, any>> = []

    for await (const key of iterateRedisKeys(client, "backtest_result:*", { count: 250 })) {
      const data = await (client as any).hgetall(key)
      if (data && Object.keys(data).length > 0) {
        // Apply filters
        if (presetId && data.preset_id !== presetId) continue
        if (connectionId && data.connection_id !== connectionId) continue
        if (status && data.status !== status) continue
        results.push(parseResult(data))
      }
    }

    // Sort by created_at descending and limit to 100
    results.sort((a, b) => {
      const dateA = new Date(a.created_at || 0)
      const dateB = new Date(b.created_at || 0)
      return dateB.getTime() - dateA.getTime()
    })

    return NextResponse.json(results.slice(0, 100))
  } catch (error) {
    console.error("[v0] Failed to fetch backtest results:", error)
    return NextResponse.json({ error: "Failed to fetch backtest results" }, { status: 500 })
  }
}
