import { NextResponse } from "next/server"
import { getCanonicalConnectionSettingsOverlay, overlayNonEmpty } from "@/lib/connection-settings-overlay"
import { getEngineTimings, refreshEngineTimings } from "@/lib/engine-timings"
import { getAllConnections, getAppSettings, getConnection, initRedis, isConnectionAssignedToMain } from "@/lib/redis-db"
import { readTpStepReport } from "@/lib/tp-step-status"

export const dynamic = "force-dynamic"

/** Floors, hold, pause and proof-gate state per take-profit step and side. One report per managed connection. */
export async function GET(request: Request) {
  try {
    await initRedis()
    const requested = String(new URL(request.url).searchParams.get("connection_id") || "").trim()
    const [app, , connections] = await Promise.all([
      getAppSettings(),
      refreshEngineTimings(),
      requested ? getConnection(requested).then((row: any) => (row ? [row] : [])) : getAllConnections(),
    ])
    const managed = (connections as any[]).filter((row) => row?.id && (requested || isConnectionAssignedToMain(row)))
    const reports = await Promise.all(managed.map(async (row) => {
      const gateSettings = { ...(app || {}), ...row } as Record<string, unknown>
      const saved = await getCanonicalConnectionSettingsOverlay(String(row.id)).catch(() => ({}))
      const settings = overlayNonEmpty({ ...(app || {}) } as Record<string, unknown>, saved as Record<string, unknown>)
      const cost = [row.positionCost, row.exchangePositionCost, row.exchange_position_cost, row.position_cost_percent, row.positionCostPercent,
        gateSettings.exchangePositionCost, gateSettings.positionCost].map(Number).find((value) => value > 0)
      return readTpStepReport({ connectionId: String(row.id), settings, gateSettings, positionCostPct: cost, timings: getEngineTimings() })
    }))
    return NextResponse.json({ reports })
  } catch (error) {
    console.error("[v0] TP step statistics failed:", error)
    return NextResponse.json({ error: "TP step statistics are not available" }, { status: 500 })
  }
}
