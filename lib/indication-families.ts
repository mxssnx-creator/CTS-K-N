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
 */

export const INDICATION_FAMILY_NAMES = [
  "pattern",
  "fibonacci",
  "forecast",
  "geometric",
  "trend_combo",
] as const

export type IndicationFamily = (typeof INDICATION_FAMILY_NAMES)[number]

/** Order weight before the volume equalizer. Neutral is 1. Micro forecasts stay small. */
export const FAMILY_VOLUME_DEFAULTS: Record<IndicationFamily, number> = {
  pattern: 0.6,
  fibonacci: 0.8,
  forecast: 0.4,
  geometric: 1,
  trend_combo: 1,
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

function slice(closes: readonly number[], length: number): number[] | null {
  if (closes.length < length || length < 3) return null
  const window = closes.slice(closes.length - length)
  if (window.some((price) => !(price > 0))) return null
  return window
}

function lastPartAgrees(window: readonly number[], direction: "long" | "short", fraction: number): boolean {
  const count = Math.max(2, Math.floor(window.length * fraction))
  const part = window.slice(window.length - count)
  const move = part[part.length - 1] - part[0]
  return direction === "long" ? move >= 0 : move <= 0
}

function fibonacci(closes: readonly number[], lookback: number): FamilySignal[] {
  const window = slice(closes, lookback)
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
  if (!(span > 0)) return []
  const up = highAt > lowAt
  const price = window[window.length - 1]
  const out: FamilySignal[] = []
  for (const ratio of [0.382, 0.5, 0.618]) {
    const level = up ? high - span * ratio : low + span * ratio
    if (Math.abs(price - level) > span * 0.04) continue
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

function forecast(closes: readonly number[], lookback: number, costPct: number): FamilySignal[] {
  const window = slice(closes, lookback)
  if (!window) return []
  const price = window[window.length - 1]
  const previous = window[window.length - 2]
  const lastMovePct = (price - previous) / previous * 100
  if (lookback <= 8) {
    if (Math.abs(lastMovePct) < costPct) return []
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
  const movePct = Math.abs(slope) / window[0] * 100
  if (movePct < costPct) return []
  return [{
    family: "forecast",
    name: "forecast_drift",
    direction,
    range: lookback,
    config: { mode: "drift", lookback },
  }]
}

function geometric(closes: readonly number[], lookback: number, costPct: number): FamilySignal[] {
  const window = slice(closes, lookback)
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
  const heightPct = height / window[window.length - 1] * 100
  if (heightPct < costPct) return []
  const slope = (rightHigh - leftHigh + rightLow - leftLow) / 2
  const direction = slope >= 0 ? "long" : "short"
  const edge = direction === "long" ? Math.max(leftHigh, rightHigh) : Math.min(leftLow, rightLow)
  const price = window[window.length - 1]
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

function patterns(closes: readonly number[], lookback: number): FamilySignal[] {
  const window = slice(closes, lookback)
  if (!window) return []
  const mid = Math.floor(window.length / 2)
  const left = window.slice(0, mid)
  const right = window.slice(mid)
  const out: FamilySignal[] = []
  const higherLow = Math.min(...right) > Math.min(...left) && window[window.length - 1] > window[mid]
  const lowerHigh = Math.max(...right) < Math.max(...left) && window[window.length - 1] < window[mid]
  if (higherLow) {
    out.push({ family: "pattern", name: "higher_low", direction: "long", range: lookback, config: { lookback, pattern: "higher_low" } })
  }
  if (lowerHigh) {
    out.push({ family: "pattern", name: "lower_high", direction: "short", range: lookback, config: { lookback, pattern: "lower_high" } })
  }
  const low = Math.min(...window)
  const touches = window.filter((price) => Math.abs(price - low) / low <= 0.0015).length
  if (touches >= 2 && window[window.length - 1] > low * 1.001) {
    out.push({ family: "pattern", name: "double_low", direction: "long", range: lookback, config: { lookback, pattern: "double_low" } })
  }
  return out
}

function trendCombo(closes: readonly number[], lookback: number, lastPart: number, costPct: number): FamilySignal[] {
  const window = slice(closes, lookback)
  if (!window) return []
  const full = window[window.length - 1] - window[0]
  const direction = full > 0 ? "long" : "short"
  if (!lastPartAgrees(window, direction, lastPart)) return []
  const movePct = Math.abs(full) / window[0] * 100
  if (movePct < costPct) return []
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
const PATTERN_LOOKBACKS = [8, 16]
const TREND_LOOKBACKS = [10, 20, 30]
const TREND_LAST_PARTS = [0.2, 0.33, 0.5]

/** Every enabled config, independently. Micro ranges are included, not dropped. */
export function evaluateIndicationFamilies(
  closes: readonly number[],
  settings: FamilyToggleSettings,
): FamilySignal[] {
  const out: FamilySignal[] = []
  if (settings.fibonacci) for (const lookback of FIB_LOOKBACKS) out.push(...fibonacci(closes, lookback))
  if (settings.forecast) for (const lookback of FORECAST_LOOKBACKS) out.push(...forecast(closes, lookback, settings.costPct))
  if (settings.geometric) for (const lookback of GEOMETRIC_LOOKBACKS) out.push(...geometric(closes, lookback, settings.costPct))
  if (settings.pattern) for (const lookback of PATTERN_LOOKBACKS) out.push(...patterns(closes, lookback))
  if (settings.trendCombo) {
    for (const lookback of TREND_LOOKBACKS) {
      for (const lastPart of TREND_LAST_PARTS) out.push(...trendCombo(closes, lookback, lastPart, settings.costPct))
    }
  }
  return out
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
