import { getRedisClient, initRedis } from "@/lib/redis-db"
import {
  ensureProcessingStageLastN,
  lanePoliciesForParent,
  stageBlockPolicies,
  stageLastNAncestors,
  stageLastNBaseLong,
  stageLastNChoices,
  stageLongMode,
} from "@/lib/disjoint-last-n"
import { prepareStageLastNTape, selectStageLastNWindow, stageLastNLaneKey } from "@/lib/stage-last-n-lineage"
import { derivePosWindowStats, getStrategySetLedgerBatch, recordStrategySetCloseOutcome, strategyOutcomeRecord } from "@/lib/pos-history"
import { StrategyCoordinator } from "@/lib/strategy-coordinator"

const positive = { long: 4, short: 2, minimal: 1, shortPolarity: "positive", minimalPolarity: "positive" } as const
const shortNegative = { ...positive, shortPolarity: "negative" } as const
const lastNegative = { ...positive, minimalPolarity: "negative" } as const
const metrics = { minProfitFactor: 1.1, maxDrawdownTime: 60, maxDrawdownRatio: 0 }

const outcome = (pnlPct: number) => ({ pnl: pnlPct, pnlPct, positionCostPct: 0.1, drawdownMinutes: 6 })
const tape = (moves: number[]) => prepareStageLastNTape(moves.map(move => strategyOutcomeRecord(outcome(move))!))

afterAll(async () => { await getRedisClient().close?.() })

test("empty and scalar settings process every stage, while an explicit grid stays exact", () => {
  const filled = ensureProcessingStageLastN({}, 4, "full")
  // Base (the processing lanes), operator ranges: Long 10-50 step 10; Short 0-16 step 4 on positive results with 4 and 8
  // also on negative results; Last 0-5 step 1 on negative results only. Empty lanes (no block) are skipped: 5 x 7 x 6 = 210.
  const base = stageLastNChoices(filled, "base")
  expect(base).toHaveLength(210)
  expect([...new Set(base.map(choice => choice.long))].sort((a, b) => a - b)).toEqual([10, 20, 30, 40, 50])
  expect([...new Set(base.map(choice => choice.short))].sort((a, b) => a - b)).toEqual([0, 4, 8, 12, 16])
  expect([...new Set(base.map(choice => `${choice.short}${choice.shortPolarity[0]}`))].sort()).toEqual(
    ["0p", "12p", "16p", "4n", "4p", "8n", "8p"].sort(),
  )
  expect([...new Set(base.map(choice => choice.minimal))].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5])
  expect(new Set(base.filter(choice => choice.minimal > 0).map(choice => choice.minimalPolarity))).toEqual(new Set(["negative"]))
  expect(new Set(base.map(choice => choice.shortPolarity))).toEqual(new Set(["positive", "negative"]))
  // Main: no Long (every lane is Long 0), the Short range and the Last range: 7 x 6 minus the empty lane = 41.
  const main = stageLastNChoices(filled, "main")
  expect(stageLongMode(filled, "main")).toBe("none")
  expect(main).toHaveLength(41)
  expect(new Set(main.map(choice => choice.long))).toEqual(new Set([0]))
  expect(new Set(main.map(choice => `${choice.short}${choice.shortPolarity[0]}`))).toEqual(
    new Set(["0p", "4p", "8p", "12p", "16p", "4n", "8n"]),
  )
  // Real and Exec/Live: Long is the parent's own Base Long or none, no Short, the same Last range: 6 x 6 minus the
  // empty lane = 35 stage-wide; a parent keeps its own Long or none, 11 lanes.
  for (const stage of ["real", "live"] as const) {
    const choices = stageLastNChoices(filled, stage)
    expect(choices).toHaveLength(35)
    expect(stageLongMode(filled, stage)).toBe("both")
    expect([...new Set(choices.map(choice => choice.long))].sort((a, b) => a - b)).toEqual([0, 10, 20, 30, 40, 50])
    expect(new Set(choices.map(choice => choice.short))).toEqual(new Set([0]))
    const lasts = new Set(choices.map(choice => choice.minimal === 0 ? "0" : `${choice.minimal}${choice.minimalPolarity[0]}`))
    expect(lasts).toEqual(new Set(["0", "1n", "2n", "3n", "4n", "5n"]))
    for (const baseLong of [10, 20, 30, 40, 50]) {
      const lanes = lanePoliciesForParent(choices, stageLongMode(filled, stage), baseLong)
      expect(lanes).toHaveLength(11)
      expect(new Set(lanes.map(choice => choice.long))).toEqual(new Set([baseLong, 0]))
    }
  }
  const scalar = ensureProcessingStageLastN(stageBlockPolicies({ base: positive }), 4, "full")
  expect(stageLastNChoices(scalar, "base")).toHaveLength(210)
  expect(stageLastNChoices(scalar, "live")).toHaveLength(35)
  const explicit = stageBlockPolicies({ base: { ...positive, grid: {
    long: [10, 20], short: [4, 8], minimal: [1], shortPolarity: ["positive"], minimalPolarity: ["positive"],
  } } })
  const kept = ensureProcessingStageLastN(explicit, 4, "full")
  expect(stageLastNChoices(kept, "base")).toHaveLength(4)
  expect(stageLastNChoices(kept, "main")).toHaveLength(4)
  expect(kept.base?.grid?.minimalPolarity).toEqual(["positive"])
})

test("the default modes: compact Base, the previous full grid on every stage, and no lanes", () => {
  const compact = ensureProcessingStageLastN({}, 4, "compact")
  expect(stageLastNChoices(compact, "base")).toHaveLength(32)
  expect(stageLastNChoices(compact, "main")).toHaveLength(2 * 5 * 5 + 5 * 5)
  const legacy = ensureProcessingStageLastN({}, 4, "legacy")
  for (const stage of ["base", "main", "real", "live"] as const) expect(stageLastNChoices(legacy, stage)).toHaveLength(400)
  expect(ensureProcessingStageLastN({}, 4, "off")).toEqual({})
})

test("ongoing-stage options round-trip through settings storage and reject invalid values", () => {
  const filled = ensureProcessingStageLastN({}, 4, "full")
  // Saving and loading settings must not change a policy: the editor writes through stageBlockPolicies.
  expect(stageBlockPolicies(JSON.parse(JSON.stringify(filled)))).toEqual(filled)
  expect(stageBlockPolicies(JSON.stringify(filled))).toEqual(filled)
  const main = filled.main!
  expect(main.grid?.shortOptions).toHaveLength(7)
  expect(main.grid?.minimalOptions).toHaveLength(6)
  expect(main.grid?.short).toEqual([0, 4, 8, 12, 16])
  expect(main.grid?.minimal).toEqual([0, 1, 2, 3, 4, 5])
  expect(main.grid?.shortPolarity).toEqual(["positive", "negative"])
  expect(main.grid?.minimalPolarity).toEqual(["negative"])
  const withMain = (grid: Record<string, unknown>) => ({ base: filled.base, main: { ...main, grid: { ...main.grid, ...grid } } })
  expect(() => stageBlockPolicies(withMain({ shortOptions: [] }))).toThrow("Invalid Last-N Short options")
  expect(() => stageBlockPolicies(withMain({ shortOptions: [{ count: 4, polarity: "up" }] }))).toThrow("Invalid Last-N Short options")
  expect(() => stageBlockPolicies(withMain({ shortOptions: [{ count: 201, polarity: "positive" }] }))).toThrow("Invalid Last-N Short options")
  expect(() => stageBlockPolicies(withMain({ minimalOptions: [{ count: 6, polarity: "negative" }] }))).toThrow("Invalid Last-N Last options")
  expect(() => stageBlockPolicies(withMain({ minimalOptions: [{ count: -1, polarity: "negative" }] }))).toThrow("Invalid Last-N Last options")
  // Duplicates collapse, and an omitted block has no condition.
  const deduped = stageBlockPolicies(withMain({
    shortOptions: [{ count: 4, polarity: "positive" }, { count: 4, polarity: "positive" }],
    minimalOptions: [{ count: 0, polarity: "negative" }, { count: 2, polarity: "negative" }],
  }))
  expect(deduped.main?.grid?.shortOptions).toEqual([{ count: 4, polarity: "positive" }])
  expect(deduped.main?.grid?.minimalOptions).toEqual([{ count: 0, polarity: "positive" }, { count: 2, polarity: "negative" }])
})

test("each lane path carries its Base Long, and a parent evaluates only its own Long or none", () => {
  expect(stageLastNBaseLong("BTCUSDT:trend:long#lastn-base:l30:s12p:m2n:a4")).toBe(30)
  expect(stageLastNBaseLong("BTCUSDT:trend:long#lastn-base:l30:s12p:m2n:a4#default#lastn-main:l0:s4n:m0p:a4")).toBe(30)
  expect(stageLastNBaseLong("BTCUSDT:trend:long#lastn-base:l10:s12p:m2n:a4#axis:p0_l0#lastn-main:l10:s4p:m1n:a4#lastn-real:l0:s8n:m0p:a4")).toBe(10)
  expect(stageLastNBaseLong("BTCUSDT:trend:long")).toBeNull()
  expect(stageLastNBaseLong("BTCUSDT:trend:long#lastn-main:l10:s4p:m0p:a4")).toBeNull()

  // Real and Exec keep their parent's own Long or none (6 Last options, minus the empty lane, on each).
  const choices = stageLastNChoices(ensureProcessingStageLastN({}, 4, "full"), "real")
  expect(lanePoliciesForParent(choices, "both", 20).every(choice => choice.long === 20 || choice.long === 0)).toBe(true)
  expect(lanePoliciesForParent(choices, "both", 20)).toHaveLength(11)
  // Main has no Long: every lane is Long 0 and a parent keeps all of them.
  const mainChoices = stageLastNChoices(ensureProcessingStageLastN({}, 4, "full"), "main")
  expect(lanePoliciesForParent(mainChoices, "none", 20)).toHaveLength(41)
  const inherit = stageLastNChoices(stageBlockPolicies({
    base: { ...positive, grid: { long: [10, 20], short: [4], minimal: [1], shortPolarity: ["positive"], minimalPolarity: ["positive"] } },
    main: { ...positive, longMode: "inherit", grid: { long: [10], short: [4], minimal: [1], shortPolarity: ["positive"], minimalPolarity: ["positive"] } },
  }), "main")
  expect(inherit.map(choice => choice.long).sort()).toEqual([10, 20])
  expect(lanePoliciesForParent(inherit, "inherit", 20).map(choice => choice.long)).toEqual([20])
  // Any other Long mode, or a parent without a Base lane, keeps every choice.
  expect(lanePoliciesForParent(choices, "configured", 20)).toBe(choices)
  expect(lanePoliciesForParent(choices, undefined, 20)).toBe(choices)
  expect(lanePoliciesForParent(choices, "none", 20)).toBe(choices)
  expect(lanePoliciesForParent(choices, "both", null)).toBe(choices)
  // A Base Long that is no longer configured has no lanes (it only could have a "no Long" lane in "both" mode).
  expect(lanePoliciesForParent(inherit, "inherit", 99)).toEqual([])
})

test("lane keys record the exact window sizes and conditions of the ongoing grid", () => {
  // Main has no Long: its lanes are Long 0 and carry the Short range (4 and 8 also negative) and the Last range.
  const choices = lanePoliciesForParent(stageLastNChoices(ensureProcessingStageLastN({}, 4, "full"), "main"), "none", 20)
  const keys = choices.map(choice => stageLastNLaneKey("BTCUSDT:trend:long#lastn-base:l20:s12p:m2n:a4", "main", choice))
  expect(new Set(keys).size).toBe(41)
  for (const key of keys) {
    // Last windows are judged on negative results only; Short 0, 12 and 16 on positive results only.
    expect(key).not.toMatch(/:m[1-5]p:/)
    expect(key).not.toMatch(/:s(0|12|16)n:/)
    expect(key).toMatch(/#lastn-main:l0:s(0|4|8|12|16)[pn]:m[0-5][pn]:a4$/)
  }
  expect(keys.some(key => key.endsWith("#lastn-main:l0:s4n:m0p:a4"))).toBe(true)
  expect(keys.some(key => key.endsWith("#lastn-main:l0:s16p:m5n:a4"))).toBe(true)
  // The Base prefix carries Long 20; the Main suffix of every lane is Long 0 (no Long at Main).
  expect(keys.every(key => key.split("#lastn-main:")[1].startsWith("l0:"))).toBe(true)
})

test("normalizes the whole signed Cartesian grid and inherits each configured Base Long count", () => {
  const base = { ...positive, grid: { long: [10, 20, 10], short: [4, 8], minimal: [1, 2],
    shortPolarity: ["positive", "negative"], minimalPolarity: ["positive", "negative"] } }
  const policies = stageBlockPolicies(JSON.stringify({ base, real: { ...base, longMode: "both" } }))
  expect(stageLastNChoices(policies, "base")).toHaveLength(32)
  expect(stageLastNChoices(policies, "main")).toHaveLength(32)
  expect(stageLastNChoices(policies, "real")).toHaveLength(48)
  expect(stageLastNChoices(policies, "live")).toHaveLength(48)
  expect(() => stageBlockPolicies({ real: { ...positive, longMode: "inherit" } })).toThrow("Configure Base Long")
  expect(() => stageBlockPolicies({ live: { ...base, longMode: "none", grid: { ...base.grid, short: [0], minimal: [0] } } }))
    .toThrow("A stage without Long needs Short or Last")
  expect(() => stageBlockPolicies({ real: { ...base, grid: { ...base.grid, long: [500], short: [100] } } }))
    .toThrow("exceeds the retained outcome history")
})

test("each signed decision takes its own blocks and only older samples calibrate Auto PF", () => {
  const exact = tape([1, -0.4, -0.4, 1, 1, 1, 1, ...Array.from({ length: 24 }, (_, i) => i % 2 ? -0.1 : 1)])
  expect(exact(positive).state).toBe("failed")
  expect(exact(shortNegative)).toMatchObject({ state: "qualified", stats: { count: 7 } })
  expect(exact({ ...shortNegative, autoPfRatio: 4 }).stats?.blockDecision?.minPf).toBeCloseTo(1.200001)
  expect(exact(lastNegative).state).toBe("failed")
  const opposite = tape([-0.2, 0.5, 0.5, 1, 1, 1, 1])
  expect(opposite(lastNegative).state).toBe("qualified")
  expect(opposite(positive).state).toBe("failed")
})

test("scalar and independent stages share the same Auto PF and outcome validation", () => {
  const policy = { ...positive, autoPfRatio: 4 }
  const records = Array.from({ length: 31 }, () => strategyOutcomeRecord(outcome(0.5))!)
  const scalar = derivePosWindowStats(records, 7, policy)
  const grid = prepareStageLastNTape(records)(policy)
  expect(grid.stats?.blockDecision).toEqual(scalar.blockDecision)
  expect(grid.stats?.blockDecision?.minPf).toBeCloseTo(1.200001)
  records[0] = "0.5|0||0.5|0.1"
  expect(derivePosWindowStats(records, 7, policy).blockDecision?.state).toBe("unknown")
  expect(prepareStageLastNTape(records)(policy).state).toBe("unknown")
})

test("an insufficient exact lane can bootstrap from its parent while mature failures are final", () => {
  const maps = new Map([["parent", tape([1, 1, 1, 1, 1, 1, 1])], ["thin", tape([1])], ["failed", tape(Array(7).fill(-1))],
    ["unsettled", prepareStageLastNTape(["0|0|0||"])]] as const)
  expect(selectStageLastNWindow(["thin", "parent"], maps, positive, metrics)).toMatchObject({ historySetKey: "parent" })
  expect(selectStageLastNWindow(["failed", "parent"], maps, positive, metrics)).toBeUndefined()
  expect(selectStageLastNWindow(["unsettled", "parent"], maps, positive, metrics)).toBeUndefined()
  expect(selectStageLastNWindow(["missing"], maps, positive, metrics)).toBeUndefined()
  expect(selectStageLastNWindow(["parent"], maps, positive, { ...metrics, maxDrawdownTime: 1 })).toBeUndefined()
})

test("a settled signed child updates only its own ancestor path exactly once", async () => {
  await initRedis()
  const id = "last-n-position-attribution"
  const root = "BTCUSDT:direction:long:cfg:exact"
  const base = stageLastNLaneKey(root, "base", positive)
  const main = stageLastNLaneKey(`${base}#default`, "main", positive)
  const real = stageLastNLaneKey(main, "real", positive)
  const live = stageLastNLaneKey(`${real}#row_live`, "live", positive)
  const sibling = stageLastNLaneKey(`${real}#row_live`, "live", shortNegative)
  expect(stageLastNAncestors(live)).toEqual([base, main, real, live])
  await Promise.all([1, 2].map(() => recordStrategySetCloseOutcome(id, "fill-1", [live], outcome(0.5))))
  expect((await getStrategySetLedgerBatch(id, [root, base, main, real, live, sibling])).closed).toEqual({
    [base]: 1, [main]: 1, [real]: 1, [live]: 1,
  })
})

test("native progression creates a new child for every eligible policy at each stage", async () => {
  await initRedis()
  const id = "last-n-native-progression"
  const coordinator = new StrategyCoordinator(id) as any
  const symbol = "BTCUSDT"
  const root = `${symbol}:direction:long:cfg:${encodeURIComponent("the-exact-configuration")}`
  const indication = [{ setKey: "the-exact-configuration", type: "direction", direction: "long", confidence: 0.9, profitFactor: 2, validated: true }]
  const policy = (long: number[]) => ({ ...positive, grid: {
    long, short: [2], minimal: [1], shortPolarity: ["positive"], minimalPolarity: ["positive"],
  } })
  await getRedisClient().hset(`connection_settings:${id}`, {
    lastNBlocks: JSON.stringify({ base: policy([4, 5, 80]), main: policy([4, 5]), real: policy([4, 5]), live: policy([4, 5]) }),
    axisEnabled: "false", variantBlockEnabled: "false", variantDcaEnabled: "false", blockRowLiveEnabled: "false",
  })
  jest.spyOn(coordinator, "isLiveTradingEnabledForConnection").mockResolvedValue(false)
  jest.spyOn(coordinator, "getEnabledTrailingVariants").mockResolvedValue([])
  const mainSpy = jest.spyOn(coordinator, "createMainSets")
  const realSpy = jest.spyOn(coordinator, "evaluateRealSets")
  const liveSpy = jest.spyOn(coordinator, "createLiveSets")
  for (let i = 0; i < 14; i++) {
    await recordStrategySetCloseOutcome(id, `prehistory-${i}`, [root], outcome(0.6 + i * 0.01))
  }

  const results = await coordinator.executeStrategyFlow(symbol, indication, false, coordinator.neutralPositionContext(), true)
  expect(results.map(row => row.type)).toEqual(["base", "main", "real", "live"])
  expect(results[0].passedEvaluation).toBe(2)
  expect(results[0].rawEvaluated).toBe(3)
  const main = await mainSpy.mock.results[0].value as { sets: import("@/lib/strategy-coordinator").StrategySet[] }
  const real = await realSpy.mock.results[0].value as typeof main
  const live = await liveSpy.mock.results[0].value as typeof main
  expect(main.sets.length).toBeGreaterThanOrEqual(4)
  expect(real.sets).toHaveLength(2 * main.sets.length)
  expect(live.sets).toHaveLength(2 * real.sets.length)
  for (const [parents, children] of [[main, real], [real, live]]) {
    expect(new Set(children.sets.map(row => row.setKey)).size).toBe(children.sets.length)
    const parentKeys = new Set(parents.sets.map(row => row.setKey))
    const childrenPerParent = new Map<string, number>()
    for (const row of children.sets) {
      const key = row.lastNLane!.parentSetKey
      expect(parentKeys.has(key)).toBe(true)
      childrenPerParent.set(key, (childrenPerParent.get(key) ?? 0) + 1)
    }
    expect([...childrenPerParent.values()]).toEqual(Array(parentKeys.size).fill(2))
  }
  expect(coordinator._lastRealSets[symbol].every(row => row.lastNLane.stage === "real")).toBe(true)

  const held = { ...real.sets[0], rowEntryQualified: false, _hasLivePositions: true }
  const heldOnly = await coordinator.createLiveSets(symbol, [held], undefined, true)
  expect(heldOnly.sets).toHaveLength(0)

  const rejectedPath = live.sets[0]
  for (let i = 0; i < 8; i++) await recordStrategySetCloseOutcome(id, `unprofitable-${i}`, [rejectedPath.setKey], outcome(-1))
  const reevaluated = await coordinator.createLiveSets(symbol, real.sets, undefined, true) as typeof main
  expect(reevaluated.sets.some(row => row.setKey === rejectedPath.setKey)).toBe(false)
  const sibling = live.sets.find(row => row.lastNLane?.parentSetKey !== rejectedPath.lastNLane?.parentSetKey)!
  expect(reevaluated.sets.some(row => row.setKey === sibling.setKey)).toBe(true)
})

async function runNativeFlow(id: string, extraSettings: Record<string, string>) {
  await initRedis()
  const coordinator = new StrategyCoordinator(id) as any
  const symbol = "BTCUSDT"
  const root = `${symbol}:direction:long:cfg:${encodeURIComponent("the-exact-configuration")}`
  const indication = [{ setKey: "the-exact-configuration", type: "direction", direction: "long", confidence: 0.9, profitFactor: 2, validated: true }]
  const policy = (long: number[]) => ({ ...positive, grid: {
    long, short: [2], minimal: [1], shortPolarity: ["positive"], minimalPolarity: ["positive"],
  } })
  await getRedisClient().hset(`connection_settings:${id}`, {
    lastNBlocks: JSON.stringify({ base: policy([4, 5, 80]), main: policy([4, 5]), real: policy([4, 5]), live: policy([4, 5]) }),
    axisEnabled: "false", variantBlockEnabled: "false", variantDcaEnabled: "false", blockRowLiveEnabled: "false",
    ...extraSettings,
  })
  jest.spyOn(coordinator, "isLiveTradingEnabledForConnection").mockResolvedValue(false)
  jest.spyOn(coordinator, "getEnabledTrailingVariants").mockResolvedValue([])
  const mainSpy = jest.spyOn(coordinator, "createMainSets")
  const realSpy = jest.spyOn(coordinator, "evaluateRealSets")
  const liveSpy = jest.spyOn(coordinator, "createLiveSets")
  for (let i = 0; i < 14; i++) {
    await recordStrategySetCloseOutcome(id, `prehistory-${i}`, [root], outcome(0.6 + i * 0.01))
  }
  const results = await coordinator.executeStrategyFlow(symbol, indication, false, coordinator.neutralPositionContext(), true)
  type Stage = { sets: import("@/lib/strategy-coordinator").StrategySet[] }
  return {
    results,
    main: await mainSpy.mock.results[0].value as Stage,
    real: await realSpy.mock.results[0].value as Stage,
    live: await liveSpy.mock.results[0].value as Stage,
  }
}

test("a parent passes at most the configured number of best children to the next stage", async () => {
  const uncapped = await runNativeFlow("last-n-native-child-cap-reference", {})
  const capped = await runNativeFlow("last-n-native-child-cap", { lastNMaxChildrenPerParent: "1" })
  expect(capped.results.map(row => row.type)).toEqual(["base", "main", "real", "live"])
  // Every lane is still evaluated; only the qualified children passed on are bounded.
  expect(capped.results[0].rawEvaluated).toBe(uncapped.results[0].rawEvaluated)
  expect(uncapped.results[0].passedEvaluation).toBe(2)
  expect(capped.results[0].passedEvaluation).toBe(1)

  const strip = (key: string, id: string) => key.split(id).join("ID")
  // A child's source is its key before its own trailing lane segment. Axis and other variants of one
  // lane are distinct source Sets, so the bound applies to each of them separately.
  const sourceOf = (row: import("@/lib/strategy-coordinator").StrategySet) =>
    row.setKey.slice(0, row.setKey.lastIndexOf(`#lastn-${row.lastNLane!.stage}:`))
  const childrenBySource = (stage: { sets: import("@/lib/strategy-coordinator").StrategySet[] }) => {
    const map = new Map<string, import("@/lib/strategy-coordinator").StrategySet[]>()
    for (const row of stage.sets) map.set(sourceOf(row), [...(map.get(sourceOf(row)) ?? []), row])
    return map
  }
  for (const [stage, label] of [[capped.main, "main"], [capped.real, "real"], [capped.live, "live"]] as const) {
    const bounded = childrenBySource(stage)
    expect(bounded.size).toBeGreaterThan(0)
    expect([...bounded.values()].every(rows => rows.length === 1)).toBe(true)
    // The kept child is the best one the uncapped run produced for the same source.
    const reference = childrenBySource({ main: uncapped.main, real: uncapped.real, live: uncapped.live }[label])
    let compared = 0
    for (const [source, rows] of bounded) {
      const candidates = reference.get(source.split("last-n-native-child-cap").join("last-n-native-child-cap-reference")) ?? []
      if (candidates.length === 0) continue
      const best = [...candidates].sort((a, b) => b.avgProfitFactor - a.avgProfitFactor || (a.setKey < b.setKey ? -1 : 1))[0]
      expect(strip(rows[0].setKey, "last-n-native-child-cap")).toBe(strip(best.setKey, "last-n-native-child-cap-reference"))
      compared++
    }
    expect(compared).toBeGreaterThan(0)
  }
  // Fewer children, never more: the capped run has at most as many Sets at every stage.
  expect(capped.main.sets.length).toBeLessThanOrEqual(uncapped.main.sets.length)
  expect(capped.real.sets.length).toBeLessThanOrEqual(uncapped.real.sets.length)
  expect(capped.live.sets.length).toBeLessThanOrEqual(uncapped.live.sets.length)
})
