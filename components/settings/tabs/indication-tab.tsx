"use client"
import {COMMON_CATALOG_TYPES} from "@/lib/common-indicators/catalog"
import {VolumeRatioSliders} from "@/shared/cts-volume/sliders.tsx"

import { useState } from "react"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Label } from "@/components/ui/label"
import { Slider } from "@/components/ui/slider"
import { Switch } from "@/components/ui/switch"
import { Input } from "@/components/ui/input"
import { Button } from "@/components/ui/button"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { SignalIndicationSettings } from "@/components/settings/signal-indication-settings"
import {
  FAMILY_VOLUME_DEFAULTS,
  INDICATION_FAMILY_NAMES,
} from "@/lib/indication-families"
import {
  OPTIMAL_PAUSE_DISTANCE_CHOICES_DEFAULT,
  OPTIMAL_PAUSE_INTERFERENCE_DEFAULT,
  OPTIMAL_PAUSE_LOSS_DISTANCE_DEFAULT,
  OPTIMAL_PAUSE_LOSS_SECONDS_DEFAULT,
  OPTIMAL_PAUSE_RECALC_SAMPLES_DEFAULT,
  OPTIMAL_PAUSE_TIME_CHOICES_DEFAULT,
  OPTIMAL_PAUSE_WIN_DISTANCE_DEFAULT,
  OPTIMAL_PAUSE_WIN_SECONDS_DEFAULT,
} from "@/lib/indication-optimal-pause"

const TREND_TIMEFRAMES = [1, 5, 15, 30]

interface IndicationTabProps {
  settings: any
  handleSettingChange: (key: string, value: any) => void
  getMinIndicationInterval: () => number
}

export function IndicationTab({ settings, handleSettingChange, getMinIndicationInterval }: IndicationTabProps) {
  const [indicationSubTab, setIndicationSubTab] = useState("main")
  const [indicationMainSubTab, setIndicationMainSubTab] = useState("main")

  // Safety check for undefined settings
  if (!settings) {
    return <div>Loading settings...</div>
  }

  const numericListValue = (value: unknown, fallback: number[]) =>
    Array.isArray(value) ? value.join(", ") : typeof value === "string" ? value : fallback.join(", ")
  const activeMarketExitValues = new Set(
    (Array.isArray(settings.activeMarketExitSituations)
      ? settings.activeMarketExitSituations
      : String(settings.activeMarketExitSituations || "momentum,range_extension,activity_fade").split(","))
      .map((value: unknown) => String(value).trim())
      .filter(Boolean),
  )
  const toggleActiveMarketExit = (situation: string) => {
    const next = new Set(activeMarketExitValues)
    if (next.has(situation) && next.size > 1) next.delete(situation)
    else next.add(situation)
    handleSettingChange("activeMarketExitSituations", Array.from(next))
  }
  const trendTimeframeValues: unknown[] = Array.isArray(settings.trendTimeframesMinutes)
    ? settings.trendTimeframesMinutes
    : String(settings.trendTimeframesMinutes || "1,5,15,30").split(",")
  const selectedTrendTimeframes = new Set<number>(
    trendTimeframeValues
      .map((value) => Number(value))
      .filter((value): value is number => Number.isFinite(value)),
  )
  const toggleTrendTimeframe = (minutes: number, enabled: boolean) => {
    const next = new Set(selectedTrendTimeframes)
    if (enabled) next.add(minutes)
    else if (next.size > 1) next.delete(minutes)
    handleSettingChange("trendTimeframesMinutes", Array.from(next).sort((left, right) => left - right))
  }

  return (
    <Tabs value={indicationSubTab} onValueChange={setIndicationSubTab}>
      <TabsList>
        <TabsTrigger value="main">Default + Additional</TabsTrigger>
        <TabsTrigger value="common">Common + Signal</TabsTrigger>
      </TabsList>

      <TabsContent value="main" className="space-y-4">
      <Card><CardHeader><CardTitle>Relational volume · Indication types</CardTitle></CardHeader><CardContent><VolumeRatioSliders overall value={settings.relationalVolumeRatios} onChange={v=>handleSettingChange("relationalVolumeRatios",v)} buckets={{indicationTypes:['direction','move','active','common','technical','trend','break','special','signal','tactic','inverse',...INDICATION_FAMILY_NAMES,...COMMON_CATALOG_TYPES]}}/></CardContent></Card>

      <Card>
        <CardHeader>
          <CardTitle>Optimal Pause</CardTitle>
          <CardDescription>
            Each indication, type, config and direction waits out its own time and minimum price move before it can validate again.
            The opposite direction is not paused. A win and a loss on the same direction keep separate gates, and each lane retunes them from its own results.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex items-center justify-between">
            <Label>Enable optimal pause</Label>
            <Switch
              checked={settings.optimalPauseEnabled !== false}
              onCheckedChange={(checked) => handleSettingChange("optimalPauseEnabled", checked)}
            />
          </div>
          <div className="grid gap-4 md:grid-cols-2">
            <div className="space-y-2">
              <Label>After a win: pause (seconds)</Label>
              <Slider min={1} max={600} step={1} value={[settings.optimalPauseWinSeconds ?? OPTIMAL_PAUSE_WIN_SECONDS_DEFAULT]} onValueChange={([value]) => handleSettingChange("optimalPauseWinSeconds", value)} />
              <p className="text-xs text-muted-foreground">{settings.optimalPauseWinSeconds ?? OPTIMAL_PAUSE_WIN_SECONDS_DEFAULT}s</p>
            </div>
            <div className="space-y-2">
              <Label>After a win: minimum distance (%)</Label>
              <Slider min={0.01} max={2} step={0.01} value={[settings.optimalPauseWinDistancePct ?? OPTIMAL_PAUSE_WIN_DISTANCE_DEFAULT]} onValueChange={([value]) => handleSettingChange("optimalPauseWinDistancePct", value)} />
              <p className="text-xs text-muted-foreground">{(settings.optimalPauseWinDistancePct ?? OPTIMAL_PAUSE_WIN_DISTANCE_DEFAULT).toFixed(2)}%</p>
            </div>
            <div className="space-y-2">
              <Label>After a loss: pause (seconds)</Label>
              <Slider min={1} max={3600} step={1} value={[settings.optimalPauseLossSeconds ?? OPTIMAL_PAUSE_LOSS_SECONDS_DEFAULT]} onValueChange={([value]) => handleSettingChange("optimalPauseLossSeconds", value)} />
              <p className="text-xs text-muted-foreground">{settings.optimalPauseLossSeconds ?? OPTIMAL_PAUSE_LOSS_SECONDS_DEFAULT}s</p>
            </div>
            <div className="space-y-2">
              <Label>After a loss: minimum distance (%)</Label>
              <Slider min={0.01} max={5} step={0.01} value={[settings.optimalPauseLossDistancePct ?? OPTIMAL_PAUSE_LOSS_DISTANCE_DEFAULT]} onValueChange={([value]) => handleSettingChange("optimalPauseLossDistancePct", value)} />
              <p className="text-xs text-muted-foreground">{(settings.optimalPauseLossDistancePct ?? OPTIMAL_PAUSE_LOSS_DISTANCE_DEFAULT).toFixed(2)}%</p>
            </div>
          </div>
          <div className="grid gap-3 md:grid-cols-3">
            <div className="space-y-1">
              <Label className="text-xs">Time choices (seconds)</Label>
              <Input value={numericListValue(settings.optimalPauseTimeChoices, [...OPTIMAL_PAUSE_TIME_CHOICES_DEFAULT])} onChange={(event) => handleSettingChange("optimalPauseTimeChoices", event.target.value)} />
            </div>
            <div className="space-y-1">
              <Label className="text-xs">Distance choices (%)</Label>
              <Input value={numericListValue(settings.optimalPauseDistanceChoices, [...OPTIMAL_PAUSE_DISTANCE_CHOICES_DEFAULT])} onChange={(event) => handleSettingChange("optimalPauseDistanceChoices", event.target.value)} />
            </div>
            <div className="space-y-2">
              <Label>Interference (0.5–5, step 0.1)</Label>
              <Slider min={0.5} max={5} step={0.1} value={[settings.optimalPauseInterference ?? OPTIMAL_PAUSE_INTERFERENCE_DEFAULT]} onValueChange={([value]) => handleSettingChange("optimalPauseInterference", value)} />
              <p className="text-xs text-muted-foreground">
                {(settings.optimalPauseInterference ?? OPTIMAL_PAUSE_INTERFERENCE_DEFAULT).toFixed(1)}× local volatility. Higher asks for a cleaner move. A small take-profit still caps the distance under that target.
              </p>
            </div>
            <div className="space-y-1">
              <Label className="text-xs">Samples before a lane retunes</Label>
              <Slider min={4} max={200} step={1} value={[settings.optimalPauseRecalcSamples ?? OPTIMAL_PAUSE_RECALC_SAMPLES_DEFAULT]} onValueChange={([value]) => handleSettingChange("optimalPauseRecalcSamples", value)} />
              <p className="text-xs text-muted-foreground">{settings.optimalPauseRecalcSamples ?? OPTIMAL_PAUSE_RECALC_SAMPLES_DEFAULT} new results, per outcome</p>
            </div>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Pattern, Fibonacci, forecast, geometric, trend combination</CardTitle>
          <CardDescription>
            Each config is its own lane. A volume spike does not increase the order: size is cut toward the tape's own baseline. Micro impulse is a three-close continuation that must clear about two round trips; reversal and Fibonacci stay smaller.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3 md:grid-cols-2">
          {([
            ["familyPatternEnabled", "Pattern", FAMILY_VOLUME_DEFAULTS.pattern],
            ["familyFibonacciEnabled", "Fibonacci pullback", FAMILY_VOLUME_DEFAULTS.fibonacci],
            ["familyForecastEnabled", "Forecast", FAMILY_VOLUME_DEFAULTS.forecast],
            ["familyGeometricEnabled", "Geometric channel", FAMILY_VOLUME_DEFAULTS.geometric],
            ["familyTrendComboEnabled", "Trend plus last part", FAMILY_VOLUME_DEFAULTS.trend_combo],
          ] as const).map(([key, label, volume]) => (
            <div key={key} className="flex items-center justify-between gap-3 rounded-lg border px-3 py-2">
              <div>
                <Label>{label}</Label>
                <p className="text-xs text-muted-foreground">Default order weight {volume.toFixed(2)}</p>
              </div>
              <Switch
                checked={settings[key] !== false}
                onCheckedChange={(checked) => handleSettingChange(key, checked)}
              />
            </div>
          ))}
        </CardContent>
      </Card>

        <Tabs value={indicationMainSubTab} onValueChange={setIndicationMainSubTab}>
          <TabsList className="h-auto w-full flex-wrap justify-start">
            <TabsTrigger value="main">Default · Direction / Move / Active</TabsTrigger>
            <TabsTrigger value="optimal">Optimal</TabsTrigger>
            <TabsTrigger value="auto">Auto</TabsTrigger>
            <TabsTrigger value="trend">Trend</TabsTrigger>
          </TabsList>

          <TabsContent value="main" className="space-y-4">
            <Card>
              <CardHeader>
                <CardTitle>Main Indication Settings</CardTitle>
                <CardDescription>Configure Direction, Move, and Active indication parameters</CardDescription>
              </CardHeader>
              <CardContent className="space-y-6">
                <div className="space-y-3 rounded-lg border border-primary/20 bg-primary/5 p-4">
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <Label>Default higher-range coordination</Label>
                      <p className="text-xs text-muted-foreground">
                        Direction, Move and Active stay independent. Direction ranges share the newest post-reversal regime;
                        Move and Active coordinate their same-direction ranges without that reversal gate.
                      </p>
                    </div>
                    <Switch
                      checked={settings.defaultCoordinationEnabled !== false}
                      onCheckedChange={(checked) => handleSettingChange("defaultCoordinationEnabled", checked)}
                    />
                  </div>
                  <div className="grid gap-3 md:grid-cols-3">
                    <div className="space-y-1">
                      <Label className="text-xs">Calculation ranges (samples)</Label>
                      <Input
                        value={numericListValue(settings.defaultCoordinationRanges, [2, 5, 10, 20, 30])}
                        onChange={(event) =>
                          handleSettingChange("defaultCoordinationRanges", event.target.value)}
                        placeholder="2, 5, 10, 20, 30"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label className="text-xs">PositionCost steps</Label>
                      <Input
                        value={numericListValue(settings.defaultCoordinationRangeSteps, [2, 2.5, 3])}
                        onChange={(event) =>
                          handleSettingChange("defaultCoordinationRangeSteps", event.target.value)}
                        placeholder="2, 2.5, 3"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label className="text-xs">Drawdown ratios</Label>
                      <Input
                        value={numericListValue(settings.defaultCoordinationDrawdownRatios, [1, 1.5, 2])}
                        onChange={(event) =>
                          handleSettingChange("defaultCoordinationDrawdownRatios", event.target.value)}
                        placeholder="1, 1.5, 2"
                      />
                    </div>
                  </div>
                  <div className="grid gap-3 md:grid-cols-3">
                    <div className="space-y-1">
                      <Label className="text-xs">Minimum directional agreement</Label>
                      <Slider
                        min={0.5}
                        max={1}
                        step={0.05}
                        value={[settings.defaultCoordinationMinAgreement ?? 0.6]}
                        onValueChange={([value]) =>
                          handleSettingChange("defaultCoordinationMinAgreement", value)}
                      />
                      <p className="text-xs text-muted-foreground">
                        {Math.round((settings.defaultCoordinationMinAgreement ?? 0.6) * 100)}%
                      </p>
                    </div>
                    <div className="space-y-1">
                      <Label className="text-xs">Higher-range drawdown scale</Label>
                      <Slider
                        min={0}
                        max={2}
                        step={0.1}
                        value={[settings.defaultCoordinationHigherRangeDrawdownScale ?? 0.5]}
                        onValueChange={([value]) =>
                          handleSettingChange("defaultCoordinationHigherRangeDrawdownScale", value)}
                      />
                      <p className="text-xs text-muted-foreground">
                        +{(settings.defaultCoordinationHigherRangeDrawdownScale ?? 0.5).toFixed(1)} × range relation
                      </p>
                    </div>
                    <div className="flex items-center justify-between rounded-md border bg-background px-3 py-2">
                      <div>
                        <Label className="text-xs">Direction: after reversal only</Label>
                        <p className="text-[10px] text-muted-foreground">
                          Anchor every Direction range at the same newest reversal
                        </p>
                      </div>
                      <Switch
                        checked={settings.directionPostChangeOnly !== false}
                        onCheckedChange={(checked) => handleSettingChange("directionPostChangeOnly", checked)}
                      />
                    </div>
                  </div>
                  <div className="grid gap-3 md:grid-cols-2">
                    <div className="space-y-1">
                      <Label className="text-xs">Minimum agreeing windows</Label>
                      <Input
                        type="number"
                        min={1}
                        max={4}
                        value={settings.defaultCoordinationMinimumSignals ?? 3}
                        onChange={(event) =>
                          handleSettingChange("defaultCoordinationMinimumSignals", Number(event.target.value))}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label className="text-xs">Minimum short difference / PositionCost</Label>
                      <Input
                        type="number"
                        min={0}
                        max={5}
                        step={0.05}
                        value={settings.defaultCoordinationShortDifferenceRatio ?? 0.1}
                        onChange={(event) =>
                          handleSettingChange("defaultCoordinationShortDifferenceRatio", Number(event.target.value))}
                      />
                    </div>
                  </div>
                </div>

                <div className="space-y-3 rounded-lg border bg-muted/20 p-4">
                  <div>
                    <Label>Independent Set configuration grid</Label>
                    <p className="text-xs text-muted-foreground">
                      Sparse lists are evaluated as exact configurations. Direction, Move and Active keep independent
                      Long/Short Sets; relative higher-range calculations remain additional to this base grid.
                    </p>
                  </div>
                  <div className="grid gap-3 md:grid-cols-3">
                    <div className="space-y-1">
                      <Label className="text-xs">Sample ranges</Label>
                      <Input
                        value={numericListValue(
                          settings.indicationSampleRanges,
                          Array.from({ length: 29 }, (_, index) => index + 2),
                        )}
                        onChange={(event) => handleSettingChange("indicationSampleRanges", event.target.value)}
                        placeholder="2, 5, 10, 20, 30"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label className="text-xs">Drawdown / PositionCost ratios</Label>
                      <Input
                        value={numericListValue(settings.indicationDrawdownRatios, [0.5, 1, 1.5])}
                        onChange={(event) => handleSettingChange("indicationDrawdownRatios", event.target.value)}
                        placeholder="0.5, 1, 1.5"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label className="text-xs">Latest-window ratios</Label>
                      <Input
                        value={numericListValue(settings.indicationLastPartRatios, [0.25, 0.5])}
                        onChange={(event) => handleSettingChange("indicationLastPartRatios", event.target.value)}
                        placeholder="0.25, 0.5"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label className="text-xs">Score factor multipliers</Label>
                      <Input
                        value={numericListValue(settings.indicationFactorMultipliers, [0.9, 1, 1.1])}
                        onChange={(event) => handleSettingChange("indicationFactorMultipliers", event.target.value)}
                        placeholder="1"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label className="text-xs">Active thresholds</Label>
                      <Input
                        value={numericListValue(settings.activeThresholds, [0.5, 1, 1.5, 2, 2.5])}
                        onChange={(event) => handleSettingChange("activeThresholds", event.target.value)}
                        placeholder="0.5, 1.5, 2.5"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label className="text-xs">Active current / previous activity ratios</Label>
                      <Input
                        value={numericListValue(settings.activeTimeRatios, [0.5, 1])}
                        onChange={(event) => handleSettingChange("activeTimeRatios", event.target.value)}
                        placeholder="0.5, 1"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label className="text-xs">Active outbreak position ranges</Label>
                      <Input
                        value={numericListValue(settings.activeOutbreakRanges, [3, 5, 10])}
                        onChange={(event) => handleSettingChange("activeOutbreakRanges", event.target.value)}
                        placeholder="3, 5, 10"
                      />
                      <p className="text-[11px] text-muted-foreground">Each range compares two causal, non-overlapping market windows.</p>
                    </div>
                    <div className="space-y-1">
                      <Label className="text-xs">Active SL · × PositionCost</Label>
                      <Input
                        value={numericListValue(settings.activeStopLossPositionCostRatios, [2, 3, 5])}
                        onChange={(event) => handleSettingChange("activeStopLossPositionCostRatios", event.target.value)}
                        placeholder="2, 3, 5"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label className="text-xs">Active TP exit multipliers</Label>
                      <Input
                        value={numericListValue(settings.activeTakeProfitMultipliers, [1.25, 1.5, 1])}
                        onChange={(event) => handleSettingChange("activeTakeProfitMultipliers", event.target.value)}
                        placeholder="1.25, 1.5, 1"
                      />
                    </div>
                  </div>
                  <div className="space-y-2 rounded-md border bg-background/70 p-3">
                    <Label className="text-xs">Active TP market-exit situations</Label>
                    <div className="flex flex-wrap gap-2">
                      {[
                        ["momentum", "Momentum"],
                        ["range_extension", "Range extension"],
                        ["activity_fade", "Activity fade"],
                      ].map(([value, label]) => (
                        <Button
                          key={value}
                          type="button"
                          size="sm"
                          variant={activeMarketExitValues.has(value) ? "default" : "outline"}
                          className="h-7 text-xs"
                          onClick={() => toggleActiveMarketExit(value)}
                        >
                          {label}
                        </Button>
                      ))}
                    </div>
                    <p className="text-[11px] text-muted-foreground">
                      Every selected exit situation is crossed with every SL profile and remains an independent Set.
                    </p>
                  </div>
                  <div className="grid gap-3 border-t pt-3 md:grid-cols-[minmax(0,1fr)_9rem_9rem]">
                    <div className="space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <Label className="text-xs">Active Advanced activity ratios</Label>
                        <Switch
                          checked={settings.activeAdvancedEnabled !== false}
                          onCheckedChange={(checked) => handleSettingChange("activeAdvancedEnabled", checked)}
                        />
                      </div>
                      <Input
                        value={numericListValue(settings.activeAdvancedActivityRatios, [0.5, 1, 1.5, 2, 2.5, 3])}
                        onChange={(event) => handleSettingChange("activeAdvancedActivityRatios", event.target.value)}
                        placeholder="0.5, 1.5, 3"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label className="text-xs">Minimum positions</Label>
                      <Input
                        type="number"
                        min={2}
                        step={1}
                        value={settings.activeAdvancedMinPositions ?? 3}
                        onChange={(event) =>
                          handleSettingChange("activeAdvancedMinPositions", Number(event.target.value))}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label className="text-xs">Continuation ratio</Label>
                      <Input
                        type="number"
                        min={0}
                        max={1}
                        step={0.05}
                        value={settings.activeAdvancedContinuationRatio ?? 0.6}
                        onChange={(event) =>
                          handleSettingChange("activeAdvancedContinuationRatio", Number(event.target.value))}
                      />
                    </div>
                  </div>
                </div>

                {/* Market Activity Configuration */}
                <div className="space-y-4 border-b pb-4">
                  <h3 className="text-lg font-semibold">Market Activity</h3>
                  <div className="flex items-center justify-between">
                    <Label>Enable Market Activity Monitoring</Label>
                    <Switch
                      checked={settings.marketActivityEnabled !== false}
                      onCheckedChange={(checked) => handleSettingChange("marketActivityEnabled", checked)}
                    />
                  </div>

                  <div className="grid md:grid-cols-2 gap-4">
                    <div className="space-y-2">
                      <Label>Calculation Range (5-20 sec)</Label>
                      <Slider
                        min={5}
                        max={20}
                        step={1}
                        value={[settings.marketActivityCalculationRange || 10]}
                        onValueChange={([value]) => handleSettingChange("marketActivityCalculationRange", value)}
                      />
                      <p className="text-xs text-muted-foreground">
                        Current: {settings.marketActivityCalculationRange || 10}s
                      </p>
                    </div>

                    <div className="space-y-2">
                      <Label>Active Factor (1-20)</Label>
                      <Slider
                        min={1}
                        max={20}
                        step={1}
                        value={[settings.marketActivityPositionCostRatio || 2]}
                        onValueChange={([value]) => handleSettingChange("marketActivityPositionCostRatio", value)}
                      />
                      <p className="text-xs text-muted-foreground">
                        Current: {settings.marketActivityPositionCostRatio || 2}
                      </p>
                      <p className="text-xs text-blue-600 dark:text-blue-400">
                        Calculation: Active Factor = Position Cost × Market Activity × Volume Ratio. Higher values
                        increase position sensitivity to market movements.
                      </p>
                    </div>
                  </div>
                </div>

                {/* Direction Indication */}
                <div className="space-y-4 border-b pb-4">
                  <div className="flex items-center justify-between">
                    <h3 className="text-lg font-semibold">Direction Indication</h3>
                    <Switch
                      checked={settings.directionEnabled !== false}
                      onCheckedChange={(checked) => handleSettingChange("directionEnabled", checked)}
                    />
                  </div>

                  <div className="grid md:grid-cols-2 gap-4">
                    <div className="space-y-2">
                      <Label>Interval ({getMinIndicationInterval()}-1000ms, step 50ms)</Label>
                      <Slider
                        min={getMinIndicationInterval()}
                        max={1000}
                        step={50}
                        value={[Math.max(settings.directionInterval || 100, getMinIndicationInterval())]}
                        onValueChange={([value]) => handleSettingChange("directionInterval", value)}
                      />
                      <p className="text-xs text-muted-foreground">
                        Current: {settings.directionInterval || 100}ms (Min: {getMinIndicationInterval()}ms based on Main
                        Engine)
                      </p>
                    </div>

                    <div className="space-y-2">
                      <Label>Timeout (0-10 sec, step 1 sec)</Label>
                      <Slider
                        min={0}
                        max={10}
                        step={1}
                        value={[settings.directionTimeout || 0]}
                        onValueChange={([value]) => handleSettingChange("directionTimeout", value)}
                      />
                      <p className="text-xs text-muted-foreground">Current: {settings.directionTimeout || 0}s</p>
                    </div>

                    <div className="space-y-2">
                      <Label>Price Diff Factor (0.5-20, step 0.5)</Label>
                      <Slider
                        min={0.5}
                        max={20}
                        step={0.5}
                        value={[settings.directionPriceDiffFactor || 2]}
                        onValueChange={([value]) => handleSettingChange("directionPriceDiffFactor", value)}
                      />
                      <p className="text-xs text-muted-foreground">
                        Current: {settings.directionPriceDiffFactor || 2}
                      </p>
                    </div>

                    <div className="space-y-2">
                      <Label>Time Factor (0.5-20, step 0.5)</Label>
                      <Slider
                        min={0.5}
                        max={20}
                        step={0.5}
                        value={[settings.directionTimeFactor || 1.5]}
                        onValueChange={([value]) => handleSettingChange("directionTimeFactor", value)}
                      />
                      <p className="text-xs text-muted-foreground">
                        Current: {settings.directionTimeFactor || 1.5}
                      </p>
                    </div>
                  </div>
                </div>

                {/* Move Indication */}
                <div className="space-y-4 border-b pb-4">
                  <div className="flex items-center justify-between">
                    <h3 className="text-lg font-semibold">Move Indication</h3>
                    <Switch
                      checked={settings.moveEnabled !== false}
                      onCheckedChange={(checked) => handleSettingChange("moveEnabled", checked)}
                    />
                  </div>

                  <div className="grid md:grid-cols-2 gap-4">
                    <div className="space-y-2">
                      <Label>Interval ({getMinIndicationInterval()}-1000ms, step 50ms)</Label>
                      <Slider
                        min={getMinIndicationInterval()}
                        max={1000}
                        step={50}
                        value={[Math.max(settings.moveInterval || 100, getMinIndicationInterval())]}
                        onValueChange={([value]) => handleSettingChange("moveInterval", value)}
                      />
                      <p className="text-xs text-muted-foreground">
                        Current: {settings.moveInterval || 100}ms (Min: {getMinIndicationInterval()}ms based on Main
                        Engine)
                      </p>
                    </div>

                    <div className="space-y-2">
                      <Label>Timeout (0-10 sec, step 1 sec)</Label>
                      <Slider
                        min={0}
                        max={10}
                        step={1}
                        value={[settings.moveTimeout || 0]}
                        onValueChange={([value]) => handleSettingChange("moveTimeout", value)}
                      />
                      <p className="text-xs text-muted-foreground">Current: {settings.moveTimeout || 0}s</p>
                    </div>

                    <div className="space-y-2">
                      <Label>Move Threshold (0-5%, step 0.1%)</Label>
                      <Slider
                        min={0}
                        max={5}
                        step={0.1}
                        value={[settings.moveThreshold || 0.15]}
                        onValueChange={([value]) => handleSettingChange("moveThreshold", value)}
                      />
                      <p className="text-xs text-muted-foreground">
                        Current: {(settings.moveThreshold || 0.15).toFixed(2)}%
                      </p>
                    </div>

                    <div className="space-y-2">
                      <Label>Trailing Range Time (sec) (5-600)</Label>
                      <Slider
                        min={5}
                        max={600}
                        step={5}
                        value={[settings.moveTrailingRangeTime || 60]}
                        onValueChange={([value]) => handleSettingChange("moveTrailingRangeTime", value)}
                      />
                      <p className="text-xs text-muted-foreground">
                        Current: {settings.moveTrailingRangeTime || 60}s
                      </p>
                    </div>
                  </div>
                </div>

                {/* Active/Outbreak runtime and shared filters */}
                <div className="space-y-4">
                  <div className="flex items-center justify-between">
                    <div>
                      <h3 className="text-lg font-semibold">Active / Outbreak runtime</h3>
                      <p className="text-xs text-muted-foreground">
                        Runs after the primary indication families and immediately before Trend. Position ranges,
                        thresholds and the complete SL × market-exit matrix are configured in the Set grid above.
                      </p>
                    </div>
                    <Switch
                      checked={settings.activeEnabled !== false}
                      onCheckedChange={(checked) => handleSettingChange("activeEnabled", checked)}
                    />
                  </div>

                  <div className="grid md:grid-cols-2 gap-4">
                    <div className="space-y-2">
                      <Label>Interval ({getMinIndicationInterval()}-1000ms, step 50ms)</Label>
                      <Slider
                        min={getMinIndicationInterval()}
                        max={1000}
                        step={50}
                        value={[Math.max(settings.activeInterval || 100, getMinIndicationInterval())]}
                        onValueChange={([value]) => handleSettingChange("activeInterval", value)}
                      />
                      <p className="text-xs text-muted-foreground">
                        Current: {settings.activeInterval || 100}ms (Min: {getMinIndicationInterval()}ms based on Main
                        Engine)
                      </p>
                    </div>

                    <div className="space-y-2">
                      <Label>Timeout (0-10 sec, step 1 sec)</Label>
                      <Slider
                        min={0}
                        max={10}
                        step={1}
                        value={[settings.activeTimeout || 0]}
                        onValueChange={([value]) => handleSettingChange("activeTimeout", value)}
                      />
                      <p className="text-xs text-muted-foreground">Current: {settings.activeTimeout || 0}s</p>
                    </div>

                    <div className="space-y-2">
                      <Label>Noise Filter (0-1%, step 0.01%)</Label>
                      <Slider
                        min={0}
                        max={1}
                        step={0.01}
                        value={[settings.activeNoiseFilter ?? 0.05]}
                        onValueChange={([value]) => handleSettingChange("activeNoiseFilter", value)}
                      />
                      <p className="text-xs text-muted-foreground">
                        Current: {(settings.activeNoiseFilter ?? 0.05).toFixed(2)}%
                      </p>
                    </div>

                    <div className="space-y-2">
                      <Label>Volatility Weight (0-1, step 0.1)</Label>
                      <Slider
                        min={0}
                        max={1}
                        step={0.1}
                        value={[settings.activeVolatilityWeight ?? 0.3]}
                        onValueChange={([value]) => handleSettingChange("activeVolatilityWeight", value)}
                      />
                      <p className="text-xs text-muted-foreground">
                        Current: {(settings.activeVolatilityWeight ?? 0.3).toFixed(1)}
                      </p>
                    </div>
                  </div>
                </div>
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="optimal" className="space-y-4">
            <Card>
              <CardHeader>
                <CardTitle>Optimal Indication Settings</CardTitle>
                <CardDescription>Configure optimal indication parameters for entry/exit optimization</CardDescription>
              </CardHeader>
              <CardContent className="space-y-6">
                <div className="flex items-center justify-between">
                  <div>
                    <Label>Enable Optimal Indication</Label>
                    <p className="text-xs text-muted-foreground">
                      Use optimal timing for entries and exits based on market conditions
                    </p>
                  </div>
                  <Switch
                    checked={settings.optimalEnabled !== false}
                    onCheckedChange={(checked) => handleSettingChange("optimalEnabled", checked)}
                  />
                </div>

                <div className="space-y-2 rounded-lg border bg-muted/20 p-3">
                  <Label>Optimal independent sample ranges</Label>
                  <Input
                    value={numericListValue(
                      settings.optimalSampleRanges,
                      Array.from({ length: 29 }, (_, index) => index + 2),
                    )}
                    onChange={(event) => handleSettingChange("optimalSampleRanges", event.target.value)}
                    placeholder="2, 5, 10, 20, 30"
                  />
                  <p className="text-xs text-muted-foreground">
                    Each range is evaluated independently per direction; consecutive-step detection uses three times
                    the selected range without sharing state with Direction, Move or Active.
                  </p>
                </div>

                <div className="grid md:grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <Label>Interval ({getMinIndicationInterval()}-1000ms, step 50ms)</Label>
                    <Slider
                      min={getMinIndicationInterval()}
                      max={1000}
                      step={50}
                      value={[Math.max(settings.optimalInterval || 200, getMinIndicationInterval())]}
                      onValueChange={([value]) => handleSettingChange("optimalInterval", value)}
                    />
                    <p className="text-xs text-muted-foreground">
                      Current: {settings.optimalInterval || 200}ms (Min: {getMinIndicationInterval()}ms based on Main
                      Engine)
                    </p>
                  </div>

                  <div className="space-y-2">
                    <Label>Timeout (0-10 sec, step 1 sec)</Label>
                    <Slider
                      min={0}
                      max={10}
                      step={1}
                      value={[settings.optimalTimeout || 0]}
                      onValueChange={([value]) => handleSettingChange("optimalTimeout", value)}
                    />
                    <p className="text-xs text-muted-foreground">Current: {settings.optimalTimeout || 0}s</p>
                  </div>

                  <div className="space-y-2">
                    <Label>Lookback Period (sec) (10-300)</Label>
                    <Slider
                      min={10}
                      max={300}
                      step={10}
                      value={[settings.optimalLookbackPeriod || 60]}
                      onValueChange={([value]) => handleSettingChange("optimalLookbackPeriod", value)}
                    />
                    <p className="text-xs text-muted-foreground">
                      Current: {settings.optimalLookbackPeriod || 60}s
                    </p>
                  </div>

                  <div className="space-y-2">
                    <Label>Confidence Threshold (0.5-1.0, step 0.05)</Label>
                    <Slider
                      min={0.5}
                      max={1.0}
                      step={0.05}
                      value={[settings.optimalConfidenceThreshold || 0.7]}
                      onValueChange={([value]) => handleSettingChange("optimalConfidenceThreshold", value)}
                    />
                    <p className="text-xs text-muted-foreground">
                      Current: {(settings.optimalConfidenceThreshold || 0.7).toFixed(2)}
                    </p>
                  </div>

                  <div className="space-y-2">
                    <Label>Risk Factor (0.1-2.0, step 0.1)</Label>
                    <Slider
                      min={0.1}
                      max={2.0}
                      step={0.1}
                      value={[settings.optimalRiskFactor || 1.0]}
                      onValueChange={([value]) => handleSettingChange("optimalRiskFactor", value)}
                    />
                    <p className="text-xs text-muted-foreground">
                      Current: {(settings.optimalRiskFactor || 1.0).toFixed(1)}
                    </p>
                  </div>

                  <div className="space-y-2">
                    <Label>Reward Factor (0.1-3.0, step 0.1)</Label>
                    <Slider
                      min={0.1}
                      max={3.0}
                      step={0.1}
                      value={[settings.optimalRewardFactor || 1.5]}
                      onValueChange={([value]) => handleSettingChange("optimalRewardFactor", value)}
                    />
                    <p className="text-xs text-muted-foreground">
                      Current: {(settings.optimalRewardFactor || 1.5).toFixed(1)}
                    </p>
                  </div>
                </div>
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="auto" className="space-y-4">
            <Card>
              <CardHeader>
                <CardTitle>Auto Indication Settings</CardTitle>
                <CardDescription>Configure automatic indication adjustment parameters</CardDescription>
              </CardHeader>
              <CardContent className="space-y-6">
                <div className="flex items-center justify-between">
                  <div>
                    <Label>Enable Auto Indication</Label>
                    <p className="text-xs text-muted-foreground">
                      Automatically adjust indication parameters based on market conditions
                    </p>
                  </div>
                  <Switch
                    checked={settings.autoEnabled !== false}
                    onCheckedChange={(checked) => handleSettingChange("autoEnabled", checked)}
                  />
                </div>

                <div className="grid md:grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <Label>Interval ({getMinIndicationInterval()}-2000ms, step 100ms)</Label>
                    <Slider
                      min={getMinIndicationInterval()}
                      max={2000}
                      step={100}
                      value={[Math.max(settings.autoInterval || 500, getMinIndicationInterval())]}
                      onValueChange={([value]) => handleSettingChange("autoInterval", value)}
                    />
                    <p className="text-xs text-muted-foreground">
                      Current: {settings.autoInterval || 500}ms (Min: {getMinIndicationInterval()}ms based on Main
                      Engine)
                    </p>
                  </div>

                  <div className="space-y-2">
                    <Label>Adjustment Speed (0.1-1.0, step 0.1)</Label>
                    <Slider
                      min={0.1}
                      max={1.0}
                      step={0.1}
                      value={[settings.autoAdjustmentSpeed || 0.5]}
                      onValueChange={([value]) => handleSettingChange("autoAdjustmentSpeed", value)}
                    />
                    <p className="text-xs text-muted-foreground">
                      Current: {(settings.autoAdjustmentSpeed || 0.5).toFixed(1)}
                    </p>
                  </div>

                  <div className="space-y-2">
                    <Label>Min Adjustment Interval (sec) (60-3600)</Label>
                    <Slider
                      min={60}
                      max={3600}
                      step={60}
                      value={[settings.autoMinAdjustmentInterval || 300]}
                      onValueChange={([value]) => handleSettingChange("autoMinAdjustmentInterval", value)}
                    />
                    <p className="text-xs text-muted-foreground">
                      Current: {settings.autoMinAdjustmentInterval || 300}s
                    </p>
                  </div>

                  <div className="space-y-2">
                    <Label>Max Parameter Change (%) (5-50)</Label>
                    <Slider
                      min={5}
                      max={50}
                      step={5}
                      value={[settings.autoMaxParameterChange || 20]}
                      onValueChange={([value]) => handleSettingChange("autoMaxParameterChange", value)}
                    />
                    <p className="text-xs text-muted-foreground">
                      Current: {settings.autoMaxParameterChange || 20}%
                    </p>
                  </div>

                  <div className="flex items-center justify-between p-3 border rounded-lg col-span-2">
                    <div>
                      <Label>Learning Mode</Label>
                      <p className="text-xs text-muted-foreground">
                        Enable machine learning for parameter optimization
                      </p>
                    </div>
                    <Switch
                      checked={settings.autoLearningMode !== false}
                      onCheckedChange={(checked) => handleSettingChange("autoLearningMode", checked)}
                    />
                  </div>
                </div>
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="trend" className="space-y-4">
            <Card>
              <CardHeader>
                <CardTitle>Trend Indication Settings</CardTitle>
                <CardDescription>
                  Coordinate multi-window trend, drawdown, recent and active market situations in independent Sets
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-6">
                <div className="flex items-center justify-between">
                  <div>
                    <Label>Enable Trend Indication</Label>
                    <p className="text-xs text-muted-foreground">
                      Runs Trend as the final Main indication type
                    </p>
                  </div>
                  <Switch
                    checked={settings.trendEnabled !== false}
                    onCheckedChange={(checked) => handleSettingChange("trendEnabled", checked)}
                  />
                </div>

                <div className="flex items-center justify-between rounded-lg border border-primary/20 bg-primary/5 p-3">
                  <div>
                    <Label>Combined higher-range Trend</Label>
                    <p className="text-xs text-muted-foreground">
                      Requires the 1/5/15/30-minute situations to agree in one market direction
                    </p>
                  </div>
                  <Switch
                    checked={settings.trendCombinedEnabled !== false}
                    onCheckedChange={(checked) => handleSettingChange("trendCombinedEnabled", checked)}
                  />
                </div>

                <div className="space-y-3">
                  <div>
                    <Label>Calculation windows</Label>
                    <p className="text-xs text-muted-foreground">
                      Each enabled one-minute candle window creates independent Trend configurations
                    </p>
                  </div>
                  <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
                    {TREND_TIMEFRAMES.map((minutes) => (
                      <div key={minutes} className="flex items-center justify-between rounded-lg border p-3">
                        <Label>{minutes} min</Label>
                        <Switch
                          checked={selectedTrendTimeframes.has(minutes)}
                          onCheckedChange={(checked) => toggleTrendTimeframe(minutes, checked)}
                        />
                      </div>
                    ))}
                  </div>
                </div>

                <div className="grid gap-4 md:grid-cols-3">
                  <div className="space-y-2">
                    <Label>Negative drawdown factors</Label>
                    <Input
                      value={numericListValue(settings.trendDrawdownValues, [-1, -2, -3])}
                      onChange={(event) => handleSettingChange("trendDrawdownValues", event.target.value)}
                      placeholder="-1, -2, -3"
                    />
                    <p className="text-xs text-muted-foreground">Negative PositionCost multiples, one Set per value</p>
                  </div>
                  <div className="space-y-2">
                    <Label>Last-situation ratios</Label>
                    <Input
                      value={numericListValue(settings.trendLastSituationRatios, [0.5, 1])}
                      onChange={(event) => handleSettingChange("trendLastSituationRatios", event.target.value)}
                      placeholder="0.5, 1"
                    />
                    <p className="text-xs text-muted-foreground">Required recent per-minute strength vs. 1m average</p>
                  </div>
                  <div className="space-y-2">
                    <Label>Active-situation ratios</Label>
                    <Input
                      value={numericListValue(settings.trendActiveSituationRatios, [0.5, 1])}
                      onChange={(event) => handleSettingChange("trendActiveSituationRatios", event.target.value)}
                      placeholder="0.5, 1"
                    />
                    <p className="text-xs text-muted-foreground">Required last market change vs. 1m average</p>
                  </div>
                </div>

                <div className="grid gap-4 md:grid-cols-2">
                  <div className="space-y-2">
                    <Label>Relative PositionCost steps</Label>
                    <Input
                      value={numericListValue(settings.trendRangeSteps, [2, 2.5, 3])}
                      onChange={(event) => handleSettingChange("trendRangeSteps", event.target.value)}
                      placeholder="2, 2.5, 3"
                    />
                    <p className="text-xs text-muted-foreground">
                      A step counts only when the higher window has the same market direction.
                    </p>
                  </div>
                  <div className="space-y-2">
                    <Label>Higher-range drawdown scale</Label>
                    <Slider
                      min={0}
                      max={2}
                      step={0.1}
                      value={[settings.trendHigherRangeDrawdownScale ?? 0.5]}
                      onValueChange={([value]) => handleSettingChange("trendHigherRangeDrawdownScale", value)}
                    />
                    <p className="text-xs text-muted-foreground">
                      Current: +{(settings.trendHigherRangeDrawdownScale ?? 0.5).toFixed(1)} × range relation
                    </p>
                  </div>
                </div>

                <div className="grid gap-4 md:grid-cols-2">
                  <div className="space-y-2">
                    <Label>Minimum directional agreement (50-100%)</Label>
                    <Slider
                      min={0.5}
                      max={1}
                      step={0.05}
                      value={[settings.trendMinAgreement ?? 0.6]}
                      onValueChange={([value]) => handleSettingChange("trendMinAgreement", value)}
                    />
                    <p className="text-xs text-muted-foreground">
                      Current: {Math.round((settings.trendMinAgreement ?? 0.6) * 100)}%
                    </p>
                  </div>
                  <div className="space-y-2">
                    <Label>Trend Set database size (50-750)</Label>
                    <Slider
                      min={50}
                      max={750}
                      step={50}
                      value={[settings.databaseSizeTrend ?? 250]}
                      onValueChange={([value]) => handleSettingChange("databaseSizeTrend", value)}
                    />
                    <p className="text-xs text-muted-foreground">Current: {settings.databaseSizeTrend ?? 250} per Set</p>
                  </div>
                </div>

                <div className="space-y-4 rounded-lg border p-4">
                  <div>
                    <Label>Adaptive Base pseudo-position TP range</Label>
                    <p className="text-xs text-muted-foreground">
                      Minimum = average absolute 1m market change ÷ PositionCost × multiplier; maximum and step bound the ladder
                    </p>
                  </div>
                  <div className="grid gap-4 md:grid-cols-3">
                    <div className="space-y-2">
                      <Label>Minimum multiplier (default ×2)</Label>
                      <Slider
                        min={0.5}
                        max={5}
                        step={0.5}
                        value={[settings.trendTpMinMultiplier ?? 2]}
                        onValueChange={([value]) => handleSettingChange("trendTpMinMultiplier", value)}
                      />
                      <p className="text-xs text-muted-foreground">Current: ×{settings.trendTpMinMultiplier ?? 2}</p>
                    </div>
                    <div className="space-y-2">
                      <Label>Maximum TP factor</Label>
                      <Slider
                        min={2}
                        max={22}
                        step={1}
                        value={[settings.trendTpMaxFactor ?? 10]}
                        onValueChange={([value]) => handleSettingChange("trendTpMaxFactor", value)}
                      />
                      <p className="text-xs text-muted-foreground">Current: {settings.trendTpMaxFactor ?? 10}</p>
                    </div>
                    <div className="space-y-2">
                      <Label>TP factor step</Label>
                      <Slider
                        min={0.25}
                        max={5}
                        step={0.25}
                        value={[settings.trendTpStep ?? 1]}
                        onValueChange={([value]) => handleSettingChange("trendTpStep", value)}
                      />
                      <p className="text-xs text-muted-foreground">Current: {settings.trendTpStep ?? 1}</p>
                    </div>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Example: 1m average / PositionCost = 3, multiplier ×2 → minimum 6; max 10 and step 1 → 6, 7, 8, 9, 10.
                  </p>
                </div>
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>
      </TabsContent>

      <TabsContent value="common" className="space-y-4">
        <Tabs defaultValue="common-indicators">
          <TabsList>
            <TabsTrigger value="common-indicators">Common</TabsTrigger>
            <TabsTrigger value="signal">Signal</TabsTrigger>
          </TabsList>
          <TabsContent value="common-indicators" className="space-y-4">
            <Card>
              <CardHeader>
                <CardTitle>Common processing and retention</CardTitle>
                <CardDescription>
                  Scheduling concurrency bounds resource use only; it never truncates the exhaustive configuration space.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-6">
                <div className="grid md:grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label>Default / Additional exact-lane timeout (50-3000ms)</Label>
                <Slider
                  min={50}
                  max={3000}
                  step={50}
                  value={[settings.indicationTimeoutMs ?? 250]}
                  onValueChange={([value]) => handleSettingChange("indicationTimeoutMs", value)}
                />
                <p className="text-xs text-muted-foreground">
                  Current: {settings.indicationTimeoutMs ?? 250}ms for each independent
                  type × name × configuration × direction lane.
                </p>
              </div>

              <div className="rounded-md border bg-muted/20 p-3">
                <Label>Common exact-lane timeout</Label>
                <p className="text-xs text-muted-foreground">
                  3 seconds by default for every independent Common indicator,
                  timeframe, configuration and Long/Short direction. Detailed
                  per-indicator controls are available in Common settings and
                  per-connection indication profiles.
                </p>
              </div>

              <div className="space-y-2">
                <Label>State Retention (hours) (1-168)</Label>
                <Slider
                  min={1}
                  max={168}
                  step={1}
                  value={[settings.indicationStateRetention || 48]}
                  onValueChange={([value]) => handleSettingChange("indicationStateRetention", value)}
                />
                <p className="text-xs text-muted-foreground">
                  Current: {settings.indicationStateRetention || 48}h
                </p>
              </div>

              <div className="flex items-center justify-between p-3 border rounded-lg col-span-2">
                <div>
                  <Label>Enable State Logging</Label>
                  <p className="text-xs text-muted-foreground">Log indication state changes for debugging</p>
                </div>
                <Switch
                  checked={settings.indicationStateLogging !== false}
                  onCheckedChange={(checked) => handleSettingChange("indicationStateLogging", checked)}
                />
              </div>

              <div className="flex items-center justify-between p-3 border rounded-lg col-span-2">
                <div>
                  <Label>Enable Performance Monitoring</Label>
                  <p className="text-xs text-muted-foreground">
                    Track indication performance metrics and statistics
                  </p>
                </div>
                <Switch
                  checked={settings.indicationPerformanceMonitoring !== false}
                  onCheckedChange={(checked) => handleSettingChange("indicationPerformanceMonitoring", checked)}
                />
              </div>
                </div>
              </CardContent>
            </Card>
          </TabsContent>
          <TabsContent value="signal" className="space-y-4">
            <SignalIndicationSettings />
          </TabsContent>
        </Tabs>
      </TabsContent>
    </Tabs>
  )
}
