import { type NextRequest, NextResponse } from "next/server"
import { getConnection, initRedis, updateConnection } from "@/lib/redis-db"

export const dynamic = "force-dynamic"

const CAPABILITIES: Record<string, string[]> = {
  bybit: ["unified", "perpetual_futures", "spot", "leverage", "hedge_mode", "trailing"],
  bingx: ["futures", "perpetual_futures", "leverage", "hedge_mode"],
  pionex: ["futures", "perpetual_futures", "leverage", "hedge_mode"],
  orangex: ["futures", "perpetual_futures", "leverage"],
}

// POST stores the capabilities known for the connection's exchange
export async function POST(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params
    await initRedis()
    const connection = await getConnection(id)
    if (!connection) return NextResponse.json({ error: "Connection not found" }, { status: 404 })

    const capabilities = CAPABILITIES[String(connection.exchange || "").toLowerCase()] ?? ["basic"]
    await updateConnection(id, { api_capabilities: capabilities, updated_at: new Date().toISOString() })
    return NextResponse.json({ success: true, capabilities })
  } catch (error) {
    console.error("[v0] Failed to retrieve capabilities:", error)
    return NextResponse.json({ error: "Failed to retrieve capabilities" }, { status: 500 })
  }
}
