/**
 * Thin and intense settings for Micro, Minimum and Short.
 *
 * Stable-13's 14-day short-range scan found no configuration positive after
 * costs. Its walk-forward that did finish positive used a wide stop, a small
 * target, and Block count 2 at volume ratio 0.2 (net PF about 1.07, drawdown
 * about 2.5%). Extreme RSI fades are not that result: they fire in chop.
 * These profiles keep the continuation (three closes with a span that clears
 * several round trips) and only let RSI agree. RSI on the wrong side of 50
 * vetoes. Block adds the 0.2 ratio only when the span is even clearer.
 *
 * Exits (2026-12-13 band study, 25 symbols, 5m/15m/1h, two 5-day windows, stop and target checked on each bar's
 * high/low, real cost 0.08%): the earlier targets (0.22/0.32/0.5%) sat too close to the round-trip cost and gave PF
 * 0.40/0.51/0.67 in both windows. The exit with the best worse-window PF is a far target with a 0.55% stop and an
 * 18-bar hold (Micro 0.87/0.85, Minimum 0.86/0.86, Short at 1.2% 0.86/0.87). No band exit holds PF above 1 in both
 * windows on its own: the stage Last-N windows decide which Sets go forward.
 *
 * Density: "thin" is the continuation with the RSI-50 veto. "intense" also needs RSI momentum in the signal's
 * direction (long: RSI >= 100 - rsiLevel, short: RSI <= rsiLevel), so it is a stricter subset, not a duplicate.
 */

export type RangeBand = "micro" | "minimum" | "short"

/**
 * The bar interval band signals are taken on; holdBars and lookbacks count these bars. Walk-forward entry PF per bar
 * (cost 0.08, micro / minimum): 5m A 0.99/0.99, B 1.10/1.10, C 0.89/0.87; 15m A 1.40/1.30, B 1.18/1.21, C 0.87/0.82.
 */
export const RANGE_BAND_BAR_MINUTES = 15

/** A band position's hold limit: holdBars of the band's bar interval. */
export function rangeHoldLimitMs(holdBars: unknown): number | undefined {
  const bars = Number(holdBars)
  return Number.isFinite(bars) && bars > 0 ? Math.round(bars) * RANGE_BAND_BAR_MINUTES * 60_000 : undefined
}

/**
 * Closes of completed bars of `minutes`, resampled from timestamped candles (any finer interval), and the start
 * (ms) of the newest completed bar. The bar still forming at the last candle is left out, so a band signal is never
 * taken on a bar that has not closed. `barStartMs` is NaN when no bar has completed.
 */
export function closedBars(
  candles: ReadonlyArray<{ timestamp?: number | string; time?: number | string; t?: number | string; close?: number | string; c?: number | string }>,
  minutes: number = RANGE_BAND_BAR_MINUTES,
  /** Everything before this time is known to be complete, so a bar ending there has closed without a later candle. */
  completedThroughMs = Number.NaN,
): { closes: number[]; barStartMs: number } {
  const bucketMs = minutes * 60_000
  const closes: number[] = []
  let bucket = Number.NaN
  let closedBucket = Number.NaN
  let last = Number.NaN
  let lastTs = Number.NaN
  for (const candle of candles) {
    const raw = Number(candle.timestamp ?? candle.time ?? candle.t)
    // Second timestamps are taken as seconds.
    const ts = raw > 0 && raw < 1e12 ? raw * 1000 : raw
    const close = Number(candle.close ?? candle.c)
    if (!Number.isFinite(ts) || !Number.isFinite(close) || close <= 0) continue
    if (Number.isFinite(lastTs) && ts <= lastTs) continue
    const b = Math.floor(ts / bucketMs)
    if (Number.isFinite(bucket) && b !== bucket) {
      closes.push(last)
      closedBucket = bucket
    }
    bucket = b
    last = close
    lastTs = ts
  }
  if ((bucket + 1) * bucketMs <= completedThroughMs) {
    closes.push(last)
    closedBucket = bucket
  }
  return { closes, barStartMs: Number.isFinite(closedBucket) ? closedBucket * bucketMs : Number.NaN }
}

/** Closes of completed bars of `minutes`; see closedBars. */
export function closedBarCloses(
  candles: Parameters<typeof closedBars>[0],
  minutes: number = RANGE_BAND_BAR_MINUTES,
): number[] {
  return closedBars(candles, minutes).closes
}
export type RangeDensity = "thin" | "intense"

export interface RangeIndicationProfile {
  band: RangeBand
  density: RangeDensity
  rsiPeriod: number
  rsiLevel: number
  span: number
  impulseMultiple: number
  trendMultiple: number
  takeProfitPct: number
  stopLossPct: number
  holdBars: number
  costPct: number
  blockCount: number
  blockVolumeRatio: number
}

export const RANGE_INDICATION_PROFILES: readonly RangeIndicationProfile[] = [
  { band: "micro", density: "thin", rsiPeriod: 2, rsiLevel: 15, span: 8, impulseMultiple: 2, trendMultiple: 4, takeProfitPct: 2, stopLossPct: 0.55, holdBars: 18, costPct: 0.05, blockCount: 2, blockVolumeRatio: 0.2 },
  { band: "micro", density: "intense", rsiPeriod: 3, rsiLevel: 15, span: 8, impulseMultiple: 2, trendMultiple: 4, takeProfitPct: 2, stopLossPct: 0.55, holdBars: 18, costPct: 0.05, blockCount: 2, blockVolumeRatio: 0.2 },
  { band: "minimum", density: "thin", rsiPeriod: 2, rsiLevel: 15, span: 10, impulseMultiple: 1.2, trendMultiple: 3.5, takeProfitPct: 2, stopLossPct: 0.55, holdBars: 18, costPct: 0.08, blockCount: 2, blockVolumeRatio: 0.2 },
  { band: "minimum", density: "intense", rsiPeriod: 3, rsiLevel: 15, span: 10, impulseMultiple: 1.2, trendMultiple: 3.5, takeProfitPct: 2, stopLossPct: 0.55, holdBars: 18, costPct: 0.08, blockCount: 2, blockVolumeRatio: 0.2 },
  { band: "short", density: "thin", rsiPeriod: 3, rsiLevel: 15, span: 12, impulseMultiple: 0.7, trendMultiple: 3.5, takeProfitPct: 1.2, stopLossPct: 0.55, holdBars: 18, costPct: 0.1, blockCount: 2, blockVolumeRatio: 0.2 },
  { band: "short", density: "intense", rsiPeriod: 5, rsiLevel: 15, span: 12, impulseMultiple: 0.7, trendMultiple: 3.5, takeProfitPct: 1.2, stopLossPct: 0.55, holdBars: 18, costPct: 0.1, blockCount: 2, blockVolumeRatio: 0.2 },
]

/** Every config is processed. Last-N minimum PF and maximum drawdown time decide which ones go forward. */
export function effectiveRangeProfiles(): RangeIndicationProfile[] {
  return [...RANGE_INDICATION_PROFILES]
}

export function effectiveProfile(band: RangeBand): RangeIndicationProfile | undefined {
  return effectiveRangeProfiles().find((profile) => profile.band === band)
}

/** Lookback of a detailed config, coordinated onto the range where that distance belongs. */
export function bandForLookback(range: number): RangeBand | "main" {
  if (!(range > 0)) return "main"
  if (range <= 6) return "micro"
  if (range <= 12) return "minimum"
  if (range <= 20) return "short"
  return "main"
}

export function rangeProfiles(band: RangeBand, density?: RangeDensity): RangeIndicationProfile[] {
  return RANGE_INDICATION_PROFILES.filter((profile) => profile.band === band && (density === undefined || profile.density === density))
}

/** Wilder RSI of the last close. Null until the period has a seed. */
export function wilderRsi(closes: readonly number[], period: number): number | null {
  if (closes.length <= period || period < 2) return null
  let gain = 0
  let loss = 0
  for (let index = 1; index <= period; index++) {
    const delta = closes[index] - closes[index - 1]
    if (delta >= 0) gain += delta
    else loss -= delta
  }
  gain /= period
  loss /= period
  for (let index = period + 1; index < closes.length; index++) {
    const delta = closes[index] - closes[index - 1]
    gain = (gain * (period - 1) + Math.max(delta, 0)) / period
    loss = (loss * (period - 1) + Math.max(-delta, 0)) / period
  }
  if (loss === 0) return 100
  return 100 - 100 / (1 + gain / loss)
}

export interface RangeSignal {
  direction: "long" | "short"
  size: number
}

/**
 * One continuation for this profile, or null. Last-N is not involved:
 * it is the stage window applied to every Set after a result exists.
 */
export function rangeContinuationSignal(
  closes: readonly number[],
  profile: RangeIndicationProfile,
): RangeSignal | null {
  const index = closes.length - 1
  if (index < profile.span + 2) return null
  const older = closes[index - 2]
  const middle = closes[index - 1]
  const price = closes[index]
  if (!(older > 0) || !(middle > 0) || !(price > 0)) return null
  const up = price > middle && middle > older
  const down = price < middle && middle < older
  if (!up && !down) return null
  const direction = up ? "long" : "short"
  const sign = up ? 1 : -1
  const impulse = Math.abs(price - older) / older * 100
  const trend = (price - closes[index - profile.span]) / closes[index - profile.span] * 100 * sign
  if (impulse < profile.costPct * profile.impulseMultiple) return null
  if (trend < profile.costPct * profile.trendMultiple) return null
  const rsi = wilderRsi(closes, profile.rsiPeriod)
  if (rsi !== null && ((direction === "long" && rsi < 50) || (direction === "short" && rsi > 50))) return null
  if (profile.density === "intense" && (rsi === null ||
    (direction === "long" ? rsi < 100 - profile.rsiLevel : rsi > profile.rsiLevel))) return null
  const size = trend >= profile.costPct * (profile.trendMultiple + 1) ? 1 + profile.blockVolumeRatio : 1
  return { direction, size }
}

/** Close-only trade. The stop is checked before the target on the same bar. */
export function rangeTradePnl(...args: Parameters<typeof rangeTradeExit>): number | null {
  const [closes, index, , profile] = args
  return index + profile.holdBars >= closes.length ? null : rangeTradeExit(...args)?.pnl ?? null
}

/** The same trade with the bar it ends on. Null while it is still open at the last close. */
export function rangeTradeExit(
  closes: readonly number[],
  index: number,
  direction: "long" | "short",
  profile: RangeIndicationProfile,
  size = 1,
  /** The position's real round-trip cost. Defaults to the profile's signal cost. */
  costPct = profile.costPct,
): { pnl: number; exitIndex: number } | null {
  const entry = closes[index]
  if (!(entry > 0)) return null
  const sign = direction === "long" ? 1 : -1
  for (let step = 1; step <= profile.holdBars; step++) {
    if (index + step >= closes.length) return null
    const move = (closes[index + step] - entry) / entry * 100 * sign
    const exit = move <= -profile.stopLossPct ? -profile.stopLossPct
      : move >= profile.takeProfitPct ? profile.takeProfitPct
      : step === profile.holdBars ? move : null
    if (exit !== null) return { pnl: (exit - costPct) * size, exitIndex: index + step }
  }
  return null
}
