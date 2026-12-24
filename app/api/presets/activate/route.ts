import { NextResponse } from "next/server"
import { query } from "@/lib/db"
import { getConnection, setSettings } from "@/lib/redis-db"
import { getWebSocketManager } from "@/lib/websocket-server"
import { SystemLogger } from "@/lib/system-logger"
import { parsePresetRow } from "@/lib/preset-rows"

export const dynamic = "force-dynamic"
export async function POST(request: Request) {
  try {
    const body = await request.json()
    const { presetId, connectionId } = body
    const scopedConnectionId = String(connectionId || "").trim()

    if (!presetId) {
      return NextResponse.json({ error: "Preset ID is required" }, { status: 400 })
    }
    if (!scopedConnectionId) {
      return NextResponse.json({ error: "Select an active connection before activating a preset" }, { status: 400 })
    }

    const connection = await getConnection(scopedConnectionId)
    if (!connection) {
      return NextResponse.json({ error: "Selected connection was not found" }, { status: 404 })
    }

    console.log(`[v0] [API] [Presets] Activating preset: ${presetId}`)
    await SystemLogger.logAPI(`Activating preset: ${presetId}`, "info", "POST /api/presets/activate")

    const presetResult = await query("SELECT * FROM presets WHERE id = $1", [presetId])
    const preset = presetResult[0] ? parsePresetRow(presetResult[0]) : null

    if (!preset) {
      return NextResponse.json({ error: "Preset not found" }, { status: 404 })
    }

    await setSettings(`active_preset:${scopedConnectionId}`, {
      id: presetId,
      name: preset.name,
      activatedAt: new Date().toISOString(),
      connectionId: scopedConnectionId,
    })

    const activeConfig = {
      id: presetId,
      name: preset.name,
      description: preset.description,
      indication_types: preset.indication_types,
      indication_ranges: preset.indication_ranges,
      takeprofit_steps: preset.takeprofit_steps,
      stoploss_ratios: preset.stoploss_ratios,
      trailing_enabled: preset.trailing_enabled,
      trail_starts: preset.trail_starts,
      trail_stops: preset.trail_stops,
      strategy_types: preset.strategy_types,
      min_profit_factor: preset.min_profit_factor,
      min_win_rate: preset.min_win_rate,
      max_drawdown: preset.max_drawdown,
    }

    const wsManager = getWebSocketManager()
    wsManager.broadcast({
      type: "preset_activated",
      data: {
        presetId,
        name: preset.name,
        connectionId: scopedConnectionId,
        activatedAt: new Date().toISOString(),
        config: activeConfig,
      },
      timestamp: new Date().toISOString(),
    })

    console.log(`[v0] [API] [Presets] Preset ${presetId} (${preset.name}) activated successfully`)
    await SystemLogger.logAPI(`Preset activated: ${preset.name} (${presetId})`, "info", "POST /api/presets/activate")

    return NextResponse.json({
      success: true,
      message: `Preset ${preset.name} activated successfully`,
      name: preset.name,
      presetId,
      connectionId: scopedConnectionId,
      config: activeConfig,
    })
  } catch (error) {
    console.error("[v0] [API] [Presets] Error activating preset:", error)
    await SystemLogger.logError(error, "api", "POST /api/presets/activate")
    return NextResponse.json(
      { error: "Failed to activate preset", details: error instanceof Error ? error.message : "Unknown error" },
      { status: 500 }
    )
  }
}
