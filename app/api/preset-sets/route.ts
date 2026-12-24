import { type NextRequest, NextResponse } from "next/server"
import {
  createPresetConfigurationSet,
  listPresetConfigurationSets,
  PresetConfigurationSetInputError,
} from "@/lib/preset-configuration-sets"

export const dynamic = "force-dynamic"

// GET /api/preset-sets - Get all configuration sets
export async function GET() {
  try {
    return NextResponse.json(await listPresetConfigurationSets())
  } catch (error) {
    console.error("[v0] Failed to fetch preset sets:", error)
    return NextResponse.json({ error: "Failed to fetch preset sets" }, { status: 500 })
  }
}

// POST /api/preset-sets - Create new configuration set
export async function POST(request: NextRequest) {
  try {
    return NextResponse.json(await createPresetConfigurationSet(await request.json().catch(() => null)))
  } catch (error) {
    if (error instanceof PresetConfigurationSetInputError) {
      return NextResponse.json({ error: error.message }, { status: 400 })
    }
    console.error("[v0] Failed to create preset set:", error)
    return NextResponse.json({ error: "Failed to create preset set" }, { status: 500 })
  }
}
