import {
  LAST_N_STAGES,
  ensureProcessingStageLastN,
  lanePoliciesForParent,
  stageLastNBaseLong,
  stageLastNChoices,
  stageLongMode,
} from "@/lib/disjoint-last-n"
import { LANE_CONFIG_NAMES, isLaneConfigName, laneConfigPolicies, type LaneConfigName } from "@/lib/last-n-lane-configs"
import { stageLastNLaneKey } from "@/lib/stage-last-n-lineage"
import { blockPolicyKey, blockRequired, type BlockPolicy } from "@/shared/cts-lastn/blocks"

const lanesPerStage = (name: LaneConfigName) => {
  const policies = laneConfigPolicies(name)
  return LAST_N_STAGES.map(stage => stageLastNChoices(policies, stage).length)
}

const perParent = (name: LaneConfigName, stage: (typeof LAST_N_STAGES)[number], baseLong: number | null) => {
  const policies = laneConfigPolicies(name)
  return lanePoliciesForParent(stageLastNChoices(policies, stage), stageLongMode(policies, stage), baseLong)
}

describe("named Last-N lane configurations", () => {
  test("every name is a valid production configuration", () => {
    for (const name of LANE_CONFIG_NAMES) {
      expect(isLaneConfigName(name)).toBe(true)
      expect(() => laneConfigPolicies(name)).not.toThrow()
    }
    expect(isLaneConfigName("nope")).toBe(false)
    expect(isLaneConfigName(undefined)).toBe(false)
  })

  test("Base Short uses its independent 6, 9, 12, 15 grid", () => {
    expect(laneConfigPolicies("ongoing").base?.grid?.short).toEqual([6, 9, 12, 15])
    expect(laneConfigPolicies("compact").base?.grid?.short).toEqual([9, 15])
  })

  test("lane counts per stage: flat grid per config", () => {
    expect(lanesPerStage("scalar")).toEqual([1, 1, 1, 1])
    expect(lanesPerStage("legacy")).toEqual([400, 400, 400, 400])
    expect(lanesPerStage("ongoing")).toEqual([400, 150, 150, 150])
    // Last at Base judged like Main (none, or 1-4 on negatives only): 5 Long x 8 Short x 5 Last
    expect(lanesPerStage("base-last-main")).toEqual([200, 150, 150, 150])
    // no Last block at Base: 5 Long x 8 Short x 1
    expect(lanesPerStage("base-no-last")).toEqual([40, 150, 150, 150])
    // "no Short" adds one Short option; the all-empty lane (no Long, Short or Last) is never a lane
    expect(lanesPerStage("short0")).toEqual([450, 179, 179, 179])
    expect(lanesPerStage("base-last-main-short0")).toEqual([225, 179, 179, 179])
    expect(lanesPerStage("compact")).toEqual([32, 75, 75, 75])
  })

  test("a Base lane's own Long is the only Long its ongoing lanes use, plus no Long", () => {
    for (const name of ["ongoing", "base-last-main", "base-no-last", "short0", "base-last-main-short0", "compact"] as const) {
      const base = stageLastNChoices(laneConfigPolicies(name), "base")
      const longs = [...new Set(base.map(policy => policy.long))].sort((a, b) => a - b)
      for (const stage of ["main", "real", "live"] as const) {
        for (const long of longs) {
          const lanes = perParent(name, stage, long)
          expect(lanes.length).toBeGreaterThan(0)
          expect(new Set(lanes.map(policy => policy.long))).toEqual(new Set([long, 0]))
        }
      }
    }
  })

  test("ongoing lanes per parent: 2 Long x 5 Short x 5 Last = 50 (60 with the no-Short option, less the empty lane)", () => {
    for (const stage of ["main", "real", "live"] as const) {
      expect(perParent("ongoing", stage, 30)).toHaveLength(50)
      expect(perParent("base-last-main", stage, 30)).toHaveLength(50)
      expect(perParent("short0", stage, 30)).toHaveLength(59)
      expect(perParent("scalar", stage, 10)).toHaveLength(1)
      expect(perParent("legacy", stage, 10)).toHaveLength(400)
    }
  })

  test("Short is 4 and 8 on either result, 12 on positive; Last is none or 1-4 on negative (ongoing stages)", () => {
    const lanes = perParent("ongoing", "main", 20)
    const shorts = new Set(lanes.map(lane => `${lane.short}${lane.shortPolarity[0]}`))
    expect(shorts).toEqual(new Set(["4p", "4n", "8p", "8n", "12p"]))
    const lasts = new Set(lanes.map(lane => (lane.minimal === 0 ? "0" : `${lane.minimal}${lane.minimalPolarity[0]}`)))
    expect(lasts).toEqual(new Set(["0", "1n", "2n", "3n", "4n"]))
  })

  test("short0 adds the no-Short options (Short 10 where there is no Long) to every stage", () => {
    for (const stage of LAST_N_STAGES) {
      const key = (policy: BlockPolicy) => blockPolicyKey(policy)
      const base = new Set(stageLastNChoices(laneConfigPolicies("ongoing"), stage).map(key))
      const withNone = stageLastNChoices(laneConfigPolicies("short0"), stage)
      const added = withNone.filter(policy => !base.has(key(policy)))
      expect(added.length).toBeGreaterThan(0)
      // No Short is kept only with a Long range; with neither, the lane gets the default Short 10.
      expect(added.every(policy => policy.short === 0 ? policy.long > 0 : policy.long === 0 && policy.short === 10)).toBe(true)
      expect(withNone.every(policy => policy.long + policy.short > 0)).toBe(true)
      expect(withNone.filter(policy => policy.short !== 0 && !(policy.long === 0 && policy.short === 10)).every(policy => base.has(key(policy)))).toBe(true)
    }
  })

  test("every lane is a valid, distinct, non-empty window and fits the retained history", () => {
    for (const name of LANE_CONFIG_NAMES) {
      const policies = laneConfigPolicies(name)
      for (const stage of LAST_N_STAGES) {
        const choices = stageLastNChoices(policies, stage)
        expect(new Set(choices.map(blockPolicyKey)).size).toBe(choices.length)
        for (const policy of choices) expect(blockRequired(policy)).toBeGreaterThan(0)
      }
    }
  })

  test("a lane's Base Long survives into every ongoing lane key", () => {
    const base = stageLastNChoices(laneConfigPolicies("ongoing"), "base")[0]
    const baseKey = stageLastNLaneKey("BTC:trend:long", "base", base)
    expect(stageLastNBaseLong(baseKey)).toBe(base.long)
    const main = perParent("ongoing", "main", base.long)[0]
    expect(stageLastNBaseLong(stageLastNLaneKey(baseKey, "main", main))).toBe(base.long)
    expect(stageLastNBaseLong("BTC:trend:long")).toBeNull()
  })
})

describe("the shipped default is one of the named configurations", () => {
  test("an empty setting resolves to the Exec-aware default ranges on every stage", () => {
    const resolved = ensureProcessingStageLastN({}, 4, "full")
    const lanes = (stage: (typeof LAST_N_STAGES)[number]) => stageLastNChoices(resolved, stage)
    // Base: Long 10-60 step 10, performing Shorts, Last 0 or 1-5 on negative results.
    expect(new Set(lanes("base").map(policy => policy.long))).toEqual(new Set([10, 20, 30, 40, 50, 60]))
    expect(new Set(lanes("base").map(policy => `${policy.short}${policy.shortPolarity[0]}`))).toEqual(new Set(["6p", "9p", "12p", "15p", "16p", "20p", "24p", "4n", "8n", "12n"]))
    expect(new Set(lanes("base").map(policy => policy.minimal === 0 ? "0" : `${policy.minimal}${policy.minimalPolarity[0]}`)))
      .toEqual(new Set(["0", "1n", "2n", "3n", "4n", "5n"]))
    expect(lanes("base")).toHaveLength(6 * 10 * 6)
    // Main: no Long, Short 4/8/12/10, Last 0-5. Real: no Long, Short 4/8/12, Last 0-5.
    expect(stageLongMode(resolved, "main")).toBe("none")
    expect(new Set(lanes("main").map(policy => policy.long))).toEqual(new Set([0]))
    expect(new Set(lanes("main").map(policy => `${policy.short}${policy.shortPolarity[0]}`))).toEqual(new Set(["4p", "8p", "10p", "12p"]))
    expect(lanes("main")).toHaveLength(24)
    expect(stageLongMode(resolved, "real")).toBe("none")
    expect(new Set(lanes("real").map(policy => policy.long))).toEqual(new Set([0]))
    expect(new Set(lanes("real").map(policy => `${policy.short}${policy.shortPolarity[0]}`))).toEqual(new Set(["4p", "8p", "12p"]))
    expect(lanes("real")).toHaveLength(18)
    // Exec: no Long, Short 4/8/12/10 on positive results with two wins, Last 0-5.
    expect(stageLongMode(resolved, "live")).toBe("none")
    expect(lanes("live")).toHaveLength(24)
    for (const lane of lanes("live")) {
      expect(lane.long).toBe(0)
      expect(lane.shortPolarity).toBe("positive")
      expect(lane.shortMinWins).toBe(2)
    }
    expect(new Set(lanes("live").map(lane => lane.short))).toEqual(new Set([4, 8, 12, 10]))
    expect(LAST_N_STAGES).toEqual(["base", "main", "real", "live"])
  })

  test("the legacy mode is the all-stage 400-lane grid", () => {
    const resolved = ensureProcessingStageLastN({}, 4, "legacy")
    const named = laneConfigPolicies("legacy", 4)
    for (const stage of LAST_N_STAGES) {
      expect(stageLastNChoices(resolved, stage)).toHaveLength(400)
      expect(new Set(stageLastNChoices(resolved, stage).map(blockPolicyKey)))
        .toEqual(new Set(stageLastNChoices(named, stage).map(blockPolicyKey)))
    }
  })
})
