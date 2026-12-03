import {
  DEFAULT_LAST_N_MAX_CHILDREN,
  LAST_N_MAX_CHILDREN_LIMIT,
  LAST_N_STAGES,
  ensureProcessingStageLastN,
  lanePoliciesForParent,
  normalizeLastNMaxChildren,
  resolveDefaultLastNGridMode,
  stageLastNChoices,
  stageLongMode,
  usesIndependentLastNLanes,
} from "@/lib/disjoint-last-n"
import { laneConfigPolicies } from "@/lib/last-n-lane-configs"

describe("default Last-N grid modes", () => {
  test("the mode is read case-insensitively and unset or unknown values mean the full grid (operator: process all)", () => {
    expect(resolveDefaultLastNGridMode("compact")).toBe("compact")
    expect(resolveDefaultLastNGridMode("Lean")).toBe("lean")
    expect(resolveDefaultLastNGridMode(" OFF ")).toBe("off")
    expect(resolveDefaultLastNGridMode(" FULL ")).toBe("full")
    expect(resolveDefaultLastNGridMode("legacy")).toBe("legacy")
    expect(resolveDefaultLastNGridMode(undefined)).toBe("full")
    expect(resolveDefaultLastNGridMode("")).toBe("full")
    expect(resolveDefaultLastNGridMode("whatever")).toBe("full")
  })

  test("full: 400 Base lanes, then the 50-lane ongoing grid per parent; compact: 32 Base lanes; legacy: 400 everywhere", () => {
    const full = ensureProcessingStageLastN({}, 4, "full")
    const compact = ensureProcessingStageLastN({}, 4, "compact")
    const legacy = ensureProcessingStageLastN({}, 4, "legacy")
    expect(stageLastNChoices(full, "base")).toHaveLength(400)
    expect(stageLastNChoices(compact, "base")).toHaveLength(32)
    for (const stage of LAST_N_STAGES) expect(stageLastNChoices(legacy, stage)).toHaveLength(400)
    for (const stage of ["main", "real", "live"] as const) {
      // Stage-wide list: each Base Long once, plus "no Long", x 5 Short options x 5 Last options.
      expect(stageLastNChoices(full, stage)).toHaveLength(6 * 5 * 5)
      expect(stageLastNChoices(compact, stage)).toHaveLength(3 * 5 * 5)
      // Per parent: the Base lane's own Long or none.
      for (const policies of [full, compact]) {
        const baseLong = stageLastNChoices(policies, "base")[0].long
        expect(lanePoliciesForParent(stageLastNChoices(policies, stage), stageLongMode(policies, stage), baseLong)).toHaveLength(50)
      }
    }
  })

  test("lean: 40 Base lanes without a Last block, the same ongoing grid downstream, and exactly the base-no-last study config", () => {
    const lean = ensureProcessingStageLastN({}, 4, "lean")
    const full = ensureProcessingStageLastN({}, 4, "full")
    const base = stageLastNChoices(lean, "base")
    expect(base).toHaveLength(40)
    expect(base.every(policy => policy.minimal === 0)).toBe(true)
    // Long 10-50 x Short 12-24 step 4 x both conditions.
    expect(new Set(base.map(policy => policy.long))).toEqual(new Set([10, 20, 30, 40, 50]))
    expect(new Set(base.map(policy => policy.short))).toEqual(new Set([12, 16, 20, 24]))
    expect(new Set(base.map(policy => policy.shortPolarity))).toEqual(new Set(["positive", "negative"]))
    for (const stage of ["main", "real", "live"] as const) {
      expect(stageLastNChoices(lean, stage)).toEqual(stageLastNChoices(full, stage))
      const baseLong = base[0].long
      expect(lanePoliciesForParent(stageLastNChoices(lean, stage), stageLongMode(lean, stage), baseLong)).toHaveLength(50)
    }
    // The shipped mode and the study config of the same name describe the same lanes.
    const study = laneConfigPolicies("base-no-last")
    const key = (p: { long: number; short: number; minimal: number; shortPolarity: string; minimalPolarity: string }) =>
      `${p.long}|${p.short}|${p.minimal}|${p.shortPolarity}|${p.minimalPolarity}`
    for (const stage of LAST_N_STAGES) {
      expect(new Set(stageLastNChoices(lean, stage).map(key))).toEqual(new Set(stageLastNChoices(study, stage).map(key)))
    }
  })

  test("off leaves empty settings as the single scalar lane per stage", () => {
    const off = ensureProcessingStageLastN({}, 4, "off")
    expect(off).toEqual({})
    expect(usesIndependentLastNLanes(off)).toBe(false)
  })

  test("an explicit grid is never replaced, in any mode", () => {
    const explicit = {
      base: {
        long: 20, short: 12, minimal: 1, shortPolarity: "positive", minimalPolarity: "positive",
        grid: { long: [20], short: [12], minimal: [1], shortPolarity: ["positive"], minimalPolarity: ["positive"] },
      },
    } as any
    for (const mode of ["full", "lean", "compact", "off"] as const) {
      expect(ensureProcessingStageLastN(explicit, 4, mode)).toBe(explicit)
    }
  })

  test("the compact grid is a subset of the full grid's counts", () => {
    const full = stageLastNChoices(ensureProcessingStageLastN({}, 4, "full"), "base")
    const compact = stageLastNChoices(ensureProcessingStageLastN({}, 4, "compact"), "base")
    const key = (p: { long: number; short: number; minimal: number; shortPolarity: string; minimalPolarity: string }) =>
      `${p.long}|${p.short}|${p.minimal}|${p.shortPolarity}|${p.minimalPolarity}`
    const fullKeys = new Set(full.map(key))
    for (const policy of compact) expect(fullKeys.has(key(policy))).toBe(true)
  })
})

describe("Last-N child cap", () => {
  test("zero, negative, unset, empty and invalid values all mean no limit (the default)", () => {
    for (const value of [0, -3, "0", "-1", "abc", undefined, null, NaN, "", "  "]) expect(normalizeLastNMaxChildren(value)).toBe(0)
    expect(DEFAULT_LAST_N_MAX_CHILDREN).toBe(0)
  })

  test("whole numbers are kept and clamped to the limit", () => {
    expect(normalizeLastNMaxChildren(2)).toBe(2)
    expect(normalizeLastNMaxChildren("3.9")).toBe(3)
    expect(normalizeLastNMaxChildren(10_000)).toBe(LAST_N_MAX_CHILDREN_LIMIT)
  })
})
