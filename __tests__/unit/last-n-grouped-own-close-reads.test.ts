/**
 * Own-close reads of the Last-N lane expansion are grouped, not one transaction per parent.
 *
 * `expandLastNLanes` must know, for each lane, how many closes the lane itself already holds (they are booked
 * under the lane's own key). It used to read that count with one `MULTI/HMGET/EXEC` per parent, in series, sending
 * every `${parent}${suffix}` lane key (about 300 characters each): at 60 symbols and a few thousand parents that
 * was the larger part of a strategy pass. Parents are now planned in groups and one lookup answers a whole group:
 *
 * - with scripting (a real Redis) the parent keys go out once and the server builds the lane fields, so the read
 *   is one `getStrategyLaneClosedCounts` per group and lane-list class, and no lane key is sent at all;
 * - without scripting (the in-memory adapter) the built keys are read in one packed ledger lookup of about 2000
 *   keys per group.
 *
 * What this pins, in either mode: grouping changes the NUMBER of reads, never the answer. The same parents are
 * expanded (a) in one call and (b) one parent per call (one read per parent, the previous shape); the qualified
 * lanes, their ratios and the evaluated counts must be identical, while the read count of (a) is a small fraction
 * of (b). A parent whose history already covers every window of every lane is not asked at all (the sparse rule
 * is unchanged). Run it against a real Redis too (`REDIS_URL=redis://127.0.0.1:<port>`) to exercise the scripted
 * path; both are part of the lane-expansion verification.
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
    for (const lane of [lanes[0], lanes[Math.floor(lanes.length / 2)], lanes[lanes.length - 1]]) {
      await book(stageLastNLaneKey(sources[index].setKey, "main", lane), 70)
    }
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

    // One read per fresh parent before. Now the 54 fresh parents are read together.
    expect(run.perParent.paper.length).toBe(FRESH_PARENTS)
    if (scripted()) {
      // One scripted lookup per lane-list class (a class is a Base Long count), each parent key sent once.
      expect(run.groupedPaper.length).toBeLessThanOrEqual(6)
      expect(run.groupedPaper.reduce((sum, parents) => sum + parents, 0)).toBe(FRESH_PARENTS)
      // No lane key was built for the ledger lookup at all.
      expect(ledgerReads).not.toHaveBeenCalled()
    } else {
      // ceil(2700 / 2000) = 2 packed reads covering every lane key once.
      expect(run.groupedPaper.length).toBe(Math.ceil((FRESH_PARENTS * LANES_PER_PARENT) / 2000))
      expect(run.groupedPaper.reduce((sum, size) => sum + size, 0)).toBe(FRESH_PARENTS * LANES_PER_PARENT)
    }
    // No venue lookups in paper mode.
    expect(run.groupedVenue).toEqual([])
  }, 120_000)

  test("exchange-judged connection: the venue close counts are grouped the same way", async () => {
    const { coordinator, sources } = await build("venue", true)
    const run = await expandBoth(coordinator, sources)

    expect(run.grouped.evaluated).toBe(PARENTS * LANES_PER_PARENT)
    expect(summary(run.grouped.sets)).toEqual(summary(run.perParent.rows))
    if (scripted()) {
      expect(run.groupedPaper.length).toBeLessThanOrEqual(6)
      expect(run.groupedVenue.length).toBeLessThanOrEqual(6)
      expect(run.groupedVenue.reduce((sum, parents) => sum + parents, 0)).toBe(FRESH_PARENTS)
    } else {
      expect(run.groupedPaper.length).toBe(Math.ceil((FRESH_PARENTS * LANES_PER_PARENT) / 2000))
    }
    // Per-parent runs ask the venue index once per parent for the lane keys; grouped asks per group.
    expect(run.groupedVenue.length).toBeLessThan(run.perParent.venue.length / 4)
  }, 120_000)

  test("a single parent is one read (the group never needs more than the parents it holds)", async () => {
    const { coordinator, sources } = await build("single", false)
    ledgerReads.mockClear()
    paperLaneReads.mockClear()
    const one = await coordinator.expandLastNLanes("main", [sources[1]], false)
    expect(one.evaluated).toBe(LANES_PER_PARENT)
    expect(asked(paperLaneReads, ledgerReads)).toEqual(scripted() ? [1] : [LANES_PER_PARENT])
  }, 60_000)
})
