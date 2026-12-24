import { NextResponse } from "next/server"
import { initRedis, getRedisClient } from "@/lib/redis-db"
import { iterateRedisKeys } from "@/lib/redis-scan"

export const dynamic = "force-dynamic"

const ARCHIVE_SECONDS = 90 * 24 * 60 * 60
const CONNECTION_ID = /^[A-Za-z0-9_.-]{1,96}$/

export async function POST(request: Request) {
  try {
    const body = (await request.json().catch(() => null)) || {}
    const connectionId = String(body.connectionId ?? "").trim()
    const hoursToKeep = Number(body.hoursToKeep)

    // The id becomes a key pattern: a wildcard in it would reach every connection.
    if (!CONNECTION_ID.test(connectionId)) {
      return NextResponse.json({ error: "A valid connectionId is required" }, { status: 400 })
    }
    // Zero or less would put the cutoff at or after now and delete current data.
    if (!Number.isFinite(hoursToKeep) || hoursToKeep <= 0) {
      return NextResponse.json({ error: "hoursToKeep must be more than zero" }, { status: 400 })
    }

    await initRedis()
    const client = getRedisClient() as any
    const cutoff = Date.now() - hoursToKeep * 60 * 60 * 1000
    const prefix = `market_data:${connectionId}:`

    let deletedCount = 0
    let failedCount = 0
    let keptCount = 0
    let totalProcessed = 0

    for await (const key of iterateRedisKeys(client, `${prefix}*`, { count: 250 })) {
      totalProcessed++
      try {
        // Candle series and envelopes are plain strings under the same prefix.
        if ((await client.type(key)) !== "hash") {
          keptCount++
          continue
        }
        const data = (await client.hgetall(key)) as Record<string, string> | null
        const recordTime = Date.parse(String(data?.timestamp ?? "")) || Number(data?.timestamp)
        if (!data || !Number.isFinite(recordTime) || recordTime >= cutoff) {
          keptCount++
          continue
        }

        // Archive first; the source key in the name keeps every record apart.
        const archiveKey = `archived_market_data:${connectionId}:${key.slice(prefix.length)}:${Date.now()}`
        await client.hset(archiveKey, data)
        await client.expire(archiveKey, ARCHIVE_SECONDS)
        await client.del(key)
        deletedCount++
      } catch (error) {
        failedCount++
        console.error(`[Cleanup] Error archiving record ${key}:`, error)
      }
    }

    return NextResponse.json({
      success: failedCount === 0,
      deletedCount,
      archivedCount: deletedCount,
      failedCount,
      keptCount,
      totalProcessed,
    }, { status: failedCount === 0 ? 200 : 500 })
  } catch (error) {
    console.error("[v0] Error cleaning up historical data:", error)
    return NextResponse.json({ error: "Failed to cleanup historical data", details: String(error) }, { status: 500 })
  }
}
