/**
 * Trend and break situation.
 *
 * A break is not enough. The last part of the window has to agree, that part
 * has to be more active than the earlier part, and the earlier part
 * (the prehistoric window) has to be the weaker one. Price drawdown from the
 * break is the distance already given back.
 */

export interface TrendBreakReading {
  direction: "long" | "short"
  lookback: number
  lastPart: number
  priceDrawdownPct: number
  activityRatio: number
  prehistoricRatio: number
}

export function trendBreakReading(
  closes: readonly number[],
  lookback: number,
  lastPart = 0.33,
  end = closes.length,
): TrendBreakReading | null {
  if (lookback < 9 || end < lookback || end > closes.length) return null
  const window = closes.slice(end - lookback, end)
  if (window.some((price) => !(price > 0))) return null
  const price = window[window.length - 1]
  let priorHigh = window[0]
  let priorLow = window[0]
  for (let index = 1; index < window.length - 1; index++) {
    if (window[index] > priorHigh) priorHigh = window[index]
    if (window[index] < priorLow) priorLow = window[index]
  }
  const up = price > priorHigh
  const down = price < priorLow
  if (!up && !down) return null
  const direction = up ? "long" : "short"
  const sign = up ? 1 : -1
  const part = Math.max(3, Math.floor(lookback * lastPart))
  const split = window.length - part
  const olderStart = window[0]
  const partStart = window[split]
  const olderMove = (partStart - olderStart) / olderStart * 100 * sign
  const lastMove = (price - partStart) / partStart * 100 * sign
  const olderBars = Math.max(1, split)
  const lastBars = Math.max(1, part)
  const olderRate = olderMove / olderBars
  const lastRate = lastMove / lastBars
  if (!(lastMove > 0) || !(olderMove > 0) || !(lastRate >= olderRate * 0.8)) return null
  let olderActivity = 0
  let lastActivity = 0
  let peak = window[0]
  let trough = window[0]
  let priceDrawdownPct = 0
  for (let index = 1; index < window.length; index++) {
    const change = Math.abs(window[index] - window[index - 1]) / window[index - 1] * 100
    if (index <= split) olderActivity += change
    else lastActivity += change
    if (up) {
      if (window[index] > peak) peak = window[index]
      priceDrawdownPct = Math.max(priceDrawdownPct, (peak - window[index]) / peak * 100)
    } else {
      if (window[index] < trough) trough = window[index]
      priceDrawdownPct = Math.max(priceDrawdownPct, (window[index] - trough) / trough * 100)
    }
  }
  olderActivity /= olderBars
  lastActivity /= Math.max(1, part - 1)
  if (!(lastActivity >= olderActivity * 0.8)) return null
  if (priceDrawdownPct > lastMove) return null
  return {
    direction,
    lookback,
    lastPart,
    priceDrawdownPct,
    activityRatio: olderActivity > 0 ? lastActivity / olderActivity : lastActivity,
    prehistoricRatio: lastRate / olderRate,
  }
}
