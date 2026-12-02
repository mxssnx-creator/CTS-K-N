/**
 * Node-only server boot. Imported from instrumentation.ts after the Edge
 * runtime has already returned, so Turbopack does not compile this graph
 * into the Edge instrumentation bundle.
 */

// MUST be the very first import. `lib/error-handler` installs process-level
// `uncaughtException`/`unhandledRejection` hooks as a module side effect that
// survive instead of exiting. Without this being first, any rejection during
// `completeStartup()` below (Redis init, migrations, reconciliation) hits
// Node's default behavior — an unhandled rejection crashes the process — and
// the supervisor (PM2/systemd) restarts it. That is the exact "session
// regularly restarting" failure mode: install the safety net before anything
// else can fail.
import "@/lib/error-handler"
import { isKiloDeploymentRuntime, isServerlessDeploymentRuntime } from "@/lib/deployment-runtime"
import { getRuntimeMaintenanceState } from "@/lib/runtime-maintenance"

const bootGuard = globalThis as unknown as {
  __v0_instrumentation_booted?: boolean
  __v0_instrumentation_boot_promise?: Promise<void> | null
  __v0_instrumentation_retry_timer?: ReturnType<typeof setTimeout>
}

function canRetryInProcess(): boolean {
  return !(
    process.env.DISABLE_IN_PROCESS_CONTINUITY === "1" ||
    isServerlessDeploymentRuntime()
  )
}

function scheduleStartupRetry(): void {
  if (!canRetryInProcess() || bootGuard.__v0_instrumentation_retry_timer) return
  bootGuard.__v0_instrumentation_retry_timer = setTimeout(() => {
    bootGuard.__v0_instrumentation_retry_timer = undefined
    void registerNodeInstrumentation()
  }, 60_000)
  bootGuard.__v0_instrumentation_retry_timer.unref?.()
  console.warn("[v0] [Instrumentation] critical startup will retry in 60 seconds")
}

export async function registerNodeInstrumentation(): Promise<void> {
  if (bootGuard.__v0_instrumentation_booted) return
  if (bootGuard.__v0_instrumentation_boot_promise) {
    return bootGuard.__v0_instrumentation_boot_promise
  }

  let bootPromise!: Promise<void>
  bootPromise = runDeterministicBoot().finally(() => {
    if (bootGuard.__v0_instrumentation_boot_promise === bootPromise) {
      bootGuard.__v0_instrumentation_boot_promise = null
    }
  })
  bootGuard.__v0_instrumentation_boot_promise = bootPromise
  return bootPromise
}

async function runDeterministicBoot(): Promise<void> {
  console.log("[v0] [Instrumentation] register() — beginning deterministic server boot...")

  try {
    const { completeStartup } = await import("@/lib/startup-coordinator")
    await completeStartup()
    const { recordInstrumentationRegistered } = await import("@/lib/startup-diagnostics")
    await recordInstrumentationRegistered().catch(() => {})
  } catch (err) {
    await import("@/lib/startup-diagnostics")
      .then(({ recordStartupError }) => recordStartupError(err, "completeStartup"))
      .catch(() => {})
    bootGuard.__v0_instrumentation_booted = false
    console.error("[v0] [Instrumentation] critical startup failed; engines remain stopped:", err instanceof Error ? err.message : err)
    if (canRetryInProcess()) {
      scheduleStartupRetry()
      return
    }
    if (isKiloDeploymentRuntime()) {
      console.error("[v0] [Instrumentation] Kilo request worker remains reachable; production engines stay stopped until startup is ready")
      return
    }
    throw err
  }

  const maintenance = getRuntimeMaintenanceState()
  if (maintenance.active) {
    console.warn(
      `[v0] [Instrumentation] runtime maintenance stop is active (${maintenance.reason}); ` +
        "trade-engine auto-start and in-process continuity remain disabled",
    )
  }

  if (!maintenance.active && process.env.DISABLE_TRADE_ENGINE_AUTOSTART !== "1") {
    try {
      const { recordStartupPhase } = await import("@/lib/startup-diagnostics")
      await recordStartupPhase("auto_start_running")
      const { initializeTradeEngineAutoStart } = await import("@/lib/trade-engine-auto-start")
      await initializeTradeEngineAutoStart()
    } catch (err) {
      const { recordStartupError } = await import("@/lib/startup-diagnostics")
      await recordStartupError(err, "initializeTradeEngineAutoStart").catch(() => {})
      console.error("[v0] [Instrumentation] auto-start init failed (continuing):", err instanceof Error ? err.message : err)
    }
  } else if (!maintenance.active) {
    console.warn("[v0] [Instrumentation] trade-engine auto-start disabled by DISABLE_TRADE_ENGINE_AUTOSTART=1")
    console.warn("[v0] [Instrumentation] background trade-engine auto-start skipped; explicit UI actions and continuity sweeps can start/reconcile engines")
  }

  if (!getRuntimeMaintenanceState().active && process.env.DISABLE_IN_PROCESS_CONTINUITY !== "1") {
    try {
      const { startServerContinuityRunner } = await import("@/lib/server-continuity-runner")
      startServerContinuityRunner()
      const { recordStartupPhase } = await import("@/lib/startup-diagnostics")
      await recordStartupPhase("continuity_runner_started")
    } catch (err) {
      const { recordStartupError } = await import("@/lib/startup-diagnostics")
      await recordStartupError(err, "startServerContinuityRunner").catch(() => {})
      console.error("[v0] [Instrumentation] continuity runner failed (continuing):", err instanceof Error ? err.message : err)
    }
  } else if (!getRuntimeMaintenanceState().active) {
    console.warn("[v0] [Instrumentation] in-process continuity disabled by DISABLE_IN_PROCESS_CONTINUITY=1")
    console.warn("[v0] [Instrumentation] background in-process continuity skipped; deployment cron or UI-triggered reconciliation remains available")
  }

  bootGuard.__v0_instrumentation_booted = true
  if (bootGuard.__v0_instrumentation_retry_timer) {
    clearTimeout(bootGuard.__v0_instrumentation_retry_timer)
    bootGuard.__v0_instrumentation_retry_timer = undefined
  }
  console.log("[v0] [Instrumentation] ✓ Server boot complete")
  try {
    const { recordStartupPhase } = await import("@/lib/startup-diagnostics")
    await recordStartupPhase("ready")
  } catch {}
}
