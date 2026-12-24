"use client"
import {BlockPolicyFields} from "@/shared/cts-lastn/fields"
import {
  LAST_N_STAGES,
  baseLongChoices,
  defaultStageLastNGrid,
  ensureProcessingStageLastN,
  lanePoliciesForParent,
  normalizeLastNMaxChildren,
  normalizeStageAutoPfRatio,
  stageBlockPolicies,
  stageLastNChoices,
  stageLongMode,
  type LastNStage,
  type StageBlockPolicy,
  type StageCountOption,
} from "@/lib/disjoint-last-n"
import { AUTO_PF_RECALC_SAMPLES_MAX, AUTO_PF_RECALC_SAMPLES_MIN, DEFAULT_AUTO_PF_RECALC_SAMPLES, normalizeAutoPfRecalcSamples } from "@/lib/auto-pf-cache"
import { DEFAULT_OVERALL_PF_MIN_SAMPLES, OVERALL_PF_MIN_SAMPLES_MAX, OVERALL_PF_MIN_SAMPLES_MIN, normalizeOverallPfMinSamples } from "@/shared/cts-lastn/blocks"
import { DEFAULT_LIVE_EXPOSURE_CAPS, LIVE_EXPOSURE_CAP_RANGE, normalizeLiveExposureCaps } from "@/lib/live-exposure-caps"
import { type Polarity } from "@/shared/cts-lastn/blocks"
import {VolumeRatioSliders} from "@/shared/cts-volume/sliders.tsx"
import { STRATEGY_PROCESSING_RANGES, normalizeStrategyProcessingByRange, resolveTrailingSwitch } from "@/lib/strategy-execution-policy"

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { normalizeLiveProofGateEnabled, normalizeLiveRegimeGuardSettings } from "@/lib/live-regime-guard-settings"
import { LANE_JOIN_CONFIRM_SECONDS_MAX, normalizeLaneJoinConfirmSeconds } from "@/lib/stage-lane-open-entries"
import { AXIS_MIN_PROFIT_FACTOR_MAX, AXIS_MIN_PROFIT_FACTOR_MIN, AXIS_MIN_PROFIT_FACTOR_STEP, normalizeAxisMinProfitFactor, normalizeAxisPerformingOnly } from "@/lib/axis-performing"
import { Label } from "@/components/ui/label"
import { Separator } from "@/components/ui/separator"
import { Slider } from "@/components/ui/slider"
import { Switch } from "@/components/ui/switch"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import AutoIndicationSettings from "@/components/settings/auto-indication-settings"
import MultiTrailingSettings from "@/components/settings/strategy/multi-trailing-settings"
import { DirectTradeSettings } from "@/components/settings/direct-trade-settings"
import { useState } from "react"
import { DEFAULT_DCA_PROFILE } from "@/lib/dca-strategy"
import { PRESET_INDICATOR_TYPES } from "@/lib/preset-optimizer"
import { calculateBlockVolumeMultiplier } from "@/lib/block-count-state"
import { parseStoredBoolean } from "@/lib/trailing-settings"
import { liveConfigLossPolicy } from "@/lib/live-config-loss-policy"
import {
  DEFAULT_MIN_STOP_LOSS_PCT,
  DEFAULT_MIN_TRAILING_STOP_DISTANCE_PCT,
  PROTECTION_FLOOR_MAX_PCT,
  PROTECTION_FLOOR_MIN_PCT,
  normalizeProtectionFloorPct,
} from "@/lib/protection-floors"
import {
  DEFAULT_LIVE_OUTCOME_MIN_CLOSES,
  LIVE_OUTCOME_MIN_CLOSES_MAX,
  LIVE_OUTCOME_MIN_CLOSES_MIN,
  normalizeLiveOutcomeMinCloses,
} from "@/lib/live-outcome-settings"
import {
  BASE_TP_PF_FACTOR_MIN,
  BASE_TP_PF_FACTOR_MAX,
  BASE_TP_PF_FACTOR_STEP,
  STAGE_PF_INCREASE_FACTOR_MIN,
  STAGE_PF_INCREASE_FACTOR_MAX,
  STAGE_PF_INCREASE_FACTOR_STEP,
  stageThresholdsFromTakeProfit,
  takeProfitStepsToMarketPercent,
  formatStagePf,
  normalizeBaseTpPfFactor,
  normalizeStagePfIncreaseFactor,
} from "@/lib/main-trade-profit-factor"
import { REALIZED_PROFIT_FACTOR_MIN_DEFAULT } from "@/lib/profit-factor-defaults"
import { DEFAULT_TAKE_PROFIT_POSITION_COST_RATIO } from "@/lib/position-cost"
import {
  POS_COUNT_VOLUME_RATIO_DEFAULT,
  POS_COUNT_VOLUME_RATIO_MAX,
  POS_COUNT_VOLUME_RATIO_MIN,
  POS_COUNT_VOLUME_RATIO_STEP,
  posCountVolumeRatioToSetMultiplier,
} from "@/lib/pos-count-volume-ratio"
import {
  STRATEGY_INDICATION_TYPES,
  normalizeStrategyIndicationVariantPolicy,
  strategyIndicationVariantSettingKey,
} from "@/lib/strategy-indication-policy"

interface StrategyTabProps {
  settings: any
  handleSettingChange: (key: string, value: any) => void
}

function PresetOptimizerSlider({
  label,
  value,
  min,
  max,
  step,
  onChange,
  suffix = "",
}: {
  label: string
  value: number
  min: number
  max: number
  step: number
  onChange: (value: number) => void
  suffix?: string
}) {
  const digits = step < 1 ? (step < 0.1 ? 2 : 1) : 0
  return (
    <div className="space-y-2">
      <div className="flex justify-between gap-2">
        <Label className="text-xs">{label}</Label>
        <span className="text-xs tabular-nums text-muted-foreground">{value.toFixed(digits)}{suffix}</span>
      </div>
      <Slider min={min} max={max} step={step} value={[value]} onValueChange={([next]) => onChange(next)} />
    </div>
  )
}

const SHORT_COUNT_CHOICES = [0, 4, 6, 8, 9, 10, 12, 15, 16, 20, 24]
const LAST_COUNT_CHOICES = [0, 1, 2, 3, 4, 5]

/** Short or Last choices as explicit (count, condition) pairs; a count of 0 omits the block. */
function countOptionsOf(counts: number[], conditions: Polarity[], options?: StageCountOption[]): StageCountOption[] {
  if (options) return options
  return counts.flatMap(count => (count === 0 ? ["positive" as Polarity] : conditions).map(polarity => ({ count, polarity })))
}

function CountOptionToggles({ label, ariaPrefix, choices, options, onChange }: {
  label: string
  ariaPrefix: string
  choices: number[]
  options: StageCountOption[]
  onChange: (options: StageCountOption[]) => void
}) {
  const has = (count: number, polarity: Polarity) => options.some(option => option.count === count && option.polarity === polarity)
  const counts = [...new Set([...choices, ...options.map(option => option.count)])].sort((a, b) => a - b)
  const toggle = (count: number, polarity: Polarity) => {
    const next = has(count, polarity)
      ? options.filter(option => !(option.count === count && option.polarity === polarity))
      : [...options, { count, polarity }]
    if (next.length) onChange(next)
  }
  return (
    <fieldset className="grid gap-1 text-sm">
      <legend>{label}</legend>
      <div className="flex flex-wrap gap-1">
        {counts.flatMap(count => (count === 0 ? ["positive" as Polarity] : ["positive", "negative"] as Polarity[]).map(polarity => (
          <label key={`${count}-${polarity}`} className="flex items-center gap-1 rounded-md border px-2 py-1 text-xs">
            <input type="checkbox" checked={has(count, polarity)} onChange={() => toggle(count, polarity)}
              aria-label={`${ariaPrefix} ${count === 0 ? "omitted" : `${count} ${polarity}`}`} />
            {count === 0 ? "Omit" : `${count} ${polarity === "positive" ? "+" : "\u2212"}`}
          </label>
        )))}
      </div>
    </fieldset>
  )
}

function LastNGridFields({ stage, policy, onChange }: {
  stage: LastNStage
  policy: StageBlockPolicy
  onChange: (value: StageBlockPolicy) => void
}) {
  const defaults = defaultStageLastNGrid()
  const grid = policy.grid
  const stageLabel = stage === "live" ? "Exec / Live" : stage
  // Main, Real and Exec / Live continue a Base lane: with Long taken from it, Long is not chosen here.
  const longFollowsBase = policy.longMode === "inherit" || policy.longMode === "both" || policy.longMode === "none"
  const longCounts = grid && !longFollowsBase && (
    <label className="grid gap-1 text-sm">
      Long closes
      <select multiple aria-label={`${stageLabel} Long choices`} size={5}
        className="rounded-md border bg-background p-1" value={grid.long.map(String)}
        onChange={event => {
          const values = Array.from(event.target.selectedOptions, option => Number(option.value))
          if (values.length) onChange({ ...policy, grid: { ...grid, long: values } })
        }}>
        {[...new Set([0, ...defaults.long, ...grid.long])].sort((a, b) => a - b).map(value => (
          <option key={value} value={value}>{value === 0 ? "Omit" : value}</option>
        ))}
      </select>
    </label>
  )
  return (
    <div className="mb-4 space-y-2">
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={Boolean(grid)} onChange={event => onChange({
          ...policy,
          grid: event.target.checked ? defaultStageLastNGrid() : undefined,
        })} />
        Evaluate independent {stageLabel} window combinations
      </label>
      {grid && <div className="grid gap-3">
        {longCounts}
        {longFollowsBase && <p className="text-xs text-muted-foreground">
          {policy.longMode === "none" ? "No Long window." : "Long follows each lane's own Base Long" + (policy.longMode === "both" ? ", or no Long." : ".")}
        </p>}
        <CountOptionToggles label="Short window (+ positive results, − negative results; Omit = no Short block)"
          ariaPrefix={`${stageLabel} Short`} choices={SHORT_COUNT_CHOICES}
          options={countOptionsOf(grid.short, grid.shortPolarity, grid.shortOptions)}
          onChange={shortOptions => onChange({ ...policy, grid: { ...grid, shortOptions } })} />
        <label className="flex items-center gap-2 text-sm">
          Short window minimum wins (0 = none)
          <input type="number" min={0} max={200} step={1} className="w-20 rounded-md border bg-background p-1"
            aria-label={`${stageLabel} Short minimum wins`} value={policy.shortMinWins ?? 0}
            onChange={event => {
              const wins = Math.max(0, Math.min(200, Math.floor(Number(event.target.value) || 0)))
              const { shortMinWins: _previous, ...rest } = policy
              onChange(wins > 0 ? { ...rest, shortMinWins: wins } : rest)
            }} />
        </label>
        <CountOptionToggles label="Last window (+ positive results, − negative results; Omit = no Last block)"
          ariaPrefix={`${stageLabel} Last`} choices={LAST_COUNT_CHOICES}
          options={countOptionsOf(grid.minimal, grid.minimalPolarity, grid.minimalOptions)}
          onChange={minimalOptions => onChange({ ...policy, grid: { ...grid, minimalOptions } })} />
      </div>}
    </div>
  )
}

const MAX_CHILDREN_CHOICES = [0, 1, 2, 3, 4, 6, 8, 12, 16, 32, 64, 128, 256, 512, 1024, 4096]
const LIVE_CAP_FIELDS = [
  { key: "perSymbol", setting: "liveMaxPositionsPerSymbol", label: "per symbol" },
  { key: "perDirection", setting: "liveMaxPositionsPerDirection", label: "per symbol and direction" },
  { key: "perIndication", setting: "liveMaxPositionsPerIndication", label: "per symbol, direction and indication" },
  { key: "perConfig", setting: "liveMaxPositionsPerConfig", label: "per configuration" },
] as const

export function StrategyTab({ settings, handleSettingChange }: StrategyTabProps) {
  const [strategySubTab, setStrategySubTab] = useState("main")
  const [strategyMainSubTab, setStrategyMainSubTab] = useState("base")
  const [lastNError, setLastNError] = useState("")
  const stagePf = stageThresholdsFromTakeProfit(
    takeProfitStepsToMarketPercent(settings.takeProfitPositionCostRatio ?? DEFAULT_TAKE_PROFIT_POSITION_COST_RATIO),
    settings.baseTpPfFactor,
    settings.stagePfIncreaseFactor,
  )
  const baseTpFactor = normalizeBaseTpPfFactor(settings.baseTpPfFactor)
  const stageIncreaseFactor = normalizeStagePfIncreaseFactor(settings.stagePfIncreaseFactor)
  // What the engine runs: empty settings resolve to the default lanes, so the editor shows (and edits) those.
  const lastNPolicies = ensureProcessingStageLastN(stageBlockPolicies(settings.lastNBlocks), normalizeStageAutoPfRatio(settings.strategyAutoPfRatio))
  const hasBaseLong = baseLongChoices(lastNPolicies).length > 0
  const lastNLaneCount = (stage: LastNStage) => {
    const choices = stageLastNChoices(lastNPolicies, stage)
    return stage === "base"
      ? choices.length
      : lanePoliciesForParent(choices, stageLongMode(lastNPolicies, stage), baseLongChoices(lastNPolicies)[0] ?? null).length
  }
  const liveCaps = normalizeLiveExposureCaps(settings)
  const updateLastN = (stage: LastNStage, value?: StageBlockPolicy) => {
    try {
      const next = { ...lastNPolicies }
      if (value) next[stage] = value
      else delete next[stage]
      handleSettingChange("lastNBlocks", stageBlockPolicies(next))
      setLastNError("")
    } catch (error) {
      setLastNError(error instanceof Error ? error.message : "Invalid Last-N settings")
    }
  }
  // The engine reads variantBlockEnabled / variantDcaEnabled (strategy-coordinator);
  // blockAdjustment / dcaAdjustment are legacy mirrors kept in step for older readers.
  const blockAdjustmentEnabled = parseStoredBoolean(settings.variantBlockEnabled, false)
  const axisEnabled = parseStoredBoolean(settings.axisEnabled, true)
  const axisPerformingOnly = normalizeAxisPerformingOnly(settings.axisPerformingOnly)
  const axisMinProfitFactor = normalizeAxisMinProfitFactor(settings.axisMinProfitFactor)
  const laneJoinConfirmSeconds = normalizeLaneJoinConfirmSeconds(settings.laneJoinConfirmSeconds)
  const liveRegimeGuard = normalizeLiveRegimeGuardSettings(settings)
  const processingByRange = normalizeStrategyProcessingByRange(settings.strategyProcessingByRange)
  // DCA is off unless enabled, exactly as the engine defaults it.
  const dcaAdjustmentEnabled = parseStoredBoolean(settings.variantDcaEnabled ?? settings.dcaAdjustment, false)
  const dcaVolumes: number[] = Array.isArray(settings.dcaStepVolumeMultipliers)
    ? settings.dcaStepVolumeMultipliers
    : DEFAULT_DCA_PROFILE.stepVolumeMultipliers
  const dcaDistances: number[] = Array.isArray(settings.dcaStepDistancesPct)
    ? settings.dcaStepDistancesPct
    : DEFAULT_DCA_PROFILE.stepDistancesPct
  const dcaMaxSteps = Math.max(1, Math.min(4, Number(settings.dcaMaxSteps) || DEFAULT_DCA_PROFILE.maxSteps))
  const presetIndicatorTypes: string[] = Array.isArray(settings.presetIndicatorTypes)
    ? settings.presetIndicatorTypes
    : [...PRESET_INDICATOR_TYPES]
  const updateDcaStep = (key: "dcaStepVolumeMultipliers" | "dcaStepDistancesPct", index: number, value: number) => {
    const fallback = key === "dcaStepVolumeMultipliers"
      ? DEFAULT_DCA_PROFILE.stepVolumeMultipliers
      : DEFAULT_DCA_PROFILE.stepDistancesPct
    const current = Array.isArray(settings[key]) ? [...settings[key]] : [...fallback]
    while (current.length < 4) current.push(fallback[current.length])
    current[index] = value
    handleSettingChange(key, current)
  }
  // Preset Block settings are the Preset engine's own (lib/preset-store.ts reads
  // preset* first). Mirroring them into the Main runtime keys made every Preset
  // edit change the Main engine's Block behaviour as well.
  const updatePresetBlockSetting = (presetKey: string, value: number | boolean) => {
    handleSettingChange(presetKey, value)
  }
  const presetBlockEnabled = settings.presetBlockEnabled !== false
  const presetBlockVolumeRatio = Number(settings.presetBlockVolumeRatio ?? settings.blockVolumeRatio ?? 1)
  const presetBlockProfitFactorRatio = Number(settings.presetBlockProfitFactorRatio ?? settings.blockProfitFactorRatio ?? 1.1)
  const presetBlockIncrementSteps = Number(settings.presetBlockIncrementSteps ?? settings.blockIncrementSteps ?? 2)
  const presetBlockMaxStack = Number(settings.presetBlockMaxStack ?? settings.blockMaxStack ?? 6)
  const presetBlockPauseCountRatio = Number(settings.presetBlockPauseCountRatio ?? settings.blockPauseCountRatio ?? 1)
  const presetBlockActiveRealEnabled = settings.presetBlockActiveRealEnabled ?? settings.blockActiveRealEnabled ?? true
  const presetBlockActiveLiveEnabled = settings.presetBlockActiveLiveEnabled ?? settings.blockActiveLiveEnabled ?? true
  const indicationVariantPolicy = normalizeStrategyIndicationVariantPolicy(settings)

  return (
    <TabsContent value="strategy" className="space-y-4">
      <Card><CardHeader><CardTitle>Relational volume · Strategy types & Ranges</CardTitle></CardHeader><CardContent><VolumeRatioSliders  value={settings.relationalVolumeRatios} onChange={v=>handleSettingChange("relationalVolumeRatios",v)} buckets={{strategies:['normal','trailing','axis','block','dca'],ranges:['micro','minimum','short','main','low-range','preset','signals','direct']}}/></CardContent></Card>

      <Card><CardHeader><CardTitle>Stage progress · Last-N</CardTitle><CardDescription>Last-N is not a strategy type. It is the progress window of every stage, and the stages are the overall processing and evaluation path. Every Set — Normal, Axis, Block, DCA, Trailing — is judged on it, on every stage, whenever that stage runs.</CardDescription></CardHeader><CardContent>
        <label className="flex items-center justify-between text-sm">Auto PF ratio
          <select value={normalizeStageAutoPfRatio(settings.strategyAutoPfRatio)}
            onChange={event=>handleSettingChange("strategyAutoPfRatio",Number(event.target.value))}>
            {Array.from({length:10},(_,i)=><option key={i+1} value={i+1}>{i+1}</option>)}
          </select>
        </label>
        <p className="mt-1 text-xs text-muted-foreground">
          1 = more orders at a lower PF, 10 = fewer orders at a higher PF. Auto PF reads two groups of 12 closes older than
          the current Last-N window. A Set whose weaker group missed the stage minimum needs up to 0.05 × ratio more PF now;
          one that held it keeps the stage minimum.
        </p>
        {LAST_N_STAGES.map(stage => {
          const policy = lastNPolicies[stage]
          return <div key={stage}>
            <BlockPolicyFields label={`${stage === "live" ? "Exec / Live" : stage} Last-N blocks`} value={policy}
              onChange={value => updateLastN(stage, value && { ...policy, ...value })} />
            {policy && <LastNGridFields stage={stage} policy={policy} onChange={value => updateLastN(stage, value)} />}
            {policy && <p className="mb-2 text-xs text-muted-foreground">
              {lastNLaneCount(stage)} lanes per {stage === "base" ? "Set" : "parent lane"}
            </p>}
            {policy && stage !== "base" && <label className="flex items-center gap-2 text-sm">
              {stage === "live" ? "Exec / Live" : stage} Long choices
              <select className="rounded-md border bg-background p-1" value={policy.longMode ?? "configured"}
                onChange={event => updateLastN(stage, { ...policy, longMode: event.target.value as StageBlockPolicy["longMode"] })}>
                <option value="configured">Use configured counts</option>
                <option value="inherit" disabled={!hasBaseLong}>Each lane's own Base Long</option>
                <option value="none">Omit Long</option>
                <option value="both" disabled={!hasBaseLong}>Each lane's own Base Long, and no Long</option>
              </select>
            </label>}
          </div>
        })}
        <label className="mt-3 flex items-center justify-between text-sm">Best lanes a parent passes to the next stage (0 = all)
          <select aria-label="Best lanes a parent passes on" className="rounded-md border bg-background p-1"
            value={normalizeLastNMaxChildren(settings.lastNMaxChildrenPerParent)}
            onChange={event => handleSettingChange("lastNMaxChildrenPerParent", Number(event.target.value))}>
            {MAX_CHILDREN_CHOICES.map(count => <option key={count} value={count}>{count === 0 ? "All qualified" : count}</option>)}
          </select>
        </label>
        <p className="mt-1 text-xs text-muted-foreground">
          Every config is processed. Last-N minimum profit factor and maximum drawdown time decide which lanes validate forward. The default here is All qualified; a number is an opt-in cap.
        </p>
        <button type="button" className="mt-3 rounded-md border px-3 py-1 text-xs"
          onClick={() => { handleSettingChange("lastNBlocks", {}); setLastNError("") }}>
          Restore the default lanes
        </button>
        {lastNError && <p className="text-sm text-destructive" role="alert">{lastNError}</p>}
      </CardContent></Card>
      <Card><CardHeader><CardTitle>Live exposure caps</CardTitle><CardDescription>Most Sets that may hold or take a fresh Live entry (No limit = unrestricted). The default is no limit at all: each qualified Set, every Last-N lane included, takes its own one position (one active position per exact symbol, direction, indication, type, configuration and Set). Sets that already hold a position are never removed; a cap only defers new entries, best evidence first.</CardDescription></CardHeader><CardContent className="space-y-2">
        {LIVE_CAP_FIELDS.map(({ key, setting, label }) => (
          <label key={key} className="flex items-center justify-between text-sm">Positions {label}
            <select aria-label={`Live positions ${label}`} className="rounded-md border bg-background p-1"
              value={liveCaps[key]} onChange={event => handleSettingChange(setting, Number(event.target.value))}>
              {Array.from({ length: LIVE_EXPOSURE_CAP_RANGE.max - LIVE_EXPOSURE_CAP_RANGE.min + 1 }, (_, index) => LIVE_EXPOSURE_CAP_RANGE.min + index).map(value => (
                <option key={value} value={value}>{value === 0 ? "No limit" : value}{value === DEFAULT_LIVE_EXPOSURE_CAPS[key] ? " (default)" : ""}</option>
              ))}
            </select>
          </label>
        ))}
      </CardContent></Card>
      <Card>
        <CardHeader><CardTitle>Strategy processing · Normal & Trailing</CardTitle><CardDescription>Normal keeps calculated evidence for additional strategies when disabled. Standalone Normal and Trailing entries require Normal. Trailing off applies across every strategy. Overall and range switches must both allow processing.</CardDescription></CardHeader>
        <CardContent className="space-y-3">
          <label className="flex items-center justify-between text-sm">Normal · overall<Switch checked={parseStoredBoolean(settings.normalEnabled,true)} onCheckedChange={v=>handleSettingChange("normalEnabled",v)} /></label>
          <label className="flex items-center justify-between text-sm">Trailing · overall<Switch checked={resolveTrailingSwitch(settings)} onCheckedChange={v=>handleSettingChange("trailingEnabled",v)} /></label>
          {STRATEGY_PROCESSING_RANGES.map(range=><div key={range} className="grid grid-cols-3 items-center gap-3"><span className="text-xs capitalize">{range}</span>{(["normal","trailing"] as const).map(key=><label key={key} className="flex items-center gap-2 text-xs"><Switch aria-label={`${range} ${key} processing`} checked={processingByRange[range]?.[key] !== false} onCheckedChange={v=>handleSettingChange("strategyProcessingByRange",{...processingByRange,[range]:{...processingByRange[range],[key]:v}})} />{key}</label>)}</div>)}
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Deactivate losing live Sets / configs</CardTitle>
          <CardDescription>Applies to Main, Preset, Signal and Direct. Uses confirmed, fully settled exchange positions and their net result after trading fees.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex items-center justify-between gap-3">
            <Label htmlFor="live-config-loss-enabled">Deactivate after a negative last-N result</Label>
            <Switch id="live-config-loss-enabled" checked={liveConfigLossPolicy(settings).enabled}
              onCheckedChange={(enabled) => handleSettingChange("liveConfigAutoDeactivateEnabled", enabled)} />
          </div>
          <Label htmlFor="live-config-loss-window">Closed live positions: {liveConfigLossPolicy(settings).window} (default 12)</Label>
          <Slider id="live-config-loss-window" aria-label="Live Set loss window" min={5} max={25} step={1}
            value={[liveConfigLossPolicy(settings).window]}
            onValueChange={([window]) => handleSettingChange("liveConfigLossWindow", window)} />
          <p className="text-xs text-muted-foreground">Waits for the full window. A negative sum blocks new entries and additions for the exact Set. Existing protection and closing continue. Deactivated Sets remain listed in Statistics; changing the window does not clear their deactivation.</p>
          <Separator />
          <Label htmlFor="live-outcome-min-closes">
            Judge a Set on exchange results from real close no. {normalizeLiveOutcomeMinCloses(settings.liveOutcomeMinCloses)} (default {DEFAULT_LIVE_OUTCOME_MIN_CLOSES})
          </Label>
          <Slider id="live-outcome-min-closes" aria-label="Real closes before a Set is judged on exchange results"
            min={LIVE_OUTCOME_MIN_CLOSES_MIN} max={LIVE_OUTCOME_MIN_CLOSES_MAX} step={1}
            value={[normalizeLiveOutcomeMinCloses(settings.liveOutcomeMinCloses)]}
            onValueChange={([count]) => handleSettingChange("liveOutcomeMinCloses", count)} />
          <p className="text-xs text-muted-foreground">While a connection trades live, every stage (Base, Main, Real, Block, Live) evaluates a Set with at least this many settled real closes on those exchange results only: venue fills, fees and PnL. Pseudo and paper results never enter that window. A Set with fewer real closes is still qualified by its simulated history, so new Sets can reach their first trade.</p>
          <Separator />
          <Label htmlFor="auto-pf-recalc-samples">
            Recalculate a Set's auto PF floor every {normalizeAutoPfRecalcSamples(settings.autoPfRecalcSamples)} new closes (default {DEFAULT_AUTO_PF_RECALC_SAMPLES})
          </Label>
          <Slider id="auto-pf-recalc-samples" aria-label="New closes before a Set's auto PF floor is recalculated"
            min={AUTO_PF_RECALC_SAMPLES_MIN} max={AUTO_PF_RECALC_SAMPLES_MAX} step={1}
            value={[normalizeAutoPfRecalcSamples(settings.autoPfRecalcSamples)]}
            onValueChange={([count]) => handleSettingChange("autoPfRecalcSamples", count)} />
          <p className="text-xs text-muted-foreground">Each Set calibrates its own auto PF floor once it has the minimal closes, then holds it until this many further closes have settled. Block decisions still use the live ring every close.</p>
          <Separator />
          <Label htmlFor="last-n-overall-min-samples">
            Overall PF of at least 1 from {normalizeOverallPfMinSamples(settings.lastNOverallMinSamples)} positive-range samples (default {DEFAULT_OVERALL_PF_MIN_SAMPLES})
          </Label>
          <Slider id="last-n-overall-min-samples" aria-label="Positive-range samples before the overall PF of 1 is checked"
            min={OVERALL_PF_MIN_SAMPLES_MIN} max={OVERALL_PF_MIN_SAMPLES_MAX} step={1}
            value={[normalizeOverallPfMinSamples(settings.lastNOverallMinSamples)]}
            onValueChange={([count]) => handleSettingChange("lastNOverallMinSamples", count)} />
          <p className="text-xs text-muted-foreground">Independent of the stage minimum PF, every lane's positive Last-N ranges (Long, and Short or Last when positive) together must hold a PF of at least 1. It applies only when Long or Short is set and the positive ranges hold at least this many closes.</p>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Protection floors</CardTitle>
          <CardDescription>Minimum distances for every Main, Preset, Signal and Direct stop. Tighter stops and trailing distances are raised to the floor; wider ones stay unchanged.</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 md:grid-cols-2">
          {(["microMinSlDistancePct", "microMinTrailDistancePct"] as const).map((key) => <div key={key} className="space-y-2">
            <Label htmlFor={key}>{key === "microMinSlDistancePct" ? "Micro / Low-Range minimum SL (%)" : "Micro / Low-Range minimum trailing gap (%)"}</Label>
            <Input id={key} type="number" min={0.05} max={10} step={0.01}
              value={settings[key] ?? (key === "microMinSlDistancePct" ? .1 : .05)}
              onChange={(event) => handleSettingChange(key, normalizeProtectionFloorPct(event.target.value, key === "microMinSlDistancePct" ? .1 : .05))} />
            <p className="text-xs text-muted-foreground">Independent price distance for this range; exchange tick rules still apply.</p>
          </div>)}

          <div className="space-y-2">
            <Label htmlFor="min-stop-loss-pct">Minimum stop-loss (%)</Label>
            <Input id="min-stop-loss-pct" type="number"
              min={PROTECTION_FLOOR_MIN_PCT} max={PROTECTION_FLOOR_MAX_PCT} step={0.05}
              value={settings.minStopLossPct ?? DEFAULT_MIN_STOP_LOSS_PCT}
              onChange={(event) => handleSettingChange(
                "minStopLossPct",
                normalizeProtectionFloorPct(event.target.value, DEFAULT_MIN_STOP_LOSS_PCT),
              )} />
            <p className="text-xs text-muted-foreground">Default {DEFAULT_MIN_STOP_LOSS_PCT} %, range {PROTECTION_FLOOR_MIN_PCT}–{PROTECTION_FLOOR_MAX_PCT} %.</p>
          </div>
          <div className="space-y-2">
            <Label htmlFor="min-trailing-distance-pct">Minimum trailing-stop distance (%)</Label>
            <Input id="min-trailing-distance-pct" type="number"
              min={PROTECTION_FLOOR_MIN_PCT} max={PROTECTION_FLOOR_MAX_PCT} step={0.05}
              value={settings.minTrailingStopDistancePct ?? DEFAULT_MIN_TRAILING_STOP_DISTANCE_PCT}
              onChange={(event) => handleSettingChange(
                "minTrailingStopDistancePct",
                normalizeProtectionFloorPct(event.target.value, DEFAULT_MIN_TRAILING_STOP_DISTANCE_PCT),
              )} />
            <p className="text-xs text-muted-foreground">Default {DEFAULT_MIN_TRAILING_STOP_DISTANCE_PCT} %, range {PROTECTION_FLOOR_MIN_PCT}–{PROTECTION_FLOOR_MAX_PCT} %. The Signal lane keeps its own higher trailing floor.</p>
          </div>
        </CardContent>
      </Card>
      <Tabs value={strategySubTab} onValueChange={setStrategySubTab}>
          <TabsList>
            <TabsTrigger value="main">Main</TabsTrigger>
            <TabsTrigger value="preset">Preset</TabsTrigger>
            <TabsTrigger value="auto">Auto</TabsTrigger>
            <TabsTrigger value="direct">Direct</TabsTrigger>
          </TabsList>

        <TabsContent value="main" className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle>Strategies per indication type</CardTitle>
              <CardDescription>
                Trailing and Block are independent downstream strategy lanes for each indication family. Both default to enabled.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="grid grid-cols-[minmax(9rem,1fr)_7rem_7rem] items-center gap-3 px-3 text-xs font-medium text-muted-foreground">
                <span>Indication</span>
                <span className="text-center">Trailing</span>
                <span className="text-center">Block</span>
              </div>
              {STRATEGY_INDICATION_TYPES.map((indicationType) => (
                <div key={indicationType} className="grid grid-cols-[minmax(9rem,1fr)_7rem_7rem] items-center gap-3 rounded-lg border px-3 py-2">
                  <Label className="capitalize">{indicationType.replaceAll("_", " ")}</Label>
                  {(["trailing", "block"] as const).map((variant) => (
                    <div key={variant} className="flex justify-center">
                      <Switch
                        checked={indicationVariantPolicy[indicationType][variant]}
                        onCheckedChange={(checked) => handleSettingChange(
                          strategyIndicationVariantSettingKey(indicationType, variant),
                          checked,
                        )}
                        aria-label={`${indicationType} ${variant}`}
                      />
                    </div>
                  ))}
                </div>
              ))}
            </CardContent>
          </Card>
          <Tabs value={strategyMainSubTab} onValueChange={setStrategyMainSubTab}>
            <TabsList>
              <TabsTrigger value="base">Base</TabsTrigger>
              <TabsTrigger value="trailing">Trailing</TabsTrigger>
              <TabsTrigger value="adjustment">Adjustment</TabsTrigger>
            </TabsList>

            <TabsContent value="base" className="space-y-4">
              <Card>
                <CardHeader>
                  <CardTitle>Base Strategy Configuration</CardTitle>
                  <CardDescription>Configure base strategy parameters</CardDescription>
                </CardHeader>
                <CardContent className="space-y-6">
                  <div className="space-y-2">
                    <h3 className="text-lg font-semibold">Main Trade PositionCost Ratios</h3>
                    <p className="text-xs text-muted-foreground">
                      Base is neutral 1 plus a share of the take-profit market-price distance.
                      One step is 0.1% of price, so 5 steps is a 0.5% target, not a floor built from 5.
                      Each later stage raises that premium. The numbers below are the evaluation
                      minimums: a post stage only keeps a Set at or above its own minimum.
                      Auto PF is calibrated per Set and then held for the sample pause.
                    </p>
                  </div>
                  <div className="grid md:grid-cols-2 gap-4">
                    <div className="space-y-2">
                      <Label>Base TP share (1 = 10%, default 2 = 20%)</Label>
                      <div className="flex items-center gap-4">
                        <Slider
                          min={BASE_TP_PF_FACTOR_MIN}
                          max={BASE_TP_PF_FACTOR_MAX}
                          step={BASE_TP_PF_FACTOR_STEP}
                          value={[baseTpFactor]}
                          onValueChange={([value]) => handleSettingChange("baseTpPfFactor", value)}
                          className="flex-1"
                        />
                        <span className="text-sm font-medium w-12 text-right">{baseTpFactor.toFixed(1)}</span>
                      </div>
                    </div>
                    <div className="space-y-2">
                      <Label>Stage increase (1 = 10% of the premium, 1.20 → 1.22)</Label>
                      <div className="flex items-center gap-4">
                        <Slider
                          min={STAGE_PF_INCREASE_FACTOR_MIN}
                          max={STAGE_PF_INCREASE_FACTOR_MAX}
                          step={STAGE_PF_INCREASE_FACTOR_STEP}
                          value={[stageIncreaseFactor]}
                          onValueChange={([value]) => handleSettingChange("stagePfIncreaseFactor", value)}
                          className="flex-1"
                        />
                        <span className="text-sm font-medium w-12 text-right">{stageIncreaseFactor.toFixed(1)}</span>
                      </div>
                    </div>
                    {([
                      ["Base", stagePf.base],
                      ["Main", stagePf.main],
                      ["Real", stagePf.real],
                      ["Live", stagePf.live],
                    ] as const).map(([label, value]) => (
                      <div key={label} className="space-y-1">
                        <Label>{label} eval min PF</Label>
                        <p className="text-sm font-medium tabular-nums">{formatStagePf(value)}</p>
                        <p className="text-xs text-muted-foreground">Sets below this are not shown as passed.</p>
                      </div>
                    ))}
                  </div>

                  <Separator />

                  {/*
                   * ── Per-stage Max Drawdown-Time thresholds (DDT gate) ──
                   *
                   * A position's hold time is up to ~2h, so the DDT gate
                   * ceiling defaults to 4h per stage. Each slider sets the
                   * maximum acceptable average drawdown-time (in hours) for
                   * Sets promoted INTO that stage. Base stays open by design.
                   * Values flow into the engine via
                   * `lib/strategy-coordinator.ts:loadAppPFThresholds()`,
                   * which converts hours→minutes and writes
                   * `METRICS.{main,real,live}.maxDrawdownTime` (5s TTL).
                   */}
                  <div className="space-y-2">
                    <h3 className="text-lg font-semibold">Max Drawdown-Time Thresholds</h3>
                    <p className="text-xs text-muted-foreground">
                      Maximum average position hold-time for Sets promoted into
                      each stage. Positions hold up to ~2h, so defaults are 4h.
                      Base is unrestricted; the gate rejects at Main, Real, and Live.
                    </p>
                  </div>
                  <div className="grid md:grid-cols-3 gap-4">
                    <div className="space-y-2">
                      <Label>Main DDT Ceiling (hours)</Label>
                      <div className="flex items-center gap-4">
                        <Slider
                          min={1}
                          max={72}
                          step={1}
                          value={[settings.maxDrawdownTimeMainHours ?? 4]}
                          onValueChange={([value]) => handleSettingChange("maxDrawdownTimeMainHours", value)}
                          className="flex-1"
                        />
                        <span className="text-sm font-medium w-16 text-right">
                          {settings.maxDrawdownTimeMainHours ?? 4}h
                        </span>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        Max avg DDT to promote Base Sets into Main.
                      </p>
                    </div>

                    <div className="space-y-2">
                      <Label>Real DDT Ceiling (hours)</Label>
                      <div className="flex items-center gap-4">
                        <Slider
                          min={1}
                          max={72}
                          step={1}
                          value={[settings.maxDrawdownTimeRealHours ?? 4]}
                          onValueChange={([value]) => handleSettingChange("maxDrawdownTimeRealHours", value)}
                          className="flex-1"
                        />
                        <span className="text-sm font-medium w-16 text-right">
                          {settings.maxDrawdownTimeRealHours ?? 4}h
                        </span>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        Max avg DDT to promote Main Sets into Real.
                      </p>
                    </div>

                    <div className="space-y-2">
                      <Label>Live DDT Ceiling (hours)</Label>
                      <div className="flex items-center gap-4">
                        <Slider
                          min={1}
                          max={72}
                          step={1}
                          value={[settings.maxDrawdownTimeLiveHours ?? 4]}
                          onValueChange={([value]) => handleSettingChange("maxDrawdownTimeLiveHours", value)}
                          className="flex-1"
                        />
                        <span className="text-sm font-medium w-16 text-right">
                          {settings.maxDrawdownTimeLiveHours ?? 4}h
                        </span>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        Max avg DDT to promote Real Sets into Live.
                      </p>
                    </div>
                  </div>

                  <Separator />

                  <div className="space-y-2">
                    <h3 className="text-lg font-semibold">Base Step Coverage</h3>
                    <p className="text-xs text-muted-foreground">
                      Exhaustive pseudo-position windows. Every integer step
                      from 2 through 30 is generated independently.
                    </p>
                  </div>
                  <div className="space-y-2">
                    <Label>First Step Window (fixed)</Label>
                    <div className="flex items-center gap-4">
                      <Slider
                        min={2}
                        max={2}
                        step={1}
                        value={[2]}
                        disabled
                        className="flex-1"
                      />
                      <span className="text-sm font-medium w-10 text-right">
                        2
                      </span>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      Steps generated: 2, 3, 4, …, 29, 30 (29 independent windows)
                    </p>
                  </div>

                  <Separator />

                  <div className="space-y-4">
                    <h3 className="text-lg font-semibold">Trading Range Configuration</h3>
                    <p className="text-xs text-muted-foreground">
                      Define ranges for base value and ratios to control position sizing and risk.
                    </p>
                    <div className="grid md:grid-cols-2 gap-4">
                      <div className="space-y-2">
                        <Label>Base Value Range (Min/Max)</Label>
                        <div className="flex items-center gap-4">
                          <Slider
                            min={0.1}
                            max={5.0}
                            step={0.1}
                            value={[settings.baseValueRangeMin || 0.5, settings.baseValueRangeMax || 2.5]}
                            onValueChange={([min, max]) => {
                              handleSettingChange("baseValueRangeMin", min)
                              handleSettingChange("baseValueRangeMax", max)
                            }}
                            className="flex-1"
                          />
                          <span className="text-sm font-medium w-24 text-right">
                            {settings.baseValueRangeMin?.toFixed(1)} - {settings.baseValueRangeMax?.toFixed(1)}
                          </span>
                        </div>
                      </div>

                      <div className="space-y-2">
                        <Label>Base Ratio Range (Min/Max)</Label>
                        <div className="flex items-center gap-4">
                          <Slider
                            min={0.1}
                            max={1.0}
                            step={0.1}
                            value={[settings.baseRatioMin || 0.2, settings.baseRatioMax || 1.0]}
                            onValueChange={([min, max]) => {
                              handleSettingChange("baseRatioMin", min)
                              handleSettingChange("baseRatioMax", max)
                            }}
                            className="flex-1"
                          />
                          <span className="text-sm font-medium w-20 text-right">
                            {settings.baseRatioMin?.toFixed(1)} - {settings.baseRatioMax?.toFixed(1)}
                          </span>
                        </div>
                      </div>
                    </div>
                  </div>
                </CardContent>
              </Card>
            </TabsContent>

            <TabsContent value="trailing" className="space-y-4">
              {/*
               * Multi-step trailing matrix per spec — Settings →
               * Strategy → Main → Trailing. Each enabled (start, stop)
               * combo spawns one independent Base Set per
               * (indication_type × direction); engine consumes them
               * via `getEnabledTrailingVariants()` in
               * `lib/strategy-coordinator.ts`.
               */}
              <MultiTrailingSettings
                settings={settings}
                handleSettingChange={handleSettingChange}
              />
            </TabsContent>

            <TabsContent value="adjustment" className="space-y-4">
              <Card>
                <CardHeader>
                  <CardTitle>Adjustment Strategies</CardTitle>
                  <CardDescription>Configure block and DCA adjustments</CardDescription>
                </CardHeader>
                <CardContent>
                  <div className="grid gap-6 md:grid-cols-3">
                    <div className="flex items-center justify-between p-4 border rounded-lg">
                      <div>
                        <Label htmlFor="global-axis-enabled">Axis strategy</Label>
                        <p className="text-xs text-muted-foreground">
                          Position-Count axis windows execute as their own family. Every family is calculated
                          and validated either way; a disabled family only stops opening new active orders.
                        </p>
                      </div>
                      <Switch
                        id="global-axis-enabled"
                        checked={axisEnabled}
                        onCheckedChange={(checked) => handleSettingChange("axisEnabled", checked)}
                      />
                    </div>
                    <div className="flex items-center justify-between gap-3 p-4 border rounded-lg">
                      <div>
                        <Label htmlFor="live-regime-guard">Live regime guard</Label>
                        <p className="text-xs text-muted-foreground">
                          While the last Live closes (exchange and simulated) hold PF under the minimum, or are fewer
                          than the minimum samples, new Live entries are simulated instead of sent to the exchange.
                        </p>
                        <div className="mt-2 flex flex-wrap items-center gap-2">
                          <Label htmlFor="live-regime-guard-window" className="text-xs">Window</Label>
                          <Input id="live-regime-guard-window" type="number" className="h-8 w-20" min={10} max={1000} step={10}
                            value={liveRegimeGuard.window}
                            onChange={(e) => handleSettingChange("liveRegimeGuardWindow", normalizeLiveRegimeGuardSettings({ liveRegimeGuardWindow: e.target.value }).window)}
                          />
                          <Label htmlFor="live-regime-guard-min-pf" className="text-xs">Min PF</Label>
                          <Input id="live-regime-guard-min-pf" type="number" className="h-8 w-20" min={0} max={10} step={0.05}
                            value={liveRegimeGuard.minPf}
                            onChange={(e) => handleSettingChange("liveRegimeGuardMinPf", normalizeLiveRegimeGuardSettings({ liveRegimeGuardMinPf: e.target.value }).minPf)}
                          />
                          <Label htmlFor="live-regime-guard-min-samples" className="text-xs">Min samples</Label>
                          <Input id="live-regime-guard-min-samples" type="number" className="h-8 w-20" min={0} max={1000} step={1}
                            value={liveRegimeGuard.minSamples}
                            onChange={(e) => handleSettingChange("liveRegimeGuardMinSamples", normalizeLiveRegimeGuardSettings({ liveRegimeGuardMinSamples: e.target.value }).minSamples)}
                          />
                        </div>
                      </div>
                      <Switch
                        id="live-regime-guard"
                        checked={liveRegimeGuard.enabled}
                        onCheckedChange={(checked) => handleSettingChange("liveRegimeGuardEnabled", checked)}
                      />
                    </div>
                    <div className="flex items-center justify-between gap-3 p-4 border rounded-lg">
                      <div>
                        <Label htmlFor="live-proof-gate">Proof gate per TP step and side</Label>
                        <p className="text-xs text-muted-foreground">
                          Real orders are sent only while closed orders (exchange and simulated) of the same TP step and
                          side hold the minimum PF. Otherwise they are simulated. Uses the window, minimum PF and
                          minimum samples above, and also covers Block, DCA and combined orders.
                        </p>
                      </div>
                      <Switch
                        id="live-proof-gate"
                        checked={normalizeLiveProofGateEnabled(settings)}
                        onCheckedChange={(checked) => handleSettingChange("liveProofGateEnabled", checked)}
                      />
                    </div>
                    <div className="flex items-center justify-between gap-3 p-4 border rounded-lg">
                      <div>
                        <Label htmlFor="block-best-count-only">Best Block count only</Label>
                        <p className="text-xs text-muted-foreground">
                          Each Real Set opens one Block Set: the count with the highest own PF that passes its floor.
                          Off evaluates every count as its own Set.
                        </p>
                      </div>
                      <Switch
                        id="block-best-count-only"
                        checked={settings.blockBestCountOnly !== false}
                        onCheckedChange={(checked) => handleSettingChange("blockBestCountOnly", checked)}
                      />
                    </div>
                    <div className="flex items-center justify-between gap-3 p-4 border rounded-lg">
                      <div>
                        <Label htmlFor="lane-join-confirm-seconds">Confirmed join (seconds)</Label>
                        <p className="text-xs text-muted-foreground">
                          An open position joins a new stage Set only after its mark stayed above 1 this long without a
                          break. Default 300 (one 5m bar); 0 joins at the first valid mark.
                        </p>
                      </div>
                      <Input id="lane-join-confirm-seconds" type="number" className="h-8 w-28"
                        min={0} max={LANE_JOIN_CONFIRM_SECONDS_MAX} step={30}
                        value={laneJoinConfirmSeconds}
                        onChange={(e) => handleSettingChange("laneJoinConfirmSeconds", normalizeLaneJoinConfirmSeconds(e.target.value))}
                      />
                    </div>
                    <div className="flex items-center justify-between gap-3 p-4 border rounded-lg">
                      <div>
                        <Label htmlFor="lane-score-from-join">Score stage Sets from the join price</Label>
                        <p className="text-xs text-muted-foreground">
                          Each stage Set counts only what a position earned after it joined, not since its Base entry.
                          Off by default. When switched on, Sets need new closes before they qualify.
                        </p>
                      </div>
                      <Switch id="lane-score-from-join" checked={settings.laneScoreFromJoin === true}
                        onCheckedChange={(checked) => handleSettingChange("laneScoreFromJoin", checked)}
                      />
                    </div>
                    <div className="flex items-center justify-between gap-3 p-4 border rounded-lg">
                      <div>
                        <Label htmlFor="axis-performing-only">Performing Axis only</Label>
                        <p className="text-xs text-muted-foreground">
                          Only the Axis lanes that passed the trade sim run (prev 4, last 1, after a losing close).
                          Each lane still needs its prev window at the Axis min PF and its own auto evals.
                        </p>
                        <div className="mt-2 flex items-center gap-2">
                          <Label htmlFor="axis-min-profit-factor" className="text-xs">Axis min PF</Label>
                          <Input id="axis-min-profit-factor" type="number" className="h-8 w-24"
                            min={AXIS_MIN_PROFIT_FACTOR_MIN} max={AXIS_MIN_PROFIT_FACTOR_MAX} step={AXIS_MIN_PROFIT_FACTOR_STEP}
                            value={axisMinProfitFactor}
                            onChange={(e) => handleSettingChange("axisMinProfitFactor", normalizeAxisMinProfitFactor(e.target.value))}
                          />
                        </div>
                      </div>
                      <Switch
                        id="axis-performing-only"
                        checked={axisPerformingOnly}
                        onCheckedChange={(checked) => handleSettingChange("axisPerformingOnly", checked)}
                      />
                    </div>
                    <div className="flex items-center justify-between p-4 border rounded-lg">
                      <div>
                        <Label>Block Adjustment</Label>
                        <p className="text-xs text-muted-foreground">
                          Adjusts positions based on predefined blocks or segments
                        </p>
                      </div>
                      <Switch
                        checked={blockAdjustmentEnabled}
                        onCheckedChange={(checked) => {
                          handleSettingChange("variantBlockEnabled", checked)
                          handleSettingChange("blockAdjustment", checked)
                        }}
                      />
                    </div>

                    <div className="flex items-center justify-between p-4 border rounded-lg">
                      <div>
                        <Label>DCA (Dollar Cost Averaging)</Label>
                        <p className="text-xs text-muted-foreground">
                          Automatically adds to positions at lower prices
                        </p>
                      </div>
                      <Switch
                        checked={dcaAdjustmentEnabled}
                        onCheckedChange={(checked) => {
                          handleSettingChange("variantDcaEnabled", checked)
                          handleSettingChange("dcaAdjustment", checked)
                        }}
                      />
                    </div>
                  </div>

                  <div className={dcaAdjustmentEnabled ? "mt-6 space-y-5 border-t pt-5" : "mt-6 space-y-5 border-t pt-5 opacity-50 pointer-events-none"}>
                    <div>
                      <h3 className="font-semibold">DCA progression profile</h3>
                      <p className="text-xs text-muted-foreground">
                        Each step is triggered by an adverse move from the immutable first fill and sized from that first quantity—not from the accumulated total.
                      </p>
                    </div>

                    <div className="space-y-2">
                      <div className="flex items-center justify-between">
                        <Label>Maximum steps</Label>
                        <span className="text-sm font-semibold tabular-nums">{dcaMaxSteps}</span>
                      </div>
                      <Slider
                        min={1}
                        max={4}
                        step={1}
                        value={[dcaMaxSteps]}
                        onValueChange={([value]) => handleSettingChange("dcaMaxSteps", value)}
                      />
                    </div>

                    <div className="grid gap-3 md:grid-cols-2">
                      {Array.from({ length: dcaMaxSteps }, (_, index) => (
                        <div key={index} className="space-y-3 rounded-lg border bg-muted/20 p-3">
                          <div className="text-xs font-semibold">Step {index + 1}</div>
                          <div className="space-y-1.5">
                            <div className="flex justify-between text-xs"><span>Initial-volume multiple</span><span>{Number(dcaVolumes[index] ?? DEFAULT_DCA_PROFILE.stepVolumeMultipliers[index]).toFixed(2)}×</span></div>
                            <Slider
                              min={0.1}
                              max={2.5}
                              step={0.1}
                              value={[Number(dcaVolumes[index] ?? DEFAULT_DCA_PROFILE.stepVolumeMultipliers[index])]}
                              onValueChange={([value]) => updateDcaStep("dcaStepVolumeMultipliers", index, Number(value.toFixed(2)))}
                            />
                          </div>
                          <div className="space-y-1.5">
                            <div className="flex justify-between text-xs"><span>Adverse distance</span><span>{Number(dcaDistances[index] ?? DEFAULT_DCA_PROFILE.stepDistancesPct[index]).toFixed(2)}%</span></div>
                            <Slider
                              min={0.1}
                              max={20}
                              step={0.1}
                              value={[Number(dcaDistances[index] ?? DEFAULT_DCA_PROFILE.stepDistancesPct[index])]}
                              onValueChange={([value]) => updateDcaStep("dcaStepDistancesPct", index, Number(value.toFixed(2)))}
                            />
                          </div>
                        </div>
                      ))}
                    </div>

                    <div className="grid gap-4 md:grid-cols-2">
                      <div className="space-y-2">
                        <Label>Take-profit reference</Label>
                        <Select
                          value={settings.dcaTakeProfitMode || DEFAULT_DCA_PROFILE.takeProfitMode}
                          onValueChange={(value) => handleSettingChange("dcaTakeProfitMode", value)}
                        >
                          <SelectTrigger><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value="average">Average entry</SelectItem>
                            <SelectItem value="first_entry">First entry</SelectItem>
                            <SelectItem value="breakeven_plus">Breakeven plus</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      <div className="space-y-2">
                        <div className="flex justify-between"><Label>Step cooldown</Label><span className="text-xs">{Number(settings.dcaCooldownSeconds ?? DEFAULT_DCA_PROFILE.cooldownSeconds)}s</span></div>
                        <Slider
                          min={0}
                          max={3600}
                          step={5}
                          value={[Number(settings.dcaCooldownSeconds ?? DEFAULT_DCA_PROFILE.cooldownSeconds)]}
                          onValueChange={([value]) => handleSettingChange("dcaCooldownSeconds", value)}
                        />
                      </div>
                    </div>

                    <div className="space-y-2">
                      <div className="flex justify-between"><Label>Maximum total position</Label><span className="text-xs">{Number(settings.dcaMaxPositionVolumeRatio ?? DEFAULT_DCA_PROFILE.maxPositionVolumeRatio).toFixed(1)}×</span></div>
                      <Slider
                        min={1.4}
                        max={5}
                        step={0.1}
                        value={[Number(settings.dcaMaxPositionVolumeRatio ?? DEFAULT_DCA_PROFILE.maxPositionVolumeRatio)]}
                        onValueChange={([value]) => handleSettingChange("dcaMaxPositionVolumeRatio", Number(value.toFixed(1)))}
                      />
                      <p className="text-xs text-muted-foreground">Includes the initial fill; 5× is the hard 500% system ceiling.</p>
                    </div>

                    {(settings.dcaTakeProfitMode || DEFAULT_DCA_PROFILE.takeProfitMode) === "breakeven_plus" && (
                      <div className="space-y-2">
                        <div className="flex justify-between"><Label>Breakeven profit</Label><span className="text-xs">{Number(settings.dcaBreakevenProfitPct ?? DEFAULT_DCA_PROFILE.breakevenProfitPct).toFixed(2)}%</span></div>
                        <Slider
                          min={0.05}
                          max={5}
                          step={0.05}
                          value={[Number(settings.dcaBreakevenProfitPct ?? DEFAULT_DCA_PROFILE.breakevenProfitPct)]}
                          onValueChange={([value]) => handleSettingChange("dcaBreakevenProfitPct", Number(value.toFixed(2)))}
                        />
                      </div>
                    )}
                  </div>
                </CardContent>
              </Card>
            </TabsContent>
          </Tabs>
        </TabsContent>

        <TabsContent value="direct" className="space-y-4">
          <DirectTradeSettings />
        </TabsContent>

        <TabsContent value="preset" className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle>Preset Strategy Configuration</CardTitle>
              <CardDescription>Configure preset strategy parameters</CardDescription>
            </CardHeader>
            <CardContent className="space-y-6">
              <div className="grid md:grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label>Minimum Profit Factor</Label>
                  <div className="flex items-center gap-4">
                    <Slider
                      min={0.4}
                      max={3.0}
                      step={0.1}
                      value={[settings.profitFactorMinPreset ?? REALIZED_PROFIT_FACTOR_MIN_DEFAULT]}
                      onValueChange={([value]) => handleSettingChange("profitFactorMinPreset", value)}
                      className="flex-1"
                    />
                    <span className="text-sm font-medium w-10 text-right">
                      {(settings.profitFactorMinPreset ?? REALIZED_PROFIT_FACTOR_MIN_DEFAULT).toFixed(1)}
                    </span>
                  </div>
                </div>

                <div className="space-y-2">
                  <Label>Maximum Drawdown Time (hours)</Label>
                  <div className="flex items-center gap-4">
                    <Slider
                      min={1}
                      max={24}
                      step={0.5}
                      value={[settings.drawdownTimePreset ?? 5]}
                      onValueChange={([value]) => handleSettingChange("drawdownTimePreset", value)}
                      className="flex-1"
                    />
                    <span className="text-sm font-medium w-16 text-right">
                      {settings.drawdownTimePreset ?? 5}h
                    </span>
                  </div>
                </div>
              </div>

              <Separator />

              <div className="space-y-4">
                <div>
                  <h3 className="text-lg font-semibold">Historical Optimizer Coverage</h3>
                  <p className="text-xs text-muted-foreground">
                    The same persisted settings used by the Presets page and live Preset execution. TP and SL are ratios of exchange position cost.
                  </p>
                </div>
                <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
                  <PresetOptimizerSlider label="History" value={Number(settings.presetHistoryDays ?? 14)} min={1} max={14} step={1} suffix="d" onChange={(value) => handleSettingChange("presetHistoryDays", value)} />
                  <PresetOptimizerSlider label="Presets / symbol / type" value={Number(settings.presetCountPerSymbol ?? 4)} min={1} max={12} step={1} onChange={(value) => handleSettingChange("presetCountPerSymbol", value)} />
                  <PresetOptimizerSlider label="Indicator variants / type" value={Number(settings.presetMaxIndicatorVariants ?? 4)} min={1} max={12} step={1} onChange={(value) => handleSettingChange("presetMaxIndicatorVariants", value)} />
                  <PresetOptimizerSlider label="Signals / variant" value={Number(settings.presetMaxSignalsPerVariant ?? 48)} min={8} max={128} step={1} onChange={(value) => handleSettingChange("presetMaxSignalsPerVariant", value)} />
                  <PresetOptimizerSlider label="Maximum candles / symbol" value={Number(settings.presetMaxCandlesPerRun ?? 6000)} min={500} max={20000} step={500} onChange={(value) => handleSettingChange("presetMaxCandlesPerRun", value)} />
                  <PresetOptimizerSlider label="Trailing step factor" value={Number(settings.presetTrailStepRatio ?? 0.5)} min={0.1} max={1} step={0.1} onChange={(value) => handleSettingChange("presetTrailStepRatio", value)} />
                </div>

                <div className="grid gap-4 lg:grid-cols-4">
                  <div className="space-y-3 rounded-lg border p-3">
                    <Label>Take Profit / position cost</Label>
                    <PresetOptimizerSlider label="Minimum" value={Number(settings.presetTpMin ?? 3)} min={3} max={30} step={1} onChange={(value) => handleSettingChange("presetTpMin", value)} />
                    <PresetOptimizerSlider label="Maximum" value={Number(settings.presetTpMax ?? 30)} min={3} max={30} step={1} onChange={(value) => handleSettingChange("presetTpMax", value)} />
                    <PresetOptimizerSlider label="Step" value={Number(settings.presetTpStep ?? 5)} min={1} max={27} step={1} onChange={(value) => handleSettingChange("presetTpStep", value)} />
                  </div>
                  <div className="space-y-3 rounded-lg border p-3">
                    <Label>Stop Loss / Take Profit</Label>
                    <PresetOptimizerSlider label="Minimum" value={Number(settings.presetSlMin ?? 0.25)} min={0.25} max={2} step={0.25} onChange={(value) => handleSettingChange("presetSlMin", value)} />
                    <PresetOptimizerSlider label="Maximum" value={Number(settings.presetSlMax ?? 2)} min={0.25} max={2} step={0.25} onChange={(value) => handleSettingChange("presetSlMax", value)} />
                    <PresetOptimizerSlider label="Step" value={Number(settings.presetSlStep ?? 0.25)} min={0.25} max={1.75} step={0.25} onChange={(value) => handleSettingChange("presetSlStep", value)} />
                  </div>
                  <div className="space-y-3 rounded-lg border p-3">
                    <Label>Trailing activation ratio</Label>
                    <PresetOptimizerSlider label="Minimum" value={Number(settings.presetTrailStartMin ?? 0.5)} min={0.5} max={1.5} step={0.1} onChange={(value) => handleSettingChange("presetTrailStartMin", value)} />
                    <PresetOptimizerSlider label="Maximum" value={Number(settings.presetTrailStartMax ?? 1.5)} min={0.5} max={1.5} step={0.1} onChange={(value) => handleSettingChange("presetTrailStartMax", value)} />
                    <PresetOptimizerSlider label="Step" value={Number(settings.presetTrailStartStep ?? 0.1)} min={0.1} max={1} step={0.1} onChange={(value) => handleSettingChange("presetTrailStartStep", value)} />
                  </div>
                  <div className="space-y-3 rounded-lg border p-3">
                    <Label>Trailing stop ratio</Label>
                    <PresetOptimizerSlider label="Minimum" value={Number(settings.presetTrailStopMin ?? 0.2)} min={0.2} max={0.4} step={0.1} onChange={(value) => handleSettingChange("presetTrailStopMin", value)} />
                    <PresetOptimizerSlider label="Maximum" value={Number(settings.presetTrailStopMax ?? 0.4)} min={0.2} max={0.4} step={0.1} onChange={(value) => handleSettingChange("presetTrailStopMax", value)} />
                    <PresetOptimizerSlider label="Step" value={Number(settings.presetTrailStopStep ?? 0.1)} min={0.1} max={0.2} step={0.1} onChange={(value) => handleSettingChange("presetTrailStopStep", value)} />
                  </div>
                </div>

                <div className="grid gap-3 md:grid-cols-3">
                  <div className="flex items-center justify-between rounded-lg border p-3">
                    <Label>Auto-generate missing results</Label>
                    <Switch checked={settings.presetAutoGenerate !== false} onCheckedChange={(checked) => handleSettingChange("presetAutoGenerate", checked)} />
                  </div>
                  <div className="flex items-center justify-between rounded-lg border p-3">
                    <Label>Auto-select best / symbol / type</Label>
                    <Switch checked={settings.presetAutoSelect !== false} onCheckedChange={(checked) => handleSettingChange("presetAutoSelect", checked)} />
                  </div>
                  <div className="flex items-center justify-between rounded-lg border p-3">
                    <Label>Trailing independent from TP</Label>
                    <Switch checked={settings.presetTrailingIndependent !== false} onCheckedChange={(checked) => handleSettingChange("presetTrailingIndependent", checked)} />
                  </div>
                </div>

                <div className="space-y-2">
                  <Label>Common indication types</Label>
                  <div className="grid gap-2 sm:grid-cols-3 lg:grid-cols-5">
                    {PRESET_INDICATOR_TYPES.map((type) => {
                      const checked = presetIndicatorTypes.includes(type)
                      return (
                        <div key={type} className="flex items-center justify-between rounded-lg border px-3 py-2">
                          <Label className="text-xs uppercase">{type}</Label>
                          <Switch
                            checked={checked}
                            onCheckedChange={(enabled) => handleSettingChange(
                              "presetIndicatorTypes",
                              enabled
                                ? [...new Set([...presetIndicatorTypes, type])]
                                : presetIndicatorTypes.filter((item) => item !== type),
                            )}
                          />
                        </div>
                      )
                    })}
                  </div>
                </div>
              </div>

              <Separator />

              <div className="space-y-4">
                <h3 className="text-lg font-semibold">Strategy Type Enabling</h3>
                <p className="text-xs text-muted-foreground">
                  Enable or disable specific strategy types for preset trading.
                </p>
                <div className="grid md:grid-cols-3 gap-4">
                  <div className="flex items-center justify-between p-4 border rounded-lg">
                    <div>
                      <Label>Trailing Strategy</Label>
                      <p className="text-xs text-muted-foreground">Enable trailing stop strategy</p>
                    </div>
                    <Switch
                      checked={settings.presetTrailingEnabled === true}
                      onCheckedChange={(checked) => handleSettingChange("presetTrailingEnabled", checked)}
                    />
                  </div>

                  <div className="flex items-center justify-between p-4 border rounded-lg">
                    <div>
                      <Label>Block Strategy</Label>
                      <p className="text-xs text-muted-foreground">Enable block trading strategy</p>
                    </div>
                    <Switch
                      checked={presetBlockEnabled}
                      onCheckedChange={(checked) => {
                        updatePresetBlockSetting("presetBlockEnabled", checked)
                        handleSettingChange("presetBlockStrategy", checked)
                      }}
                    />
                  </div>

                  <div className="flex items-center justify-between p-4 border rounded-lg">
                    <div>
                      <Label>DCA Strategy</Label>
                      <p className="text-xs text-muted-foreground">Enable Dollar Cost Averaging strategy</p>
                    </div>
                    <Switch
                      checked={settings.presetDcaEnabled === true}
                      onCheckedChange={(checked) => handleSettingChange("presetDcaEnabled", checked)}
                    />
                  </div>
                </div>

                <div className={`space-y-4 rounded-lg border p-4 ${presetBlockEnabled ? "" : "opacity-60"}`}>
                  <div>
                    <h4 className="font-semibold">Block Strategy Type · Adjust</h4>
                    <p className="text-xs text-muted-foreground">
                      Counts 1–6 run independently. Target = Base × (1 + count × ratio × recovery step), with at most two recovery steps. Keep the increase until a positive result, then pause that Count. Orders submit only the unfilled delta.
                      Regular ladders use Base-derived Sets only; Active Real
                      counts independently include Pos-Count positions.
                    </p>
                  </div>
                  <div className={presetBlockEnabled ? "grid gap-4 md:grid-cols-2 xl:grid-cols-5" : "grid gap-4 md:grid-cols-2 xl:grid-cols-5 pointer-events-none"}>
                    <PresetOptimizerSlider
                      label="Volume ratio"
                      value={presetBlockVolumeRatio}
                      min={0.25}
                      max={3}
                      step={0.05}
                      onChange={(value) => updatePresetBlockSetting("presetBlockVolumeRatio", value)}
                    />
                    <PresetOptimizerSlider
                      label="ProfitFactor factor"
                      value={presetBlockProfitFactorRatio}
                      min={0.2}
                      max={5}
                      step={0.1}
                      onChange={(value) => updatePresetBlockSetting("presetBlockProfitFactorRatio", value)}
                    />
                    <PresetOptimizerSlider
                      label="Additive recovery steps"
                      value={presetBlockIncrementSteps}
                      min={1}
                      max={2}
                      step={1}
                      onChange={(value) => updatePresetBlockSetting("presetBlockIncrementSteps", value)}
                    />
                    <PresetOptimizerSlider
                      label="Independent Block counts"
                      value={presetBlockMaxStack}
                      min={1}
                      max={6}
                      step={1}
                      onChange={(value) => updatePresetBlockSetting("presetBlockMaxStack", value)}
                    />
                    <PresetOptimizerSlider
                      label="Post-profit pause ratio"
                      value={presetBlockPauseCountRatio}
                      min={1}
                      max={4}
                      step={0.5}
                      onChange={(value) => updatePresetBlockSetting("presetBlockPauseCountRatio", value)}
                    />
                  </div>
                  <div className="grid gap-3 md:grid-cols-2">
                    <div className="flex items-center justify-between rounded-lg border p-3">
                      <div>
                        <Label>Active Real-position Block</Label>
                        <p className="text-xs text-muted-foreground">Coordinate currently running Real exposure.</p>
                      </div>
                      <Switch
                        checked={Boolean(presetBlockActiveRealEnabled)}
                        disabled={!presetBlockEnabled}
                        onCheckedChange={(checked) => updatePresetBlockSetting("presetBlockActiveRealEnabled", checked)}
                      />
                    </div>
                    <div className="flex items-center justify-between rounded-lg border p-3">
                      <div>
                        <Label>Active Live-position Block</Label>
                        <p className="text-xs text-muted-foreground">Coordinate existing exchange exposure independently.</p>
                      </div>
                      <Switch
                        checked={Boolean(presetBlockActiveLiveEnabled)}
                        disabled={!presetBlockEnabled}
                        onCheckedChange={(checked) => updatePresetBlockSetting("presetBlockActiveLiveEnabled", checked)}
                      />
                    </div>
                  </div>
                  <div className="grid grid-cols-3 gap-2 text-[11px]">
                    {[1, 2, Math.max(3, Math.min(6, Math.floor(presetBlockMaxStack)))].map((count, index) => (
                      <div key={`${count}-${index}`} className="rounded border bg-muted/20 p-2 text-center tabular-nums">
                        Block {count}: {calculateBlockVolumeMultiplier(
                          count,
                          presetBlockVolumeRatio,
                          presetBlockIncrementSteps,
                        ).toFixed(2)}× total
                      </div>
                    ))}
                  </div>
                </div>
              </div>
                </CardContent>
              </Card>

              {/* ── Stage Evaluation Position-Count Thresholds ─────────────── */}
              <Card>
                <CardHeader>
                  <CardTitle>Continuous Row Evaluation</CardTitle>
                  <CardDescription>
                    Main evaluates each Base lineage over its latest completed
                    positions; Real evaluates promoted Main rows independently.
                    Live mirrors a validated Real row without a second hidden gate.
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <div className="grid md:grid-cols-2 gap-4">
                    <div className="space-y-2">
                      <Label>Main Row Lookback</Label>
                      <div className="flex items-center gap-3">
                        <Slider
                          min={8}
                          max={80}
                          step={1}
                          value={[settings.mainEvalPosCount ?? 25]}
                          onValueChange={([v]) => handleSettingChange("mainEvalPosCount", v)}
                          className="flex-1"
                        />
                        <span className="text-sm font-semibold w-10 text-right">
                          {settings.mainEvalPosCount ?? 25}
                        </span>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        Default 25 closed positions per exact Set lineage.
                      </p>
                    </div>

                    <div className="space-y-2">
                      <Label>Real Row Lookback</Label>
                      <div className="flex items-center gap-3">
                        <Slider
                          min={8}
                          max={80}
                          step={1}
                          value={[settings.realEvalPosCount ?? 20]}
                          onValueChange={([v]) => handleSettingChange("realEvalPosCount", v)}
                          className="flex-1"
                        />
                        <span className="text-sm font-semibold w-10 text-right">
                          {settings.realEvalPosCount ?? 20}
                        </span>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        Default 20 positions; successful rows are mirrored to Live.
                      </p>
                    </div>

                    <div className="space-y-2">
                      <Label>Live Row Lookback</Label>
                      <div className="flex items-center gap-3">
                        <Slider
                          min={5}
                          max={55}
                          step={5}
                          value={[settings.liveEvalPosCount ?? 20]}
                          onValueChange={([v]) => handleSettingChange("liveEvalPosCount", v)}
                          className="flex-1"
                        />
                        <span className="text-sm font-semibold w-10 text-right">
                          {settings.liveEvalPosCount ?? 20}
                        </span>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        Final Row-Real → Row-Live PF/DDT window; dispatch uses this result directly.
                      </p>
                    </div>

                    {/* Position-Count (Pos) Sets coordination ratio */}
                    <div className="space-y-2 md:col-span-3">
                      <Label>Position-Count (Pos) Sets Volume Ratio</Label>
                      <div className="flex items-center gap-3">
                        <Slider
                          min={POS_COUNT_VOLUME_RATIO_MIN}
                          max={POS_COUNT_VOLUME_RATIO_MAX}
                          step={POS_COUNT_VOLUME_RATIO_STEP}
                          value={[Number(settings.posCountsVolumeRatio ?? POS_COUNT_VOLUME_RATIO_DEFAULT)]}
                          onValueChange={([v]) => handleSettingChange("posCountsVolumeRatio", Number(v.toFixed(1)))}
                          className="flex-1"
                        />
                        <span className="text-sm font-semibold w-14 text-right">
                          {(Number(settings.posCountsVolumeRatio ?? POS_COUNT_VOLUME_RATIO_DEFAULT)).toFixed(1)}
                        </span>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {posCountVolumeRatioToSetMultiplier(
                          settings.posCountsVolumeRatio ?? POS_COUNT_VOLUME_RATIO_DEFAULT,
                        ).toFixed(4)}× Base volume per valid Set; ratio 10 = 0.02×.
                      </p>
                    </div>
                  </div>
                </CardContent>
              </Card>
            </TabsContent>

        <TabsContent value="auto">
          <AutoIndicationSettings />
        </TabsContent>
      </Tabs>
    </TabsContent>
  )
}
