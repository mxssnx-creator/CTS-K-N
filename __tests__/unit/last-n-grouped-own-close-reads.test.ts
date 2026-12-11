/**
 * The Last-N lane expansion reads no lane's own closes.
 *
 * A lane is judged on its stage's Set (the parent's history), never on its own closes: a lane judged on its own
 * closes would freeze for good once they fail, since a failed lane takes no entry and they never change. Its own
 * closes are the next stage's tape. So `expandLastNLanes` reads the parents' rings once and builds no lane key for
 * any ledger or venue lookup.
 *
 * What this pins: (a) the same parents expanded in one call and (b) one parent per call give identical qualified
 * lanes, ratios and evaluated counts; neither asks for a lane key. Run it against a real Redis too
 * (`REDIS_URL=redis://127.0.0.1:<port>`) for the scripted path.
 */
import { getRedisClient, initRedis } from "@/lib/redis-db"
import { lanePoliciesForParent, stageLastNBaseLong, stageLastNChoices, stageLongMode } from "@/lib/disjoint-last-n"
import { laneConfigPolicies } from "@/lib/last-n-lane-configs"
import { getLiveLaneClosedCounts, getLiveSetClosedCounts } from "@/lib/live-set-outcomes"
import {
  getStrategyLaneClosedCounts,
  getStrategySetLedgerBatch,
  recordStrategySetCloseOutcome,
  strategyOutcomeRecord,
} from "@/lib/pos-history"
import { stageLastNLaneKey } from "@/lib/stage-last-n-lineage"
import { StrategyCoordinator } from "@/lib/strategy-coordinator"

jest.mock("@/lib/pos-history", () => {
  const actual = jest.requireActual("@/lib/pos-history")
  return {
    ...actual,
    getStrategySetLedgerBatch: jest.fn(actual.getStrategySetLedgerBatch),
    getStrategyLaneClosedCounts: jest.fn(actual.getStrategyLaneClosedCounts),
  }
})
jest.mock("@/lib/live-set-outcomes", () => {
  const actual = jest.requireActual("@/lib/live-set-outcomes")
  return {
    ...actual,
    getLiveSetClosedCounts: jest.fn(actual.getLiveSetClosedCounts),
    getLiveLaneClosedCounts: jest.fn(actual.getLiveLaneClosedCounts),
  }
})

afterAll(async () => { await getRedisClient().close?.() })

const ledgerReads = getStrategySetLedgerBatch as unknown as jest.Mock
const venueReads = getLiveSetClosedCounts as unknown as jest.Mock
const paperLaneReads = getStrategyLaneClosedCounts as unknown as jest.Mock
const venueLaneReads = getLiveLaneClosedCounts as unknown as jest.Mock
/** A real Redis answers a lane lookup in one scripted call; the in-memory adapter has no scripting. */
const scripted = () => typeof (getRedisClient() as any).eval === "function"

const LANES_PER_PARENT = 50
/**
 * Parents that already hold closes (booked under one of their lanes, which books the parent too) need no own-close
 * read: their history alone covers every window. The other 54 parents are fresh: 54 x 50 = 2700 lane keys, i.e. more
 * than one group of 2000 keys and far fewer groups than parents.
 */
const BOOKED_PARENTS = [0, 3, 9, 17, 30, 43]
const PARENTS = 60
const FRESH_PARENTS = PARENTS - BOOKED_PARENTS.length

const outcomeOf = (pct: number) => ({ pnl: pct, pnlPct: pct, positionCostPct: 0.1, drawdownMinutes: 6 })

async function build(label: string, venue: boolean) {
  const id = `grouped-own-close-${label}`
  await initRedis()
  const policies = laneConfigPolicies("ongoing", 4)
  await getRedisClient().hset(`connection_settings:${id}`, {
    lastNBlocks: JSON.stringify(policies),
    lastNMaxChildrenPerParent: "0",
    axisEnabled: "false", variantBlockEnabled: "false", variantDcaEnabled: "false", blockRowLiveEnabled: "false",
  })
  const coordinator = new StrategyCoordinator(id) as any
  jest.spyOn(coordinator, "isLiveTradingEnabledForConnection").mockResolvedValue(venue)
  await coordinator.loadAppPFThresholds()
  expect(coordinator._coordinationSettings.lastNLaneChoices?.main.length).toBeGreaterThan(0)

  const bases = stageLastNChoices(policies, "base")
  const sources: Array<{ setKey: string }> = []
  for (let index = 0; index < PARENTS; index++) {
    const root = `SYM${index}USDT:direction:long:cfg:${encodeURIComponent("grouped")}`
    sources.push({ setKey: stageLastNLaneKey(root, "base", bases[index % bases.length]) })
  }

  // Most parents are fresh (no history at all), so every one of their lanes needs its own closes to qualify.
  // A few lanes have closes of their own, mostly winning, so the answer is not empty.
  let closes = 0
  const book = async (key: string, count: number) => {
    for (let n = 0; n < count; n++) {
      const pct = n % 5 === 4 ? -0.12 : 0.45
      await recordStrategySetCloseOutcome(id, `close-${label}-${closes++}`, [key], outcomeOf(pct))
    }
  }
  expect(strategyOutcomeRecord(outcomeOf(0.45))).toBeTruthy()
  const mainLanes = (parent: string) => lanePoliciesForParent(
    stageLastNChoices(policies, "main"), stageLongMode(policies, "main"), stageLastNBaseLong(parent),
  )
  for (const index of BOOKED_PARENTS) {
    const lanes = mainLanes(sources[index].setKey)
    expect(lanes.length).toBe(LANES_PER_PARENT)
    // The stage's Set holds the closes. A lane's own closes would not be read.
    await book(sources[index].setKey, 70)
    await book(stageLastNLaneKey(sources[index].setKey, "main", lanes[0]), 70)
  }
  return { coordinator, sources }
}

type Row = { setKey: string; avgProfitFactor: number; lastNLane: { historySetKey: string } }
const summary = (rows: Row[]) => rows
  .map(row => ({ setKey: row.setKey, pf: row.avgProfitFactor, history: row.lastNLane.historySetKey }))
  .sort((a, b) => (a.setKey < b.setKey ? -1 : a.setKey > b.setKey ? 1 : 0))

/**
 * What each read asked for, one entry per call: the number of PARENT keys of a scripted lookup, or the number of
 * built lane keys of a packed ledger read. Reads of fewer than one parent's lanes are other lookups.
 */
const asked = (scriptedMock: jest.Mock, packedMock: jest.Mock) => scripted()
  ? scriptedMock.mock.calls.map(call => (call[1] as string[]).length)
  : packedMock.mock.calls
    // Lane-key reads only. The change-only signature reads parent keys, never lane keys.
    .filter(call => Array.isArray(call[1]) && call[1].length >= LANES_PER_PARENT && (call[1] as string[]).some(key => key.includes("#lastn-main:")))
    .map(call => (call[1] as string[]).length)

async function expandBoth(coordinator: any, sources: Array<{ setKey: string }>) {
  const clear = () => { ledgerReads.mockClear(); venueReads.mockClear(); paperLaneReads.mockClear(); venueLaneReads.mockClear() }
  clear()
  const grouped = await coordinator.expandLastNLanes("main", sources, false)
  const groupedPaper = asked(paperLaneReads, ledgerReads)
  const groupedVenue = asked(venueLaneReads, venueReads)

  clear()
  // The grouped run left each parent's result in the change-only memo. Without a new close the per-parent run
  // would reuse it and evaluate nothing, so it starts cold to compare the same work.
  coordinator._laneMemo.clear()
  const rows: Row[] = []
  let evaluated = 0
  for (const source of sources) {
    const single = await coordinator.expandLastNLanes("main", [source], false)
    rows.push(...single.sets)
    evaluated += single.evaluated
  }
  return {
    grouped,
    groupedPaper,
    groupedVenue,
    perParent: { rows, evaluated, paper: asked(paperLaneReads, ledgerReads), venue: asked(venueLaneReads, venueReads) },
  }
}

describe("grouped own-close reads", () => {
  test("paper ledger: grouped reads, the same qualified lanes as one read per parent", async () => {
    const { coordinator, sources } = await build("paper", false)
    const run = await expandBoth(coordinator, sources)

    // The answer is not trivial and identical either way.
    expect(run.grouped.sets.length).toBeGreaterThan(0)
    expect(run.grouped.evaluated).toBe(PARENTS * LANES_PER_PARENT)
    expect(run.perParent.evaluated).toBe(run.grouped.evaluated)
    expect(summary(run.grouped.sets)).toEqual(summary(run.perParent.rows))

    // No lane key was asked for, in one call or per parent.
    expect(run.groupedPaper).toEqual([])
    expect(run.perParent.paper).toEqual([])
    expect(paperLaneReads).not.toHaveBeenCalled()
    expect(run.groupedVenue).toEqual([])
  }, 120_000)

  test("exchange-judged connection: the venue close counts are grouped the same way", async () => {
    const { coordinator, sources } = await build("venue", true)
    const run = await expandBoth(coordinator, sources)

    expect(run.grouped.evaluated).toBe(PARENTS * LANES_PER_PARENT)
    expect(summary(run.grouped.sets)).toEqual(summary(run.perParent.rows))
    expect(run.groupedPaper).toEqual([])
    expect(run.groupedVenue).toEqual([])
    expect(run.perParent.venue).toEqual([])
  }, 120_000)

  test("a single parent asks for no lane key either", async () => {
    const { coordinator, sources } = await build("single", false)
    ledgerReads.mockClear()
    paperLaneReads.mockClear()
    const one = await coordinator.expandLastNLanes("main", [sources[1]], false)
    expect(one.evaluated).toBe(LANES_PER_PARENT)
    expect(asked(paperLaneReads, ledgerReads)).toEqual([])
  }, 60_000)
})
