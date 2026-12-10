/**
 * Canonical Main Trade stage ratio contract.
 *
 * The operator-facing value is intentionally not the classic realised
 * gross-profit / gross-loss Profit Factor.  It is a PositionCost-relative
 * result ratio:
 *
 *   required net move % = PositionCost % × ((ratio - 1.00) / 0.10)
 *
 * Inputs are cost-adjusted first: the CHARGED close cost is subtracted from a
 * gross price move. A simulated close is charged the real round trip once
 * (`simulatedCloseCostPercent`: 0.15 % systemwide, never below PositionCost);
 * a real close arrives venue-net. PositionCost is the UNIT, not the fee: the
 * neutral value is 1.00 (net result 0), and each 0.10 adds one PositionCost of
 * net result, so 1.10 means net = 1× PositionCost (gross 0.25 % at the default
 * 0.10 % PositionCost and 0.15 % round trip). Measurement, pseudo closes,
 * Signal quality, the indication pre-screen, backtests and the preset
 * optimizer all use this one basis (pinned by cost-basis-single-source.test).
 * Operator selections use a finer 0.02 grid from 1.02 through 2.30; measured
 * coordinates remain continuous and are never rounded into a gate.
 *
 * Order TARGETS are the other direction of the conversion: the operator's
 * cost-step contract maps ratio 1.10 to a 0.20 % gross target
 * (`mainTradePfRatioToGrossMovePct`, PositionCost-relative, no venue buffer).
 * That target books net +0.05 % after the real round trip, i.e. ratio 1.05;
 * it is a documented operator contract, not a measurement, and is left as is.
 * Realised Profit Factor remains available separately from `lib/profit-factor.ts`.
 *
 * This coordinate is deliberately not an accounting sign.  Code which needs
 * a win/loss decision must use signed net PnL (or signed Result-R), never a
 * naked `profitFactor < 1` comparison from a mixed legacy payload.
 */

import { DEFAULT_TAKE_PROFIT_POSITION_COST_RATIO } from "@/lib/position-cost"

// Neutral 1.00 remains part of the calculation domain, but selectable stage
// admission thresholds start slightly positive at 1.02. The 0.02 grid gives
// operators one-fifth-PositionCost resolution while retaining the invariant
// that 1.10 is exactly +1 PositionCost after costs.
export const MAIN_TRADE_PF_RATIO_MIN = 1.02
export const MAIN_TRADE_PF_RATIO_MAX = 2.3
/** The take-profit formula may rise past the old slider cap. The slider itself stays at 2.30. */
export const STAGE_FORMULA_PF_CEILING = 10
export const MAIN_TRADE_PF_RATIO_STEP = 0.02
export const MAIN_TRADE_PF_RATIO_BASE = 1.0
export const MAIN_TRADE_PF_RATIO_MOVE_SCALE = 0.1
/**
 * Canonical minimum for every Previous/Last-position quality check.
 *
 * This is deliberately independent from the Base/Main/Real/Live promotion
 * thresholds below. With PositionCost 0.10%, the default ratio 1.10 means
 * the rolling realised net result must average +0.10% (1 × PositionCost).
 */
export const PREVIOUS_POSITION_MIN_PF_RATIO = 1.1

// Base is exhaustive, but the separate Base Valid row remains meaningful in
// the neutral domain: 1.00 means no result remains after one PositionCost.
// The selectable floor stays at 0.80 for Base so an operator can still widen
// the bootstrap domain deliberately; only the DEFAULT is raised.
export const MAIN_TRADE_BASE_PF_RATIO_MIN = 0.8
// Operator decision (5 December 2026): Base defaults to 1.20 and the
// downstream stages (Main, Real, Live) to 1.30. Both sit on their grids
// (Base 0.80 + 20×0.02, downstream 1.02 + 14×0.02). The auto PF floor starts
// from each stage's own minimum, so it can only raise that minimum. Warning:
// the 1.30 default of 2026-09-16 demanded +0.30% per trade, which with the
// Sets' protection (stop-loss floor 0.6 %, target about 0.4–0.55 %) needed a
// win rate of about 90 %; measured on real data no indication type reached it,
// so no Set qualified. The 2026-10-07 decision returned to 1.10 for that reason.
// This is an operator choice, not a default promoted from validated results.
export const MAIN_TRADE_BASE_PF_RATIO_DEFAULT = 1.2
export const MAIN_TRADE_MAIN_PF_RATIO_DEFAULT = 1.3
export const MAIN_TRADE_REAL_PF_RATIO_DEFAULT = 1.4
export const MAIN_TRADE_LIVE_PF_RATIO_DEFAULT = 1.5
/** Main's default. Kept so older call sites that mean "the first downstream stage" stay on 1.30. */
export const MAIN_TRADE_DOWNSTREAM_PF_RATIO_DEFAULT = MAIN_TRADE_MAIN_PF_RATIO_DEFAULT
/** The stage default before 2026-10-07; migration 110 moves stored copies of it. */
export const PREVIOUS_MAIN_TRADE_STAGE_PF_DEFAULT = 1.3

export type MainTradeStage = "base" | "main" | "real" | "live"

function finite(value: unknown, fallback: number): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function round(value: number, decimals = 8): number {
  const factor = 10 ** decimals
  return Math.round((value + Number.EPSILON) * factor) / factor
}

/** Share of the take-profit market-price distance added to neutral PF 1. Factor 2 = 20%. */
export const BASE_TP_PF_FACTOR_MIN = 1
export const BASE_TP_PF_FACTOR_MAX = 10
export const BASE_TP_PF_FACTOR_STEP = 0.5
export const BASE_TP_PF_FACTOR_DEFAULT = 2
/** Premium above 1 added at each later stage. Factor 1 = 10%, so 1.20 becomes 1.22. */
export const STAGE_PF_INCREASE_FACTOR_MIN = 1
export const STAGE_PF_INCREASE_FACTOR_MAX = 10
export const STAGE_PF_INCREASE_FACTOR_STEP = 0.5
export const STAGE_PF_INCREASE_FACTOR_DEFAULT = 1
/** One configuration step is 0.1% of market price. Step 5 is a 0.5% target, not 5. */
export const TAKE_PROFIT_STEP_MARKET_PERCENT = 0.1

function snapFactor(value: unknown, min: number, max: number, step: number, fallback: number): number {
  const parsed = Number(value)
  const raw = Number.isFinite(parsed) ? parsed : fallback
  const clamped = Math.max(min, Math.min(max, raw))
  const steps = Math.round((clamped - min) / step + 1e-9)
  return round(Math.min(max, min + steps * step), 2)
}

export function normalizeBaseTpPfFactor(value: unknown): number {
  return snapFactor(value, BASE_TP_PF_FACTOR_MIN, BASE_TP_PF_FACTOR_MAX, BASE_TP_PF_FACTOR_STEP, BASE_TP_PF_FACTOR_DEFAULT)
}

export function normalizeStagePfIncreaseFactor(value: unknown): number {
  return snapFactor(
    value,
    STAGE_PF_INCREASE_FACTOR_MIN,
    STAGE_PF_INCREASE_FACTOR_MAX,
    STAGE_PF_INCREASE_FACTOR_STEP,
    STAGE_PF_INCREASE_FACTOR_DEFAULT,
  )
}

function takeProfitMarketPercent(value: unknown): number {
  const parsed = Number(value)
  const fallback = DEFAULT_TAKE_PROFIT_POSITION_COST_RATIO * TAKE_PROFIT_STEP_MARKET_PERCENT
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

/** Configuration steps to a market-price percent. 5 steps → 0.5%. Absent when the step count is not positive. */
export function takeProfitStepsToMarketPercent(steps: unknown): number | null {
  const parsed = Number(steps)
  if (!(Number.isFinite(parsed) && parsed > 0)) return null
  return parsed * TAKE_PROFIT_STEP_MARKET_PERCENT
}

/** Neutral 1 plus `factor/10` of the take-profit market-price percent. Factor 2 and 0.5% → 1.10. A 5% distance → 2.00. */
export function baseMinPfFromTakeProfit(takeProfitMarketPercentValue: unknown, baseFactor: unknown = BASE_TP_PF_FACTOR_DEFAULT): number {
  const raw = 1 + (normalizeBaseTpPfFactor(baseFactor) / 10) * takeProfitMarketPercent(takeProfitMarketPercentValue)
  return Math.min(STAGE_FORMULA_PF_CEILING, Math.max(1, round(raw, 4)))
}

/** Scale the premium above 1. Stops at the reachable ceiling instead of going past it. */
export function nextStageMinPf(previous: unknown, increaseFactor: unknown = STAGE_PF_INCREASE_FACTOR_DEFAULT): number {
  const current = Math.min(STAGE_FORMULA_PF_CEILING, Math.max(1, finite(previous, 1)))
  const premium = Math.max(0, current - 1)
  const raw = 1 + premium * (1 + normalizeStagePfIncreaseFactor(increaseFactor) / 10)
  const capped = Math.min(STAGE_FORMULA_PF_CEILING, round(raw, 4))
  return capped > current ? capped : current
}

export function stageThresholdsFromTakeProfit(
  takeProfitMarketPercentValue: unknown = DEFAULT_TAKE_PROFIT_POSITION_COST_RATIO * TAKE_PROFIT_STEP_MARKET_PERCENT,
  baseFactor: unknown = BASE_TP_PF_FACTOR_DEFAULT,
  increaseFactor: unknown = STAGE_PF_INCREASE_FACTOR_DEFAULT,
): Record<MainTradeStage, number> {
  const base = baseMinPfFromTakeProfit(takeProfitMarketPercentValue, baseFactor)
  const main = nextStageMinPf(base, increaseFactor)
  const real = nextStageMinPf(main, increaseFactor)
  const live = nextStageMinPf(real, increaseFactor)
  return { base, main, real, live }
}

function positiveNumber(value: unknown): number | null {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null
}

function smallestPositive(list: unknown): number | null {
  if (!Array.isArray(list)) return null
  const values = list.map(Number).filter((value) => Number.isFinite(value) && value > 0).sort((left, right) => left - right)
  return values.length > 0 ? values[0] : null
}

/**
 * Market-price take-profit in percent. An explicit distance (`takeProfitPct`)
 * is that percent. A configuration step (`takeprofit_factor`, tp factor) is
 * not: 1 step = 0.1% of price. Absent when the source has neither.
 */
export function takeProfitMarketPercentFromConfig(source: unknown): number | null {
  if (!source || typeof source !== "object") return null
  const row = source as Record<string, unknown>
  const explicit = positiveNumber(
    row.takeProfitPct ?? row.takeProfitMarketPct ?? row.activeTakeProfitPct ?? row.specialTakeProfitPct
      ?? (row.activeProtection as { takeProfitPct?: unknown } | undefined)?.takeProfitPct
      ?? (row.signal as { takeProfitPct?: unknown } | undefined)?.takeProfitPct,
  )
  if (explicit != null) return explicit
  const steps = positiveNumber(row.takeprofit_factor ?? row.takeProfitFactor ?? row.takeProfitPositionCostRatio)
    ?? smallestPositive(row.tpFactors)
    ?? smallestPositive(row.adaptiveTpFactors)
    ?? smallestPositive((row.tpRange as { factors?: unknown } | undefined)?.factors)
    ?? smallestPositive((row.adaptiveTpRange as { factors?: unknown } | undefined)?.factors)
  return steps == null ? null : steps * TAKE_PROFIT_STEP_MARKET_PERCENT
}

/** This set's stage minimum. `takeProfit` is a market-price percent. Missing keeps the fallback. */
export function stageMinimumForTakeProfit(
  stage: MainTradeStage,
  takeProfit: unknown,
  fallback: number,
  baseFactor?: unknown,
  increaseFactor?: unknown,
): number {
  const marketPercent = Number(takeProfit)
  if (!(Number.isFinite(marketPercent) && marketPercent > 0)) return fallback
  return stageThresholdsFromTakeProfit(marketPercent, baseFactor, increaseFactor)[stage]
}

/** The full ladder for one market-price take-profit, or the shared fallback when it has none. */
export function stageFloorsForTakeProfit(
  takeProfit: unknown,
  fallback: Readonly<Record<MainTradeStage, number>>,
  baseFactor?: unknown,
  increaseFactor?: unknown,
): Readonly<Record<MainTradeStage, number>> {
  const marketPercent = Number(takeProfit)
  if (!(Number.isFinite(marketPercent) && marketPercent > 0)) return fallback
  return stageThresholdsFromTakeProfit(marketPercent, baseFactor, increaseFactor)
}

/**
 * The floors the engine and the statistics screens both use.
 * The take-profit formula is the minimum. A saved slider can raise a stage
 * only while it stays on the selectable grid (at most 2.30). A value above
 * that grid is the old unreachable mistake and is ignored. A later stage is
 * then lifted so the ladder stays strictly rising.
 */
export function effectiveStageFloors(settings?: Record<string, unknown> | null): Record<MainTradeStage, number> {
  const source = settings ?? {}
  const increase = source.stagePfIncreaseFactor ?? source.stage_pf_increase_factor
  const steps = source.takeProfitPositionCostRatio ?? source.takeprofit_factor
  const marketPercent = takeProfitStepsToMarketPercent(steps)
    ?? DEFAULT_TAKE_PROFIT_POSITION_COST_RATIO * TAKE_PROFIT_STEP_MARKET_PERCENT
  const formula = stageThresholdsFromTakeProfit(
    marketPercent,
    source.baseTpPfFactor ?? source.base_tp_pf_factor,
    increase,
  )
  const savedKey: Record<MainTradeStage, string> = {
    base: "baseProfitFactor",
    main: "mainProfitFactor",
    real: "realProfitFactor",
    live: "liveProfitFactor",
  }
  const stages: MainTradeStage[] = ["base", "main", "real", "live"]
  const out: Record<MainTradeStage, number> = { ...formula }
  let previous = 0
  for (const stage of stages) {
    const saved = Number(source[savedKey[stage]])
    let value = formula[stage]
    if (Number.isFinite(saved) && saved > value && saved <= MAIN_TRADE_PF_RATIO_MAX + 1e-9) {
      value = Math.min(MAIN_TRADE_PF_RATIO_MAX, saved)
    }
    if (previous > 0 && !(value > previous)) value = nextStageMinPf(previous, increase)
    out[stage] = value
    previous = value
  }
  return out
}

/** 1.00 is zero PositionCosts. 1.10 is one. */
export function positionCostUnits(ratio: number): number {
  return (ratio - 1) / MAIN_TRADE_PF_RATIO_MOVE_SCALE
}

export function formatStagePf(value: number): string {
  if (!Number.isFinite(value)) return "—"
  return value.toFixed(4).replace(/0+$/, "").replace(/\.$/, "")
}

/** Default stage gates: 5 steps × 0.1% = a 0.5% target. Base is 20% of that distance, then +10% of the premium. */
export const MAIN_TRADE_STAGE_PF_DEFAULTS: Readonly<Record<MainTradeStage, number>> = stageThresholdsFromTakeProfit()

/**
 * Clamp and snap a selectable stage threshold onto the exact
 * 1.02 + n×0.02 grid. Calculation-only ratio 1.00 remains neutral and is
 * intentionally handled by the pure conversion helpers below.
 */
export function normalizeMainTradePfRatio(
  value: unknown,
  fallback = MAIN_TRADE_DOWNSTREAM_PF_RATIO_DEFAULT,
): number {
  const safeFallback = Math.max(
    MAIN_TRADE_PF_RATIO_MIN,
    Math.min(MAIN_TRADE_PF_RATIO_MAX, finite(fallback, MAIN_TRADE_DOWNSTREAM_PF_RATIO_DEFAULT)),
  )
  const clamped = Math.max(
    MAIN_TRADE_PF_RATIO_MIN,
    Math.min(MAIN_TRADE_PF_RATIO_MAX, finite(value, safeFallback)),
  )
  // Decimal binary representation can place an exact operator midpoint such
  // as 1.09 infinitesimally below 3.5. Use a tiny unit-free epsilon so the
  // documented half-up grid is stable without changing genuine values below
  // a grid midpoint.
  const steps = Math.round(
    (clamped - MAIN_TRADE_PF_RATIO_MIN) / MAIN_TRADE_PF_RATIO_STEP + 1e-9,
  )
  return round(Math.min(
    MAIN_TRADE_PF_RATIO_MAX,
    MAIN_TRADE_PF_RATIO_MIN + steps * MAIN_TRADE_PF_RATIO_STEP,
  ), 2)
}

export function mainTradeStagePfDefault(stage: MainTradeStage): number {
  return MAIN_TRADE_STAGE_PF_DEFAULTS[stage]
}

export function mainTradeStagePfMin(stage: MainTradeStage): number {
  return stage === "base"
    ? MAIN_TRADE_BASE_PF_RATIO_MIN
    : MAIN_TRADE_PF_RATIO_MIN
}

export function normalizeMainTradeStagePfRatio(
  stage: MainTradeStage,
  value: unknown,
): number {
  if (stage === "base") {
    const parsed = finite(value, MAIN_TRADE_BASE_PF_RATIO_DEFAULT)
    const clamped = Math.max(
      MAIN_TRADE_BASE_PF_RATIO_MIN,
      Math.min(MAIN_TRADE_PF_RATIO_MAX, parsed),
    )
    // Base uses a 0.02 operator grid anchored at 0.80. Keeping its grid
    // independent avoids pulling a valid 0.80–1.00 bootstrap threshold onto
    // the downstream 1.02 grid.
    const steps = Math.round(
      (clamped - MAIN_TRADE_BASE_PF_RATIO_MIN) / MAIN_TRADE_PF_RATIO_STEP + 1e-9,
    )
    return round(Math.min(
      MAIN_TRADE_PF_RATIO_MAX,
      MAIN_TRADE_BASE_PF_RATIO_MIN + steps * MAIN_TRADE_PF_RATIO_STEP,
    ), 2)
  }
  return Math.max(
    mainTradeStagePfMin(stage),
    normalizeMainTradePfRatio(value, mainTradeStagePfDefault(stage)),
  )
}

/**
 * Convert an operator ratio into the net percentage result required after one
 * PositionCost has been deducted. Example: PositionCost=0.10%, ratio=1.10
 * requires net +0.10%, i.e. a gross +0.20% price move.
 */
export function mainTradePfRatioToMovePct(
  ratio: unknown,
  positionCostPct: unknown,
): number {
  const cost = Math.max(0, finite(positionCostPct, 0))
  // This is a pure math conversion, not a configured-setting normalization.
  // The neutral base ratio (1.00, net result 0 after cost) must convert to
  // exactly 0%, not be pulled up to a configured positive setting.
  return round(cost * mainTradePfRatioToSignedResultR(ratio))
}

/**
 * Convert a Main-stage coordinate into the gross market move that must be
 * reserved by an order before the configured PositionCost is deducted.
 *
 * This is intentionally distinct from a classic gross-profit/gross-loss PF:
 * with PositionCost=0.10%, ratio 1.00 maps to a 0.10% gross move (neutral
 * after costs), and ratio 1.10 maps to 0.20% (one positive cost unit after
 * costs). Execution callers may add only venue buffers that are not already
 * represented by PositionCost.
 */
export function mainTradePfRatioToGrossMovePct(
  ratio: unknown,
  positionCostPct: unknown,
): number {
  const cost = Math.max(0, finite(positionCostPct, 0))
  return round(cost + mainTradePfRatioToMovePct(ratio, cost))
}

/**
 * Convert a Main-stage coordinate into a signed net PositionCost multiple.
 *
 * This conversion intentionally does not clamp: historic diagnostics may be
 * below the configured floor and callers need to retain that information.
 * `0` is the neutral Result-R value; it is not a negative result.
 */
export function mainTradePfRatioToSignedResultR(ratio: unknown): number {
  return round(
    (finite(ratio, MAIN_TRADE_PF_RATIO_BASE) - MAIN_TRADE_PF_RATIO_BASE) /
      MAIN_TRADE_PF_RATIO_MOVE_SCALE,
  )
}

/**
 * Convert a signed net Result-R value into the Main-stage coordinate.
 * Result-R 0 maps to the neutral coordinate 1.00; +1 maps to 1.10.
 */
export function signedResultRToMainTradePfRatio(signedResultR: unknown): number {
  return round(
    MAIN_TRADE_PF_RATIO_BASE +
      finite(signedResultR, 0) * MAIN_TRADE_PF_RATIO_MOVE_SCALE,
  )
}

/**
 * Apply a quality/tuning factor without moving the neutral coordinate.
 *
 * Direct multiplication is invalid for this scale because 1.00 is neutral:
 * `1.00 * 0.8` would invent a -2 PositionCost result. Scaling only the
 * signed distance from 1.00 preserves neutral and keeps positive/negative
 * Result-R values symmetric.
 */
export function scaleMainTradePfCoordinate(
  ratio: unknown,
  factor: unknown,
): number {
  const coordinate = finite(ratio, MAIN_TRADE_PF_RATIO_BASE)
  const safeFactor = Math.max(0, finite(factor, 1))
  return round(
    MAIN_TRADE_PF_RATIO_BASE +
      (coordinate - MAIN_TRADE_PF_RATIO_BASE) * safeFactor,
  )
}

/**
 * Convert a signed percentage result back to the operator ratio scale.
 * Zero move is neutral at 1.00; every PositionCost adds 0.10 PF.
 */
export function movePctToMainTradePfRatio(
  movePct: unknown,
  positionCostPct: unknown,
): number {
  const cost = finite(positionCostPct, 0)
  if (!(cost > 0)) return MAIN_TRADE_PF_RATIO_BASE
  return signedResultRToMainTradePfRatio(finite(movePct, 0) / cost)
}

/** Deduct one PositionCost from a signed gross price move exactly once. */
export function netMovePctAfterPositionCost(
  grossMovePct: unknown,
  positionCostPct: unknown,
): number {
  const gross = finite(grossMovePct, 0)
  const cost = Math.max(0, finite(positionCostPct, 0))
  return round(gross - cost)
}

export function mainTradePfRatioPasses(
  movePct: unknown,
  positionCostPct: unknown,
  minimumRatio: unknown,
): boolean {
  return movePctToMainTradePfRatio(movePct, positionCostPct) + Number.EPSILON >=
    normalizeMainTradePfRatio(minimumRatio)
}

/**
 * Coherent ProfitFactor thresholds across the stage pipeline.
 *
 * Every stage compares the same kind of figure (`avgProfitFactor`) against its
 * own threshold, and a stage only ever sees what the stages before it passed.
 * Two consequences follow, and both caused real faults in production:
 *
 *  - A LATER stage looser than an earlier one is a dead gate. With Base 1.1
 *    and Main/Real/Live 1.02, everything reaching Real already had PF >= 1.1,
 *    so Real's 1.02 check rejected nothing and reported created == passed.
 *  - An unreachable threshold is a silent blocker. Base 7 was clamped to 2.3,
 *    no Set reaches 2.3 under real cost, and 58 of 63 symbols stopped between
 *    Base and Main with no error anywhere.
 *
 * The thresholds rise along the pipeline. A later stage that is not strictly
 * above the stage before it is lifted by one grid step (0.02), and never past
 * the reachable ceiling. Equal stages used to let the same PF through again.
 */
export interface CoherentStageThresholds {
  base: number
  main: number
  real: number
  live: number
  /** Stages whose configured value was below the stage before and was lifted. */
  lifted: Array<{ stage: MainTradeStage; configured: number; effective: number }>
  /** Stages whose configured value exceeded the reachable ceiling and was clamped. */
  clamped: Array<{ stage: MainTradeStage; configured: number; effective: number }>
}

export function resolveCoherentStageThresholds(raw: {
  base: unknown
  main: unknown
  real: unknown
  live: unknown
}): CoherentStageThresholds {
  const stages: MainTradeStage[] = ["base", "main", "real", "live"]
  const out = { lifted: [], clamped: [] } as unknown as CoherentStageThresholds
  let floor = -Infinity
  for (const stage of stages) {
    const configured = Number((raw as Record<string, unknown>)[stage])
    const normalized = normalizeMainTradeStagePfRatio(stage, raw[stage as keyof typeof raw])
    if (Number.isFinite(configured) && configured > MAIN_TRADE_PF_RATIO_MAX) {
      out.clamped.push({ stage, configured, effective: normalized })
    }
    const stepUp = floor === -Infinity
      ? normalized
      : Math.min(MAIN_TRADE_PF_RATIO_MAX, round(floor + MAIN_TRADE_PF_RATIO_STEP, 2))
    const stageDefault = normalizeMainTradeStagePfRatio(stage, MAIN_TRADE_STAGE_PF_DEFAULTS[stage])
    // A stage that is not strictly above the one before it takes its own
    // default when that default is higher, otherwise one grid step.
    const effective = floor !== -Infinity && !(normalized > floor)
      ? (stageDefault > floor ? stageDefault : stepUp)
      : normalized
    if (effective > normalized) out.lifted.push({ stage, configured: normalized, effective })
    ;(out as unknown as Record<string, number>)[stage] = effective
    floor = effective
  }
  return out
}

/**
 * The stage profit factor settings, under every name they are stored.
 */
export const STAGE_PROFIT_FACTOR_SETTING_KEYS = [
  "baseProfitFactor", "mainProfitFactor", "realProfitFactor", "liveProfitFactor",
  "base_min_profit_factor", "main_min_profit_factor", "real_min_profit_factor", "live_min_profit_factor",
] as const

/**
 * A stage profit factor above MAIN_TRADE_PF_RATIO_MAX is not a stricter setting, it is a mistake: reading clamps it
 * (X02 held baseProfitFactor = 7, which became 2.3), and the coherence rule then lifts EVERY later stage to the
 * clamped value, so Main, Real and Live needed PF >= 2.3 although they were set to 1.02. No Base set (PF 0.06 to
 * 1.52) passed for two days and the connection did not trade.
 *
 * Saving now stores what reading would use, so the stored value is the effective one and the settings page shows it.
 * Returns the patch with the values clamped and the list of what was changed, so a caller can tell the operator.
 */
export function clampStageProfitFactorPatch<T extends Record<string, unknown>>(patch: T): {
  patch: T
  clamped: Array<{ key: string; requested: number; stored: number }>
} {
  const clamped: Array<{ key: string; requested: number; stored: number }> = []
  if (!patch || typeof patch !== "object") return { patch, clamped }
  const out: Record<string, unknown> = { ...patch }
  for (const key of STAGE_PROFIT_FACTOR_SETTING_KEYS) {
    if (!(key in out)) continue
    const raw = out[key]
    const requested = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN
    if (Number.isFinite(requested) && requested > MAIN_TRADE_PF_RATIO_MAX) {
      out[key] = MAIN_TRADE_PF_RATIO_MAX
      clamped.push({ key, requested, stored: MAIN_TRADE_PF_RATIO_MAX })
    }
  }
  return { patch: out as T, clamped }
}
