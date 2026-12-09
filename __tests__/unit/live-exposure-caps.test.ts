import {
  DEFAULT_LIVE_EXPOSURE_CAPS,
  applyLiveExposureCaps,
  liveExposureConfigKey,
  normalizeLiveExposureCaps,
  type CapCandidate,
} from "@/lib/live-exposure-caps"

const set = (setKey: string, direction: "long" | "short", indicationType: string, avgProfitFactor: number, extra: Partial<CapCandidate> = {}): CapCandidate =>
  ({ setKey, direction, indicationType, avgProfitFactor, ...extra })

describe("live exposure caps", () => {
  test("defaults (operator, 2026-12-03): no ceilings; every Set, every Last-N lane included, takes its own one position", () => {
    expect(DEFAULT_LIVE_EXPOSURE_CAPS).toEqual({ perSymbol: 0, perDirection: 0, perIndication: 0, perConfig: 0 })
    for (const value of Object.values(DEFAULT_LIVE_EXPOSURE_CAPS)) {
      expect(value).toBeGreaterThanOrEqual(0)
      expect(value).toBeLessThanOrEqual(2)
    }
  })

  test("by default every qualified Set and every Last-N lane of it is kept; only an explicit per-configuration cap shares a position", () => {
    const rows = [
      set("A:trend:long:cfg:1", "long", "trend", 1.2),
      set("A:trend:long:cfg:2", "long", "trend", 1.3),
      set("A:trend:short:cfg:1", "short", "trend", 1.4),
      set("A:move:long:cfg:1", "long", "move", 1.5),
      set("A:trend:long:cfg:1#lastn-base:l10:s4p:m1p:a0", "long", "trend", 1.7),
      set("A:trend:long:cfg:1#lastn-base:l20:s8p:m1p:a0", "long", "trend", 1.8),
    ]
    const all = applyLiveExposureCaps(rows, DEFAULT_LIVE_EXPOSURE_CAPS)
    expect(all.kept).toHaveLength(rows.length)
    expect(all.deferred).toHaveLength(0)
    // Opt-in: one position per base configuration shares it between the Set and its lanes.
    const shared = applyLiveExposureCaps(rows, { ...DEFAULT_LIVE_EXPOSURE_CAPS, perConfig: 1 })
    expect(shared.kept.map((s) => s.setKey)).not.toContain("A:trend:long:cfg:1")
    expect(shared.deferred.every((d) => d.reason === "config_cap")).toBe(true)
    expect(shared.deferred).toHaveLength(2)
  })

  test("a cap of 0 is no limit even among 200 distinct configurations", () => {
    const rows = Array.from({ length: 200 }, (_, i) => set(`S:trend:long:cfg:${i}`, "long", "trend", 1 + i / 1000))
    expect(applyLiveExposureCaps(rows, { perSymbol: 0, perDirection: 0, perIndication: 0, perConfig: 0 }).kept).toHaveLength(200)
    expect(applyLiveExposureCaps(rows, DEFAULT_LIVE_EXPOSURE_CAPS).kept).toHaveLength(200)
    expect(applyLiveExposureCaps(rows, { ...DEFAULT_LIVE_EXPOSURE_CAPS, perSymbol: 2 }).kept).toHaveLength(2)
  })

  test("settings are clamped into 0..32 (0 = no limit) and read from camel, snake and nested forms", () => {
    expect(normalizeLiveExposureCaps(undefined)).toEqual(DEFAULT_LIVE_EXPOSURE_CAPS)
    expect(normalizeLiveExposureCaps({ liveMaxPositionsPerSymbol: 0, liveMaxPositionsPerDirection: 9 })).toMatchObject({ perSymbol: 0, perDirection: 9 })
    expect(normalizeLiveExposureCaps({ liveMaxPositionsPerSymbol: 100 })).toMatchObject({ perSymbol: 32 })
    expect(normalizeLiveExposureCaps({ liveMaxPositionsPerSymbol: -3 })).toMatchObject({ perSymbol: DEFAULT_LIVE_EXPOSURE_CAPS.perSymbol })
    expect(normalizeLiveExposureCaps({ live_max_positions_per_config: "2", live_max_positions_per_indication: "abc" }))
      .toMatchObject({ perConfig: 2, perIndication: DEFAULT_LIVE_EXPOSURE_CAPS.perIndication })
    expect(normalizeLiveExposureCaps({ liveExposureCaps: { perSymbol: 1, perDirection: 1, perIndication: 1, perConfig: 1 } }))
      .toEqual({ perSymbol: 1, perDirection: 1, perIndication: 1, perConfig: 1 })
  })

  test("the base configuration is the Set key before its first #", () => {
    expect(liveExposureConfigKey("BTCUSDT:trend:long")).toBe("BTCUSDT:trend:long")
    expect(liveExposureConfigKey("BTCUSDT:trend:long#lastn-base:l10:s4p:m1p:a0#lastn-main:l10:s4p:m1p:a0")).toBe("BTCUSDT:trend:long")
    expect(liveExposureConfigKey("BTCUSDT:trend:long#block:2")).toBe("BTCUSDT:trend:long")
  })

  test("at most two fresh Sets per symbol and direction, best profit factor first", () => {
    const rows = [
      set("A:move:long", "long", "move", 1.2),
      set("A:trend:long", "long", "trend", 1.9),
      set("A:auto:long", "long", "auto", 1.5),
    ]
    const { kept, deferred } = applyLiveExposureCaps(rows, { ...DEFAULT_LIVE_EXPOSURE_CAPS, perSymbol: 2 })
    expect(kept.map((s) => s.setKey)).toEqual(["A:trend:long", "A:auto:long"])
    expect(deferred).toEqual([{ set: rows[0], reason: "symbol_cap" }])
  })

  test("a per-direction cap of 1 keeps one long and one short", () => {
    const rows = [
      set("A:move:long", "long", "move", 1.4),
      set("A:trend:long", "long", "trend", 1.6),
      set("A:move:short", "short", "move", 1.3),
      set("A:trend:short", "short", "trend", 1.1),
    ]
    const { kept, deferred } = applyLiveExposureCaps(rows, { perSymbol: 2, perDirection: 1, perIndication: 2, perConfig: 1 })
    expect(kept.map((s) => s.setKey).sort()).toEqual(["A:move:short", "A:trend:long"])
    expect(deferred.every((d) => d.reason === "symbol_cap" || d.reason === "direction_cap")).toBe(true)
    expect(kept.length + deferred.length).toBe(rows.length)
  })

  test("a per-indication cap limits one indication type on a direction", () => {
    const rows = [
      set("A:trend:long#a", "long", "trend", 1.9),
      set("A:trend:long#b", "long", "trend", 1.8),
      set("A:trend:long#c", "long", "trend", 1.7),
    ]
    // same root config for all three: the config cap (1) decides first among equals of the indication cap (2)
    const { kept } = applyLiveExposureCaps(rows, { perSymbol: 2, perDirection: 2, perIndication: 2, perConfig: 2 })
    expect(kept.map((s) => s.setKey)).toEqual(["A:trend:long#a", "A:trend:long#b"])
  })

  test("lanes of one base configuration share the per-configuration cap", () => {
    const rows = [
      set("A:trend:long#lastn-base:l10:s4p:m1p:a0", "long", "trend", 1.3),
      set("A:trend:long#lastn-base:l10:s4n:m1p:a0", "long", "trend", 1.8),
    ]
    const { kept, deferred } = applyLiveExposureCaps(rows, { perSymbol: 2, perDirection: 2, perIndication: 2, perConfig: 1 })
    expect(kept.map((s) => s.setKey)).toEqual(["A:trend:long#lastn-base:l10:s4n:m1p:a0"])
    expect(deferred[0].reason).toBe("config_cap")
  })

  test("siblings compete on the largest evidence window first, then profit factor, then key", () => {
    const rows = [
      set("A:move:long", "long", "move", 3.0, { rowEvaluationWindow: 6 }),
      set("A:trend:long", "long", "trend", 1.4, { rowEvaluationWindow: 40 }),
      set("A:auto:long", "long", "auto", 1.6, { rowEvaluationWindow: 40 }),
    ]
    // Two slots: the two 40-close windows beat the lucky 6-close PF of 3.0; of those, higher PF first.
    const { kept, deferred } = applyLiveExposureCaps(rows, { perSymbol: 2, perDirection: 2, perIndication: 2, perConfig: 1 })
    expect(kept.map((s) => s.setKey)).toEqual(["A:trend:long", "A:auto:long"])
    expect(deferred.map((d) => d.set.setKey)).toEqual(["A:move:long"])

    // Equal evidence and PF: the stable key decides, whatever the input order.
    const ties = [set("B:z:long", "long", "z", 1.5, { rowEvaluationWindow: 10 }), set("B:a:long", "long", "a", 1.5, { rowEvaluationWindow: 10 })]
    for (const order of [ties, [...ties].reverse()]) {
      expect(applyLiveExposureCaps(order, { perSymbol: 1, perDirection: 1, perIndication: 1, perConfig: 1 }).kept.map((s) => s.setKey)).toEqual(["B:a:long"])
    }
  })

  test("held Sets are never deferred and use up capacity first", () => {
    const rows = [
      set("A:move:long", "long", "move", 1.1, { _hasLivePositions: true }),
      set("A:trend:long", "long", "trend", 1.9),
      set("A:auto:long", "long", "auto", 1.8),
    ]
    const { kept, deferred } = applyLiveExposureCaps(rows, { perSymbol: 2, perDirection: 2, perIndication: 2, perConfig: 1 })
    expect(kept.map((s) => s.setKey)).toEqual(["A:move:long", "A:trend:long"])
    expect(deferred.map((d) => d.set.setKey)).toEqual(["A:auto:long"])

    const byKey = applyLiveExposureCaps(rows.map((s) => ({ ...s, _hasLivePositions: undefined })), { perSymbol: 1, perDirection: 1, perIndication: 1, perConfig: 1 }, new Set(["A:move:long"]))
    expect(byKey.kept.map((s) => s.setKey)).toEqual(["A:move:long"])
  })

  test("a symbol already at its cap takes no fresh entry but keeps what it holds", () => {
    const rows = [
      set("A:move:long", "long", "move", 1.1, { _hasLivePositions: true }),
      set("A:trend:short", "short", "trend", 1.7, { _hasLivePositions: true }),
      set("A:auto:long", "long", "auto", 2.5),
    ]
    const { kept, deferred } = applyLiveExposureCaps(rows, { ...DEFAULT_LIVE_EXPOSURE_CAPS, perSymbol: 2 })
    expect(kept.map((s) => s.setKey)).toEqual(["A:move:long", "A:trend:short"])
    expect(deferred).toEqual([{ set: rows[2], reason: "symbol_cap" }])
  })

  test("Block and DCA rows follow their parent", () => {
    const rows = [
      set("A:trend:long", "long", "trend", 1.9),
      set("A:move:long", "long", "move", 1.2),
      set("A:trend:long#block:2", "long", "trend", 1.9, { variant: "block", parentSetKey: "A:trend:long" }),
      set("A:move:long#dca:1", "long", "move", 1.2, { variant: "dca", parentSetKey: "A:move:long" }),
      // parent not among the candidates: an already-held position's adjustment, not a new entry
      set("A:auto:long#block:3", "long", "auto", 1.4, { variant: "block", parentSetKey: "A:auto:long" }),
    ]
    const { kept, deferred } = applyLiveExposureCaps(rows, { perSymbol: 1, perDirection: 1, perIndication: 1, perConfig: 1 })
    expect(kept.map((s) => s.setKey)).toEqual(["A:trend:long", "A:trend:long#block:2", "A:auto:long#block:3"])
    expect(deferred.map((d) => [d.set.setKey, d.reason])).toEqual([
      ["A:move:long", "symbol_cap"],
      ["A:move:long#dca:1", "parent_deferred"],
    ])
  })

  test("rows that share a Set key are decided one at a time, so a deferred row is never let through", () => {
    const first = set("A:trend:long", "long", "trend", 1.9, { rowEvaluationWindow: 30 })
    const duplicate = set("A:trend:long", "long", "trend", 1.2, { rowEvaluationWindow: 5 })
    const { kept, deferred } = applyLiveExposureCaps([duplicate, first], { perSymbol: 1, perDirection: 1, perIndication: 1, perConfig: 1 })
    expect(kept).toEqual([first])
    expect(deferred).toEqual([{ set: duplicate, reason: "symbol_cap" }])
    expect(kept).not.toContain(duplicate)
  })

  test("it only removes: kept and deferred partition the input and the result is deterministic", () => {
    const rows = Array.from({ length: 9 }, (_, i) =>
      set(`A:ind${i % 3}:${i % 2 ? "long" : "short"}#v${i}`, i % 2 ? "long" : "short", `ind${i % 3}`, 1 + (i % 4) / 10))
    const first = applyLiveExposureCaps(rows, DEFAULT_LIVE_EXPOSURE_CAPS)
    const second = applyLiveExposureCaps([...rows].reverse(), DEFAULT_LIVE_EXPOSURE_CAPS)
    expect(first.kept.length + first.deferred.length).toBe(rows.length)
    expect(new Set(first.kept.map((s) => s.setKey))).toEqual(new Set(second.kept.map((s) => s.setKey)))
    for (const s of first.kept) expect(rows).toContain(s)
  })
})

describe("live exposure caps: invariants over random books", () => {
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

  const book = (seed: number) => {
    const random = mulberry32(seed)
    const pick = <T,>(items: readonly T[]) => items[Math.floor(random() * items.length)]
    const rows: CapCandidate[] = []
    const configs = ["c1", "c2", "c3", "c4"]
    for (let i = 0; i < 40; i++) {
      const direction = pick(["long", "short"] as const)
      const indication = pick(["trend", "move", "auto"])
      const config = pick(configs)
      const lane = `#lastn-base:l${10 + (i % 5) * 10}:s12p:m1n:a4`
      const parent = set(`SYM:${indication}:${direction}:${config}${lane}`, direction, indication, 1 + random(), {
        rowEvaluationWindow: Math.floor(random() * 50),
        _hasLivePositions: random() < 0.15 ? true : undefined,
      })
      rows.push(parent)
      if (random() < 0.3) {
        rows.push(set(`${parent.setKey}#block:${1 + (i % 3)}`, direction, indication, parent.avgProfitFactor ?? 1, {
          variant: random() < 0.5 ? "block" : "dca", parentSetKey: parent.setKey,
        }))
      }
    }
    return rows
  }

  const countBy = (rows: CapCandidate[], key: (row: CapCandidate) => string) => {
    const map = new Map<string, number>()
    for (const row of rows) map.set(key(row), (map.get(key(row)) ?? 0) + 1)
    return map
  }
  const parentsOf = (rows: CapCandidate[]) => rows.filter(row => row.variant !== "block" && row.variant !== "dca")

  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
    for (const caps of [
      { perSymbol: 1, perDirection: 1, perIndication: 1, perConfig: 1 },
      { perSymbol: 2, perDirection: 2, perIndication: 2, perConfig: 1 },
      { perSymbol: 2, perDirection: 1, perIndication: 2, perConfig: 2 },
    ]) {
      test(`seed ${seed}, caps ${Object.values(caps).join("/")}: bounded, lossless, held kept, stable`, () => {
        const rows = book(seed)
        const { kept, deferred } = applyLiveExposureCaps(rows, caps)

        // Kept and deferred partition the input, and nothing is invented.
        expect(kept.length + deferred.length).toBe(rows.length)
        expect(new Set([...kept, ...deferred.map(item => item.set)]).size).toBe(rows.length)

        // A held Set is never deferred.
        for (const item of deferred) expect(item.set._hasLivePositions).not.toBe(true)

        // Each cap holds, except where Sets that already hold a position exceed it by themselves.
        const keptParents = parentsOf(kept)
        const heldParents = parentsOf(rows).filter(row => row._hasLivePositions)
        const within = (counts: Map<string, number>, held: Map<string, number>, cap: number) => {
          for (const [key, count] of counts) expect(count).toBeLessThanOrEqual(Math.max(cap, held.get(key) ?? 0))
        }
        expect(keptParents.length).toBeLessThanOrEqual(Math.max(caps.perSymbol, heldParents.length))
        within(countBy(keptParents, row => row.direction), countBy(heldParents, row => row.direction), caps.perDirection)
        within(countBy(keptParents, row => `${row.direction}|${row.indicationType}`), countBy(heldParents, row => `${row.direction}|${row.indicationType}`), caps.perIndication)
        within(countBy(keptParents, row => liveExposureConfigKey(row.setKey)), countBy(heldParents, row => liveExposureConfigKey(row.setKey)), caps.perConfig)

        // Block and DCA rows are kept exactly when their parent is.
        const keptKeys = new Set(keptParents.map(row => row.setKey))
        for (const row of kept.filter(item => item.variant === "block" || item.variant === "dca")) {
          expect(keptKeys.has(row.parentSetKey!)).toBe(true)
        }
        for (const item of deferred.filter(entry => entry.set.variant === "block" || entry.set.variant === "dca")) {
          expect(keptKeys.has(item.set.parentSetKey!)).toBe(false)
          expect(item.reason).toBe("parent_deferred")
        }

        // The same book in any order gives the same Sets.
        const shuffled = [...rows].sort((a, b) => (a.setKey < b.setKey ? 1 : -1))
        expect(new Set(applyLiveExposureCaps(shuffled, caps).kept.map(row => row.setKey)))
          .toEqual(new Set(kept.map(row => row.setKey)))

        // Raising a cap never removes a Set that a lower cap kept for a parent with the same evidence ranking.
        const looser = applyLiveExposureCaps(rows, { perSymbol: 2, perDirection: 2, perIndication: 2, perConfig: 2 })
        expect(looser.kept.length).toBeGreaterThanOrEqual(applyLiveExposureCaps(rows, { perSymbol: 1, perDirection: 1, perIndication: 1, perConfig: 1 }).kept.length)
      })
    }
  }
})
