import { readFileSync } from "node:fs"
import { join } from "node:path"

const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8")

describe("Live exposure caps are wired into the dispatch path", () => {
  const coordinator = read("lib/strategy-coordinator.ts")

  test("caps apply after the policy partition and before the fair dispatch plan, fail-closed", () => {
    const partition = coordinator.indexOf("const dispatchPartition = partitionLiveDispatch(")
    const caps = coordinator.indexOf("applyLiveExposureCaps(dispatchPartition.eligible, liveExposureCaps, heldLiveSetKeys)")
    const plan = coordinator.indexOf("planLiveDispatchCandidatesFairly(policyEligibleDispatchSets)")
    expect(partition).toBeGreaterThan(0)
    expect(caps).toBeGreaterThan(partition)
    expect(plan).toBeGreaterThan(caps)
    // What the caps defer is recorded, never silently dropped.
    expect(coordinator).toContain("dispatch_capped_count")
    expect(coordinator).toContain('"exposure_cap"')
  })

  test("Sets that already hold a position are the held ones, read from the open live book", () => {
    expect(coordinator).toContain("for (const key of await this.getOpenLiveSetKeys().catch(() => new Set<string>())) {")
    expect(coordinator).toMatch(/heldLiveSetKeys\.add\(key\)/)
  })

  test("the caps come from connection settings over global ones and are re-read at most every few seconds", () => {
    const reader = coordinator.slice(coordinator.indexOf("private async readLiveExposureCaps()"))
    const body = reader.slice(0, reader.indexOf("\n  }\n") + 4)
    expect(body).toContain("getAppSettings")
    expect(body).toContain("getCanonicalConnectionSettingsOverlay(this.connectionId)")
    expect(body).toContain("overlayNonEmpty(")
    expect(body).toContain("normalizeLiveExposureCaps(")
    expect(body).toMatch(/now - this\._liveExposureCapsCache\.at < 5_000/)
  })
})

describe("the settings route bounds the Last-N child limit and the Live caps", () => {
  async function post(body: Record<string, unknown>) {
    jest.resetModules()
    let persisted: Record<string, unknown> = {}
    const setAppSettings = jest.fn(async (value: Record<string, unknown>) => { persisted = value })
    jest.doMock("@/lib/redis-db", () => ({
      initRedis: jest.fn().mockResolvedValue(undefined),
      getAppSettings: jest.fn(async () => persisted),
      setAppSettings,
      getAllConnections: jest.fn().mockResolvedValue([]),
    }))
    jest.doMock("@/lib/engine-progression-logs", () => ({ logProgressionEvent: jest.fn() }))
    jest.doMock("@/lib/sets-compaction", () => ({ invalidateCompactionCache: jest.fn() }))
    jest.doMock("@/lib/settings-coordinator", () => ({ notifySettingsChanged: jest.fn() }))
    const { POST } = await import("../../app/api/settings/route")
    const response = await POST(new Request("http://localhost/api/settings", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }))
    expect(response.status).toBe(200)
    return persisted
  }

  test("out-of-range and invalid values are clamped, not stored raw", async () => {
    const saved = await post({
      lastNMaxChildrenPerParent: "500",
      liveMaxPositionsPerSymbol: 9,
      liveMaxPositionsPerDirection: "abc",
      liveMaxPositionsPerIndication: 0,
      liveMaxPositionsPerConfig: "2",
    })
    expect(saved.lastNMaxChildrenPerParent).toBe(500)
    // No cap is forced: an in-range count is kept as given.
    expect(saved.liveMaxPositionsPerSymbol).toBe(9)
    // Not a number: the default of that cap (no limit per direction).
    expect(saved.liveMaxPositionsPerDirection).toBe(0)
    // 0 is "no limit", kept as 0.
    expect(saved.liveMaxPositionsPerIndication).toBe(0)
    expect(saved.liveMaxPositionsPerConfig).toBe(2)
  })

  test("a child limit of zero means no limit, and untouched caps are not invented", async () => {
    const saved = await post({ lastNMaxChildrenPerParent: 0 })
    expect(saved.lastNMaxChildrenPerParent).toBe(0)
    for (const key of ["liveMaxPositionsPerSymbol", "liveMaxPositionsPerDirection", "liveMaxPositionsPerIndication", "liveMaxPositionsPerConfig"]) {
      expect(saved).not.toHaveProperty(key)
    }
  })

  test("the default lanes survive a save and load unchanged", async () => {
    const { ensureProcessingStageLastN, stageBlockPolicies, stageLastNChoices } = await import("@/lib/disjoint-last-n")
    const defaults = ensureProcessingStageLastN({}, 4, "full")
    const saved = await post({ lastNBlocks: defaults })
    const reloaded = stageBlockPolicies(saved.lastNBlocks)
    expect(reloaded).toEqual(defaults)
    for (const stage of ["base", "main", "real", "live"] as const) {
      expect(stageLastNChoices(reloaded, stage)).toEqual(stageLastNChoices(defaults, stage))
    }
  })
})
