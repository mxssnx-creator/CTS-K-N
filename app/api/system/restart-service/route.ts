import { NextRequest, NextResponse } from "next/server"
import { authorizeAdminRequest } from "@/lib/admin-auth"
import { POST as restartTradeEngine } from "@/app/api/trade-engine/restart/route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/**
 * Restarts the trade engine, which owns the indication and strategy workers.
 *
 * Earlier versions "restarted" by deleting `trade_engine:*`, `indication:*`,
 * `strategy:*` and `persist:*` keys, so a restart erased operator state and
 * results, left the engine stopped and still reported success. Nothing is
 * deleted here, and the answer is the engine's verified restart result.
 */
export async function POST(request: NextRequest) {
  const authorization = await authorizeAdminRequest(request)
  if (!authorization.ok) {
    return NextResponse.json({ success: false, error: authorization.error }, { status: authorization.status })
  }

  const service = String((await request.json().catch(() => null))?.service || "")
  if (service !== "trade-engine" && service !== "all-services") {
    return NextResponse.json({
      success: false,
      error: service === "indications-engine" || service === "strategies-engine" || service === "all-modules"
        ? `${service} runs inside the trade engine; restart "trade-engine" instead`
        : `Unknown service: ${service || "(none)"}`,
    }, { status: 400 })
  }
  return restartTradeEngine(new NextRequest(new URL("/api/trade-engine/restart", request.url), {
    method: "POST",
    body: "{}",
  }))
}
