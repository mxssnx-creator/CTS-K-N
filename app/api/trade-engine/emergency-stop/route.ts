import { NextResponse } from "next/server"
import { getGlobalTradeEngineCoordinator } from "@/lib/trade-engine"
import { SystemLogger } from "@/lib/system-logger"
import { withSharedPersistenceLease } from "@/lib/redis-db"
import { invalidateTradeEngineStatusCache } from "@/lib/trade-engine-status-cache"
import { executeEmergencyStop, type EmergencyStopReport } from "@/lib/emergency-stop"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

async function runEmergencyStop(): Promise<EmergencyStopReport> {
  let entered = false
  const work = () => {
    entered = true
    return executeEmergencyStop(getGlobalTradeEngineCoordinator())
  }
  try {
    return await withSharedPersistenceLease("api:trade-engine:emergency-stop", work, {
      ttlMs: 180_000,
      waitMs: 5_000,
    })
  } catch (error) {
    // A busy snapshot lease must not keep the local engines trading.
    if (entered) throw error
    const report = await work()
    report.failures.push(`shared state lease: ${error instanceof Error ? error.message : String(error)}`)
    return report
  }
}

/**
 * POST /api/trade-engine/emergency-stop
 *
 * Halts every lane that can open a position: the engines, the Main, Preset and
 * Signal switches of every connection (which also gate the bots) and
 * Direct-Trade. Nothing resumes on the next Global Start; each switch has to be
 * turned on again. Open positions keep the protection orders on the exchange.
 *
 * Answers `success: true` only when every step was applied and verified.
 */
export async function POST() {
  invalidateTradeEngineStatusCache()
  console.log("[v0] EMERGENCY STOP INITIATED")
  try {
    const report = await runEmergencyStop()
    const timestamp = new Date().toISOString()
    const success = report.failures.length === 0
    const summary = `connections disabled: ${report.connectionsDisabled.join(", ") || "none were on"}; `
      + `Direct-Trade stopped: ${report.directTradeStopped.join(", ") || "none was on"}`
    await SystemLogger.logTradeEngine(
      success
        ? `Emergency stop completed at ${timestamp}; ${summary}`
        : `Emergency stop INCOMPLETE at ${timestamp}; ${summary}; failed: ${report.failures.join("; ")}`,
      "error",
    ).catch(() => undefined)

    if (!success) {
      return NextResponse.json({
        success: false,
        error: "Emergency stop incomplete - manual intervention required",
        details: report.failures.join("; "),
        timestamp,
        ...report,
      }, { status: 500 })
    }
    return NextResponse.json({
      success: true,
      message: "Emergency stop activated successfully",
      timestamp,
      ...report,
      actions_taken: [
        "Global trade engine coordinator stopped",
        `Live, preset and signal trading disabled on ${report.connectionsDisabled.length} connection(s)`,
        `Direct-Trade stopped on ${report.directTradeStopped.length} connection(s)`,
      ],
    })
  } catch (error) {
    console.error("[v0] EMERGENCY STOP FAILED:", error)
    await SystemLogger.logError(error, "trade-engine", "Emergency Stop API - CRITICAL FAILURE").catch(() => undefined)
    return NextResponse.json({
      success: false,
      error: "Emergency stop failed - manual intervention required",
      details: error instanceof Error ? error.message : "Unknown error",
    }, { status: 500 })
  } finally {
    invalidateTradeEngineStatusCache()
  }
}
