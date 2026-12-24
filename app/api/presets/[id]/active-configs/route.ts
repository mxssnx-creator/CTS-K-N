import { NextResponse } from "next/server"
import { query } from "@/lib/db"
import { isTruthyFlag } from "@/lib/boolean-utils"

export const dynamic = "force-dynamic"

const NUMBERS = [
  "takeprofit_factor", "stoploss_ratio", "trail_start", "trail_stop", "profit_factor", "win_rate",
  "total_trades", "max_drawdown", "drawdown_hours", "sharpe_ratio",
] as const

function parseConfig(row: Record<string, any>) {
  const parsed: Record<string, any> = {
    ...row,
    trailing_enabled: isTruthyFlag(row.trailing_enabled),
    is_active: isTruthyFlag(row.is_active),
  }
  for (const field of NUMBERS) if (row[field] !== undefined) parsed[field] = Number(row[field])
  try { parsed.indicator_params = JSON.parse(row.indicator_params) } catch { /* keep the stored text */ }
  return parsed
}

/** The valid configurations of a preset's last test, best profit factor first. */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params
    const { searchParams } = new URL(request.url)
    const filters = [
      ["preset_id", id],
      ["connection_id", searchParams.get("connectionId")],
      ["symbol", searchParams.get("symbol")],
      ["indicator_type", searchParams.get("indicatorType")],
    ].filter((entry): entry is [string, string] => Boolean(entry[1]))

    const rows = await query(
      `SELECT * FROM preset_active_configs
       WHERE is_active = true AND ${filters.map(([column]) => `${column} = ?`).join(" AND ")}
       ORDER BY profit_factor DESC LIMIT 100`,
      filters.map(([, value]) => value),
    )
    return NextResponse.json(rows.map(parseConfig))
  } catch (error) {
    console.error("[v0] Failed to fetch active configurations:", error)
    return NextResponse.json({ error: "Failed to fetch active configurations" }, { status: 500 })
  }
}
