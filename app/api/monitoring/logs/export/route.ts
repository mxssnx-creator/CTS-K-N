import { NextResponse } from "next/server"
import { initRedis } from "@/lib/redis-db"
import { SystemLogger } from "@/lib/system-logger"

export const dynamic = "force-dynamic"

/** Quoted, and kept as text when a spreadsheet would read it as a formula. */
function csvCell(value: unknown): string {
  const text = value === undefined || value === null ? "" : typeof value === "string" ? value : JSON.stringify(value)
  return `"${(/^[=+\-@\t\r]/.test(text) ? `'${text}` : text).replace(/"/g, '""')}"`
}

function parseTime(value: string | null): number | null {
  if (!value) return null
  const time = Date.parse(value)
  return Number.isFinite(time) ? time : Number.NaN
}

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url)
    const format = searchParams.get("format") || "json"
    const level = searchParams.get("level")
    const category = searchParams.get("category")
    const startDate = searchParams.get("startDate")
    const endDate = searchParams.get("endDate")
    // The log store keeps and returns at most 1000 entries per read.
    const limit = Math.max(1, Math.min(1000, Number.parseInt(searchParams.get("limit") || "1000", 10) || 1000))

    const start = parseTime(startDate)
    const end = parseTime(endDate)
    if (Number.isNaN(start) || Number.isNaN(end)) {
      return NextResponse.json({ error: "startDate and endDate must be dates" }, { status: 400 })
    }

    await initRedis()
    const entries = await SystemLogger.getLogs(category && category !== "all" ? category : undefined, 1000)
    const logs = entries
      .filter((entry) => {
        const time = Date.parse(entry.timestamp)
        return (!level || level === "all" || entry.level === level)
          && (start === null || time >= start)
          && (end === null || time <= end)
      })
      .sort((left, right) => Date.parse(right.timestamp) - Date.parse(left.timestamp))
      .slice(0, limit)

    if (format === "csv") {
      const csv = [
        "ID,Timestamp,Level,Category,Message,Details",
        ...logs.map((log) =>
          [log.id, log.timestamp, log.level, log.category, log.message, log.metadata].map(csvCell).join(",")),
      ].join("\n")
      return new Response(csv, {
        headers: {
          "Content-Type": "text/csv",
          "Content-Disposition": `attachment; filename="logs-${new Date().toISOString().replace(/:/g, "-")}.csv"`,
        },
      })
    }

    return NextResponse.json({
      logs,
      meta: {
        count: logs.length,
        filters: { level, category, startDate, endDate },
        exportedAt: new Date().toISOString(),
      },
    })
  } catch (error) {
    console.error("[v0] Error exporting logs:", error)
    return NextResponse.json({ error: "Failed to export logs" }, { status: 500 })
  }
}
