import { AUTO_PF_CALIBRATION, LAST_N_OUTCOME_RING_CAP, MINIMAL_COUNTS, SHORT_COUNTS, blockPolicyKey, checkBlockPolicy, type BlockPolicy, type Polarity } from "@/shared/cts-lastn/blocks"
export const DEFAULT_AUTO_PF_RATIO = 4;
export function normalizeStageAutoPfRatio(value: unknown): number {
  if (value === undefined || value === null || value === "") return DEFAULT_AUTO_PF_RATIO;
  const ratio = typeof value === "string" ? Number(value) : value;
  if (typeof ratio !== "number" || !Number.isInteger(ratio) || ratio < 1 || ratio > 10)
    throw new Error("Auto PF ratio must be a whole number from 1 to 10");
  return ratio;
}
/** Exec is the `live` stage: its Last-N evaluation is the final one before execution. */
export const LAST_N_STAGES = ["base", "main", "real", "live"] as const
export type LastNStage = typeof LAST_N_STAGES[number]
/** One Short or Last window: a count and the condition its results must meet. Count 0 omits the block. */
export interface StageCountOption {
  count: number
  polarity: Polarity
}
export interface StageBlockGrid {
  long: number[]
  short: number[]
  minimal: number[]
  shortPolarity: Polarity[]
  minimalPolarity: Polarity[]
  /**
   * Explicit (count, condition) pairs. When present they replace the Short (or Last) count x condition
   * product, so a count can carry only the conditions it should be judged on. `short`/`shortPolarity`
   * (and `minimal`/`minimalPolarity`) then hold the counts and conditions these options use.
   */
  shortOptions?: StageCountOption[]
  minimalOptions?: StageCountOption[]
}
export type StageBlockPolicy = BlockPolicy & {
  grid?: StageBlockGrid
  longMode?: "configured" | "inherit" | "none" | "both"
}
export type StageBlockPolicies = Partial<Record<LastNStage, StageBlockPolicy>>

export function baseLongChoices(policies: StageBlockPolicies): number[] {
  const base = policies.base
  return base ? (base.grid?.long ?? [base.long]).filter(count => count > 0) : []
}

function gridValues<T>(value: unknown, label: string, valid: (item: unknown) => item is T): T[] {
  if (!Array.isArray(value) || value.length === 0 || !value.every(valid)) {
    throw new Error(`Invalid Last-N ${label} choices`)
  }
  return [...new Set(value)]
}

function normalizeCountOptions(raw: unknown, label: string, maximum: number): StageCountOption[] | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw) || raw.length === 0) throw new Error(`Invalid Last-N ${label} options`)
  const unique = new Map<string, StageCountOption>()
  for (const item of raw) {
    const count = (item as StageCountOption | null)?.count
    const polarity = (item as StageCountOption | null)?.polarity
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || count > maximum ||
      (polarity !== "positive" && polarity !== "negative")) {
      throw new Error(`Invalid Last-N ${label} options`)
    }
    // An omitted block has no condition to meet.
    const option: StageCountOption = { count, polarity: count === 0 ? "positive" : polarity }
    unique.set(`${option.count}|${option.polarity}`, option)
  }
  return [...unique.values()]
}

const uniqueValues = <T,>(values: readonly T[]): T[] => [...new Set(values)]

/** Short window used when a stage leaves Short empty. */
export const DEFAULT_STAGE_SHORT = 10

const isEmptyChoice = (value: unknown) => value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0)

function normalizeGrid(raw: StageBlockGrid): StageBlockGrid {
  const count = (maximum: number) => (value: unknown): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= maximum
  const polarity = (value: unknown): value is Polarity => value === "positive" || value === "negative"
  // An empty Short is the default Short 10, positive.
  const shortOptions = normalizeCountOptions(isEmptyChoice(raw?.shortOptions) ? undefined : raw?.shortOptions, "Short", 200)
  const shortEmpty = !shortOptions && isEmptyChoice(raw?.short)
  const minimalOptions = normalizeCountOptions(raw?.minimalOptions, "Last", 5)
  const polaritiesOf = (options: StageCountOption[]) => {
    const used = uniqueValues(options.filter(option => option.count > 0).map(option => option.polarity))
    return used.length > 0 ? used : ["positive" as Polarity]
  }
  const grid: StageBlockGrid = {
    long: gridValues(raw?.long, "Long", count(500)),
    short: shortOptions ? uniqueValues(shortOptions.map(option => option.count))
      : shortEmpty ? [DEFAULT_STAGE_SHORT] : gridValues(raw?.short, "Short", count(200)),
    minimal: minimalOptions ? uniqueValues(minimalOptions.map(option => option.count)) : gridValues(raw?.minimal, "Last", count(5)),
    shortPolarity: shortOptions ? polaritiesOf(shortOptions)
      : shortEmpty || isEmptyChoice(raw?.shortPolarity) ? ["positive"] : gridValues(raw?.shortPolarity, "Short condition", polarity),
    minimalPolarity: minimalOptions ? polaritiesOf(minimalOptions) : gridValues(raw?.minimalPolarity, "Last condition", polarity),
    ...(shortOptions && { shortOptions }),
    ...(minimalOptions && { minimalOptions }),
  }
  if ([grid.long, grid.short, grid.minimal].every(values => values.every(value => value === 0))) {
    throw new Error("A Last-N grid requires at least one nonempty block")
  }
  return grid
}

export function stageBlockPolicies(raw: unknown): StageBlockPolicies {
  if (raw == null || raw === "") return {}
  const value = typeof raw === "string" ? JSON.parse(raw) : raw
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Last-N block policies")
  const policies: StageBlockPolicies = {}
  for (const [name, candidate] of Object.entries(value)) {
    // Settings saved while a separate End stage existed: its evaluation now runs inside Exec, so the key is dropped.
    if (name === "end") continue
    const stage = LAST_N_STAGES.find(item => item === name)
    if (!stage) throw new Error("Unknown Last-N stage")
    const given = candidate as StageBlockPolicy
    // An empty Short is Short 10 (positive). An empty Long or Last is no window.
    const policy: StageBlockPolicy = given && typeof given === "object" ? {
      ...given,
      long: isEmptyChoice(given.long) ? 0 : given.long,
      short: isEmptyChoice(given.short) ? DEFAULT_STAGE_SHORT : given.short,
      minimal: isEmptyChoice(given.minimal) ? 0 : given.minimal,
      shortPolarity: isEmptyChoice(given.shortPolarity) ? "positive" : given.shortPolarity,
      minimalPolarity: isEmptyChoice(given.minimalPolarity) ? "positive" : given.minimalPolarity,
    } : given
    checkBlockPolicy(policy)
    const { grid, longMode, ...block } = policy
    if (longMode !== undefined && (stage === "base" || !["configured", "inherit", "none", "both"].includes(longMode))) {
      throw new Error("Invalid stage Long mode")
    }
    policies[stage] = { ...block, ...(grid !== undefined && { grid: normalizeGrid(grid) }), ...(longMode && { longMode }) }
  }
  if (!usesIndependentLastNLanes(policies)) return policies
  for (const stage of LAST_N_STAGES) {
    const policy = policies[stage]
    if (!policy) continue
    const inherited = policy.longMode === "inherit" || policy.longMode === "both"
    if (inherited && baseLongChoices(policies).length === 0) throw new Error("Configure Base Long before inheriting it")
    const { long, short, minimal } = stageWindowSizes(policies, policy)
    const maxRequired = Math.max(...long) + Math.max(...short) + Math.max(...minimal)
    if (!maxRequired) throw new Error("A stage without Long needs Short or Last")
    // Runtime applies the connection's Auto PF ratio to every stage.
    if (maxRequired + AUTO_PF_CALIBRATION > LAST_N_OUTCOME_RING_CAP) {
      throw new Error(`The ${stage} Last-N window exceeds the retained outcome history`)
    }
  }
  return policies
}

/** Scalar settings from existing installations retain their existing Set keys. */
export function usesIndependentLastNLanes(policies: StageBlockPolicies): boolean {
  return LAST_N_STAGES.some(stage => {
    const policy = policies[stage]
    return policy?.grid !== undefined || Boolean(policy?.longMode && policy.longMode !== "configured")
  })
}

/** Independent Long counts used when a stage has no explicit grid. */
export const DEFAULT_STAGE_LAST_N_LONG = Object.freeze([10, 20, 30, 40, 50])
/** Base Long counts of the full default: 10-60 step 10. */
export const FULL_STAGE_LAST_N_LONG = Object.freeze([10, 20, 30, 40, 50, 60])

/**
 * How an empty Last-N setting is processed. The mode names the Base (processing) lane grid; Main, Real
 * and Exec/Live always continue those lanes with the ongoing-stage grid below.
 *   full    Base: every Long x Short count (both signs), Last none or 1-4 on negative results only (200 lanes per Base Set)
 *   lean    Base: every Long x Short count and both signs, no Last block (40 lanes per Base Set)
 *   compact Base: two Long, two Short and two Last counts and both signs (32 lanes per Base Set)
 *   legacy  the older default: every Long x Short x Last 1-5 on both signs, 400 lanes, on every stage
 *   off     no independent lanes: the single scalar lane per stage
 * Explicit operator grids are never changed by this.
 *
 * Default: `full` (operator, 3 December 2026: process everything, no limits). `lean` and `compact` are cheaper
 * opt-ins; the study found them PF-neutral (docs/verification/last-n-ongoing-lanes-20261203.md).
 */
export type DefaultLastNGridMode = "full" | "lean" | "compact" | "legacy" | "off"

export function resolveDefaultLastNGridMode(value: unknown = process.env.STRATEGY_LASTN_DEFAULT_GRID): DefaultLastNGridMode {
  const mode = String(value ?? "").trim().toLowerCase()
  return mode === "lean" || mode === "compact" || mode === "legacy" || mode === "off" ? mode : "full"
}

/** Most qualified children one parent may pass to the next stage; 0 means no limit. */
export const LAST_N_MAX_CHILDREN_LIMIT = 4096
/** Default per-parent child cap: none (0 = every qualified child passes). A cap is an explicit opt-in. */
export const DEFAULT_LAST_N_MAX_CHILDREN = 0
export function normalizeLastNMaxChildren(value: unknown = process.env.STRATEGY_LASTN_MAX_CHILDREN): number {
  // Not set (undefined, null, empty) or not a number: the default, no limit. A negative number or 0 is no limit too.
  if (value === undefined || value === null || String(value).trim() === "") return DEFAULT_LAST_N_MAX_CHILDREN
  const n = Number(value)
  if (!Number.isFinite(n)) return DEFAULT_LAST_N_MAX_CHILDREN
  if (n <= 0) return 0
  return Math.min(LAST_N_MAX_CHILDREN_LIMIT, Math.floor(n))
}

/** Every Short count, every Last count, and both signs. Fresh arrays so callers can store them. */
export function defaultStageLastNGrid(mode: Exclude<DefaultLastNGridMode, "off"> = "full"): StageBlockGrid {
  if (mode === "legacy") {
    // The older default (#595): Last 1-5 on both signs, 400 lanes per Base Set, and the same grid on every stage.
    return {
      long: [...DEFAULT_STAGE_LAST_N_LONG],
      short: [...SHORT_COUNTS],
      minimal: [...MINIMAL_COUNTS],
      shortPolarity: ["positive", "negative"],
      minimalPolarity: ["positive", "negative"],
    }
  }
  if (mode === "lean") {
    // No Last block at Base: Main, Real and Exec/Live still judge each lane on its newest negative closes.
    return {
      long: [...DEFAULT_STAGE_LAST_N_LONG],
      short: [...SHORT_COUNTS],
      minimal: [0],
      shortPolarity: ["positive", "negative"],
      minimalPolarity: ["positive"],
    }
  }
  if (mode === "compact") {
    return {
      long: [10, 30],
      short: [9, 12],
      minimal: [1, 3],
      shortPolarity: ["positive", "negative"],
      minimalPolarity: ["positive", "negative"],
    }
  }
  // full (default, operator ranges of 5 December 2026): the Base grid crosses Long 10-50 with the Short and Last
  // ranges below. Main, Real and Exec/Live use `fullStageBlockPolicy`, which narrows each stage's own grid.
  return rangeGrid(STAGE_SHORT_RANGE_OPTIONS, STAGE_LAST_RANGE_OPTIONS)
}

/** Base Short range. Positive counts from the shipped grid, the named lane config and the Stable-15 catalog, plus Short 4, 8 and 12 on negative results. */
export const STAGE_SHORT_RANGE_OPTIONS: readonly StageCountOption[] = Object.freeze([
  { count: 6, polarity: "positive" },
  { count: 9, polarity: "positive" },
  { count: 12, polarity: "positive" },
  { count: 15, polarity: "positive" },
  { count: 16, polarity: "positive" },
  { count: 20, polarity: "positive" },
  { count: 24, polarity: "positive" },
  { count: 4, polarity: "negative" },
  { count: 8, polarity: "negative" },
  { count: 12, polarity: "negative" },
])
/** Last range: 0 omits the block (positive); 1-5 are judged on negative results (loss side must clear the floor). */
export const STAGE_LAST_RANGE_OPTIONS: readonly StageCountOption[] = Object.freeze([
  { count: 0, polarity: "positive" },
  { count: 1, polarity: "negative" },
  { count: 2, polarity: "negative" },
  { count: 3, polarity: "negative" },
  { count: 4, polarity: "negative" },
  { count: 5, polarity: "negative" },
])
/**
 * Main and Real re-check the ongoing performing shorts, so a forward stage is not admitted on a loss window.
 * Short 2, 4 and 6 (halved from 4, 8 and 12): in the walk-forward grid (25 symbols, two 5-day windows, Live PF of
 * a fresh order placed at the join) the halved counts gave Live 7,726 orders at PF 1.53 against 2,799 at 1.38 in
 * the first window, and with the Live regime guard the best net over both windows.
 */
export const FORWARD_STAGE_SHORT_OPTIONS: readonly StageCountOption[] = Object.freeze([
  { count: 2, polarity: "positive" },
  { count: 4, polarity: "positive" },
  { count: 6, polarity: "positive" },
])
/** Main re-checks the forward shorts and adds Short 5. Real stays on 2, 4 and 6. */
export const MAIN_STAGE_SHORT_OPTIONS: readonly StageCountOption[] = Object.freeze([
  ...FORWARD_STAGE_SHORT_OPTIONS.map(option => ({ ...option })),
  { count: 5, polarity: "positive" },
])
export const EXEC_STAGE_SHORT = 5
export const EXEC_STAGE_SHORT_MIN_WINS = 2
export const EXEC_STAGE_SHORT_OPTIONS: readonly StageCountOption[] = Object.freeze([
  ...FORWARD_STAGE_SHORT_OPTIONS.map(option => ({ ...option })),
  { count: EXEC_STAGE_SHORT, polarity: "positive" },
])

function rangeGrid(shortOptions: readonly StageCountOption[], minimalOptions: readonly StageCountOption[]): StageBlockGrid {
  return {
    long: [...FULL_STAGE_LAST_N_LONG],
    short: [...new Set(shortOptions.map(option => option.count))],
    minimal: [...new Set(minimalOptions.map(option => option.count))],
    shortPolarity: ["positive", "negative"],
    minimalPolarity: ["positive", "negative"],
    shortOptions: shortOptions.map(option => ({ ...option })),
    minimalOptions: minimalOptions.map(option => ({ ...option })),
  }
}

/**
 * The full-mode policy of a continuing stage:
 *   Main        no Long; Short 2, 4, 6 and 5 on positive results; Last 0-5 (1-5 on negative results)
 *   Real        no Long; Short 2, 4 and 6 on positive results; Last 0-5 (1-5 on negative results)
 *   Exec        no Long; Short 2, 4, 6 and 5 on positive results, each with at least two wins; Last 0-5. Its evaluation is the last one before execution.
 */
export function fullStageBlockPolicy(stage: Exclude<LastNStage, "base">, autoPfRatio?: number): StageBlockPolicy {
  const shortOptions = stage === "live"
    ? EXEC_STAGE_SHORT_OPTIONS
    : stage === "main"
      ? MAIN_STAGE_SHORT_OPTIONS
      : FORWARD_STAGE_SHORT_OPTIONS
  const grid = rangeGrid(shortOptions, STAGE_LAST_RANGE_OPTIONS)
  return {
    long: 0,
    short: shortOptions[0].count,
    // Scalar placeholder (a policy needs one nonempty window); the grid decides which lanes run.
    minimal: stage === "live" ? 0 : 1,
    shortPolarity: "positive",
    minimalPolarity: "positive",
    ...(stage === "live" ? { shortMinWins: EXEC_STAGE_SHORT_MIN_WINS } : {}),
    ...(autoPfRatio === undefined ? {} : { autoPfRatio }),
    grid: { ...grid, long: [0] },
    longMode: "none",
  }
}

/**
 * The ongoing stages (Main, Real, Exec/Live) continue a Base lane and judge it again on a few windows:
 *   Long   the Base lane's own Long count, or none (longMode "both", resolved per lane)
 *   Short  4, 8 and 12 on positive results, and 4 and 8 additionally on negative results
 *   Last   none, or 1 to 4 on negative results only
 * That is 2 x 5 x 5 = 50 lanes per parent instead of 400.
 */
export const ONGOING_STAGE_SHORT_OPTIONS: readonly StageCountOption[] = Object.freeze([
  { count: 4, polarity: "positive" },
  { count: 4, polarity: "negative" },
  { count: 8, polarity: "positive" },
  { count: 8, polarity: "negative" },
  { count: 12, polarity: "positive" },
])
export const ONGOING_STAGE_MINIMAL_OPTIONS: readonly StageCountOption[] = Object.freeze([
  { count: 0, polarity: "positive" },
  { count: 1, polarity: "negative" },
  { count: 2, polarity: "negative" },
  { count: 3, polarity: "negative" },
  { count: 4, polarity: "negative" },
])

export function ongoingStageLastNGrid(): StageBlockGrid {
  return normalizeGrid({
    long: [...DEFAULT_STAGE_LAST_N_LONG],
    short: [4, 8, 12],
    minimal: [0, 1, 2, 3, 4],
    shortPolarity: ["positive", "negative"],
    minimalPolarity: ["positive", "negative"],
    shortOptions: ONGOING_STAGE_SHORT_OPTIONS.map(option => ({ ...option })),
    minimalOptions: ONGOING_STAGE_MINIMAL_OPTIONS.map(option => ({ ...option })),
  })
}

export function ongoingStageBlockPolicy(autoPfRatio?: number): StageBlockPolicy {
  const grid = ongoingStageLastNGrid()
  return {
    long: grid.long[0],
    short: grid.short[0],
    minimal: 0,
    shortPolarity: "positive",
    minimalPolarity: "positive",
    ...(autoPfRatio === undefined ? {} : { autoPfRatio }),
    grid,
    longMode: "both",
  }
}

/** The Long count of the Base lane a lane path started from, or null when the path has no Base lane. */
export function stageLastNBaseLong(setKey: string): number | null {
  const match = /#lastn-base:l(\d+):s\d+[pn]:m\d+[pn]:a\d+/.exec(String(setKey))
  return match ? Number(match[1]) : null
}

/** The Long mode of the policy a stage's lanes come from (an unconfigured stage uses the nearest configured one before it). */
export function stageLongMode(policies: StageBlockPolicies, stage: LastNStage): StageBlockPolicy["longMode"] {
  const origin = LAST_N_STAGES.slice(0, LAST_N_STAGES.indexOf(stage) + 1).reverse().find(item => policies[item])
  return origin ? policies[origin]?.longMode : undefined
}

/**
 * The lanes one parent evaluates. With Long taken from the Base lane ("inherit" / "both") a parent
 * evaluates only its own Base lane's Long count, and for "both" also no Long, so a lane that started at
 * Long 20 is never judged against Long 50. A parent without a Base lane keeps every choice.
 */
export function lanePoliciesForParent(
  choices: readonly BlockPolicy[],
  longMode: StageBlockPolicy["longMode"],
  parentBaseLong: number | null,
): readonly BlockPolicy[] {
  if ((longMode !== "inherit" && longMode !== "both") || parentBaseLong === null) return choices
  return choices.filter(choice => choice.long === parentBaseLong || (longMode === "both" && choice.long === 0))
}

export function defaultStageBlockPolicy(autoPfRatio?: number, mode: "full" | "lean" | "compact" | "legacy" = "full"): StageBlockPolicy {
  const grid = defaultStageLastNGrid(mode)
  return {
    long: grid.long[0],
    short: grid.short[0],
    minimal: grid.minimal[0],
    shortPolarity: "positive",
    minimalPolarity: "positive",
    ...(autoPfRatio === undefined ? {} : { autoPfRatio }),
    grid,
  }
}

/**
 * Empty or scalar Last-N settings process every stage. Base crosses Long 10-60 step 10 with the
 * performing Short counts (6, 9, 12, 15, 16, 20, 24 positive, and 4, 8, 12 negative) and Last none or 1-5 on negative
 * results. Main re-checks Short 4, 8, 12 and 10 on positive results. Real re-checks Short 4, 8 and 12.
 * Exec keeps Short 4, 8, 12 and 10, and every Exec Short needs two wins. A stage that already has an explicit grid is left unchanged.
 */
export function ensureProcessingStageLastN(
  policies: StageBlockPolicies,
  autoPfRatio: number = DEFAULT_AUTO_PF_RATIO,
  mode: DefaultLastNGridMode = resolveDefaultLastNGridMode(),
): StageBlockPolicies {
  if (mode === "off") return policies
  if (usesIndependentLastNLanes(policies)) return policies
  const next: StageBlockPolicies = {}
  for (const stage of LAST_N_STAGES) {
    next[stage] = mode === "legacy"
      ? defaultStageBlockPolicy(autoPfRatio, "legacy")
      : stage === "base"
        ? defaultStageBlockPolicy(autoPfRatio, mode)
        : mode === "full"
          ? fullStageBlockPolicy(stage, autoPfRatio)
          : ongoingStageBlockPolicy(autoPfRatio)
  }
  return stageBlockPolicies(next)
}

function stageWindowSizes(policies: StageBlockPolicies, policy: StageBlockPolicy) {
  const { longMode, grid } = policy
  const long = longMode === "both" ? [...baseLongChoices(policies), 0]
    : longMode === "inherit" ? baseLongChoices(policies)
    : longMode === "none" ? [0]
    : grid?.long ?? [policy.long]
  return { long, short: grid?.short ?? [policy.short], minimal: grid?.minimal ?? [policy.minimal] }
}

export function stageLastNChoices(policies: StageBlockPolicies, stage: LastNStage): BlockPolicy[] {
  // An unconfigured downstream stage inherits the nearest configured stage's
  // choices. Each choice is evaluated again on each immediate parent path.
  const origin = LAST_N_STAGES.slice(0, LAST_N_STAGES.indexOf(stage) + 1).reverse().find(item => policies[item])
  const policy = origin ? policies[origin] : undefined
  if (!policy) return []
  const { grid, autoPfRatio, shortMinWins } = policy
  const sizes = stageWindowSizes(policies, policy)
  const choices = new Map<string, BlockPolicy>()
  // (count, condition) pairs: explicit options when the grid has them, otherwise count x condition.
  const pairs = (counts: number[], conditions: readonly Polarity[], options: StageCountOption[] | undefined) =>
    options
      ? options.map(option => [option.count, option.polarity] as const)
      : counts.flatMap(count => (count === 0 ? ["positive" as Polarity] : [...conditions]).map(condition => [count, condition] as const))
  const shortPairs = pairs(sizes.short, grid?.shortPolarity ?? [policy.shortPolarity], grid?.shortOptions)
  const minimalPairs = pairs(sizes.minimal, grid?.minimalPolarity ?? [policy.minimalPolarity], grid?.minimalOptions)
  for (const long of sizes.long) for (const [short, shortPolarity] of shortPairs) {
    for (const [minimal, minimalPolarity] of minimalPairs) {
      if (long + short + minimal === 0) continue
      // A lane with neither a Long nor a Short range gets the default Short 10 (positive), so it is evaluated on a
      // range and the overall PF of 1 on the positive ranges applies; a Last alone never validates a lane.
      const noRange = long + short === 0
      const laneShort = noRange ? DEFAULT_STAGE_SHORT : short
      const laneShortPolarity: Polarity = noRange ? "positive" : shortPolarity
      // Frozen, so its identity key is built once and not on every evaluation.
      const choice: BlockPolicy = Object.freeze({ long, short: laneShort, minimal, shortPolarity: laneShortPolarity, minimalPolarity, autoPfRatio, ...(laneShort > 0 && shortMinWins ? { shortMinWins } : {}) })
      choices.set(blockPolicyKey(choice), choice)
    }
  }
  return Array.from(choices.values())
}

/** Only signed ancestors of this exact path receive its outcomes. */
export function stageLastNAncestors(setKey: string): string[] {
  if (!setKey.includes("#lastn-")) return []
  const [root, ...segments] = setKey.split("#")
  const ancestors: string[] = []
  let prefix = root
  for (const segment of segments) {
    prefix += `#${segment}`
    if (/^lastn-(base|main|real|live):l\d+:s\d+[pn]:m\d+[pn]:a\d+(?::w\d+)?$/.test(segment)) ancestors.push(prefix)
  }
  return ancestors
}
