/**
 * Brute-force equivalence for the production lane expansion.
 *
 * `expandLastNLanes` skips lanes that provably cannot qualify, reads every outcome ring once, builds lanes
 * per parent from the parent's own Base Long, and keeps every qualified child. A configured
 * child cap is not applied. This test
 * recomputes the same result the slow way (every lane of every parent, no skipping, no shared reads, built
 * from the outcomes the test itself booked) and requires the two to agree exactly, across several seeds,
 * stages and lane configurations. A deliberately wrong skip rule is run too, to show the scenarios would
 * notice one.
 */
import { getRedisClient, initRedis } from "@/lib/redis-db"
import {
  lanePoliciesForParent,
  stageLastNAncestors,
  stageLastNBaseLong,
  stageLastNChoices,
  stageLongMode,
  type LastNStage,
} from "@/lib/disjoint-last-n"
import { laneConfigPolicies, type LaneConfigName } from "@/lib/last-n-lane-configs"
import { recordStrategySetCloseOutcome, strategyOutcomeRecord } from "@/lib/pos-history"
import {
  prepareStageLastNTape,
  selectStageLastNWindow,
  stageLastNLaneKey,
  stageLastNRetention,
  type StageLastNTape,
} from "@/lib/stage-last-n-lineage"
import { StrategyCoordinator } from "@/lib/strategy-coordinator"
import { blockRequired } from "@/shared/cts-lastn/blocks"

afterAll(async () => { await getRedisClient().close?.() })

/** Small deterministic generator, so a failure is reproducible from its seed. */
function mulberry32(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const PREDECESSOR: Record<Exclude<LastNStage, "base">, LastNStage> = { main: "base", real: "main", live: "real" }
/** The ongoing-stage lane segments that follow a Base lane in a parent's key. */
const PATH_TO_PARENT: Record<Exclude<LastNStage, "base">, Array<"main" | "real">> = { main: [], real: ["main"], live: ["main", "real"] }
type Source = { setKey: string; rowEntryQualified?: boolean; lastNLane?: { historySetKey?: string } }
type Qualified = { setKey: string; source: string; history: string; pf: number }

const outcomeOf = (pct: number) => ({ pnl: pct, pnlPct: pct, positionCostPct: 0.1, drawdownMinutes: 6 })

interface Scenario {
  stage: Exclude<LastNStage, "base">
  config: LaneConfigName
  seed: number
  maxChildren: number
}

async function build(scenario: Scenario) {
  const { stage, config, seed } = scenario
  const random = mulberry32(seed)
  const pick = <T,>(items: readonly T[]) => items[Math.floor(random() * items.length)]
  const id = `lane-ref-${stage}-${config}-${seed}-${scenario.maxChildren}`
  await initRedis()
  const policies = laneConfigPolicies(config, 4)
  await getRedisClient().hset(`connection_settings:${id}`, {
    lastNBlocks: JSON.stringify(policies),
    lastNMaxChildrenPerParent: String(scenario.maxChildren),
    axisEnabled: "false", variantBlockEnabled: "false", variantDcaEnabled: "false", blockRowLiveEnabled: "false",
  })
  const coordinator = new StrategyCoordinator(id) as any
  jest.spyOn(coordinator, "isLiveTradingEnabledForConnection").mockResolvedValue(false)
  await coordinator.loadAppPFThresholds()
  expect(coordinator._coordinationSettings.lastNLaneChoices?.main.length).toBeGreaterThan(0)

  // Each key is its own listing, newest first. A close is not copied onto ancestor stages.
  const rings = new Map<string, string[]>()
  let closes = 0
  const book = async (key: string, pct: number) => {
    const record = strategyOutcomeRecord(outcomeOf(pct))!
    rings.set(key, [record, ...(rings.get(key) ?? [])])
    await recordStrategySetCloseOutcome(id, `close-${closes++}`, [key], outcomeOf(pct))
  }
  const history = async (key: string, length: number, winRate: number) => {
    for (let index = 0; index < length; index++) {
      await book(key, random() < winRate ? 0.25 + random() * 0.9 : -(0.1 + random() * 0.5))
    }
  }

  const root = `BTCUSDT:direction:long:cfg:${encodeURIComponent(`exact-${seed}`)}`
  // Parents: Base lane (then Main lane, then Real lane) paths, some with a variant suffix and some without.
  const bases = stageLastNChoices(policies, "base")
  const sources: Source[] = []
  const parentLanes: string[] = []
  for (let index = 0; index < 5; index++) {
    let key = stageLastNLaneKey(root, "base", pick(bases))
    for (const through of PATH_TO_PARENT[stage]) {
      const next = lanePoliciesForParent(stageLastNChoices(policies, through), stageLongMode(policies, through), stageLastNBaseLong(key))
      key = stageLastNLaneKey(key, through, pick(next))
    }
    parentLanes.push(key)
    sources.push({ setKey: index % 2 === 0 ? key : `${key}#default` })
  }
  // Excluded on purpose: a duplicate key, a row that is not entry-qualified, and a parent from the wrong stage.
  sources.push({ setKey: sources[0].setKey })
  sources.push({ setKey: `${parentLanes[1]}#axis:p0_l0`, rowEntryQualified: false })
  sources.push({ setKey: stageLastNLaneKey(root, stage === "main" ? "main" : "base", pick(stageLastNChoices(policies, stage === "main" ? "main" : "base"))) })

  // Rings of very different depth and quality: some parents are thin, so many lanes are insufficient.
  await history(root, Math.floor(random() * 30), 0.7)
  for (const [index, source] of sources.slice(0, 5).entries()) {
    const lane = parentLanes[index]
    const length = index === 0 ? 8 : Math.floor(random() * 75)
    const winRate = 0.35 + random() * 0.55
    await history(lane, length, winRate)
    if (source.setKey !== lane) await history(source.setKey, Math.floor(length * random()), winRate)
    // A few lanes of this parent have closes of their own.
    const lanes = lanePoliciesForParent(stageLastNChoices(policies, stage), stageLongMode(policies, stage), stageLastNBaseLong(source.setKey))
    for (let own = 0; own < 3; own++) {
      await history(stageLastNLaneKey(source.setKey, stage, pick(lanes)), Math.floor(random() * 70), 0.3 + random() * 0.65)
    }
  }
  return { id, coordinator, policies, sources, rings }
}

function reference(
  scenario: Scenario,
  built: Awaited<ReturnType<typeof build>>,
  options: { wrongSkip?: boolean } = {},
): { qualified: Qualified[]; evaluated: number; skippable: number; bootstrapped: number } {
  const { stage } = scenario
  const { coordinator, policies, sources, rings } = built
  const choices = stageLastNChoices(policies, stage)
  const longMode = stageLongMode(policies, stage)
  const retention = stageLastNRetention(choices)
  const metrics = coordinator.METRICS[stage] as { minProfitFactor: number; maxDrawdownTime: number; maxDrawdownRatio?: number }
  const predecessor = PREDECESSOR[stage]
  const tapeOf = new Map<string, StageLastNTape | null>()
  const tape = (key: string) => {
    if (!tapeOf.has(key)) {
      const rows = rings.get(key)
      tapeOf.set(key, rows ? (rows.length > 0 ? prepareStageLastNTape(rows.slice(0, retention), metrics.minProfitFactor) : () => ({ state: "unknown" as const })) : null)
    }
    return tapeOf.get(key) ?? undefined
  }
  const length = (key: string) => Math.min(retention, rings.get(key)?.length ?? 0)

  const seen = new Set<string>()
  const result: Qualified[] = []
  let evaluated = 0
  let skippable = 0
  let bootstrapped = 0
  for (const source of sources) {
    if (!source.setKey || source.rowEntryQualified === false || seen.has(source.setKey)) continue
    seen.add(source.setKey)
    const ancestors = stageLastNAncestors(source.setKey)
    if (!ancestors.at(-1)?.split("#").at(-1)?.startsWith(`lastn-${predecessor}:`)) continue
    const parentSetKey = ancestors.at(-1)!
    const root = source.setKey.split("#", 1)[0]
    const predecessorHistory = [source.setKey, parentSetKey, root]
    const available = Math.max(...predecessorHistory.map(length))
    const lanes = lanePoliciesForParent(choices, longMode, stageLastNBaseLong(source.setKey))
    const qualifiedHere: Qualified[] = []
    for (const policy of lanes) {
      evaluated++
      const key = stageLastNLaneKey(source.setKey, stage, policy)
      const required = blockRequired(policy)
      // A lane is judged on its stage's Set (the parent's history), never on its own closes: a lane judged on its
      // own closes would freeze for good once they fail. A window longer than that history cannot qualify.
      if (required > available) { skippable++; continue }
      // The wrong rule ignores the parent's shared history (its parent Set and root).
      if (options.wrongSkip && required > length(source.setKey)) continue
      const historyKeys = predecessorHistory
      const tapes = new Map<string, StageLastNTape>()
      for (const historyKey of historyKeys) {
        const found = tape(historyKey)
        if (found) tapes.set(historyKey, found)
      }
      const selected = selectStageLastNWindow(historyKeys, tapes, policy, {
        ...metrics, minProfitFactor: Math.max(metrics.minProfitFactor, 0),
      })
      if (!selected) continue
      if (selected.historySetKey !== source.setKey) bootstrapped++
      qualifiedHere.push({ setKey: key, source: source.setKey, history: selected.historySetKey, pf: selected.stats.positionCostRatio })
    }
    const limit = 0
    const kept = limit > 0 && qualifiedHere.length > limit
      ? [...qualifiedHere].sort((a, b) => (b.pf - a.pf) || (a.setKey < b.setKey ? -1 : a.setKey > b.setKey ? 1 : 0)).slice(0, limit)
      : qualifiedHere
    result.push(...kept)
  }
  return { qualified: result, evaluated, skippable, bootstrapped }
}

const CASES: Array<Pick<Scenario, "stage" | "config">> = [
  { stage: "main", config: "ongoing" },
  { stage: "real", config: "short0" },
  { stage: "live", config: "base-last-main-short0" },
  { stage: "main", config: "legacy" },
]

describe("the production lane expansion equals the exhaustive reference", () => {
  const totals = { qualified: 0, skippable: 0, bootstrapped: 0, wrongDiffers: 0, scenarios: 0 }

  for (const testCase of CASES) {
    for (const seed of [11, 12, 13]) {
      for (const maxChildren of [0, 2]) {
        const scenario: Scenario = { ...testCase, seed, maxChildren }
        test(`${scenario.stage} / ${scenario.config} / seed ${seed} / max children ${maxChildren || "none"}`, async () => {
          const built = await build(scenario)
          const expected = reference(scenario, built)
          const actual = await built.coordinator.expandLastNLanes(scenario.stage, built.sources, false)
          const rows = actual.sets as Array<{
            setKey: string; avgProfitFactor: number; lastNLane: { historySetKey: string; parentSetKey: string }
          }>

          // Every lane of every parent is counted, skipped or not.
          expect(actual.evaluated).toBe(expected.evaluated)
          expect(new Set(rows.map(row => row.setKey)).size).toBe(rows.length)
          expect(rows.map(row => row.setKey).sort()).toEqual(expected.qualified.map(row => row.setKey).sort())
          const byKey = new Map(expected.qualified.map(row => [row.setKey, row]))
          for (const row of rows) {
            const wanted = byKey.get(row.setKey)!
            expect(row.lastNLane.historySetKey).toBe(wanted.history)
            expect(row.avgProfitFactor).toBeCloseTo(wanted.pf, 10)
          }

          totals.scenarios++
          totals.qualified += expected.qualified.length
          totals.skippable += expected.skippable
          totals.bootstrapped += expected.bootstrapped
          // The deliberately wrong skip rule must change the answer somewhere (checked over all scenarios below).
          const wrong = reference(scenario, built, { wrongSkip: true })
          if (JSON.stringify(wrong.qualified.map(row => row.setKey).sort()) !== JSON.stringify(expected.qualified.map(row => row.setKey).sort())) {
            totals.wrongDiffers++
          }
        }, 120_000)
      }
    }
  }

  test("the scenarios are non-trivial: lanes qualify, many are skippable, some read an ancestor Set, a wrong skip is noticed", () => {
    expect(totals.scenarios).toBe(CASES.length * 3 * 2)
    expect(totals.qualified).toBeGreaterThan(50)
    expect(totals.skippable).toBeGreaterThan(200)
    expect(totals.bootstrapped).toBeGreaterThan(10)
    expect(totals.wrongDiffers).toBeGreaterThan(0)
  })
})

test("the lane count and key format never depend on the parent's history", async () => {
  const scenario: Scenario = { stage: "main", config: "ongoing", seed: 99, maxChildren: 0 }
  const built = await build(scenario)
  const choices = stageLastNChoices(built.policies, "main")
  expect(choices.length).toBe(150)
  const parents = built.sources.slice(0, 5)
  const actual = await built.coordinator.expandLastNLanes("main", parents, false)
  // Five parents, each with its own Base Long and "no Long": 5 x 50 lanes, every one counted.
  expect(actual.evaluated).toBe(5 * 50)
  for (const row of actual.sets as Array<{ setKey: string }>) expect(row.setKey).toMatch(/#lastn-main:l\d+:s\d+[pn]:m\d+[pn]:a4$/)
})

