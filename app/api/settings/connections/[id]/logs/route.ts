import { type NextRequest, NextResponse } from "next/server"
import { initRedis } from "@/lib/redis-db"
import { SystemLogger } from "@/lib/system-logger"

export const dynamic = "force-dynamic"

// GET the newest system log entries written for one connection
export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params
    await initRedis()
    const entries = await SystemLogger.getLogs(undefined, 1000)
    const logs = entries
      .filter(({ metadata }) => String(metadata?.connectionId ?? metadata?.connection_id ?? "") === id)
      .slice(0, 100)
      .map(({ timestamp, level, message }) => ({ timestamp, level, message }))
    return NextResponse.json({ logs })
  } catch (error) {
    console.error("[v0] Failed to fetch connection logs:", error)
    return NextResponse.json({ error: "Failed to fetch connection logs", logs: [] }, { status: 500 })
  }
}
