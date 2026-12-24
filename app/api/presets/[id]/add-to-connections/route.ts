import { type NextRequest, NextResponse } from "next/server"
import { query } from "@/lib/db"

export const dynamic = "force-dynamic"

/**
 * This route used to write rows with invented credentials into a table nothing
 * reads and then reported "Created N connection(s)". A connection needs the
 * operator's own API credentials, and a preset runs on an existing connection.
 */
export async function POST(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params
    const [preset] = await query("SELECT * FROM presets WHERE id = ?", [id])
    if (!preset) return NextResponse.json({ error: "Preset not found" }, { status: 404 })
    return NextResponse.json({
      error: "A preset cannot create connections. Add the connection in Settings, then activate the preset for it with POST /api/presets/activate.",
    }, { status: 501 })
  } catch (error) {
    console.error("[v0] Failed to read preset:", error)
    return NextResponse.json({ error: "Failed to read preset" }, { status: 500 })
  }
}
