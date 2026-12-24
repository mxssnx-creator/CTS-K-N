import { isTruthyFlag } from "@/lib/boolean-utils"
import { normalizeMainTradeStagePfRatio } from "@/lib/main-trade-profit-factor"
import {
  PRESET_DEFAULT_INDICATION_RANGES,
  PRESET_DEFAULT_INDICATION_TYPES,
  PRESET_DEFAULT_MIN_PF_RATIO,
  PRESET_DEFAULT_STRATEGY_TYPES,
  PRESET_DEFAULT_TAKE_PROFIT_STEPS,
  presetNumberList,
  presetStringList,
} from "@/lib/preset-crud-defaults"

/** Stored presets keep every column as a string; these are the typed defaults. */
export const PRESET_NUMBER_LIST_DEFAULTS = {
  indication_ranges: PRESET_DEFAULT_INDICATION_RANGES,
  takeprofit_steps: PRESET_DEFAULT_TAKE_PROFIT_STEPS,
  stoploss_ratios: [0.25, 0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0, 2.25, 2.5],
  trail_starts: [0.3, 0.6, 1.0],
  trail_stops: [0.1, 0.2, 0.3],
  last_positions_counts: [3, 4, 5, 6, 8, 12, 25],
  main_positions_count: [1, 2, 3, 4, 5],
  block_sizes: [2, 4, 6, 8],
  block_adjustment_ratios: [0.5, 1.0, 1.5, 2.0],
  dca_levels: [3, 5, 7],
} as const

const NUMBER_DEFAULTS = { min_win_rate: 0, max_drawdown: 50, backtest_period_days: 30 } as const

const FLAGS = [
  "trailing_enabled",
  "block_adjustment_enabled",
  "dca_adjustment_enabled",
  "backtest_enabled",
  "is_active",
  "is_predefined",
] as const

export function normalizePresetVolumeFactors(value: unknown): number[] {
  const factors = presetNumberList(value, [1, 1.5, 2]).map((factor) => Math.max(0.1, Math.min(10, factor)))
  return [...new Set(factors)]
}

/** One stored preset row with its lists, numbers and flags as real values. */
export function parsePresetRow(row: Record<string, any>): Record<string, any> {
  const parsed: Record<string, any> = {
    ...row,
    indication_types: presetStringList(row.indication_types, PRESET_DEFAULT_INDICATION_TYPES),
    strategy_types: presetStringList(row.strategy_types, PRESET_DEFAULT_STRATEGY_TYPES),
    volume_factors: normalizePresetVolumeFactors(row.volume_factors),
    min_profit_factor: normalizeMainTradeStagePfRatio("base", row.min_profit_factor ?? PRESET_DEFAULT_MIN_PF_RATIO),
  }
  for (const [field, fallback] of Object.entries(PRESET_NUMBER_LIST_DEFAULTS)) {
    parsed[field] = presetNumberList(row[field], fallback)
  }
  for (const [field, fallback] of Object.entries(NUMBER_DEFAULTS)) {
    const value = Number(row[field] ?? fallback)
    parsed[field] = Number.isFinite(value) ? value : fallback
  }
  for (const field of FLAGS) parsed[field] = isTruthyFlag(row[field])
  return parsed
}
