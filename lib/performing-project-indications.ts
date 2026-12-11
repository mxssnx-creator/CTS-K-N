/**
 * Indications kept from the other CTS projects because a recorded book
 * cleared profit factor 1 with at least eight closes. Micro, minimum and
 * short continuations are the range family. These six are the Short
 * trend-breakout profiles from that project's own breadth scores. A side
 * that was not the measured side is not emitted.
 */
export interface PerformingProjectIndication {
  project: "cts-trend-breakout"
  id: string
  range: "short"
  side: "short"
  pf: number
  closes: number
}

export const PERFORMING_PROJECT_INDICATIONS: readonly PerformingProjectIndication[] = [
  { project: "cts-trend-breakout", id: "breakout/10/1+5/recent-return", range: "short", side: "short", pf: 1.986, closes: 8 },
  { project: "cts-trend-breakout", id: "trend/40/1/drawdown-recovery-strict", range: "short", side: "short", pf: 1.974, closes: 10 },
  { project: "cts-trend-breakout", id: "breakout/10/5+15/plain", range: "short", side: "short", pf: 1.457, closes: 10 },
  { project: "cts-trend-breakout", id: "trend/10/5+15+30/efficiency-strict", range: "short", side: "short", pf: 1.265, closes: 12 },
  { project: "cts-trend-breakout", id: "breakout/20/1/recent-activity", range: "short", side: "short", pf: 1.225, closes: 10 },
  { project: "cts-trend-breakout", id: "trend/10/5+15/efficiency-strict", range: "short", side: "short", pf: 1.02, closes: 9 },
]

export interface MinuteCandle {
  t: number
  o: number
  h: number
  l: number
  c: number
  v?: number
}

export interface PerformingSignal {
  id: string
  project: PerformingProjectIndication["project"]
  direction: "long" | "short"
  range: "short"
}

/** Current bar only, and only when the minutes are a real 1-minute tape. */
export async function currentPerformingSignals(candles: readonly MinuteCandle[]): Promise<PerformingSignal[]> {
  if (candles.length < 40) return []
  for (let index = 1; index < candles.length; index++) {
    if (candles[index].t - candles[index - 1].t !== 60_000) return []
  }
  const mod = await import("../shared/cts-trend-breakout/signals.mjs") as {
    signalProfile: (id: string) => unknown
    observeMinute: (state: object, bar: { timestamp: number; open: number; high: number; low: number; close: number; volume: number }) => void
    directionFor: (state: object, profile: unknown) => number
  }
  const state = {}
  for (const candle of candles) {
    if (!(candle.c > 0)) continue
    mod.observeMinute(state, {
      timestamp: candle.t,
      open: candle.o > 0 ? candle.o : candle.c,
      high: candle.h > 0 ? candle.h : candle.c,
      low: candle.l > 0 ? candle.l : candle.c,
      close: candle.c,
      volume: candle.v && candle.v > 0 ? candle.v : 0,
    })
  }
  const out: PerformingSignal[] = []
  for (const item of PERFORMING_PROJECT_INDICATIONS) {
    const profile = mod.signalProfile(item.id)
    if (!profile) continue
    const side = mod.directionFor(state, profile)
    if (side === 0) continue
    const direction = side > 0 ? "long" : "short"
    if (direction !== item.side) continue
    out.push({ id: item.id, project: item.project, direction, range: item.range })
  }
  return out
}
