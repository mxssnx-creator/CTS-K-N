/**
 * Named Last-N lane configurations, built from the production grid model so the replay harness, the tests
 * and the shipped default all describe a configuration the same way.
 *
 *   scalar                  one lane per stage (Long 10, Short 4, Last 1, all on positive results)
 *   legacy                  every stage on the full 400-lane grid (the #595 default)
 *   ongoing                 Base full grid; Main, Real and Exec/Live continue each lane with the ongoing grid
 *   base-last-main          as ongoing, but Base judges its Last window like Main: none, or 1-4 on negatives only
 *   base-no-last            as ongoing, with no Last block at Base at all
 *   short0                  as ongoing, with "no Short block" allowed at every stage
 *   base-last-main-short0   base-last-main and short0 together
 *   compact                 a 32-lane Base grid with the ongoing grid downstream
 *
 * Ongoing grid: Long is the Base lane's own count or none; Short 4/8/12 on positive results and 4/8 also
 * on negative results; Last none or 1-4 on negative results only.
 */
import {
  DEFAULT_AUTO_PF_RATIO,
  DEFAULT_STAGE_LAST_N_LONG,
  LAST_N_STAGES,
  ONGOING_STAGE_MINIMAL_OPTIONS,
  endStageBlockPolicy,
  ONGOING_STAGE_SHORT_OPTIONS,
  stageBlockPolicies,
  type LastNStage,
  type StageBlockPolicies,
  type StageBlockPolicy,
  type StageCountOption,
} from "@/lib/disjoint-last-n"
import { MINIMAL_COUNTS, SHORT_COUNTS } from "@/shared/cts-lastn/blocks"

export const LANE_CONFIG_NAMES = [
  "scalar",
  "legacy",
  "ongoing",
  "base-last-main",
  "base-no-last",
  "short0",
  "base-last-main-short0",
  "compact",
] as const
export type LaneConfigName = (typeof LANE_CONFIG_NAMES)[number]

const BOTH = ["positive", "negative"] as const

const pairs = (counts: readonly number[]): StageCountOption[] =>
  counts.flatMap(count => BOTH.map(polarity => ({ count, polarity })))

const NONE: StageCountOption = { count: 0, polarity: "positive" }

interface GridOptions {
  long: readonly number[]
  short: StageCountOption[]
  minimal: StageCountOption[]
}

function policyFor(grid: GridOptions, autoPfRatio: number, longMode?: StageBlockPolicy["longMode"]): StageBlockPolicy {
  return {
    long: grid.long[0],
    short: grid.short[0].count,
    minimal: grid.minimal[0].count,
    shortPolarity: "positive",
    minimalPolarity: "positive",
    autoPfRatio,
    grid: {
      long: [...grid.long],
      short: [...new Set(grid.short.map(option => option.count))],
      minimal: [...new Set(grid.minimal.map(option => option.count))],
      shortPolarity: [...BOTH],
      minimalPolarity: [...BOTH],
      shortOptions: grid.short.map(option => ({ ...option })),
      minimalOptions: grid.minimal.map(option => ({ ...option })),
    },
    ...(longMode && { longMode }),
  }
}

/** The Base (processing lane) grid: Short 12-24 step 4 and Last 1-5, each on both conditions. */
function baseGrid(options: { lastLikeMain?: boolean; noLast?: boolean; short0?: boolean; compact?: boolean }): GridOptions {
  const minimalOptions = (fallback: readonly number[]) =>
    options.noLast ? [NONE]
      : options.lastLikeMain ? ONGOING_STAGE_MINIMAL_OPTIONS.map(option => ({ ...option }))
      : pairs(fallback)
  if (options.compact) {
    return {
      long: [10, 30],
      short: [...(options.short0 ? [NONE] : []), ...pairs([12, 20])],
      minimal: minimalOptions([1, 3]),
    }
  }
  return {
    long: DEFAULT_STAGE_LAST_N_LONG,
    short: [...(options.short0 ? [NONE] : []), ...pairs(SHORT_COUNTS)],
    minimal: minimalOptions(MINIMAL_COUNTS),
  }
}

function ongoingGrid(options: { short0?: boolean }): GridOptions {
  return {
    long: DEFAULT_STAGE_LAST_N_LONG,
    short: [...(options.short0 ? [NONE] : []), ...ONGOING_STAGE_SHORT_OPTIONS.map(option => ({ ...option }))],
    minimal: ONGOING_STAGE_MINIMAL_OPTIONS.map(option => ({ ...option })),
  }
}

/** The one-lane baseline used by every earlier study: Long 10, Short 4, Last 1, positive results only. */
const SCALAR_GRID: GridOptions = {
  long: [10],
  short: [{ count: 4, polarity: "positive" }],
  minimal: [{ count: 1, polarity: "positive" }],
}

export function laneConfigPolicies(name: LaneConfigName, autoPfRatio: number = DEFAULT_AUTO_PF_RATIO): StageBlockPolicies {
  const raw: Partial<Record<LastNStage, StageBlockPolicy>> = {}
  const short0 = name === "short0" || name === "base-last-main-short0"
  for (const stage of LAST_N_STAGES) {
    if (name === "scalar") {
      raw[stage] = policyFor(SCALAR_GRID, autoPfRatio)
    } else if (name === "legacy") {
      raw[stage] = policyFor(baseGrid({}), autoPfRatio)
    } else if (stage === "base") {
      raw[stage] = policyFor(baseGrid({
        lastLikeMain: name === "base-last-main" || name === "base-last-main-short0",
        noLast: name === "base-no-last",
        short0,
        compact: name === "compact",
      }), autoPfRatio)
    } else {
      raw[stage] = policyFor(ongoingGrid({ short0 }), autoPfRatio, "both")
    }
  }
  // End is the final gate before execution: the fixed Short-20 policy, not the study grid.
  // Scalar and legacy stay flat by definition (one grid for every stage).
  if (name !== "scalar" && name !== "legacy") raw.end = endStageBlockPolicy(autoPfRatio)
  return stageBlockPolicies(raw)
}

export function isLaneConfigName(value: unknown): value is LaneConfigName {
  return (LANE_CONFIG_NAMES as readonly string[]).includes(String(value))
}
