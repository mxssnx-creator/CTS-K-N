import {
  DEFAULT_LAST_N_MAX_CHILDREN,
  LAST_N_MAX_CHILDREN_LIMIT,
  LAST_N_STAGES,
  endStageBlockPolicy,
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

  test("full (operator ranges): Base 210 lanes (Long 10-50 x Short 0/4/8/12/16 and 4n/8n x Last 0 or 1-5 negative), Main 41 with no Long, Real and Exec 11 per parent (own Long or none, no Short); compact: 32 Base lanes; legacy: 400 everywhere", () => {
    const full = ensureProcessingStageLastN({}, 4, "full")
    const compact = ensureProcessingStageLastN({}, 4, "compact")
    const legacy = ensureProcessingStageLastN({}, 4, "legacy")
    expect(stageLastNChoices(full, "base")).toHaveLength(210)
    expect(stageLastNChoices(compact, "base")).toHaveLength(32)
    for (const stage of LAST_N_STAGES) expect(stageLastNChoices(legacy, stage)).toHaveLength(400)
    // Main has no Long: 7 Short options x 6 Last options, minus the empty lane (no block at all) = 41.
    expect(stageLastNChoices(full, "main")).toHaveLength(41)
    expect(stageLongMode(full, "main")).toBe("none")
    // Real and Exec: each Base Long once plus "no Long", no Short, 6 Last options, minus the empty lane = 35 stage-wide.
    for (const stage of ["real", "live"] as const) {
      expect(stageLastNChoices(full, stage)).toHaveLength(35)
      expect(stageLongMode(full, stage)).toBe("both")
    }
    // Per parent: Main keeps the parent's full set (41); Real and Exec keep the parent's Long or none (11).
    const baseLong = stageLastNChoices(full, "base")[0].long
    expect(lanePoliciesForParent(stageLastNChoices(full, "main"), stageLongMode(full, "main"), baseLong)).toHaveLength(41)
    for (const stage of ["real", "live"] as const) {
      expect(lanePoliciesForParent(stageLastNChoices(full, stage), stageLongMode(full, stage), baseLong)).toHaveLength(11)
    }
    // The compact opt-in keeps its own downstream grid: 3 Long x 5 Short x 5 Last per stage, 50 per parent.
    for (const stage of ["main", "real", "live"] as const) {
      expect(stageLastNChoices(compact, stage)).toHaveLength(3 * 5 * 5)
      const compactBaseLong = stageLastNChoices(compact, "base")[0].long
      expect(lanePoliciesForParent(stageLastNChoices(compact, stage), stageLongMode(compact, stage), compactBaseLong)).toHaveLength(50)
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
      // Lean keeps the previous ongoing grid downstream (the operator ranges apply to the full default only).
      const baseLong = base[0].long
      expect(lanePoliciesForParent(stageLastNChoices(lean, stage), stageLongMode(lean, stage), baseLong)).toHaveLength(50)
    }
    // The shipped mode and the study config of the same name describe the same lanes.
    const study = laneConfigPolicies("base-no-last")
    const key = (p: { long: number; short: number; shortPolarity: string }) => `${p.long}|${p.short}|${p.shortPolarity}`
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
    // "off" returns the input untouched; the other modes keep every explicit stage and only fill a missing End.
    expect(ensureProcessingStageLastN(explicit, 4, "off")).toBe(explicit)
    for (const mode of ["full", "lean", "compact"] as const) {
      const result = ensureProcessingStageLastN(explicit, 4, mode)
      expect(result.base).toBe(explicit.base)
      expect(result.end).toEqual(endStageBlockPolicy(4))
    }
  })

  test("the compact grid's Long and Short counts are drawn from the full grid's ranges", () => {
    const full = stageLastNChoices(ensureProcessingStageLastN({}, 4, "full"), "base")
    const compact = stageLastNChoices(ensureProcessingStageLastN({}, 4, "compact"), "base")
    const longs = new Set(full.map(policy => policy.long))
    const shorts = new Set(full.map(policy => policy.short))
    for (const policy of compact) {
      expect(longs.has(policy.long)).toBe(true)
      expect(shorts.has(policy.short)).toBe(true)
    }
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
