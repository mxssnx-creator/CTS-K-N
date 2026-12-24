import { getRedisClient, initRedis } from "@/lib/redis-db"
import { StrategyCoordinator, deriveProtectionFromSignalRisk } from "@/lib/strategy-coordinator"
import { SIGNAL_TAKE_PROFIT_STEP_LANES, buildSignalTradeConfigurations, signalStepOfConfig } from "@/lib/signal-config-matrix"
import { SIGNAL_INDICATION_STORAGE_KEY, normalizeSignalIndicationSettings } from "@/lib/signal-indication"
import { liveProofLane } from "@/lib/live-regime-guard"

const riskOf = (config: { id: string; takeProfitPct: number; stopLossPct: number }) => ({
  sourceIds: ["s"], sourceId: "s", configId: config.id, takeProfitPct: config.takeProfitPct, stopLossPct: config.stopLossPct,
  rewardRisk: config.takeProfitPct / config.stopLossPct, agreement: 1, confidence: 1, generatedAt: 1,
})

describe("take-profit step lanes", () => {
  const lanes = buildSignalTradeConfigurations({ takeProfitSteps: SIGNAL_TAKE_PROFIT_STEP_LANES }).filter((item) => signalStepOfConfig(item.id) !== null)

  test("a step lane trades exactly its configured target and stop, so each step stays its own proof lane", () => {
    for (const config of lanes) {
      const protection = deriveProtectionFromSignalRisk(riskOf(config))
      expect(protection?.takeProfitPct).toBeCloseTo(config.takeProfitPct, 6)
      expect(protection?.stopLossPct).toBeCloseTo(config.stopLossPct, 6)
      expect(liveProofLane("long", protection?.takeProfitPct)).toBe(`long:${signalStepOfConfig(config.id)}`)
    }
  })

  test("the matrix keeps its reward/risk minimum and cost buffer", () => {
    const wide = buildSignalTradeConfigurations().find((item) => item.id === "tp1_00:slr1_50:standard")!
    expect(deriveProtectionFromSignalRisk(riskOf(wide))!.takeProfitPct).toBeGreaterThan(1.65)
  })

  test("the setting is off by default and survives normalisation", () => {
    expect(normalizeSignalIndicationSettings({}).takeProfitSteps).toEqual([])
    expect(normalizeSignalIndicationSettings({ takeProfitSteps: [18, 1, 1, 99] }).takeProfitSteps).toEqual([1, 18])
  })

  test("the coordinator builds one Base Set per step lane and side, low steps in the low-distance range", async () => {
    await initRedis()
    const cache = globalThis as { __signalSettingsCache?: unknown }
    const base = async (steps: number[]) => {
      await getRedisClient().set(SIGNAL_INDICATION_STORAGE_KEY, JSON.stringify({ takeProfitSteps: steps }))
      cache.__signalSettingsCache = undefined
      const coordinator = new StrategyCoordinator("step-lanes") as any
      const at = Date.now()
      const rows = (["long", "short"] as const).map((direction) => ({
        type: "signal", direction, value: direction === "long" ? 1 : -1, profitFactor: 1.5, confidence: 0.9, setKey: `signal:BTCUSDT:${direction}`,
        metadata: { direction, signal: { sourceIds: ["s"], sourceId: "s", stopLossPct: 1, takeProfitPct: 2, agreement: 1, confidence: 1, generatedAt: at } },
      }))
      return (await coordinator.createBaseSets("BTCUSDT", rows, coordinator.neutralPositionContext())).sets as any[]
    }
    const stepOf = (set: any) => signalStepOfConfig(set.signalRisk?.configId)
    const without = await base([])
    expect(without.length).toBeGreaterThan(0)
    expect(without.every((set) => stepOf(set) === null)).toBe(true)
    const sets = await base([...SIGNAL_TAKE_PROFIT_STEP_LANES])
    const own = sets.filter((set) => stepOf(set) !== null)
    expect(sets.length - own.length).toBe(without.length)
    expect(own.length).toBe(lanes.length * 2)
    expect(new Set(own.map((set) => set.setKey)).size).toBe(own.length)
    for (const step of SIGNAL_TAKE_PROFIT_STEP_LANES) for (const direction of ["long", "short"]) {
      const rows = own.filter((set) => stepOf(set) === step && set.direction === direction)
      expect(rows.length).toBeGreaterThan(0)
      expect(rows.every((set) => (set.strategyRange === "low-range") === step <= 3)).toBe(true)
    }
    await getRedisClient().del(SIGNAL_INDICATION_STORAGE_KEY)
    cache.__signalSettingsCache = undefined
  })
})
