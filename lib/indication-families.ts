/**
 * Extra indication families. Each config is its own lane: a Fibonacci ratio
 * does not share state with a geometric break or a trend combination.
 *
 * What published crypto tests support, and what they do not:
 * - A 15-minute sign reversal exists, but the gross edge is about 1.3 bp
 *   against a 5 bp round trip, so a one-bar forecast is not a default size.
 * - Trend-following and breakouts pay on longer holds. A 15-minute breakout
 *   with no hold does not.
 * - A volume spike does not confirm a breakout. Volume is used only to
 *   shrink the order when the tape is hotter than its own baseline.
 * - Minute-bar candle fades (engulfing, pin, inside bar) do not survive
 *   costs in large scans. Micro entries here are continuations: three
 *   closes the same way, and only when that impulse clears about two
 *   round trips. Size stays at the micro weight.
 */

import { trendBreakReading } from "@/lib/trend-break-situation"
import { RANGE_INDICATION_PROFILES, rangeContinuationSignal, type RangeBand } from "@/lib/range-indication-grids"

export const INDICATION_FAMILY_NAMES = [
  "pattern",
  "fibonacci",
  "forecast",
  "geometric",
  "trend_combo",
  "trend_break",
  "range",
] as const

export type IndicationFamily = (typeof INDICATION_FAMILY_NAMES)[number]

/** Order weight before the volume equalizer. Neutral is 1. Micro forecasts stay small. */
export const FAMILY_VOLUME_DEFAULTS: Record<IndicationFamily, number> = {
  pattern: 0.6,
  fibonacci: 0.8,
  forecast: 0.4,
  geometric: 1,
  trend_combo: 1,
  trend_break: 1,
  range: 0.6,
}

export interface FamilySignal {
  family: IndicationFamily
  name: string
  direction: "long" | "short"
  range: number
  config: Record<string, number | string>
}

export interface FamilyToggleSettings {
  pattern: boolean
  fibonacci: boolean
  forecast: boolean
  geometric: boolean
  trendCombo: boolean
  trendBreak: boolean
  range: boolean
  costPct: number
}

function finite(value: unknown, fallback: number): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function flag(value: unknown, fallback = true): boolean {
  if (value === undefined || value === null || value === "") return fallback
  return value !== false && value !== "false"
}

export function normalizeFamilySettings(raw: Record<string, unknown> | null | undefined): FamilyToggleSettings {
  const source = raw ?? {}
  return {
    pattern: flag(source.familyPatternEnabled),
    fibonacci: flag(source.familyFibonacciEnabled),
    forecast: flag(source.familyForecastEnabled),
    geometric: flag(source.familyGeometricEnabled),
    trendCombo: flag(source.familyTrendComboEnabled),
    trendBreak: flag(source.familyTrendBreakEnabled),
    range: flag(source.familyRangeEnabled),
    costPct: Math.min(5, Math.max(0, finite(source.familyCostPct, 0.05))),
  }
}

/** High volume reduces size. A quiet tape is not levered up. Never above 1. */
export function equalizingVolumeRatio(current: number, baseline: number): number {
  if (!(current > 0) || !(baseline > 0)) return 1
  return Math.min(1, Math.max(0.25, baseline / current))
}

export function signalVolumeDefault(signal: Pick<FamilySignal, "family" | "name" | "range">): number {
  if (signal.name === "forecast_reversal") return 0.35
  if (signal.family === "pattern" && signal.range <= 8) return 0.35
  if (signal.family === "fibonacci") return 0.45
  return FAMILY_VOLUME_DEFAULTS[signal.family]
}

export function familyOrderScale(
  family: IndicationFamily,
  currentVolume: number,
  baselineVolume: number,
  override?: number,
): number {
  const base = override !== undefined && override > 0
    ? Math.min(5, override)
    : FAMILY_VOLUME_DEFAULTS[family]
  return Math.min(5, Math.max(0.05, base * equalizingVolumeRatio(currentVolume, baselineVolume)))
}

function slice(closes: readonly number[], length: number, end = closes.length): number[] | null {
  if (end < length || length < 3 || end > closes.length) return null
  const window = closes.slice(end - length, end)
  if (window.some((price) => !(price > 0))) return null
  return window
}

function meanAbsBarPct(window: readonly number[]): number {
  let sum = 0
  for (let index = 1; index < window.length; index++) {
    sum += Math.abs(window[index] - window[index - 1]) / window[index - 1] * 100
  }
  return window.length > 1 ? sum / (window.length - 1) : 0
}

/** Enough sign flips that a fade is the tape's own behavior, not a guess. */
function reversalHeavy(window: readonly number[]): boolean {
  let flips = 0
  let compared = 0
  for (let index = 2; index < window.length; index++) {
    const previous = window[index - 1] - window[index - 2]
    const current = window[index] - window[index - 1]
    if (previous === 0 || current === 0) continue
    compared += 1
    if (previous * current < 0) flips += 1
  }
  return compared >= 6 && flips / compared >= 0.62
}

function clearsNoise(movePct: number, window: readonly number[], costPct: number, noiseMultiple: number): boolean {
  const noise = meanAbsBarPct(window) * noiseMultiple
  return movePct >= Math.max(costPct * 3, noise)
}

function lastPartAgrees(window: readonly number[], direction: "long" | "short", fraction: number): boolean {
  const count = Math.max(2, Math.floor(window.length * fraction))
  const part = window.slice(window.length - count)
  const move = part[part.length - 1] - part[0]
  return direction === "long" ? move >= 0 : move <= 0
}

function fibonacci(closes: readonly number[], lookback: number, costPct: number, end = closes.length): FamilySignal[] {
  const window = slice(closes, lookback, end)
  if (!window) return []
  let high = -Infinity
  let low = Infinity
  let highAt = 0
  let lowAt = 0
  window.forEach((price, index) => {
    if (price >= high) { high = price; highAt = index }
    if (price <= low) { low = price; lowAt = index }
  })
  const span = high - low
  const price = window[window.length - 1]
  const spanPct = span / price * 100
  if (!(span > 0) || !clearsNoise(spanPct, window, costPct, Math.sqrt(window.length) * 2)) return []
  const up = highAt > lowAt
  const out: FamilySignal[] = []
  for (const ratio of [0.382, 0.5, 0.618]) {
    const level = up ? high - span * ratio : low + span * ratio
    if (Math.abs(price - level) > span * 0.04) continue
    const roomPct = Math.abs((up ? high : low) - price) / price * 100
    if (roomPct < costPct * 2) continue
    const direction = up ? "long" : "short"
    if (!lastPartAgrees(window, direction, 0.2)) continue
    out.push({
      family: "fibonacci",
      name: `fib_${ratio}`,
      direction,
      range: lookback,
      config: { ratio, lookback },
    })
  }
  return out
}

function forecast(closes: readonly number[], lookback: number, costPct: number, end = closes.length): FamilySignal[] {
  const window = slice(closes, lookback, end)
  if (!window) return []
  const price = window[window.length - 1]
  const previous = window[window.length - 2]
  const lastMovePct = (price - previous) / previous * 100
  if (lookback <= 8) {
    const regime = slice(closes, Math.max(lookback, 16), end) ?? window
    const noise = meanAbsBarPct(regime)
    if (Math.abs(lastMovePct) < Math.max(costPct * 4, noise * 2.5)) return []
    if (!reversalHeavy(regime)) return []
    return [{
      family: "forecast",
      name: "forecast_reversal",
      direction: lastMovePct > 0 ? "short" : "long",
      range: lookback,
      config: { mode: "reversal", lookback },
    }]
  }
  const slope = window[window.length - 1] - window[0]
  const direction = slope > 0 ? "long" : "short"
  if (!lastPartAgrees(window, direction, 0.33)) return []
  const count = Math.max(2, Math.floor(window.length * 0.33))
  const part = window.slice(window.length - count)
  const partPct = Math.abs(part[part.length - 1] - part[0]) / part[0] * 100
  if (partPct < costPct) return []
  const movePct = Math.abs(slope) / window[0] * 100
  if (!clearsNoise(movePct, window, costPct, Math.sqrt(window.length) * 3.2)) return []
  return [{
    family: "forecast",
    name: "forecast_drift",
    direction,
    range: lookback,
    config: { mode: "drift", lookback },
  }]
}

function geometric(closes: readonly number[], lookback: number, costPct: number, end = closes.length): FamilySignal[] {
  const window = slice(closes, lookback, end)
  if (!window) return []
  const mid = Math.floor(window.length / 2)
  const left = window.slice(0, mid)
  const right = window.slice(mid)
  const leftHigh = Math.max(...left)
  const rightHigh = Math.max(...right)
  const leftLow = Math.min(...left)
  const rightLow = Math.min(...right)
  const height = Math.max(leftHigh, rightHigh) - Math.min(leftLow, rightLow)
  if (!(height > 0)) return []
  const price = window[window.length - 1]
  const slope = (rightHigh - leftHigh + rightLow - leftLow) / 2
  const heightPct = height / price * 100
  const slopePct = Math.abs(slope) / price * 100
  if (heightPct < costPct || !clearsNoise(slopePct, window, costPct, Math.sqrt(window.length) * 1.6)) return []
  const direction = slope >= 0 ? "long" : "short"
  const edge = direction === "long" ? Math.max(leftHigh, rightHigh) : Math.min(leftLow, rightLow)
  const broke = direction === "long" ? price >= edge : price <= edge
  if (!broke || !lastPartAgrees(window, direction, 0.25)) return []
  return [{
    family: "geometric",
    name: "channel_break",
    direction,
    range: lookback,
    config: { lookback, heightPct: Math.round(heightPct * 1000) / 1000 },
  }]
}

function microImpulse(closes: readonly number[], lookback: number, costPct: number, end = closes.length): FamilySignal[] {
  const window = slice(closes, lookback, end)
  if (!window) return []
  const older = window[window.length - 3]
  const middle = window[window.length - 2]
  const price = window[window.length - 1]
  const up = price > middle && middle > older
  const down = price < middle && middle < older
  if (!up && !down) return []
  const direction = up ? "long" : "short"
  const movePct = Math.abs(price - older) / older * 100
  if (movePct < costPct * 2 || !clearsNoise(movePct, window, costPct, 1.6)) return []
  if (!lastPartAgrees(window, direction, 0.5)) return []
  return [{
    family: "pattern",
    name: "micro_impulse",
    direction,
    range: lookback,
    config: { lookback, pattern: "micro_impulse" },
  }]
}

function patterns(closes: readonly number[], lookback: number, costPct: number, end = closes.length): FamilySignal[] {
  const window = slice(closes, lookback, end)
  if (!window) return []
  const mid = Math.floor(window.length / 2)
  const left = window.slice(0, mid)
  const right = window.slice(mid)
  const price = window[window.length - 1]
  const noise = meanAbsBarPct(window)
  const need = Math.max(costPct * 6, noise * Math.sqrt(window.length) * 2.5)
  const out: FamilySignal[] = []
  const liftPct = (Math.min(...right) - Math.min(...left)) / price * 100
  const dropPct = (Math.max(...left) - Math.max(...right)) / price * 100
  if (liftPct >= need && price > window[mid]) {
    out.push({ family: "pattern", name: "higher_low", direction: "long", range: lookback, config: { lookback, pattern: "higher_low" } })
  }
  if (dropPct >= need && price < window[mid]) {
    out.push({ family: "pattern", name: "lower_high", direction: "short", range: lookback, config: { lookback, pattern: "lower_high" } })
  }
  const low = Math.min(...window)
  const high = Math.max(...window)
  const lowTouches: number[] = []
  const highTouches: number[] = []
  window.forEach((bar, index) => {
    if (Math.abs(bar - low) / low <= 0.0015) lowTouches.push(index)
    if (Math.abs(bar - high) / high <= 0.0015) highTouches.push(index)
  })
  const separated = (indexes: number[]) => indexes.some((leftAt, index) => indexes.slice(index + 1).some((rightAt) => rightAt - leftAt >= 3))
  const bouncePct = (price - low) / low * 100
  const rejectPct = (high - price) / high * 100
  if (separated(lowTouches) && bouncePct >= need && price > window[window.length - 2]) {
    out.push({ family: "pattern", name: "double_low", direction: "long", range: lookback, config: { lookback, pattern: "double_low" } })
  }
  if (separated(highTouches) && rejectPct >= need && price < window[window.length - 2]) {
    out.push({ family: "pattern", name: "double_high", direction: "short", range: lookback, config: { lookback, pattern: "double_high" } })
  }
  return out
}

function trendCombo(closes: readonly number[], lookback: number, lastPart: number, costPct: number, end = closes.length): FamilySignal[] {
  const window = slice(closes, lookback, end)
  if (!window) return []
  const full = window[window.length - 1] - window[0]
  const direction = full > 0 ? "long" : "short"
  if (!lastPartAgrees(window, direction, lastPart)) return []
  const count = Math.max(2, Math.floor(window.length * lastPart))
  const part = window.slice(window.length - count)
  const partPct = Math.abs(part[part.length - 1] - part[0]) / part[0] * 100
  if (partPct < costPct) return []
  const movePct = Math.abs(full) / window[0] * 100
  if (!clearsNoise(movePct, window, costPct, Math.sqrt(window.length) * 3.2)) return []
  return [{
    family: "trend_combo",
    name: `trend_last_${lastPart}`,
    direction,
    range: lookback,
    config: { lookback, lastPart },
  }]
}

const FIB_LOOKBACKS = [8, 13, 21, 34]
const FORECAST_LOOKBACKS = [3, 4, 5, 20, 30]
const GEOMETRIC_LOOKBACKS = [16, 32]
const PATTERN_LOOKBACKS = [4, 6, 8, 16]
const MICRO_IMPULSE_LOOKBACKS = [4, 6]
const TREND_LOOKBACKS = [10, 20, 30]
const TREND_LAST_PARTS = [0.2, 0.33, 0.5]

const TREND_BREAK_LOOKBACKS = [12, 24, 36]

function trendBreak(closes: readonly number[], lookback: number, costPct: number, end = closes.length): FamilySignal[] {
  const reading = trendBreakReading(closes, lookback, 0.33, end)
  if (!reading) return []
  if (reading.priceDrawdownPct > costPct * 8) return []
  if (reading.activityRatio < 0.8 || reading.prehistoricRatio < 0.8) return []
  return [{
    family: "trend_break",
    name: "trend_break",
    direction: reading.direction,
    range: lookback,
    config: {
      lookback,
      lastPart: reading.lastPart,
      priceDrawdownPct: Number(reading.priceDrawdownPct.toFixed(4)),
      activityRatio: Number(reading.activityRatio.toFixed(4)),
      prehistoricRatio: Number(reading.prehistoricRatio.toFixed(4)),
    },
  }]
}

function collectFamilies(closes: readonly number[], settings: FamilyToggleSettings, end = closes.length): FamilySignal[] {
  const out: FamilySignal[] = []
  if (settings.fibonacci) for (const lookback of FIB_LOOKBACKS) out.push(...fibonacci(closes, lookback, settings.costPct, end))
  if (settings.forecast) for (const lookback of FORECAST_LOOKBACKS) out.push(...forecast(closes, lookback, settings.costPct, end))
  if (settings.geometric) for (const lookback of GEOMETRIC_LOOKBACKS) out.push(...geometric(closes, lookback, settings.costPct, end))
  if (settings.pattern) {
    for (const lookback of PATTERN_LOOKBACKS) out.push(...patterns(closes, lookback, settings.costPct, end))
    for (const lookback of MICRO_IMPULSE_LOOKBACKS) out.push(...microImpulse(closes, lookback, settings.costPct, end))
  }
  if (settings.trendCombo) {
    for (const lookback of TREND_LOOKBACKS) {
      for (const lastPart of TREND_LAST_PARTS) out.push(...trendCombo(closes, lookback, lastPart, settings.costPct, end))
    }
  }
  if (settings.trendBreak) {
    for (const lookback of TREND_BREAK_LOOKBACKS) out.push(...trendBreak(closes, lookback, settings.costPct, end))
  }
  if (settings.range) out.push(...rangeBandSignals(closes, end))
  return out
}

const RANGE_LOOKBACK: Record<RangeBand, number> = { micro: 6, minimum: 12, short: 20 }

/** Micro, minimum and short continuations. Each density is its own Set. */
function rangeBandSignals(closes: readonly number[], end: number): FamilySignal[] {
  const slice = end < closes.length ? closes.slice(0, end) : closes
  const out: FamilySignal[] = []
  for (const profile of RANGE_INDICATION_PROFILES) {
    const signal = rangeContinuationSignal(slice, profile)
    if (!signal) continue
    out.push({
      family: "range",
      name: `${profile.band}_${profile.density}`,
      direction: signal.direction,
      range: RANGE_LOOKBACK[profile.band],
      config: {
        takeProfitPct: profile.takeProfitPct,
        stopLossPct: profile.stopLossPct,
        holdBars: profile.holdBars,
        blockCount: profile.blockCount,
        blockVolumeRatio: profile.blockVolumeRatio,
      },
    })
  }
  return out
}

function signalKey(signal: FamilySignal): string {
  return `${signal.family}|${signal.name}|${signal.range}|${signal.direction}`
}

/** Every enabled config, independently. A signal that was already true on the previous bar is not repeated. */
export function evaluateIndicationFamilies(
  closes: readonly number[],
  settings: FamilyToggleSettings,
): FamilySignal[] {
  const now = collectFamilies(closes, settings)
  if (closes.length < 4) return now
  const prior = new Set(collectFamilies(closes, settings, closes.length - 1).map(signalKey))
  return now.filter((signal) => !prior.has(signalKey(signal)))
}

export function signalHoldBars(signal: { name: string; range: number }): number {
  if (signal.name === "forecast_reversal") return 1
  if (signal.name === "micro_impulse") return 3
  const band = RANGE_INDICATION_PROFILES.find((profile) => signal.name === `${profile.band}_${profile.density}`)
  if (band) return band.holdBars
  return Math.max(4, Math.min(signal.range, 20))
}

export function holdReturnPct(
  closes: readonly number[],
  index: number,
  direction: "long" | "short",
  hold: number,
  costPct: number,
): number | null {
  const exit = index + hold
  if (exit >= closes.length) return null
  const entry = closes[index]
  if (!(entry > 0)) return null
  const move = (closes[exit] - entry) / entry * 100
  return (direction === "long" ? move : -move) - costPct
}
