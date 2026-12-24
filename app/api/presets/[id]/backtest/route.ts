import { type NextRequest, NextResponse } from "next/server"
import { BacktestInputError, runPresetBacktest } from "@/lib/backtest-engine"

export const dynamic = "force-dynamic"
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params
    const body = (await request.json().catch(() => null)) || {}
    const { connection_id, period_days } = body

    if (!connection_id) {
      return NextResponse.json({ error: "Connection ID required" }, { status: 400 })
    }

    const backtestId = await runPresetBacktest(id, String(connection_id), Number(period_days || 30))

    return NextResponse.json({ backtest_id: backtestId, status: "running" }, { status: 201 })
  } catch (error) {
    if (error instanceof BacktestInputError) return NextResponse.json({ error: error.message }, { status: 400 })
    console.error("[v0] Failed to start backtest:", error)
    return NextResponse.json({ error: "Failed to start backtest" }, { status: 500 })
  }
}
