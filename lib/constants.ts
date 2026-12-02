import {
  MAIN_TRADE_BASE_PF_RATIO_DEFAULT,
  MAIN_TRADE_DOWNSTREAM_PF_RATIO_DEFAULT,
} from "./main-trade-profit-factor"
import {
  POS_COUNT_VOLUME_RATIO_DEFAULT,
  POS_COUNT_VOLUME_RATIO_MAX,
  POS_COUNT_VOLUME_RATIO_MIN,
} from "./pos-count-volume-ratio"

// Volume factor for live exchange positions (scaling multiplier).
// 0.1 is the lowest live/channel factor: it sizes more concurrent
// venue-minimum orders on a small wallet. Base coordination stays 1.0.
export const MIN_VOLUME_FACTOR = 0.1
export const MAX_VOLUME_FACTOR = 10
export const DEFAULT_VOLUME_FACTOR = MIN_VOLUME_FACTOR
export const BASE_VOLUME_RATIO = 1.0
// Explicit global execution ratio. Every pseudo/live sizing result carries
// this provenance as `systemVolumeFactor`, and adjustment reasons surface it,
// so a configured channel factor of 1 requests one fifth of the former
// notional without hiding the reduction from UI/statistics consumers. Venue
// quantity/notional floors remain authoritative for executable orders.
export const SYSTEM_VOLUME_FACTOR_MULTIPLIER = 0.2

export function applySystemVolumeFactor(value: unknown): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0
    ? parsed * SYSTEM_VOLUME_FACTOR_MULTIPLIER
    : 0
}

/**
 * Base is the immutable coordination identity.
 *
 * The argument is intentionally accepted for compatibility with old settings
 * payloads and snapshots, but it can never influence pseudo-position or live
 * sizing. Explicit Main, Preset, Signal, Position-Count, DCA and Block factors
 * are applied by their own lanes.
 */
export function normalizeBaseVolumeFactor(_raw?: unknown): number {
  return BASE_VOLUME_RATIO
}

/**
 * Canonical shared/channel volume factor.
 *
 * Live/Main/Preset/Signal may sit anywhere in [MIN_VOLUME_FACTOR, MAX].
 * 0.1 is the operator default so multiple small live orders process.
 * Base coordination remains the immutable identity 1.0 via
 * `normalizeBaseVolumeFactor`.
 */
export function normalizeIdentityVolumeFactor(
  raw: unknown,
  fallback = MIN_VOLUME_FACTOR,
): number {
  const parsed = Number(raw)
  if (Number.isFinite(parsed)) {
    return Math.max(MIN_VOLUME_FACTOR, Math.min(MAX_VOLUME_FACTOR, parsed))
  }
  const parsedFallback = Number(fallback)
  return Number.isFinite(parsedFallback)
    ? Math.max(MIN_VOLUME_FACTOR, Math.min(MAX_VOLUME_FACTOR, parsedFallback))
    : MIN_VOLUME_FACTOR
}

// Volume step ratio system - ratio-based defaults
// Default ratio 1.0 = system internal baseline
// Live exchange volumes calculated by: base_notional * ratio
// Strategy internal calculations use higher ratios for optimization
export const DEFAULT_VOLUME_STEP_RATIO = 1.0  // System internal default ratio
export const MIN_VOLUME_STEP_RATIO = 0.2
export const MAX_VOLUME_STEP_RATIO = 1.8

// Base indication windows are exhaustive from the configured minimum through
// MAX_BASE_STEP. Four is the operator-requested fresh-install default
// (2026-12-02). The allowed floor stays two: an explicit step of 2 or 3 is
// still valid, and changing the lower bound never samples the remaining
// integer windows.
//
// The upper bound was 30, which truncated the Direction and Move indications
// exactly where they were still improving. Measured over 22 symbols on
// one-minute candles with real round-trip cost, the axis-evaluated
// ProfitFactor rises monotonically with the window and does not turn over
// inside the old range:
//
//   range   12      18      24      30      36      42      48
//   PF    1.0559  1.1036  1.1289  1.1433  1.1468  1.1534  1.1600
//
// Range 48 yields netR 11,122 against 8,624 at range 24 — 29% more — and the
// trend is still rising at the boundary, so 48 is where the evidence reaches
// rather than a measured optimum. The wider bound also adds 18 further integer
// windows per symbol and indication, which is the "more processings" side of
// the same change.
export const MIN_BASE_STEP = 2
export const MAX_BASE_STEP = 30

/**
 * Upper bound for the indication WINDOW grid, separate from MAX_BASE_STEP.
 *
 * MAX_BASE_STEP also clamps the trailing step in buildTrailingProfiles, so
 * raising it to widen the Direction and Move windows would silently widen the
 * trailing clamp as well — two unrelated behaviours moving together because
 * they happened to share a constant. The window grid gets its own bound.
 */
export const MAX_INDICATION_WINDOW = 48
export const DEFAULT_BASE_MIN_STEP = 4
/**
 * Trailing starts at step three by default, independently of the Base default.
 * Explicit saved values remain configurable; trailing cannot precede the
 * configured Base minimum.
 */
export const DEFAULT_TRAILING_MIN_STEP = 3

export function normalizeBaseMinStep(raw: unknown): number {
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return DEFAULT_BASE_MIN_STEP
  return Math.max(MIN_BASE_STEP, Math.min(MAX_BASE_STEP, Math.round(parsed)))
}

export function normalizeTrailingMinStep(
  raw: unknown,
  baseMinimumStep: unknown = DEFAULT_BASE_MIN_STEP,
): number {
  const base = normalizeBaseMinStep(baseMinimumStep)
  const parsed = Number(raw)
  const step = raw === undefined || raw === null || raw === "" ||
    !Number.isFinite(parsed) || parsed <= 0
    ? DEFAULT_TRAILING_MIN_STEP
    : Math.round(parsed)
  return Math.max(base, Math.min(MAX_BASE_STEP, step))
}

/** Independent balance-recalculation ratio; unlike shared channel factors,
 * this control is intentionally allowed below one. */
export function normalizeVolumeStepRatio(
  raw: unknown,
  fallback = DEFAULT_VOLUME_STEP_RATIO,
): number {
  const parsed = Number(raw)
  if (Number.isFinite(parsed)) {
    return Math.max(MIN_VOLUME_STEP_RATIO, Math.min(MAX_VOLUME_STEP_RATIO, parsed))
  }
  const parsedFallback = Number(fallback)
  return Number.isFinite(parsedFallback)
    ? Math.max(MIN_VOLUME_STEP_RATIO, Math.min(MAX_VOLUME_STEP_RATIO, parsedFallback))
    : DEFAULT_VOLUME_STEP_RATIO
}

// Volume calculation is ratio-based:
// - Ratio 0.1 (live default): lowest channel factor, more concurrent min orders
// - Ratio 1.0: Base coordination identity (pseudo/strategy path)
// - Ratio > 1.0: Higher volume for strategy evaluations and optimizations
// Pos-count axis Set volume ratio (independent from Base volume)
export const DEFAULT_POS_COUNT_VOLUME_RATIO = POS_COUNT_VOLUME_RATIO_DEFAULT
export const MIN_POS_COUNT_VOLUME_RATIO = POS_COUNT_VOLUME_RATIO_MIN
export const MAX_POS_COUNT_VOLUME_RATIO = POS_COUNT_VOLUME_RATIO_MAX

// ────────────────────────────────────────────────────────────────────────────
// STRATEGY STAGE CONFIGURATION (Base, Main, Real)
// ────────────────────────────────────────────────────────────────────────────

// Legacy named exports now mirror the canonical Main-Trade settings instead
// of exposing a second, obsolete PF/cap contract. PF is the PositionCost-
// relative stage ratio, not classic gross-profit / gross-loss.
export const MIN_PROFIT_FACTOR = MAIN_TRADE_DOWNSTREAM_PF_RATIO_DEFAULT
export const MAX_DRAWDOWN_TIME_MINUTES = 240
export const MAX_DRAWDOWN_TIME_MS = MAX_DRAWDOWN_TIME_MINUTES * 60 * 1000

// A zero stage cap is the canonical persisted representation of Unlimited.
// Base and Main enumerate the complete configured Cartesian space. The only
// admission bound is per exact indication × symbol × config × direction:
// 1 open order by default, 2 at most. Lanes do not share that cap.
export const LANE_OPEN_ORDERS_MIN = 1
export const LANE_OPEN_ORDERS_MAX = 2
export function clampLaneOpenOrders(value: unknown, fallback = LANE_OPEN_ORDERS_MIN): number {
  const parsed = Math.floor(Number(value))
  const chosen = Number.isFinite(parsed) ? parsed : fallback
  if (!Number.isFinite(chosen)) return LANE_OPEN_ORDERS_MIN
  return Math.max(LANE_OPEN_ORDERS_MIN, Math.min(LANE_OPEN_ORDERS_MAX, chosen))
}
export const STAGE_1_MAX_LONG_POSITIONS = 0
export const STAGE_1_MAX_SHORT_POSITIONS = 0
export const STAGE_1_MAX_TOTAL_POSITIONS = 0

export const STAGE_2_MAX_LONG_POSITIONS = 0
export const STAGE_2_MAX_SHORT_POSITIONS = 0
export const STAGE_2_MAX_TOTAL_POSITIONS = 0

export const STAGE_2_2_MAX_LONG_POSITIONS = 0
export const STAGE_2_2_MAX_SHORT_POSITIONS = 0
export const STAGE_2_2_MAX_TOTAL_POSITIONS = 0

export const STAGE_3_MAX_LONG_POSITIONS = 0
export const STAGE_3_MAX_SHORT_POSITIONS = 0
export const STAGE_3_MAX_TOTAL_POSITIONS = 0

// Risk Management Parameters (Applied to All Stages)
export const MAX_PORTFOLIO_DRAWDOWN_PCT = 25    // Max 25% portfolio drawdown (increased from 15%)
export const DAILY_LOSS_LIMIT_PCT = 20          // Max 20% daily loss (increased from 10%)
export const MIN_WIN_RATE_PCT = 40              // Min 40% win rate for entry (decreased from 50%)
export const MIN_SHARPE_RATIO = 1.0             // Min Sharpe ratio for main stage

// Main-Trade PositionCost-relative stage ratios. These are not realised PF.
export const STAGE_BASE_MIN_PF = MAIN_TRADE_BASE_PF_RATIO_DEFAULT
export const STAGE_MAIN_MIN_PF = MAIN_TRADE_DOWNSTREAM_PF_RATIO_DEFAULT
export const STAGE_REAL_MIN_PF = MAIN_TRADE_DOWNSTREAM_PF_RATIO_DEFAULT
export const STAGE_LIVE_MIN_PF = MAIN_TRADE_DOWNSTREAM_PF_RATIO_DEFAULT

// Stage Configuration Object (Convenient Reference)
export const STAGE_CONFIG = {
  stage1_base: {
    name: "Entry (Base)",
    maxLong: STAGE_1_MAX_LONG_POSITIONS,
    maxShort: STAGE_1_MAX_SHORT_POSITIONS,
    total: STAGE_1_MAX_TOTAL_POSITIONS,
    minProfitFactor: STAGE_BASE_MIN_PF,
    purpose: "Generate base positions from indications",
  },
  stage2_main: {
    name: "Main Profit",
    maxLong: STAGE_2_MAX_LONG_POSITIONS,
    maxShort: STAGE_2_MAX_SHORT_POSITIONS,
    total: STAGE_2_MAX_TOTAL_POSITIONS,
    minProfitFactor: STAGE_MAIN_MIN_PF,
    purpose: "Primary profit-taking stage, near-full coverage",
  },
  stage2_2_real: {
    name: "Real",
    maxLong: STAGE_2_2_MAX_LONG_POSITIONS,
    maxShort: STAGE_2_2_MAX_SHORT_POSITIONS,
    total: STAGE_2_2_MAX_TOTAL_POSITIONS,
    minProfitFactor: STAGE_REAL_MIN_PF,
    purpose: "Real rows that pass the configured cost-relative result and DDT gates",
  },
  stage3_live: {
    name: "Live (Exchange Orders)",
    maxLong: STAGE_3_MAX_LONG_POSITIONS,
    maxShort: STAGE_3_MAX_SHORT_POSITIONS,
    total: STAGE_3_MAX_TOTAL_POSITIONS,
    minProfitFactor: STAGE_LIVE_MIN_PF,
    purpose: "Live exchange orders, full exit capacity",
  },
  global: {
    minProfitFactor: MIN_PROFIT_FACTOR,
    stageBasePf: STAGE_BASE_MIN_PF,
    stageMainPf: STAGE_MAIN_MIN_PF,
    stageRealPf: STAGE_REAL_MIN_PF,
    stageLivePf: STAGE_LIVE_MIN_PF,
    maxDrawdownTimeMinutes: MAX_DRAWDOWN_TIME_MINUTES,
    maxPortfolioDrawdownPct: MAX_PORTFOLIO_DRAWDOWN_PCT,
    dailyLossLimitPct: DAILY_LOSS_LIMIT_PCT,
    minWinRatePct: MIN_WIN_RATE_PCT,
    minSharpeRatio: MIN_SHARPE_RATIO,
  },
}
