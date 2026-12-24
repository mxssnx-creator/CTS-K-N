/**
 * The engine's Signal indication replayed on one venue's 1-minute bars.
 *
 * Entry: evaluateSignalCandles (lib/signal-indication.ts) on the last `candleLimit` completed bars, the
 * same scoring, stop (ATR x multiplier + cost floor, clamped), take-profit (reward/risk, momentum target)
 * and strength/confidence gates as live. Every established source reads 1-minute candles; on one tape they
 * all score the same candles, so the consensus is that one evaluation with full agreement. Disagreement
 * between venues is not simulated.
 *
 * Exit, per later bar: the stop, then the take-profit (unless trailing-only), from the bar's range; then the
 * engine's dynamic trailing tick (calculateSignalTrailingTick) at the bar close; max hold at the deadline.
 *
 * One position per config and direction at a time. Each config in the grid is its own configuration.
 */
import {
  DEFAULT_SIGNAL_INDICATION_SETTINGS,
  evaluateSignalCandles,
  normalizeSignalIndicationSettings,
  type SignalIndicationSettings,
} from "../signal-indication"
import { ALL_SIGNAL_SOURCE_DEFINITIONS, type SignalSourceDefinition } from "../signal-source-registry"
import { DEFAULT_POSITION_HOLD_MS } from "../position-hold-time"
import { signalConfigurationTrailingProfile, type SignalTradeConfiguration } from "../signal-config-matrix"
import { buildSignalTrailingProfile, calculateSignalTrailingTick } from "../signal-trailing"

export interface SignalCandle { timestamp: number; open: number; high: number; low: number; close: number; volume: number }

export interface SignalReplayConfig {
  id: string
  stopLossAtrMultiplier: number
  takeProfitRewardRisk: number
  minimumStrength: number
  minimumConfidence: number
  exit: "bracket" | "trailing" | "trailing_only"
}

export interface SignalReplayClose {
  config: string
  direction: "long" | "short"
  entryTime: number
  exitTime: number
  netPct: number
  reason: "stop_loss" | "take_profit" | "trailing" | "max_hold"
  stopLossPct: number
  takeProfitPct: number
}

/** The engine defaults as one config. */
export function defaultSignalReplayConfig(settings: SignalIndicationSettings = DEFAULT_SIGNAL_INDICATION_SETTINGS): SignalReplayConfig {
  return {
    id: "default",
    stopLossAtrMultiplier: settings.stopLossAtrMultiplier,
    takeProfitRewardRisk: settings.takeProfitRewardRisk,
    minimumStrength: settings.minimumStrength,
    minimumConfidence: settings.minimumConfidence,
    exit: settings.trailingOnly ? "trailing_only" : settings.trailingEnabled ? "trailing" : "bracket",
  }
}

/** Grid around the engine defaults: stop multiplier, reward/risk, strength, confidence and exit. */
export function signalReplayGrid(): SignalReplayConfig[] {
  const out: SignalReplayConfig[] = []
  for (const stopLossAtrMultiplier of [0.85, 1.2, 1.6])
    for (const takeProfitRewardRisk of [1.2, 1.8, 2.5])
      for (const minimumStrength of [0.2, 0.35, 0.5])
        for (const minimumConfidence of [0.6, 0.7])
          for (const exit of ["bracket", "trailing", "trailing_only"] as const)
            out.push({
              id: `a${stopLossAtrMultiplier}_rr${takeProfitRewardRisk}_s${minimumStrength}_c${minimumConfidence}_${exit}`,
              stopLossAtrMultiplier, takeProfitRewardRisk, minimumStrength, minimumConfidence, exit,
            })
  return out
}

interface Open {
  config: SignalReplayConfig
  direction: "long" | "short"
  entryTime: number
  entryPrice: number
  stopPrice: number
  targetPrice: number
  stopLossPct: number
  takeProfitPct: number
  deadline: number
  trail: { active: boolean; anchor: number; stopRangeRatio: number }
  trailed: boolean
}

export function replaySignalConfigs(input: {
  candles: readonly SignalCandle[]
  configs: readonly SignalReplayConfig[]
  positionCostPct: number
  /** Round-trip cost deducted from each close, in percent. */
  costPct: number
  rangeStartMs: number
  maxHoldMinutes?: number
  settings?: Partial<SignalIndicationSettings>
}): SignalReplayClose[] {
  const base = normalizeSignalIndicationSettings({ ...DEFAULT_SIGNAL_INDICATION_SETTINGS, ...(input.settings ?? {}) })
  const source = ALL_SIGNAL_SOURCE_DEFINITIONS.find((definition) => !definition.reversal && definition.lifecycle !== "candidate" && definition.assetClass !== "forex")
    ?? ALL_SIGNAL_SOURCE_DEFINITIONS[0]
  const profile = buildSignalTrailingProfile(base)
  const holdMs = Math.max(1, input.maxHoldMinutes ?? 240) * 60_000
  const limit = Math.max(20, base.candleLimit)
  const candles = input.candles as SignalCandle[]
  const closes: SignalReplayClose[] = []
  const open = new Map<string, Open>()
  // One evaluation per (multiplier, reward/risk) pair and bar; strength and confidence are filters on it.
  const evalKeys = [...new Set(input.configs.map((config) => `${config.stopLossAtrMultiplier}|${config.takeProfitRewardRisk}`))]
  const evalSettings = new Map(evalKeys.map((key) => {
    const [multiplier, rewardRisk] = key.split("|").map(Number)
    return [key, { ...base, stopLossAtrMultiplier: multiplier, takeProfitRewardRisk: rewardRisk, minimumStrength: 0, minimumConfidence: 0.5 }]
  }))

  const settle = (position: Open, exitTime: number, exitPrice: number, reason: SignalReplayClose["reason"]) => {
    const sign = position.direction === "long" ? 1 : -1
    closes.push({
      config: position.config.id,
      direction: position.direction,
      entryTime: position.entryTime,
      exitTime,
      netPct: (exitPrice - position.entryPrice) / position.entryPrice * 100 * sign - input.costPct,
      reason,
      stopLossPct: position.stopLossPct,
      takeProfitPct: position.takeProfitPct,
    })
  }

  for (let index = 0; index < candles.length; index++) {
    const bar = candles[index]
    const barEnd = bar.timestamp + 60_000
    for (const [key, position] of open) {
      if (bar.timestamp < position.entryTime) continue
      const long = position.direction === "long"
      if (long ? bar.low <= position.stopPrice : bar.high >= position.stopPrice) {
        const fill = long ? Math.min(bar.open, position.stopPrice) : Math.max(bar.open, position.stopPrice)
        settle(position, barEnd, fill, position.trailed ? "trailing" : "stop_loss")
        open.delete(key)
        continue
      }
      if (position.config.exit !== "trailing_only" && (long ? bar.high >= position.targetPrice : bar.low <= position.targetPrice)) {
        settle(position, barEnd, position.targetPrice, "take_profit")
        open.delete(key)
        continue
      }
      if (barEnd >= position.deadline) {
        settle(position, barEnd, bar.close, "max_hold")
        open.delete(key)
        continue
      }
      if (position.config.exit !== "bracket") {
        const tick = calculateSignalTrailingTick({
          entryPrice: position.entryPrice, currentPrice: bar.close, side: position.direction, profile,
          active: position.trail.active, anchor: position.trail.anchor, stopPrice: position.stopPrice,
          stopRangeRatio: position.trail.stopRangeRatio,
        })
        if (tick.changed) {
          position.trail = { active: tick.active, anchor: tick.anchor, stopRangeRatio: tick.stopRangeRatio }
          if (long ? tick.stopPrice > position.stopPrice : tick.stopPrice < position.stopPrice) {
            position.stopPrice = tick.stopPrice
            position.trailed = true
          }
        }
      }
    }
    if (barEnd < input.rangeStartMs || index + 1 < limit) continue
    const window = candles.slice(index + 1 - limit, index + 1)
    for (const evalKey of evalKeys) {
      const evaluation = evaluateSignalCandles({ source, candles: window, settings: evalSettings.get(evalKey)!, positionCostPct: input.positionCostPct })
      if (!evaluation) continue
      for (const config of input.configs) {
        if (`${config.stopLossAtrMultiplier}|${config.takeProfitRewardRisk}` !== evalKey) continue
        if (evaluation.strength < config.minimumStrength || evaluation.confidence < config.minimumConfidence) continue
        const key = `${config.id}|${evaluation.direction}`
        if (open.has(key)) continue
        const long = evaluation.direction === "long"
        open.set(key, {
          config,
          direction: evaluation.direction,
          entryTime: barEnd,
          entryPrice: bar.close,
          stopPrice: bar.close * (1 + (long ? -1 : 1) * evaluation.stopLossPct / 100),
          targetPrice: bar.close * (1 + (long ? 1 : -1) * evaluation.takeProfitPct / 100),
          stopLossPct: evaluation.stopLossPct,
          takeProfitPct: evaluation.takeProfitPct,
          deadline: barEnd + holdMs,
          trail: { active: false, anchor: 0, stopRangeRatio: 0 },
          trailed: false,
        })
      }
    }
  }
  return closes
}

/**
 * The engine's Signal configuration matrix (lib/signal-config-matrix.ts) on one tape, per source.
 *
 * Entry: evaluateSignalCandles with the engine settings for each source in `sources` (the established
 * evaluation and every reversal tactic score differently, so each is its own source). Exit: the config's own
 * take-profit and stop-loss in percent of entry, and for a trailing config the engine's dynamic trailing tick
 * with the config's distance as the minimum stop (signalConfigurationTrailingProfile). One position per
 * source, config and direction at a time.
 */
export interface SignalMatrixClose {
  source: string
  config: string
  direction: "long" | "short"
  entryTime: number
  exitTime: number
  netPct: number
  reason: SignalReplayClose["reason"]
}

export function replaySignalMatrix(input: {
  candles: readonly SignalCandle[]
  configs: readonly SignalTradeConfiguration[]
  sources: readonly SignalSourceDefinition[]
  positionCostPct: number
  costPct: number
  rangeStartMs: number
  /** Default: 240, the engine's default. */
  maxHoldMinutes?: number
  /** Hold by target, in minutes. Wins over `maxHoldMinutes`. */
  holdMinutesOf?: (takeProfitPct: number) => number | undefined
  /** What the engine trades for a configuration (deriveProtectionFromSignalRisk). Default: the configuration's own numbers. */
  bracketOf?: (config: SignalTradeConfiguration) => { takeProfitPct: number; stopLossPct: number }
  settings?: Partial<SignalIndicationSettings>
}): SignalMatrixClose[] {
  const settings = normalizeSignalIndicationSettings({ ...DEFAULT_SIGNAL_INDICATION_SETTINGS, ...(input.settings ?? {}) })
  const brackets = input.configs.map((config) => {
    const { takeProfitPct, stopLossPct } = input.bracketOf?.(config) ?? config
    const minutes = input.holdMinutesOf?.(takeProfitPct) ?? input.maxHoldMinutes ?? DEFAULT_POSITION_HOLD_MS / 60_000
    const holdMs = Math.max(1, minutes) * 60_000
    return { takeProfitPct, stopLossPct, holdMs }
  })
  const limit = Math.max(20, settings.candleLimit)
  const candles = input.candles as SignalCandle[]
  const profiles = input.configs.map((config) => signalConfigurationTrailingProfile(config, {
    startPct: settings.trailingStartPct,
    positiveMoveRatio: settings.trailingPositiveMoveRatio,
    updateStopRangeRatio: settings.trailingUpdateStopRangeRatio,
  }))
  type MatrixOpen = { source: string; config: number; direction: "long" | "short"; entryTime: number; entryPrice: number; stopPrice: number; targetPrice: number; deadline: number; trail: { active: boolean; anchor: number; stopRangeRatio: number }; trailed: boolean }
  const open = new Map<string, MatrixOpen>()
  const closes: SignalMatrixClose[] = []
  const settle = (position: MatrixOpen, exitTime: number, exitPrice: number, reason: SignalReplayClose["reason"]) => {
    const sign = position.direction === "long" ? 1 : -1
    closes.push({
      source: position.source,
      config: input.configs[position.config].id,
      direction: position.direction,
      entryTime: position.entryTime,
      exitTime,
      netPct: (exitPrice - position.entryPrice) / position.entryPrice * 100 * sign - input.costPct,
      reason,
    })
  }
  for (let index = 0; index < candles.length; index++) {
    const bar = candles[index]
    const barEnd = bar.timestamp + 60_000
    for (const [key, position] of open) {
      if (bar.timestamp < position.entryTime) continue
      const long = position.direction === "long"
      if (long ? bar.low <= position.stopPrice : bar.high >= position.stopPrice) {
        settle(position, barEnd, long ? Math.min(bar.open, position.stopPrice) : Math.max(bar.open, position.stopPrice), position.trailed ? "trailing" : "stop_loss")
        open.delete(key)
        continue
      }
      if (long ? bar.high >= position.targetPrice : bar.low <= position.targetPrice) {
        settle(position, barEnd, position.targetPrice, "take_profit")
        open.delete(key)
        continue
      }
      if (barEnd >= position.deadline) {
        settle(position, barEnd, bar.close, "max_hold")
        open.delete(key)
        continue
      }
      const profile = profiles[position.config]
      if (profile) {
        const tick = calculateSignalTrailingTick({
          entryPrice: position.entryPrice, currentPrice: bar.close, side: position.direction, profile,
          active: position.trail.active, anchor: position.trail.anchor, stopPrice: position.stopPrice,
          stopRangeRatio: position.trail.stopRangeRatio,
        })
        if (tick.changed) {
          position.trail = { active: tick.active, anchor: tick.anchor, stopRangeRatio: tick.stopRangeRatio }
          if (long ? tick.stopPrice > position.stopPrice : tick.stopPrice < position.stopPrice) {
            position.stopPrice = tick.stopPrice
            position.trailed = true
          }
        }
      }
    }
    if (barEnd < input.rangeStartMs || index + 1 < limit) continue
    const window = candles.slice(index + 1 - limit, index + 1)
    for (const source of input.sources) {
      const evaluation = evaluateSignalCandles({ source, candles: window, settings, positionCostPct: input.positionCostPct })
      if (!evaluation) continue
      const long = evaluation.direction === "long"
      for (let c = 0; c < input.configs.length; c++) {
        const key = `${source.id}|${c}|${evaluation.direction}`
        if (open.has(key)) continue
        const bracket = brackets[c]
        open.set(key, {
          source: source.id,
          config: c,
          direction: evaluation.direction,
          entryTime: barEnd,
          entryPrice: bar.close,
          stopPrice: bar.close * (1 + (long ? -1 : 1) * bracket.stopLossPct / 100),
          targetPrice: bar.close * (1 + (long ? 1 : -1) * bracket.takeProfitPct / 100),
          deadline: barEnd + bracket.holdMs,
          trail: { active: false, anchor: 0, stopRangeRatio: 0 },
          trailed: false,
        })
      }
    }
  }
  return closes
}

/** The sources a single tape can tell apart: the established evaluation and each reversal tactic. */
export function distinctSignalSources(): SignalSourceDefinition[] {
  const base = ALL_SIGNAL_SOURCE_DEFINITIONS.find((definition) => !definition.reversal && definition.lifecycle !== "candidate" && definition.assetClass !== "forex")
  const reversal = ALL_SIGNAL_SOURCE_DEFINITIONS.filter((definition) => definition.reversal)
  return [...(base ? [{ ...base, id: "established" }] : []), ...reversal]
}
