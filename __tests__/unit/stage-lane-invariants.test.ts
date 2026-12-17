/**
 * What a stage lane must guarantee once it is a new Set:
 *   - it exists only when its window clears the stage minimum on the PositionCost ratio, and that ratio is above 1;
 *   - it is judged on the parent Set's own closed orders only, so a parent with too few closes yields no lane;
 *   - it starts empty (the parent's entries are not copied);
 *   - the next stage builds lanes only from lanes that qualified;
 *   - a parent whose closed orders did not change is not evaluated again, and one whose closes changed is.
 */
import { getRedisClient, initRedis } from "@/lib/redis-db"
import { stageLastNBaseLong, stageLastNChoices } from "@/lib/disjoint-last-n"
import { laneConfigPolicies } from "@/lib/last-n-lane-configs"
import { recordStrategySetCloseOutcome } from "@/lib/pos-history"
import { stageLastNLaneKey } from "@/lib/stage-last-n-lineage"
import { StrategyCoordinator } from "@/lib/strategy-coordinator"

afterAll(async () => { await getRedisClient().close?.() })

const outcomeOf = (pct: number) => ({ pnl: pct, pnlPct: pct, positionCostPct: 0.1, drawdownMinutes: 6 })

function rng(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

async function setup(label: string) {
  const id = `stage-invariants-${label}-${process.pid}-${Date.now()}`
  await initRedis()
  const policies = laneConfigPolicies("ongoing", 4)
  await getRedisClient().hset(`connection_settings:${id}`, {
    lastNBlocks: JSON.stringify(policies),
    lastNMaxChildrenPerParent: "0",
    axisEnabled: "false", variantBlockEnabled: "false", variantDcaEnabled: "false", blockRowLiveEnabled: "false",
  })
  const coordinator = new StrategyCoordinator(id) as any
  jest.spyOn(coordinator, "isLiveTradingEnabledForConnection").mockResolvedValue(false)
  await coordinator.loadAppPFThresholds()
  let closes = 0
  const book = (key: string, pct: number) => recordStrategySetCloseOutcome(id, `c-${closes++}`, [key], outcomeOf(pct))
  return { id, coordinator, policies, book }
}

describe("stage lanes", () => {
  test("every lane Set clears its stage minimum on the ratio, is above 1, and starts empty", async () => {
    const { coordinator, policies, book } = await setup("floor")
    const next = rng(7)
    const bases = stageLastNChoices(policies, "base")
    const sources: Array<{ setKey: string; entries: unknown[]; entryCount: number; avgProfitFactor: number; rowEntryQualified: boolean }> = []
    // Parents from strongly losing to strongly winning, with enough closes for every window.
    for (let index = 0; index < 12; index++) {
      const setKey = stageLastNLaneKey(`SYM${index}USDT:direction:long:cfg:x`, "base", bases[index % bases.length])
      const winRate = 0.2 + (index / 11) * 0.7
      for (let n = 0; n < 90; n++) await book(setKey, next() < winRate ? 0.15 + next() * 0.5 : -(0.05 + next() * 0.4))
      sources.push({ setKey, entries: [{ id: "parent-entry" }], entryCount: 1, avgProfitFactor: 1.5, rowEntryQualified: true })
    }
    const out = await coordinator.expandLastNLanes("main", sources, false)
    const min = coordinator.METRICS.main.minProfitFactor as number
    expect(out.sets.length).toBeGreaterThan(0)
    expect(out.sets.length).toBeLessThan(sources.length * out.evaluated) // not every lane qualifies
    for (const row of out.sets) {
      expect(row.avgProfitFactor).toBeGreaterThan(1)
      expect(row.avgProfitFactor + 1e-9).toBeGreaterThanOrEqual(min)
      expect(row.stageMinProfitFactor).toBeGreaterThanOrEqual(min)
      // The PF shown for a valid lane is the classic PF of its evaluated window, and it is not under the minimum either.
      expect(row.prevPos.profitFactor + 1e-9).toBeGreaterThanOrEqual(min)
      expect(row.prevPos.positionCostRatio + 1e-9).toBeGreaterThanOrEqual(min)
      // Every PF the Set shows is at or above the minimum: the ratio, the window's classic PF and the realized PF.
      expect(row.prevPos?.positionCostRatio ?? 0).toBeGreaterThanOrEqual(min - 1e-9)
      expect(row.prevPos?.profitFactor ?? 0).toBeGreaterThanOrEqual(min - 1e-9)
      expect(row.entries).toEqual([])
      expect(row.entryCount).toBe(0)
      expect(row.parentSetKey).toBeTruthy()
    }
  })

  test("a parent with too few closed orders yields no lane", async () => {
    const { coordinator, policies, book } = await setup("thin")
    const base = stageLastNChoices(policies, "base")[0]
    const setKey = stageLastNLaneKey("THINUSDT:direction:long:cfg:x", "base", base)
    for (let n = 0; n < 2; n++) await book(setKey, 0.5)
    const out = await coordinator.expandLastNLanes("main", [{ setKey, entries: [], entryCount: 0, avgProfitFactor: 1.5, rowEntryQualified: true }], false)
    expect(out.sets).toEqual([])
  })

  test("an unchanged parent is reused, a parent with a new close is evaluated again", async () => {
    const { coordinator, policies, book } = await setup("memo")
    const base = stageLastNChoices(policies, "base")[0]
    const setKey = stageLastNLaneKey("MEMOUSDT:direction:long:cfg:x", "base", base)
    for (let n = 0; n < 90; n++) await book(setKey, n % 4 === 3 ? -0.1 : 0.6)
    const source = { setKey, entries: [], entryCount: 0, avgProfitFactor: 1.5, rowEntryQualified: true }
    const first = await coordinator.expandLastNLanes("main", [source], false)
    expect(first.sets.length).toBeGreaterThan(0)
    expect(coordinator._laneMemoStats).toMatchObject({ stage: "main", reused: 0, evaluatedParents: 1 })
    const second = await coordinator.expandLastNLanes("main", [source], false)
    expect(coordinator._laneMemoStats).toMatchObject({ reused: 1, evaluatedParents: 0 })
    expect(second.sets.map((row: { setKey: string }) => row.setKey).sort()).toEqual(first.sets.map((row: { setKey: string }) => row.setKey).sort())
    await book(setKey, -0.3)
    await coordinator.expandLastNLanes("main", [source], false)
    expect(coordinator._laneMemoStats).toMatchObject({ reused: 0, evaluatedParents: 1 })
  })

  test("the next stage builds lanes only from lanes that qualified", async () => {
    const { coordinator, policies, book } = await setup("cascade")
    const base = stageLastNChoices(policies, "base")[0]
    const setKey = stageLastNLaneKey("CASCUSDT:direction:long:cfg:x", "base", base)
    for (let n = 0; n < 90; n++) await book(setKey, n % 4 === 3 ? -0.1 : 0.6)
    const source = { setKey, entries: [], entryCount: 0, avgProfitFactor: 1.5, rowEntryQualified: true }
    const main = await coordinator.expandLastNLanes("main", [source], false)
    expect(main.sets.length).toBeGreaterThan(0)
    // Real receives the Main lanes that qualified (their own closed orders are booked under their keys), plus a stranger
    // that never went through Main, which must be ignored.
    const stranger = { setKey: `${setKey}#lastn-live:l0:s9p:m0p:a4`, entries: [], entryCount: 0, avgProfitFactor: 1.5, rowEntryQualified: true }
    for (const row of main.sets as Array<{ setKey: string }>) for (let n = 0; n < 40; n++) await book(row.setKey, n % 4 === 3 ? -0.1 : 0.6)
    const real = await coordinator.expandLastNLanes("real", [...main.sets, stranger], false)
    const fromMain = new Set((main.sets as Array<{ setKey: string }>).map(row => row.setKey))
    expect(real.sets.length).toBeGreaterThan(0)
    for (const row of real.sets as Array<{ parentSetKey: string; avgProfitFactor: number }>) {
      expect(fromMain.has(row.parentSetKey)).toBe(true)
      expect(row.avgProfitFactor).toBeGreaterThan(1)
    }
    expect(stageLastNBaseLong(setKey)).toBe(base.long)
  })
})
