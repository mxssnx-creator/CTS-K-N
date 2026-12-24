import { type NextRequest, NextResponse } from "next/server"
import { query, sql } from "@/lib/db"
import { normalizePresetVolumeFactors, parsePresetRow, PRESET_NUMBER_LIST_DEFAULTS } from "@/lib/preset-rows"
import {
  PRESET_DEFAULT_INDICATION_RANGES,
  PRESET_DEFAULT_INDICATION_TYPES,
  PRESET_DEFAULT_MIN_PF_RATIO,
  PRESET_DEFAULT_STRATEGY_TYPES,
  presetNumberList,
  presetStringList,
} from "@/lib/preset-crud-defaults"
import { normalizeMainTradeStagePfRatio } from "@/lib/main-trade-profit-factor"

export const dynamic = "force-dynamic"

const LISTS = [
  "takeprofit_steps", "stoploss_ratios", "trail_starts", "trail_stops", "last_positions_counts",
  "main_positions_count", "block_sizes", "block_adjustment_ratios", "dca_levels",
] as const
const SCALARS = [
  "trailing_enabled", "block_adjustment_enabled", "dca_adjustment_enabled", "min_win_rate",
  "max_drawdown", "backtest_period_days", "backtest_enabled", "is_active",
] as const

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params
    const [preset] = await sql`
      SELECT * FROM presets WHERE id = ${id}
    `

    if (!preset) {
      return NextResponse.json({ error: "Preset not found" }, { status: 404 })
    }

    return NextResponse.json(parsePresetRow(preset))
  } catch (error) {
    console.error("[v0] Failed to fetch preset:", error)
    return NextResponse.json({ error: "Failed to fetch preset" }, { status: 500 })
  }
}

export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params
    const body = await request.json()

    const name = body.name === undefined ? undefined : String(body.name ?? "").trim()
    if (name === "") return NextResponse.json({ error: "Name is required" }, { status: 400 })

    // A field the request leaves out keeps its stored value.
    const changes: Record<string, unknown> = { name }
    if (body.description !== undefined) changes.description = body.description || null
    if (body.indication_types !== undefined) {
      changes.indication_types = JSON.stringify(presetStringList(body.indication_types, PRESET_DEFAULT_INDICATION_TYPES))
    }
    if (body.strategy_types !== undefined) {
      changes.strategy_types = JSON.stringify(presetStringList(body.strategy_types, PRESET_DEFAULT_STRATEGY_TYPES))
    }
    if (body.indication_ranges !== undefined) {
      changes.indication_ranges = JSON.stringify(presetNumberList(body.indication_ranges, PRESET_DEFAULT_INDICATION_RANGES))
    }
    for (const field of LISTS) {
      if (body[field] !== undefined) {
        changes[field] = JSON.stringify(presetNumberList(body[field], PRESET_NUMBER_LIST_DEFAULTS[field]))
      }
    }
    for (const field of SCALARS) if (body[field] !== undefined) changes[field] = body[field]
    if (body.volume_factors !== undefined) {
      changes.volume_factors = JSON.stringify(normalizePresetVolumeFactors(body.volume_factors))
    }
    if (body.min_profit_factor !== undefined) {
      changes.min_profit_factor = normalizeMainTradeStagePfRatio("base", body.min_profit_factor ?? PRESET_DEFAULT_MIN_PF_RATIO)
    }
    changes.updated_at = new Date().toISOString()

    const columns = Object.keys(changes)
    const [preset] = await query(
      `UPDATE presets SET ${columns.map((column) => `${column} = ?`).join(", ")} WHERE id = ? RETURNING *`,
      [...columns.map((column) => changes[column]), id],
    )

    if (!preset) {
      return NextResponse.json({ error: "Preset not found" }, { status: 404 })
    }

    return NextResponse.json(parsePresetRow(preset))
  } catch (error) {
    console.error("[v0] Failed to update preset:", error)
    return NextResponse.json({ error: "Failed to update preset" }, { status: 500 })
  }
}

export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params
    const [preset] = await sql`
      DELETE FROM presets WHERE id = ${id} RETURNING *
    `

    if (!preset) {
      return NextResponse.json({ error: "Preset not found" }, { status: 404 })
    }

    return NextResponse.json({ message: "Preset deleted successfully" })
  } catch (error) {
    console.error("[v0] Failed to delete preset:", error)
    return NextResponse.json({ error: "Failed to delete preset" }, { status: 500 })
  }
}
