/**
 * Signal distance ranges and the exit configs that are allowed to run.
 *
 * Short, medium and long each have their own strategy coordination range.
 * A signal needs N independent lookbacks to agree. Fixed trailing keeps the
 * stop the same distance it had at entry. Dynamic trailing sets that
 * distance to a ratio of the favorable peak (0.2 = 20%).
 */

export type SignalDistance = "short" | "medium" | "long"
export type SignalExitMode = "bracket" | "trailing" | "trailing_only"
export type SignalTrailStyle = "fixed" | "dynamic"

export interface SignalRangeConfig {
  id: string
  distance: SignalDistance
  exitMode: SignalExitMode
  trailStyle: SignalTrailStyle
  /** Dynamic only. 0.2 means the stop sits 20% of the peak move behind price. */
  trailRatio: number
  takeProfitPct: number
  stopLossPct: number
  holdBars: number
  sourcesRequired: number
}

export interface SignalRangeResult {
  config: SignalRangeConfig
  trades: number
  signalsPerDay: number
  profitFactor: number
  drawdown: number
  chopTrades: number
}

export const SIGNAL_AUTO_PF_SAMPLES = 24
export const SIGNAL_AUTO_PF_PAUSE = 12
export const SIGNAL_MIN_PF = 1.25
export const SIGNAL_MIN_PER_DAY = 1
export const SIGNAL_TRAIL_RATIOS = [0.2, 0.4] as const

const DISTANCE = {
  short: { span: 8, takeProfitPct: 0.45, stopLossPct: 0.9, holdBars: 16 },
  medium: { span: 24, takeProfitPct: 0.9, stopLossPct: 1.6, holdBars: 48 },
  long: { span: 32, takeProfitPct: 1.2, stopLossPct: 2.2, holdBars: 36 },
} as const

const LOOKBACKS = [4, 8, 16] as const

export function signalCoordinationRange(distance: SignalDistance): string {
  return `signal-${distance}`
}

export function signalDistanceForStop(stopLossPct: number): SignalDistance {
  if (!(stopLossPct > 0) || stopLossPct < 1.2) return "short"
  if (stopLossPct < 2) return "medium"
  return "long"
}

export function buildSignalRangeConfigs(sourcesRequired = 2): SignalRangeConfig[] {
  const configs: SignalRangeConfig[] = []
  for (const distance of ["short", "medium", "long"] as const) {
    const base = DISTANCE[distance]
    configs.push({
      id: `${distance}:bracket`,
      distance,
      exitMode: "bracket",
      trailStyle: "fixed",
      trailRatio: 0,
      ...base,
      sourcesRequired,
    })
    for (const trailStyle of ["fixed", "dynamic"] as const) {
      for (const trailRatio of trailStyle === "fixed" ? [0] : SIGNAL_TRAIL_RATIOS) {
        for (const exitMode of ["trailing", "trailing_only"] as const) {
          configs.push({
            id: `${distance}:${exitMode}:${trailStyle}:${trailRatio}`,
            distance,
            exitMode,
            trailStyle,
            trailRatio,
            ...base,
            sourcesRequired,
          })
        }
      }
    }
  }
  return configs
}

function agrees(closes: readonly number[], index: number, lookback: number): "long" | "short" | null {
  if (index < lookback) return null
  const last = closes[index]
  const previous = closes[index - 1]
  const older = closes[index - 2]
  const origin = closes[index - lookback]
  if (!(last > 0) || !(origin > 0)) return null
  const up = last > previous && previous > older
  const down = last < previous && previous < older
  if (!up && !down) return null
  const sign = up ? 1 : -1
  const span = (last - origin) / origin * 100 * sign
  return span >= 0.12 ? (up ? "long" : "short") : null
}

/** At least `needed` lookbacks must name the same direction. */
export function dominatedDirection(closes: readonly number[], index: number, needed: number): "long" | "short" | null {
  let long = 0
  let short = 0
  for (const lookback of LOOKBACKS) {
    const vote = agrees(closes, index, lookback)
    if (vote === "long") long += 1
    else if (vote === "short") short += 1
  }
  if (long >= needed && long > short) return "long"
  if (short >= needed && short > long) return "short"
  return null
}

/** The config's own exit (stop, take-profit unless trailing-only, trailing) on closes, net of 0.08 % cost. */
export function signalRangeExitPnl(...args: Parameters<typeof signalRangeExit>): number | null {
  return signalRangeExit(...args)?.pnl ?? null
}

/** The same exit with its bar. A tape that ends before the hold does is marked at its last close. */
export function signalRangeExit(closes: readonly number[], index: number, direction: "long" | "short", config: SignalRangeConfig): { pnl: number; exitIndex: number } | null {
  const entry = closes[index]
  if (!(entry > 0) || index + 2 >= closes.length) return null
  const sign = direction === "long" ? 1 : -1
  const last = Math.min(closes.length - 1, index + config.holdBars)
  let peak = 0
  let stop = config.stopLossPct
  for (let step = 1; step <= last - index; step++) {
    const move = (closes[index + step] - entry) / entry * 100 * sign
    if (move <= -stop) return { pnl: -stop - 0.08, exitIndex: index + step }
    if (config.exitMode !== "trailing_only" && move >= config.takeProfitPct) return { pnl: config.takeProfitPct - 0.08, exitIndex: index + step }
    if (move > peak) peak = move
    if (config.exitMode !== "bracket" && peak >= config.stopLossPct * 0.5) {
      const gap = config.trailStyle === "fixed"
        ? config.stopLossPct
        : Math.max(config.stopLossPct * 0.25, peak * config.trailRatio)
      stop = Math.min(stop, Math.max(0.05, peak - gap))
    }
  }
  const end = (closes[last] - entry) / entry * 100 * sign
  return { pnl: end - 0.08, exitIndex: last }
}

export function scoreSignalConfigs(
  tapes: readonly { closes: readonly number[]; chop: boolean }[],
  barsPerDay: number,
  configs = buildSignalRangeConfigs(),
): SignalRangeResult[] {
  return configs.map((config) => {
    let wins = 0
    let losses = 0
    let trades = 0
    let chopTrades = 0
    let equity = 0
    let peak = 0
    let drawdown = 0
    const span = DISTANCE[config.distance].span
    for (const tape of tapes) {
      let busy = 0
      for (let index = span + 2; index < tape.closes.length - 2; index++) {
        if (index < busy) continue
        const direction = dominatedDirection(tape.closes, index, config.sourcesRequired)
        if (!direction) continue
        const origin = tape.closes[index - span]
        const move = origin > 0 ? (tape.closes[index] - origin) / origin * 100 * (direction === "long" ? 1 : -1) : 0
        if (move < config.stopLossPct * 0.35) continue
        const pnl = signalRangeExitPnl(tape.closes, index, direction, config)
        if (pnl === null) continue
        trades += 1
        if (tape.chop) chopTrades += 1
        if (pnl > 0) wins += pnl
        else losses += -pnl
        equity += pnl
        peak = Math.max(peak, equity)
        drawdown = Math.max(drawdown, peak - equity)
        busy = index + config.holdBars
      }
    }
    const days = tapes.reduce((sum, tape) => sum + tape.closes.length / barsPerDay, 0)
    return {
      config,
      trades,
      signalsPerDay: days > 0 ? trades / days : 0,
      profitFactor: losses > 0 ? wins / losses : wins > 0 ? Infinity : 0,
      drawdown,
      chopTrades,
    }
  })
}

/** Kept only when the book is frequent enough, profitable, and not chop-heavy. */
export function performingSignalConfigs(results: readonly SignalRangeResult[]): SignalRangeConfig[] {
  return results
    .filter((result) => result.signalsPerDay >= SIGNAL_MIN_PER_DAY
      && result.profitFactor > SIGNAL_MIN_PF
      && result.drawdown < 12
      && result.chopTrades * 4 < result.trades)
    .map((result) => result.config)
}

export function signalAutoPfReady(samples: number, samplesSinceCalc: number, paused: boolean): boolean {
  if (samples < SIGNAL_AUTO_PF_SAMPLES) return false
  return !paused || samplesSinceCalc >= SIGNAL_AUTO_PF_PAUSE
}
