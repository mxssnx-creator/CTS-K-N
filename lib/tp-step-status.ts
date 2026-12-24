import { normalizeStageAutoPfRatio } from "@/lib/disjoint-last-n"
import type { EngineTimings } from "@/lib/engine-timings"
import { defaultPauseChoice, normalizeOptimalPauseSettings, resolvePauseDistance, resolvePauseSeconds, type PauseChoice } from "@/lib/indication-optimal-pause"
import { getLiveProofGateDecision, normalizeLiveProofGateEnabled, normalizeLiveRegimeGuardSettings, type LiveRegimeGuardDecision } from "@/lib/live-regime-guard"
import { TAKE_PROFIT_STEP_MARKET_PERCENT, stageThresholdsFromTakeProfit, type MainTradeStage } from "@/lib/main-trade-profit-factor"
import { HOLD_MINUTE_MS, positionHoldCapMs } from "@/lib/position-hold-time"
import { rangeClass } from "@/lib/short-range-exits"
import { simulatedCloseCostPercent } from "@/lib/trading-round-trip-cost"
import { AUTO_PF_RAISE_PER_RATIO } from "@/shared/cts-lastn/blocks"

export const TP_STEPS_SHOWN = 18
/** Signal brackets reach about 6 %. Steps above 18 are listed only when they have closes. */
export const TP_STEP_MAX = 60

export interface TpStepSide {
  /** Real orders of this step and side are allowed now. */
  open: boolean
  /** Null without a gain or a loss. Infinite without a loss is sent as null with `noLoss`. */
  profitFactor: number | null
  noLoss: boolean
  closes: number
  reason: string
}

export interface TpStepRow {
  step: number
  takeProfitPct: number
  range: string
  coversCost: boolean
  floors: Record<MainTradeStage, number>
  holdMinutes: number
  pauseWon: PauseChoice
  pauseLost: PauseChoice
  long: TpStepSide
  short: TpStepSide
}

export interface TpStepReport {
  connectionId: string
  costPct: number
  autoPfRatio: number
  /** The most the auto PF adds to a floor at this ratio. */
  maxRaise: number
  proofGateEnabled: boolean
  minPf: number
  minCloses: number
  rows: TpStepRow[]
}

const round = (value: number, digits = 4) => Number(value.toFixed(digits))

/** Same rule and order of checks as the dispatch in live-stage. */
function side(decision: LiveRegimeGuardDecision, targetPct: number, costPct: number): TpStepSide {
  const pf = decision.profitFactor
  const covered = targetPct > costPct
  return {
    open: covered && !decision.paused,
    profitFactor: pf !== null && Number.isFinite(pf) ? round(pf) : null,
    noLoss: pf === Number.POSITIVE_INFINITY,
    closes: decision.samples,
    reason: covered ? decision.reason : `target ${targetPct}% does not cover the round-trip cost ${round(costPct, 3)}%`,
  }
}

/** Floors, hold, pause and proof-gate state per TP step and side, from the settings and rings the engine uses. */
export async function readTpStepReport(input: {
  connectionId: string
  /** App settings with the saved connection settings on top: what the stages evaluate with. */
  settings: Record<string, unknown>
  /** What the dispatch reads the guard and gate from. Default: `settings`. */
  gateSettings?: Record<string, unknown>
  positionCostPct?: number
  timings: EngineTimings
}): Promise<TpStepReport> {
  const { connectionId, settings, timings } = input
  const guard = normalizeLiveRegimeGuardSettings(input.gateSettings ?? settings)
  const gateEnabled = normalizeLiveProofGateEnabled(input.gateSettings ?? settings)
  const pause = normalizeOptimalPauseSettings(settings)
  const costPct = simulatedCloseCostPercent(input.positionCostPct)
  const ratio = normalizeStageAutoPfRatio(settings.strategyAutoPfRatio)
  const pauseFor = (outcome: "win" | "loss", takeProfitPct: number): PauseChoice => {
    const base = defaultPauseChoice(pause, outcome)
    return {
      seconds: pause.enabled ? resolvePauseSeconds({ baseSeconds: base.seconds, takeProfitPct, outcome }) : 0,
      distancePct: pause.enabled
        ? round(resolvePauseDistance({ baseDistancePct: base.distancePct, takeProfitPct, interference: pause.interference, outcome }))
        : 0,
    }
  }
  const rows = await Promise.all(Array.from({ length: TP_STEP_MAX }, async (_, index): Promise<TpStepRow | null> => {
    const step = index + 1
    const takeProfitPct = round(step * TAKE_PROFIT_STEP_MARKET_PERCENT)
    // The record is read with the gate on, so the closes stay visible while it is switched off.
    const [long, short] = await Promise.all((["long", "short"] as const).map(async (direction) => {
      const measured = await getLiveProofGateDecision(connectionId, `${direction}:${step}`, guard, true)
      return side(gateEnabled ? measured : { ...measured, paused: false, reason: `proof gate off; ${measured.reason}` }, takeProfitPct, costPct)
    }))
    if (step > TP_STEPS_SHOWN && long.closes + short.closes === 0) return null
    return {
      step,
      takeProfitPct,
      range: rangeClass(takeProfitPct, TAKE_PROFIT_STEP_MARKET_PERCENT),
      coversCost: takeProfitPct > costPct,
      floors: stageThresholdsFromTakeProfit(
        takeProfitPct,
        settings.baseTpPfFactor ?? settings.base_tp_pf_factor,
        settings.stagePfIncreaseFactor ?? settings.stage_pf_increase_factor,
      ),
      holdMinutes: positionHoldCapMs(timings, "signals", takeProfitPct) / HOLD_MINUTE_MS,
      pauseWon: pauseFor("win", takeProfitPct),
      pauseLost: pauseFor("loss", takeProfitPct),
      long,
      short,
    }
  }))
  return {
    connectionId,
    costPct: round(costPct),
    autoPfRatio: ratio,
    maxRaise: round(AUTO_PF_RAISE_PER_RATIO * ratio),
    proofGateEnabled: gateEnabled,
    minPf: guard.minPf,
    minCloses: Math.min(guard.window, guard.minSamples),
    rows: rows.filter((row): row is TpStepRow => row !== null),
  }
}
