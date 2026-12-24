import { getAllConnections, getConnection, getRedisClient, initRedis, updateConnectionState } from "@/lib/redis-db"
import { allocateStateSwitchVersion } from "@/lib/engine-refresh-queue"
import {
  isConnectionLiveTradeEnabled,
  isConnectionPresetTradeEnabled,
  isConnectionSignalTradeEnabled,
  isTruthyFlag,
} from "@/lib/connection-state-utils"
import { DIRECT_TRADE_CONNECTION_INDEX_KEY, directTradeKeyspace } from "@/lib/direct-trade-keyspace"

/**
 * Every operator switch that can authorise a new exchange entry. The
 * `*_requested` twins are cleared too: Global Start re-enables live trading for
 * any connection that still carries a request, which would undo the stop.
 */
const TRADING_OFF = {
  is_live_trade: "0",
  live_trade_enabled: "0",
  live_trade_requested: "0",
  is_preset_trade: "0",
  preset_trade_enabled: "0",
  preset_trade_requested: "0",
  is_signal_trade: "0",
  signal_trade_enabled: "0",
  signal_trade_requested: "0",
  // Cleared so Global Start does not treat this as an ordinary, resumable stop.
  paused_by_global: "0",
  paused_preset_by_global: "0",
} as const

const MAX_SWITCH_ATTEMPTS = 3

export interface EmergencyStopReport {
  connectionsDisabled: string[]
  directTradeStopped: string[]
  enginesStopped: boolean
  /** Empty only when every step was applied and verified. */
  failures: string[]
}

function hasTradingSwitchOn(connection: any): boolean {
  return isConnectionLiveTradeEnabled(connection)
    || isConnectionPresetTradeEnabled(connection)
    || isConnectionSignalTradeEnabled(connection)
    || isTruthyFlag(connection?.live_trade_requested)
    || isTruthyFlag(connection?.preset_trade_requested)
    || isTruthyFlag(connection?.signal_trade_requested)
    || isTruthyFlag(connection?.paused_by_global)
    || isTruthyFlag(connection?.paused_preset_by_global)
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function disableConnection(id: string): Promise<boolean> {
  // A concurrent switch can supersede one attempt; the stop has to win.
  for (let attempt = 0; attempt < MAX_SWITCH_ATTEMPTS; attempt++) {
    const current = await getConnection(id)
    if (!current || !hasTradingSwitchOn(current)) return true
    const version = await allocateStateSwitchVersion(id, current)
    await updateConnectionState(id, {
      ...TRADING_OFF,
      state_switch_version: version,
      state_switch_action: "emergency_stop",
      updated_at: new Date().toISOString(),
    }, version)
  }
  return !hasTradingSwitchOn(await getConnection(id))
}

async function stopDirectTrade(client: any): Promise<string[]> {
  const scopes: Array<string | null> = [null, ...((await client.smembers(DIRECT_TRADE_CONNECTION_INDEX_KEY)) || [])]
  const stopped: string[] = []
  for (const scope of scopes) {
    const key = directTradeKeyspace(scope).state
    const raw = await client.get(key)
    if (!raw) continue
    const state = JSON.parse(raw)
    if (state?.enabled !== true) continue
    // Same as the Direct-Trade Stop button: `enabled` gates every new entry,
    // while `liveMode` stays so open live positions are still closed live.
    await client.set(key, JSON.stringify({ ...state, enabled: false }))
    stopped.push(scope || "legacy")
  }
  return stopped
}

/**
 * Halt every lane that can open a position. Each step runs even when an earlier
 * one failed, and a failure is reported instead of being claimed as done: an
 * operator who is told "stopped" will not look again.
 *
 * Order matters. The global intent goes first (every worker checks it), then
 * the per-connection switches (live-stage re-reads them right before placing an
 * order), then the engines themselves, which can take seconds to unwind.
 */
export async function executeEmergencyStop(
  coordinator: { stopAllEngines(): Promise<void> } | null,
): Promise<EmergencyStopReport> {
  const report: EmergencyStopReport = {
    connectionsDisabled: [],
    directTradeStopped: [],
    enginesStopped: false,
    failures: [],
  }
  await initRedis()
  const client = getRedisClient() as any

  const step = async (name: string, work: () => Promise<void>) => {
    try {
      await work()
    } catch (error) {
      report.failures.push(`${name}: ${message(error)}`)
    }
  }

  const publishStoppedIntent = async () => {
    const stoppedAt = new Date().toISOString()
    await client.hset("trade_engine:global", {
      status: "stopped",
      desired_status: "stopped",
      operator_intent: "stopped",
      actual_status: "stopped",
      active_worker_id: "",
      last_heartbeat_at: "",
      coordinator_ready: "false",
      operator_stopped: "1",
      operator_stopped_at: stoppedAt,
      stopped_at: stoppedAt,
      stop_reason: "emergency_stop",
      paused_main_count: "0",
      paused_preset_count: "0",
    })
  }

  await step("global stop intent", publishStoppedIntent)

  await step("connection switches", async () => {
    const connections = await getAllConnections()
    await Promise.all(connections.filter(hasTradingSwitchOn).map(async (connection: any) => {
      const id = String(connection.id)
      try {
        if (await disableConnection(id)) report.connectionsDisabled.push(id)
        else report.failures.push(`connection ${id}: trading switches are still on`)
      } catch (error) {
        report.failures.push(`connection ${id}: ${message(error)}`)
      }
    }))
  })

  // The resumable-stop lists of /api/trade-engine/stop must not survive.
  await step("resume lists", async () => {
    await client.del("trade_engine:paused_connections", "trade_engine:paused_preset_connections")
  })

  await step("Direct-Trade", async () => {
    report.directTradeStopped = await stopDirectTrade(client)
  })

  await step("trade engines", async () => {
    if (!coordinator) return
    await coordinator.stopAllEngines()
    report.enginesStopped = true
  })

  // An engine unwinding above may still have written its own running status.
  await step("global stop intent", publishStoppedIntent)

  return report
}
