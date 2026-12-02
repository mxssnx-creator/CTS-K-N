"use client"

export const dynamic = "force-dynamic"

import { useState, useEffect, useCallback, useMemo, useRef } from "react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Progress } from "@/components/ui/progress"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import {
  RefreshCw, ChevronDown, ChevronRight, Activity, Zap, GitBranch,
  Filter, Target, Database, Bot, Layers, TrendingUp, ArrowRight,
  Network, LineChart, Cpu, Shield, BarChart3,
} from "lucide-react"
import { AuthGuard } from "@/components/auth-guard"
import { COMMON_INDICATOR_TYPES } from "@/lib/common-indicator-config"
import { useExchange } from "@/lib/exchange-context"
import {
  MAIN_TRADE_BASE_PF_RATIO_DEFAULT,
  MAIN_TRADE_DOWNSTREAM_PF_RATIO_DEFAULT,
} from "@/lib/main-trade-profit-factor"
import { cn } from "@/lib/utils"
import { countLiveOpenPositions, isLiveOpenStatus } from "@/lib/live-position-status"
import { useDashboardEvents } from "@/lib/dashboard-events"
import { PageHeader } from "@/components/page-header"

// ─── Types ───────────────────────────────────────────────────────────────────

interface StageDetailStats {
  avgProfitFactor?: number
  avgProfitFactorCount?: number
  avgProfitFactorAvailable?: boolean
  avgPosPerSet?: number
}

interface EngineStats {
  indicationCycleCount: number
  strategyCycleCount: number
  totalIndicationsCount: number
  totalStrategyCount: number
  baseStrategyCount: number
  mainStrategyCount: number
  realStrategyCount: number
  liveStrategyCount: number
  positionsCount: number
  indicationsByType: Record<string, number>
  cycleSuccessRate: number
  cyclesCompleted: number
  strategyDetail?: {
    base?: StageDetailStats
    real?: StageDetailStats
  }
  stageBase?: StageDetailStats
  stageReal?: StageDetailStats
  baseAvgProfitFactor?: number
  baseAvgProfitFactorCount?: number
  baseAvgProfitFactorAvailable?: boolean
  realActivePosAvg?: number
  openPositions?: {
    real?: {
      activeAvg?: number
    }
  }
  progression?: {
    strategy_base_avg_profit_factor?: number | string
  }
}

interface StrategyRows {
  base: {
    total: number
    valid: number
    totalOpen: number
    validOpen: number
    validRatio: number
  }
  main: {
    valid: number
    overall: number
    validOpen: number
    overallOpen: number
    overallToValidRatio: number
  }
  real: {
    valid: number
    evaluated?: number
    rejected?: number
    validRatio?: number
    active: number
    activeExactRows: number
    activeRatio: number
    blockRows?: { evaluated: number; created: number; rejected: number }
    blockWork?: {
      logicalEmitted: number
      materialized: number
      batchSize: number
      activeSymbols: number
    }
  }
  live: {
    total: number
    mirrored: number
    active: number
    blockCreated?: number
    blockValid?: number
    rowExecutable?: number
    additionalDca?: number
    executable?: number
    mirroredRatio: number
    executablePerRow?: number
  }
  updatedAt?: number
  semantics?: string
}

type SettingsSnapshot = Record<string, unknown>

interface DirectTradeSnapshot {
  state?: {
    enabled?: boolean
    liveMode?: boolean
    processingIntervalMs?: number
    symbolCount?: number
  } | null
  stats?: {
    totalOrders?: number
    totalFilled?: number
    totalPnl?: number
    totalPnlUsdt?: number
    profitFactor?: number | null
    settledClosedCount?: number
  } | null
  openPositions?: number
  openingPositions?: number
  closedPositions?: number
  accountingPending?: number
  processor?: { isHealthy?: boolean; lastTick?: string; errorsLast5min?: number } | null
  calculationProgress?: {
    completedSymbols?: number
    totalSymbols?: number
    evaluatedSets?: number
    status?: string
  } | null
}

interface LivePosition {
  id: string
  symbol: string
  direction: "long" | "short"
  status: "pending" | "open" | "partially_filled" | "filled" | "placed" | "pending_fill" | "placed_unconfirmed" | "closed" | "error" | "simulated"
  quantity: number
  executedQuantity: number
  entryPrice: number
  averageExecutionPrice: number
  takeProfit: number
  stopLoss: number
  orderId?: string
  exchangeData?: { unrealizedPnl?: number; roi?: number; markPrice?: number }
  createdAt: number
}
interface QueueData {
  queueSize: number; processingRate: number; successRate: number
  avgLatency: number; completedOrders: number; failedOrders: number
  workflowHealth: string; processingPressure: number
  queueCapacity?: number
  workflow: Array<{ id: string; label: string; status: "complete" | "warning" | "pending"; detail: string }>
  focusConnection: { id: string; name: string; exchange: string; liveTradeEnabled: boolean } | null
  progression: { cyclesCompleted: number; successfulCycles: number; cycleSuccessRate: number; totalTrades: number } | null
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function fmt(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + "M"
  if (n >= 1_000)     return (n / 1_000).toFixed(1) + "K"
  return String(n)
}

function positiveNumber(...values: Array<number | string | null | undefined>): number | null {
  for (const value of values) {
    const n = Number(value)
    if (Number.isFinite(n) && n > 0) return n
  }
  return null
}

function measuredStageProfitFactor(
  ...details: Array<StageDetailStats | null | undefined>
): number | null {
  for (const detail of details) {
    if (!detail) continue
    const hasSamples = detail.avgProfitFactorAvailable === true ||
      Number(detail.avgProfitFactorCount) > 0
    const value = Number(detail.avgProfitFactor)
    if (hasSamples && Number.isFinite(value) && value >= 0) return value
  }
  return null
}

// ─── Atoms ───────────────────────────────────────────────────────────────────

function Dot({ on }: { on: boolean }) {
  return (
    <span className="relative flex h-1.5 w-1.5 shrink-0">
      {on && <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-60" />}
      <span className={cn("relative inline-flex h-1.5 w-1.5 rounded-full", on ? "bg-emerald-500" : "bg-muted-foreground/30")} />
    </span>
  )
}

function Tag({ children, color = "default" }: { children: React.ReactNode; color?: "blue" | "purple" | "green" | "orange" | "red" | "default" }) {
  const map = {
    blue:    "bg-blue-500/10 text-blue-400 border-blue-500/20",
    purple:  "bg-purple-500/10 text-purple-400 border-purple-500/20",
    green:   "bg-emerald-500/10 text-emerald-400 border-emerald-500/20",
    orange:  "bg-orange-500/10 text-orange-400 border-orange-500/20",
    red:     "bg-red-500/10 text-red-400 border-red-500/20",
    default: "bg-muted/40 text-muted-foreground border-border",
  }
  return <span className={cn("inline-flex items-center rounded border px-1.5 py-0.5 text-[10px] font-medium", map[color])}>{children}</span>
}

// ─── KPI Strip ───────────────────────────────────────────────────────────────

function KPI({ label, value, color = "default" }: { label: string; value: string | number; color?: "blue" | "purple" | "green" | "orange" | "default" }) {
  const val = typeof value === "number" ? fmt(value) : value
  const valColor = {
    blue:    "text-blue-400",
    purple:  "text-purple-400",
    green:   "text-emerald-400",
    orange:  "text-orange-400",
    default: "text-foreground",
  }[color]
  return (
    <div className="flex flex-col gap-0.5 border-r border-border px-3 last:border-r-0 first:pl-0">
      <span className="text-[9px] uppercase tracking-widest text-muted-foreground">{label}</span>
      <span className={cn("text-sm font-bold tabular-nums leading-none", valColor)}>{val}</span>
    </div>
  )
}

// ─── Row ─────────────────────────────────────────────────────────────────────

function Row({ label, value, mono }: { label: string; value: React.ReactNode; mono?: boolean }) {
  return (
    <div className="flex items-center justify-between gap-3 py-[3px]">
      <span className="text-[11px] text-muted-foreground">{label}</span>
      <span className={cn("text-[11px] font-medium", mono && "font-mono text-[10px] text-muted-foreground")}>{value}</span>
    </div>
  )
}

// ─── Expandable Block ─────────────────────────────────────────────────────────

type AccentKey = "blue" | "purple" | "green" | "orange"

function Block({
  icon: Icon, title, sub, accent = "blue", children, open: defaultOpen = false, right,
}: {
  icon: React.ElementType; title: string; sub?: string; accent?: AccentKey
  children?: React.ReactNode; open?: boolean; right?: React.ReactNode
}) {
  const [open, setOpen] = useState(defaultOpen)
  const bar  = { blue: "bg-blue-500", purple: "bg-purple-500", green: "bg-emerald-500", orange: "bg-orange-500" }[accent]
  const ic   = { blue: "text-blue-400", purple: "text-purple-400", green: "text-emerald-400", orange: "text-orange-400" }[accent]

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger asChild>
        <button className="group flex w-full items-center gap-2 rounded-md py-1.5 pl-2 pr-1.5 text-left transition-colors hover:bg-muted/20">
          <span className={cn("h-3.5 w-0.5 shrink-0 rounded-full", bar)} />
          <Icon className={cn("h-3 w-3 shrink-0", ic)} />
          <span className="flex-1 min-w-0">
            <span className="text-[11px] font-medium leading-none">{title}</span>
            {sub && <span className="ml-1.5 text-[10px] text-muted-foreground">{sub}</span>}
          </span>
          {right}
          {open
            ? <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground/50" />
            : <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground/30 group-hover:text-muted-foreground/50" />
          }
        </button>
      </CollapsibleTrigger>
      {children && (
        <CollapsibleContent>
          <div className="ml-5 mt-0.5 border-l border-border/50 pb-2 pl-3 space-y-0.5">
            {children}
          </div>
        </CollapsibleContent>
      )}
    </Collapsible>
  )
}

// ─── Section Header ───────────────────────────────────────────────────────────

function SectionHeader({ num, label, sub, color }: { num: number; label: string; sub: string; color: AccentKey }) {
  const bg = { blue: "bg-blue-500", purple: "bg-purple-500", green: "bg-emerald-500", orange: "bg-orange-500" }[color]
  return (
    <div className="flex items-center gap-2 pb-1 pt-2">
      <span className={cn("flex h-4 w-4 shrink-0 items-center justify-center rounded-sm text-[9px] font-bold text-white", bg)}>{num}</span>
      <span className="text-[11px] font-semibold uppercase tracking-wider">{label}</span>
      <span className="text-[10px] text-muted-foreground">{sub}</span>
    </div>
  )
}

// ─── Funnel ──────────────────────────────────────────────────────────────────

function Funnel({ stats, rows }: { stats: EngineStats | null; rows: StrategyRows | null }) {
  const stages = [
    // Stage-funnel contract: Main receives exactly the Base-valid Sets, so the
    // flow is emitted → valid → Main, never "Base total → Main".
    { label: "Base Emitted", value: rows?.base.total ?? stats?.baseStrategyCount ?? 0, color: "bg-purple-500/10 text-purple-400/80 border-purple-500/20" },
    { label: "Base Valid", value: rows?.base.valid ?? 0, color: "bg-purple-500/20 text-purple-400 border-purple-500/30" },
    { label: "Main Overall", value: rows?.main.overall ?? stats?.mainStrategyCount ?? 0, color: "bg-purple-500/30 text-purple-300 border-purple-500/40" },
    { label: "Real Active", value: rows?.real.active ?? stats?.realStrategyCount ?? 0, color: "bg-emerald-500/20 text-emerald-400 border-emerald-500/30" },
    { label: "Live Mirrored", value: rows?.live.mirrored ?? stats?.liveStrategyCount ?? 0, color: "bg-emerald-500/30 text-emerald-300 border-emerald-500/40" },
  ]
  return (
    <div className="flex flex-wrap items-center justify-end gap-1">
      {stages.map((s, i) => (
        <div key={s.label} className="flex items-center gap-1">
          <div className={cn("flex flex-col items-center rounded border px-2.5 py-1 text-center", s.color)}>
            <span className="text-[10px] font-medium leading-none">{s.label}</span>
            <span className="mt-0.5 text-base font-bold tabular-nums leading-none">{s.value}</span>
          </div>
          {i < stages.length - 1 && <ArrowRight className="h-2.5 w-2.5 shrink-0 text-muted-foreground/30" />}
        </div>
      ))}
    </div>
  )
}

// ─── Main System Tab ─────────────────────────────────────────────────────────

function MainSystemTab({
  stats,
  settings,
  rows,
  directTrade,
}: {
  stats: EngineStats | null
  settings: SettingsSnapshot
  rows: StrategyRows | null
  directTrade: DirectTradeSnapshot | null
}) {
  const s = stats
  const byType = s?.indicationsByType || {}
  const indCycles = s?.indicationCycleCount || 0
  const strCycles = s?.strategyCycleCount   || 0
  const indTotal  = s?.totalIndicationsCount || 0
  const strTotal  = s?.totalStrategyCount    || 0
  const baseAvgProfitFactor = measuredStageProfitFactor(
    s?.strategyDetail?.base,
    s?.stageBase,
    s?.baseAvgProfitFactorAvailable === true || Number(s?.baseAvgProfitFactorCount) > 0
      ? {
          avgProfitFactor: s?.baseAvgProfitFactor,
          avgProfitFactorCount: s?.baseAvgProfitFactorCount,
          avgProfitFactorAvailable: s?.baseAvgProfitFactorAvailable,
        }
      : null,
  )
  const realAvgPositions = positiveNumber(
    s?.strategyDetail?.real?.avgPosPerSet,
    s?.stageReal?.avgPosPerSet,
    s?.realActivePosAvg,
    s?.openPositions?.real?.activeAvg,
  )
  const settingNumber = (key: string, fallback: number): number => {
    const value = Number(settings[key])
    return Number.isFinite(value) ? value : fallback
  }
  const settingBool = (key: string, fallback: boolean): boolean => {
    const value = settings[key]
    if (value === true || value === 1 || value === "1" || value === "true") return true
    if (value === false || value === 0 || value === "0" || value === "false") return false
    return fallback
  }
  const positionCost = settingNumber("positionCost", 0.1)
  const basePf = settingNumber("baseProfitFactor", MAIN_TRADE_BASE_PF_RATIO_DEFAULT)
  const mainPf = settingNumber("mainProfitFactor", MAIN_TRADE_DOWNSTREAM_PF_RATIO_DEFAULT)
  const realPf = settingNumber("realProfitFactor", MAIN_TRADE_DOWNSTREAM_PF_RATIO_DEFAULT)
  const livePf = settingNumber("liveProfitFactor", MAIN_TRADE_DOWNSTREAM_PF_RATIO_DEFAULT)
  const mainLookback = settingNumber("mainEvalPosCount", 25)
  const realLookback = settingNumber("realEvalPosCount", 20)
  const indicationTimeoutMs = settingNumber("indicationTimeoutMs", 250)
  const commonTimeoutSeconds = settingNumber("common_indication_exact_lane_timeout_ms", 1_000) / 1_000
  const baseCooldownMs = settingNumber("positionCooldownMs", 3_000)
  const minBaseStep = settingNumber("minStep", 2)
  const posCountsRatio = settingNumber("posCountsVolumeRatio", 3)
  const blockEnabled = settingBool("variantBlockEnabled", settingBool("blockAdjustment", true))
  const blockOnlyEnabled = settingBool("blockOnlyEnabled", true)
  const normalEnabled = settingBool("normalEnabled", true)
  const trailingEnabled = settingBool("variantTrailingEnabled", settingBool("strategyBaseTrailingEnabled", true))
  const dcaEnabled = settingBool("variantDcaEnabled", false)
  const directIntervalMs = Number(directTrade?.state?.processingIntervalMs) || 280
  const maxIndicationCount = Math.max(...Object.values(byType).map(Number), 1)
  const indicationFamilies = [
    { k: "direction", label: "Direction", desc: `Default · post-change direction · exhaustive ${minBaseStep}–30` },
    { k: "move", label: "Move", desc: `Default · movement combinations · exhaustive ${minBaseStep}–30` },
    { k: "active", label: "Active", desc: "Default · activity and drawdown ratio matrix" },
    { k: "trend", label: "Trend", desc: "Additional · independent 1/5/15/30-minute situations" },
    { k: "optimal", label: "Optimal", desc: "Additional · exhaustive multi-filter configurations" },
    { k: "auto", label: "Auto", desc: "Additional · adaptive runtime coordination" },
    { k: "common", label: "Common", desc: `${COMMON_INDICATOR_TYPES.length} registered types (research types opt-in) · exact config lanes` },
    { k: "signal", label: "Signal", desc: "Independent public-source and consensus lanes" },
  ]

  return (
    <div className="space-y-3">

      {/* KPI row */}
      <div className="flex flex-wrap items-center rounded-md border bg-muted/10 px-3 py-2 gap-y-2">
        <KPI label="Ind Cycles" value={indCycles}  color="blue" />
        <KPI label="Indications" value={indTotal}  color="blue" />
        <KPI label="Str Cycles"  value={strCycles} color="purple" />
        <KPI label="Physical Evals" value={strTotal} color="purple" />
        <KPI label="Positions"   value={s?.positionsCount || 0} color="green" />
        <KPI label="Cycle Rate"  value={indCycles > 0 ? `${(indTotal / indCycles).toFixed(1)}/c` : "—"} />
      </div>

      {/* Funnel */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/5 px-3 py-2">
        <span className="text-[10px] uppercase tracking-wider text-muted-foreground">Strategy Funnel</span>
        <Funnel stats={s} rows={rows} />
      </div>

      {/* Phase 1 */}
      <div className="rounded-md border bg-card">
        <div className="border-b px-3 py-1.5">
          <SectionHeader num={1} label="Initialization" sub="startup · symbol load · prehistoric data" color="blue" />
        </div>
        <div className="px-3 py-1.5 space-y-0.5">
          <Block icon={Database} title="Load Settings" sub="Redis hash → trade interval, timeframe, risk params" accent="blue">
            <Row label="Main cycle" value={`${settingNumber("mainEngineIntervalMs", 100)} ms (non-overlapping)`} />
            <Row label="Position monitor" value={`${settingNumber("realPositionsIntervalSeconds", 0.3)} s`} />
            <Row label="Indication exact-lane cooldown" value={`${indicationTimeoutMs} ms`} />
            <Row label="Common exact-lane cooldown" value={`${commonTimeoutSeconds} s`} />
            <Row label="Base exact-Set re-entry" value={`${(baseCooldownMs / 1000).toFixed(2)} s after close`} />
            <Row label="History range" value={`${settingNumber("prehistoric_range_hours", 72)} hours`} />
            <Row label="Config key" mono value={`settings:trade_engine_state:{connId}`} />
          </Block>
          <Block icon={BarChart3} title="Load Symbols" sub="main symbol list or exchange top-N by volume" accent="blue">
            <Row label="Mode A" value="Configured list + forced symbols" />
            <Row label="Mode B" value="Top N by 24h volume from exchange" />
            <Row label="Storage" mono value="Redis SADD, unique only" />
            <Row label="QuickStart" value="Most volatile 1h symbol per exchange" />
          </Block>
          <Block icon={Database} title="Prehistoric Data Load" sub="parallel OHLCV fetch for all symbols" accent="blue"
            right={<Tag color="blue">Parallel</Tag>}>
            <Row label="Candles per symbol" value="~432,000 (5d × 1s)" />
            <Row label="Storage key" mono value={`prehistoric:{connId}:{symbol}:candles`} />
            <Row label="Completion flag" mono value={`prehistoric:{connId}:{symbol}:completed`} />
            <Row label="Fallback" value="Live candles only (reduced accuracy)" />
          </Block>
          <Block icon={Network} title="Market Data Stream" sub="WebSocket subscription → 1s candle per symbol" accent="blue">
            <Row label="Protocol" value="Exchange WebSocket (kline 1s)" />
            <Row label="Reconnect" value="Exponential backoff, auto-retry" />
            <Row label="Redis emit" mono value={`market_data:{connId}:{symbol}`} />
          </Block>
        </div>
      </div>

      {/* Phase 2 */}
      <div className="rounded-md border bg-card">
        <div className="border-b px-3 py-1.5 flex items-center justify-between">
          <SectionHeader num={2} label="Trade Loop" sub="non-overlapping · indication → strategy → position" color="purple" />
          <Tag color="purple">≈{strCycles > 0 ? (strTotal / strCycles).toFixed(0) : "—"} physical evals/cycle</Tag>
        </div>
        <div className="px-3 py-1.5 space-y-0.5">

          <Block icon={Zap} title="Indication Processing" sub="Default + Additional + Common/Signal · exact lanes" accent="blue" open>
            {/* per-type mini bars */}
            <div className="grid grid-cols-1 gap-x-4 gap-y-0.5 py-1 sm:grid-cols-2">
              {indicationFamilies.map(t => {
                const cnt = byType[t.k] || 0
                return (
                  <div key={t.k} className="min-w-0 rounded-sm px-1 py-1">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="text-[10px] font-medium text-blue-400">{t.label}</span>
                      <span className="text-[10px] font-mono tabular-nums text-muted-foreground">{fmt(cnt)}</span>
                    </div>
                    <span className="mb-1 block truncate text-[9px] text-muted-foreground/70" title={t.desc}>{t.desc}</span>
                    <Progress value={(cnt / maxIndicationCount) * 100} className="h-0.5 rounded-none [&>div]:bg-blue-500" />
                  </div>
                )
              })}
            </div>
            <Row label="Total session indications" value={<span className="text-blue-400 font-bold">{fmt(indTotal)}</span>} />
            <Row label="Avg per cycle" value={indCycles > 0 ? `${(indTotal / indCycles).toFixed(1)}` : "—"} />
            <Row label="Configuration coverage" value="Every enabled Type × Name × Config × Long/Short lane" />
            <Row label="Scheduling" value="Async bounded concurrency; no candidate ceiling" />
            <Row label="Storage" mono value={`progression:{connId} → indications_*_count`} />
          </Block>

          <Block icon={GitBranch} title="Base Stage" sub="exhaustive exact Set ledger · one open slot per lane" accent="purple">
            <Row label="Total / Valid" value={`${fmt(rows?.base.total ?? 0)} / ${fmt(rows?.base.valid ?? 0)}`} />
            <Row label="Open Total / Valid" value={`${fmt(rows?.base.totalOpen ?? 0)} / ${fmt(rows?.base.validOpen ?? 0)}`} />
            <Row label="Valid ratio" value={`${(rows?.base.validRatio ?? 0).toFixed(1)}%`} />
            <Row label="Identity" value="symbol × type × name × complete config × direction × Base Set" />
            <Row label="Admission" value="Exactly one open pseudo-position per exact identity" />
            <Row label="Coverage" value="All enabled endpoints and steps; no Set-count ceiling" />
            <Row label="Avg profit factor" value={baseAvgProfitFactor !== null ? baseAvgProfitFactor.toFixed(2) : "—"} />
            <Row label="PF ratio gate" value={`${basePf.toFixed(2)} × PositionCost (${positionCost.toFixed(2)}%)`} />
            <Row label="Re-entry" value={`${(baseCooldownMs / 1000).toFixed(2)} s independently after exact Set close`} />
          </Block>

          <Block icon={Filter} title="Main Stage" sub="Base validation plus Pos-Count / Block / DCA descendants" accent="purple">
            <Row label="Valid / Overall" value={`${fmt(rows?.main.valid ?? 0)} / ${fmt(rows?.main.overall ?? 0)}`} />
            <Row label="Open Valid / Overall" value={`${fmt(rows?.main.validOpen ?? 0)} / ${fmt(rows?.main.overallOpen ?? 0)}`} />
            <Row label="Overall ÷ Valid" value={`${(rows?.main.overallToValidRatio ?? 0).toFixed(1)}% (may exceed 100%)`} />
            <Row label="PF ratio gate" value={`${mainPf.toFixed(2)} × PositionCost`} />
            <Row label="Evaluation lookback" value={`Latest ${mainLookback} closed positions per Set`} />
            <Row label="Pos-Count volume ratio" value={posCountsRatio.toFixed(1)} />
            <Row label="Execution families" value={blockOnlyEnabled && blockEnabled ? "Block Only (other families calculate)" : `Normal ${normalEnabled ? "on" : "off"} · Trailing ${trailingEnabled ? "on" : "off"} · Block ${blockEnabled ? "on" : "off"} · DCA ${dcaEnabled ? "on" : "off"}`} />
            <Row label="Disabled-family semantics" value="Validation/statistics remain active; only physical dispatch is gated" />
            <Row label="Storage" mono value={`strategy_detail:{connId}:main`} />
          </Block>

          <Block icon={Target} title="Row-Real" sub="continuous PF/DDT validation over Main Overall lineages" accent="purple">
            <Row label="Valid / Active" value={`${fmt(rows?.real.valid ?? 0)} / ${fmt(rows?.real.active ?? 0)}`} />
            <Row label="Evaluated / rejected" value={`${fmt(rows?.real.evaluated ?? 0)} / ${fmt(rows?.real.rejected ?? 0)} · ${(rows?.real.validRatio ?? 0).toFixed(1)}% valid`} />
            <Row label="Exact active rows" value={fmt(rows?.real.activeExactRows ?? 0)} />
            <Row label="Active ratio" value={`${(rows?.real.activeRatio ?? 0).toFixed(1)}%`} />
            <Row label="PF ratio gate" value={`${realPf.toFixed(2)} × PositionCost`} />
            <Row label="Evaluation lookback" value={`Latest ${realLookback} positions per independent Row-Real`} />
            <Row
              label="Block Row-Real (evaluated / valid / rejected)"
              value={`${fmt(rows?.real.blockRows?.evaluated ?? 0)} / ${fmt(rows?.real.blockRows?.created ?? 0)} / ${fmt(rows?.real.blockRows?.rejected ?? 0)} · window ${settingNumber("blockRowRealEvalPosCount", realLookback)}`}
            />
            <Row label="DCA assignment" value="Independent additional strategy · no Row-Real / Row-Live subtype" />
            <Row label="Avg positions" value={realAvgPositions !== null ? realAvgPositions.toFixed(2) : "—"} />
            <Row label="Max drawdown time" value={`≤ ${settingNumber("maxDrawdownTimeRealHours", 4)} h`} />
            <Row
              label="Block logical / current work rows"
              value={`${fmt(rows?.real.blockWork?.logicalEmitted ?? 0)} / ${fmt(rows?.real.blockWork?.materialized ?? 0)}`}
            />
            <Row
              label="Block rotating work batch"
              value={`${fmt(rows?.real.blockWork?.batchSize ?? settingNumber("strategyBlockMaterializationBatchSize", 1024))} · ${fmt(rows?.real.blockWork?.activeSymbols ?? 0)} symbols`}
            />
            <Row label="Set capacity" value="Unlimited" />
          </Block>

          <Block icon={TrendingUp} title="Row-Live" sub="validated Row-Real mirror · no duplicate evaluation gate" accent="green"
            right={<Tag color={(rows?.live.mirrored ?? 0) > 0 ? "green" : "default"}>{rows?.live.mirrored ?? 0} mirrored</Tag>}>
            <Row label="Rows / Mirrored / Executable / Active" value={`${fmt(rows?.live.total ?? 0)} / ${fmt(rows?.live.mirrored ?? 0)} / ${fmt(rows?.live.executable ?? rows?.live.mirrored ?? 0)} / ${fmt(rows?.live.active ?? 0)}`} />
            <Row label="Mirror ratio" value={`${(rows?.live.mirroredRatio ?? 0).toFixed(1)}%`} />
            <Row label="Independent Block rows (materialized / PF-DDT valid)" value={`${fmt(rows?.live.blockCreated ?? 0)} / ${fmt(rows?.live.blockValid ?? 0)}`} />
            <Row label="Independent DCA candidates (without Row subtype)" value={fmt(rows?.live.additionalDca ?? 0)} />
            <Row label="Executables per evaluated Row-Live" value={`${(rows?.live.executablePerRow ?? 0).toFixed(1)}% (normal + valid Block)`} />
            <Row label="Configured PF ratio" value={`${livePf.toFixed(2)} × PositionCost`} />
            <Row label="Max drawdown time" value={`≤ ${settingNumber("maxDrawdownTimeLiveHours", 4)} h`} />
            <Row label="Row capacity" value="Unlimited" />
            <Row label="Execution" value="Mirrored to the Live exchange dispatcher" />
            <Row label="Guard" value="is_live_trade flag on connection" />
          </Block>

          <Block icon={LineChart} title="Pseudo Positions" sub="virtual exact-lane tracking — no real capital" accent="green">
            <Row label="Active positions" value={<span className="text-emerald-400 font-bold">{fmt(s?.positionsCount || 0)}</span>} />
            <Row label="Creation identity" value="Complete config and Long/Short are independent" />
            <Row label="History retention" value="Bounded per Set; never a configuration limit" />
            <Row label="Storage" mono value={`pseudo_positions:{connId}`} />
          </Block>

          <Block icon={Database} title="Logging" sub="async · never blocks trade loop" accent="orange">
            <Row label="Log key" mono value={`engine:logs:{connId}`} />
            <Row label="Format" value="Redis LIST of JSON (LPUSH, capped)" />
            <Row label="Metrics" mono value={`progression:{connId} HASH`} />
          </Block>
        </div>
      </div>

      {/* Phase 3 */}
      <div className="rounded-md border bg-card">
        <div className="border-b px-3 py-1.5">
          <SectionHeader num={3} label="Position Management" sub="real orders · continuous protection · feedback loop" color="green" />
        </div>
        <div className="px-3 py-1.5 space-y-0.5">
          <Block icon={TrendingUp} title="Promote to Live" sub="Row-Real → Row-Live → exchange dispatcher" accent="green">
            <Row label="Thresholds" value={`Real PF ${realPf.toFixed(2)} × PositionCost · DDT ≤ ${settingNumber("maxDrawdownTimeRealHours", 4)} h`} />
            <Row label="Gate" value="is_live_trade=1 + credentials valid" />
            <Row label="Order type" value="Market order at fill price" />
            <Row label="Risk" value="Minimal qty + exchange-level TP/SL" />
          </Block>
          <Block icon={Activity} title="Position Monitor" sub="TP/SL hit · trailing adjust · P&L update" accent="green">
            <Row label="Price source" value="Market data stream (no REST call)" />
            <Row label="Trailing update" value="Re-priced on favorable tick" />
            <Row label="Live Row capacity" value="Unlimited" />
            <Row label="Latency" value="&lt; 50 ms" />
          </Block>
          <Block icon={BarChart3} title="Feedback Loop" sub="closed positions update strategy rankings" accent="green">
            <Row label="Metric" value="Gross-profit/gross-loss plus PositionCost-relative ratio" />
            <Row label="Windows" value={`Main ${mainLookback} · Real ${realLookback} completed positions`} />
            <Row label="Effect" value="Continuous independent Row state is refreshed without full-history rescans" />
          </Block>
          <Block icon={Zap} title="Direct Trade" sub={`${directIntervalMs} ms non-overlapping execution loop`} accent="orange">
            <Row label="Processor" value={directTrade?.processor?.isHealthy ? "healthy" : "idle / stale"} />
            <Row label="Confirmed entry/add fills" value={fmt(directTrade?.stats?.totalFilled ?? 0)} />
            <Row label="Open / opening / closed" value={`${fmt(directTrade?.openPositions ?? 0)} / ${fmt(directTrade?.openingPositions ?? 0)} / ${fmt(directTrade?.closedPositions ?? 0)}`} />
            <Row label="Exchange accounting pending" value={fmt(directTrade?.accountingPending ?? 0)} />
            <Row label="Realized PnL / PF" value={`${Number(directTrade?.stats?.totalPnlUsdt ?? 0).toFixed(4)} USDT / ${directTrade?.stats?.profitFactor == null ? "—" : Number(directTrade?.stats?.profitFactor).toFixed(2)}`} />
            <Row label="Calculation coverage" value={`${directTrade?.calculationProgress?.completedSymbols ?? 0}/${directTrade?.calculationProgress?.totalSymbols ?? 0} symbols · ${fmt(directTrade?.calculationProgress?.evaluatedSets ?? 0)} configuration variants`} />
          </Block>
        </div>
      </div>
    </div>
  )
}

// ─── Preset Mode Tab ─────────────────────────────────────────────────────────

function PresetModeTab() {
  const indicators = [
    { name: "RSI 14",        desc: "Overbought / oversold" },
    { name: "MACD 12/26/9",  desc: "Momentum divergence" },
    { name: "BB 20,2",       desc: "Volatility breakout" },
    { name: "Parabolic SAR", desc: "Reversal stop" },
    { name: "EMA 9/21/50",   desc: "Trend direction" },
    { name: "Stoch 14,3,3",  desc: "Oscillator" },
    { name: "ADX 14",        desc: "Trend strength" },
    { name: "SMA 50/200",    desc: "Long-term context" },
  ]
  return (
    <div className="space-y-3">
      <div className="rounded-md border bg-muted/5 px-3 py-2">
        <Tag color="blue">Configuration reference</Tag>
        <p className="text-[11px] leading-relaxed text-muted-foreground">
          <span className="font-semibold text-foreground">Preset Mode</span> uses classic technical indicators with confluence filtering.
          The values below describe the preset pipeline defaults; actual enabled indicators and thresholds are controlled on the Presets page.
        </p>
      </div>

      <div className="rounded-md border bg-card">
        <div className="border-b px-3 py-1.5">
          <SectionHeader num={1} label="Indicators" sub="computed on each candle close per symbol" color="blue" />
        </div>
        <div className="px-3 py-1.5">
          <div className="grid grid-cols-1 gap-x-4 gap-y-0.5 py-1 sm:grid-cols-2">
            {indicators.map(ind => (
              <div key={ind.name} className="flex items-center justify-between py-[3px]">
                <span className="text-[10px] font-medium text-blue-400">{ind.name}</span>
                <span className="text-[10px] text-muted-foreground">{ind.desc}</span>
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className="rounded-md border bg-card">
        <div className="border-b px-3 py-1.5">
          <SectionHeader num={2} label="Confluence & Execution" sub="min 2 agree → market order → ATR-based TP/SL" color="purple" />
        </div>
        <div className="px-3 py-1.5 space-y-0.5">
          <Block icon={Filter} title="Confluence Filter" sub="trend-strength indicators weighted higher" accent="purple" open>
            <Row label="Minimum agreement" value="2 of N indicators" />
            <Row label="Preset threshold" value="Classic PF ≥ 0.70 (separate Preset engine)" />
            <Row label="ADX / EMA weight" value="Higher (trend confirmation)" />
            <Row label="NEUTRAL suppression" value="No signal if no agreement" />
          </Block>
          <Block icon={Target} title="Execution" sub="ATR-based TP/SL · fixed risk % sizing" accent="green">
            <Row label="Order type" value="Market at current price" />
            <Row label="TP" value="1.5× ATR from entry" />
            <Row label="SL" value="1.0× ATR from entry" />
            <Row label="Size" value="Fixed risk % of account" />
          </Block>
          <Block icon={Activity} title="Analytics" sub="P&L every 0.3 s · auto-pause on losses" accent="orange">
            <Row label="Metrics" value="Win rate, avg profit, max DD, Sharpe-like" />
            <Row label="Auto-pause" value="N consecutive losses (configurable)" />
            <Row label="Limitation" value="No adaptive feedback loop" />
          </Block>
        </div>
      </div>
    </div>
  )
}

// ─── Bots Tab ─────────────────────────────────────────────────────────────────

function BotsTab() {
  const bots = [
    {
      icon: Layers, title: "Grid Bot", accent: "blue" as AccentKey,
      sub: "range-bound buy-low / sell-high at fixed grid lines",
      rows: [
        ["Grid lines", "5 – 50 levels"],
        ["Order size", "Capital ÷ levels"],
        ["Profit source", "Grid spacing % per crossing"],
        ["Optimal market", "Sideways / ranging"],
        ["Range break", "Pauses — waits for re-entry"],
      ],
    },
    {
      icon: TrendingUp, title: "DCA Bot", accent: "purple" as AccentKey,
      sub: "accumulate on dips · take profit on recovery",
      rows: [
        ["Entry spacing", "N% price drop from last entry"],
        ["Max safety orders", "5 (configurable)"],
        ["TP", "% above avg entry (all orders)"],
        ["Optimal market", "Downtrend w/ expected recovery"],
        ["Risk note", "Large exposure on sustained drop"],
      ],
    },
    {
      icon: GitBranch, title: "Arbitrage Bot", accent: "orange" as AccentKey,
      sub: "inter-exchange price diff · buy low sell high simultaneously",
      rows: [
        ["Type", "Inter-exchange (e.g. BingX ↔ Bybit)"],
        ["Detection", "Real-time bid/ask spread monitor"],
        ["Min spread", "Fees + slippage + profit margin"],
        ["Latency req.", "Sub-100 ms execution"],
        ["Requirement", "Balance on both exchanges"],
      ],
    },
    {
      icon: Activity, title: "Market Making Bot", accent: "green" as AccentKey,
      sub: "post limit orders at mid ± spread · capture bid-ask",
      rows: [
        ["Spread", "0.05 – 0.5 % (configurable)"],
        ["Refresh", "Every N s or on fill"],
        ["Inventory mgmt", "Adjust quote size by position"],
        ["Optimal market", "Liquid pairs, high volume"],
        ["Risk", "Directional exposure in trends"],
      ],
    },
  ]

  return (
    <div className="space-y-3">
      <div className="rounded-md border bg-muted/5 px-3 py-2">
        <Tag color="orange">Reference only · no bot runtime attached</Tag>
        <p className="text-[11px] leading-relaxed text-muted-foreground">
          <span className="font-semibold text-foreground">Trading Bots</span> documents possible bot mechanics.
          This page does not create, start, or imply a running Grid, Arbitrage, Market-Making, or standalone DCA bot.
        </p>
      </div>

      <div className="rounded-md border bg-card">
        <div className="border-b px-3 py-1.5">
          <SectionHeader num={1} label="Bot Types" sub="click to expand mechanics & risk" color="blue" />
        </div>
        <div className="px-3 py-1.5 space-y-0.5">
          {bots.map(bot => (
            <Block key={bot.title} icon={bot.icon} title={bot.title} sub={bot.sub} accent={bot.accent}>
              {bot.rows.map(([l, v]) => <Row key={l} label={l} value={v} />)}
            </Block>
          ))}
          <Block icon={Cpu} title="Common Config" sub="shared parameters across all bot types" accent="blue">
            {[
              ["Symbol", "Trading pair, e.g. BTCUSDT"],
              ["Exchange", "Target connection (BingX, Bybit…)"],
              ["Capital", "USDT amount or % of account"],
              ["Leverage", "1× spot – 20× futures"],
              ["Global SL", "% to halt bot on drawdown"],
              ["Global TP", "% session target"],
              ["Auto-restart", "Resume after TP/SL hit"],
            ].map(([l, v]) => <Row key={l} label={l} value={v} />)}
          </Block>
        </div>
      </div>
    </div>
  )
}

// ─── Live Positions Section ───────────────────────────────────────────────────

function LivePositionsSection({ positions }: { positions: LivePosition[] }) {
  const activeCount = countLiveOpenPositions(positions)
  const simulated = positions.filter(p => p.status === "simulated")
  const placed = positions.filter(p => p.status === "placed")
  const pendingFill = positions.filter(p => p.status === "pending_fill")
  const partiallyFilled = positions.filter(p => p.status === "partially_filled")
  const all = positions

  if (all.length === 0) return null

  const statusColor = (s: LivePosition["status"]) => {
    if (s === "open" || s === "filled") return "green"
    if (s === "simulated") return "blue"
    if (isLiveOpenStatus(s)) return "orange"
    if (s === "error") return "red"
    return "default"
  }

  return (
    <div className="rounded-md border bg-card">
      <div className="flex items-center justify-between border-b px-3 py-1.5">
        <div className="flex items-center gap-1.5">
          <Activity className="h-3 w-3 text-emerald-400" />
          <span className="text-[11px] font-semibold uppercase tracking-wider">Live Exchange Positions</span>
          {activeCount > 0 && (
            <span className="relative flex h-1.5 w-1.5">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-60" />
              <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-emerald-500" />
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          {activeCount > 0 && <Tag color="green">{activeCount} active</Tag>}
          {placed.length > 0 && <Tag color="orange">{placed.length} placed</Tag>}
          {pendingFill.length > 0 && <Tag color="orange">{pendingFill.length} pending fill</Tag>}
          {partiallyFilled.length > 0 && <Tag color="orange">{partiallyFilled.length} partial</Tag>}
          {simulated.length > 0 && <Tag color="blue">{simulated.length} sim</Tag>}
          <Tag color="default">{all.length} total</Tag>
        </div>
      </div>
      <div className="px-3 py-2 space-y-1">
        {all.slice(0, 10).map(pos => (
          <div key={pos.id} className="flex items-center gap-2 rounded border px-2 py-1">
            <Tag color={pos.direction === "long" ? "green" : "red"}>{pos.direction.toUpperCase()}</Tag>
            <span className="text-[10px] font-medium tabular-nums w-24 truncate">{pos.symbol}</span>
            <Tag color={statusColor(pos.status) as any}>{pos.status}</Tag>
            {pos.orderId && (
              <span className="text-[9px] font-mono text-muted-foreground hidden sm:inline truncate max-w-[80px]" title={pos.orderId}>
                #{pos.orderId.slice(0, 8)}
              </span>
            )}
            <span className="text-[10px] text-muted-foreground ml-auto tabular-nums">
              qty {pos.executedQuantity > 0 ? pos.executedQuantity.toFixed(4) : pos.quantity.toFixed(4)}
            </span>
            {pos.exchangeData?.unrealizedPnl !== undefined && (
              <span className={cn("text-[10px] font-mono tabular-nums", (pos.exchangeData.unrealizedPnl || 0) >= 0 ? "text-emerald-400" : "text-red-400")}>
                {pos.exchangeData.unrealizedPnl >= 0 ? "+" : ""}{pos.exchangeData.unrealizedPnl.toFixed(2)}
              </span>
            )}
            {pos.exchangeData?.roi !== undefined && (
              <span className={cn("text-[9px] tabular-nums", (pos.exchangeData.roi || 0) >= 0 ? "text-emerald-400/70" : "text-red-400/70")}>
                {pos.exchangeData.roi.toFixed(1)}%
              </span>
            )}
            <span className="text-[9px] text-muted-foreground/50 tabular-nums">
              {new Date(pos.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
            </span>
          </div>
        ))}
        {all.length > 10 && (
          <p className="text-[10px] text-muted-foreground text-center pt-1">+{all.length - 10} more positions</p>
        )}
      </div>
    </div>
  )
}

// ─── Queue Card ───────────────────────────────────────────────────────────────

function QueueSection({ queueData }: { queueData: QueueData | null }) {
  if (!queueData) return null
  const q = queueData
  const healthColor = q.workflowHealth === "healthy"
    ? "green"
    : q.workflowHealth === "degraded" || q.workflowHealth === "needs-input"
      ? "orange"
      : "red"

  return (
    <div className="rounded-md border bg-card">
      <div className="flex items-center justify-between border-b px-3 py-1.5">
        <div className="flex items-center gap-1.5">
          <Database className="h-3 w-3 text-muted-foreground" />
          <span className="text-[11px] font-semibold uppercase tracking-wider">Exchange Order Queue</span>
        </div>
        <Tag color={healthColor as any}>{q.workflowHealth || "unknown"}</Tag>
      </div>
      <div className="px-3 py-2 space-y-2">
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          {[
            { l: "Queue",     v: q.queueSize         },
            { l: "Rate/s",    v: q.processingRate     },
            { l: "Success",   v: `${q.successRate}%`  },
            { l: "Cycle Lat.", v: `${q.avgLatency}ms` },
            { l: "Completed", v: q.completedOrders    },
            { l: "Failed",    v: q.failedOrders       },
          ].map(m => (
            <div key={m.l} className="flex flex-col">
              <span className="text-[9px] uppercase tracking-wider text-muted-foreground">{m.l}</span>
              <span className="text-xs font-bold tabular-nums">{m.v}</span>
            </div>
          ))}
        </div>
        {typeof q.processingPressure === "number" && (
          <div className="space-y-0.5">
            <div className="flex justify-between text-[10px] text-muted-foreground">
              <span>Pressure{q.queueCapacity ? ` (${q.queueSize}/${q.queueCapacity})` : " (unlimited ceiling)"}</span><span>{q.processingPressure}%</span>
            </div>
            <Progress value={q.processingPressure} className="h-1" />
          </div>
        )}
        {q.workflow?.length > 0 && (
          <div className="space-y-1 pt-1">
            <span className="text-[9px] uppercase tracking-wider text-muted-foreground">Workflow Phases</span>
            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 xl:grid-cols-3">
              {q.workflow.map(p => (
                <div key={p.id} className="flex items-center justify-between rounded border px-2 py-1 gap-2">
                  <div className="min-w-0">
                    <div className="text-[10px] font-medium truncate" title={p.label}>{p.label}</div>
                    <div className="text-[9px] text-muted-foreground line-clamp-2" title={p.detail}>{p.detail}</div>
                  </div>
                  <Tag color={p.status === "complete" ? "green" : p.status === "warning" ? "orange" : "default"}>
                    {p.status}
                  </Tag>
                </div>
              ))}
            </div>
          </div>
        )}
        {queueData.focusConnection && (
          <div className="flex flex-wrap items-center gap-2 border-t pt-2 mt-1 text-[10px] text-muted-foreground">
            <Shield className="h-2.5 w-2.5 shrink-0" />
            <span>Focus:</span>
            <span className="font-medium text-foreground">{queueData.focusConnection.name}</span>
            <Tag color="blue">{queueData.focusConnection.exchange.toUpperCase()}</Tag>
            {queueData.focusConnection.liveTradeEnabled && <Tag color="green">Live</Tag>}
            {queueData.progression && (
              <span className="ml-auto">
                {queueData.progression.cyclesCompleted} cycles · {queueData.progression.cycleSuccessRate.toFixed(0)}% ok
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

// ─── Tab Nav ──────────────────────────────────────────────────────────────────

type Tab = "main" | "preset" | "bots"

function TabBar({ active, onChange }: { active: Tab; onChange: (t: Tab) => void }) {
  const tabs: { key: Tab; icon: React.ElementType; label: string }[] = [
    { key: "main",   icon: Activity,  label: "Main System"  },
    { key: "preset", icon: LineChart, label: "Preset Mode"  },
    { key: "bots",   icon: Bot,       label: "Trading Bots" },
  ]
  return (
    <div className="flex items-center gap-0.5 rounded-md border bg-muted/20 p-0.5">
      {tabs.map(t => (
        <button
          key={t.key}
          onClick={() => onChange(t.key)}
          className={cn(
            "flex items-center gap-1.5 rounded px-3 py-1.5 text-[11px] font-medium transition-colors",
            active === t.key
              ? "bg-background text-foreground shadow-sm"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          <t.icon className="h-3 w-3" />
          {t.label}
        </button>
      ))}
    </div>
  )
}

// ─── Page ─────────────────────────────────────────────────────────────────────

function LogisticsContent() {
  const { selectedConnectionId } = useExchange()
  const connId = selectedConnectionId ?? null

  const [tab,          setTab]          = useState<Tab>("main")
  const [stats,        setStats]        = useState<EngineStats | null>(null)
  const [settings,     setSettings]     = useState<SettingsSnapshot>({})
  const [strategyRows, setStrategyRows] = useState<StrategyRows | null>(null)
  const [queueData,    setQueueData]    = useState<QueueData | null>(null)
  const [directTrade,  setDirectTrade] = useState<DirectTradeSnapshot | null>(null)
  const [livePos,      setLivePos]      = useState<LivePosition[]>([])
  const [lastRefresh,  setLastRefresh]  = useState<Date | null>(null)
  const [refreshing,   setRefreshing]   = useState(false)
  const loadSequenceRef = useRef(0)

  const loadAll = useCallback(async (silent: boolean = false) => {
    const sequence = ++loadSequenceRef.current
    // Connection selection is a hard data boundary. Do not silently render
    // X01 (or stale previous data) while no connection is selected.
    if (!connId) {
      setStats(null)
      setQueueData(null)
      setStrategyRows(null)
      setLivePos([])
      setDirectTrade(null)
      setLastRefresh(null)
      setRefreshing(false)
      return
    }
    if (!silent) setRefreshing(true)
    try {
      const [statsRes, queueRes, livePosRes, settingsRes, progressionRes, directTradeRes] = await Promise.allSettled([
        fetch(`/api/trading/engine-stats?connection_id=${connId}`, { cache: "no-store" }),
        // Forward the connectionId so the queue card focuses on the same
        // exchange connection the sidebar exchange selector has chosen.
        fetch(`/api/logistics/queue?connectionId=${encodeURIComponent(connId)}`, { cache: "no-store" }),
        fetch(`/api/trading/live-positions?connection_id=${connId}`, { cache: "no-store" }),
        fetch("/api/settings", { cache: "no-store" }),
        fetch(`/api/connections/progression/${encodeURIComponent(connId)}/stats`, { cache: "no-store" }),
        fetch(`/api/trade-engine/direct-trade/status?connectionId=${encodeURIComponent(connId)}`, { cache: "no-store" }),
      ])
      const [nextStats, nextQueue, nextPositions, nextSettings, nextProgression, nextDirectTrade] = await Promise.all([
        statsRes.status === "fulfilled" && statsRes.value.ok ? statsRes.value.json() : null,
        queueRes.status === "fulfilled" && queueRes.value.ok ? queueRes.value.json() : null,
        livePosRes.status === "fulfilled" && livePosRes.value.ok ? livePosRes.value.json() : null,
        settingsRes.status === "fulfilled" && settingsRes.value.ok ? settingsRes.value.json() : null,
        progressionRes.status === "fulfilled" && progressionRes.value.ok ? progressionRes.value.json() : null,
        directTradeRes.status === "fulfilled" && directTradeRes.value.ok ? directTradeRes.value.json() : null,
      ])
      if (sequence !== loadSequenceRef.current) return
      if (nextStats) setStats(nextStats)
      if (nextQueue) setQueueData(nextQueue)
      if (nextSettings?.settings && typeof nextSettings.settings === "object") {
        setSettings(nextSettings.settings)
      }
      if (nextProgression?.strategyRows) {
        setStrategyRows(nextProgression.strategyRows)
      }
      if (nextDirectTrade && typeof nextDirectTrade === "object") setDirectTrade(nextDirectTrade)
      if (livePosRes.status === "fulfilled" && livePosRes.value.ok) {
        setLivePos(Array.isArray(nextPositions) ? nextPositions : (nextPositions?.positions || []))
      }
      setLastRefresh(new Date())
    } catch { /* non-critical */ }
    finally {
      if (!silent && sequence === loadSequenceRef.current) setRefreshing(false)
    }
  }, [connId])

  const dashboardEventHandlers = useMemo(() => {
    const refresh = () => { void loadAll(true) }
    return { "monitoring.updated": refresh }
  }, [loadAll])
  useDashboardEvents(connId || "*", dashboardEventHandlers)

  useEffect(() => {
    void loadAll()
    // SSE is the fast path; a low-frequency fallback heals proxy buffering or
    // cross-worker event loss without the previous 3-second request churn.
    const fallbackInterval = window.setInterval(() => { void loadAll(true) }, 15_000)
    return () => {
      window.clearInterval(fallbackInterval)
      loadSequenceRef.current++
    }
  }, [loadAll])

  const engineRunning = (stats?.indicationCycleCount || 0) > 0
  const refreshLabel  = lastRefresh ? lastRefresh.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "—"

  return (
    <div className="flex flex-col flex-1 overflow-auto">
      <PageHeader
        title="Logistics"
        description="Engine workflow and queue coordination"
        showScope
      >
        <div className="flex items-center gap-2">
          <Dot on={engineRunning} />
          <Tag color={engineRunning ? "green" : "default"}>{engineRunning ? "Live" : "Idle"}</Tag>
          <span className="text-[10px] text-muted-foreground hidden sm:inline">Updated {refreshLabel}</span>
          <Button
            variant="ghost"
            size="icon"
            className="h-8 w-8"
            onClick={() => loadAll()}
            disabled={refreshing}
            aria-label="Refresh logistics"
          >
            <RefreshCw className={cn("h-3 w-3", refreshing && "animate-spin")} />
          </Button>
        </div>
      </PageHeader>

      {/* Content */}
      <div className="flex flex-col gap-3 p-4">
        {!connId && (
          <div className="rounded-md border border-dashed p-4 text-sm text-muted-foreground">
            Select an active connection to view its isolated engine workflow and positions.
          </div>
        )}
        {/* Tab bar */}
        <TabBar active={tab} onChange={setTab} />

        {/* Queue section — always visible */}
        <QueueSection queueData={queueData} />

        {/* Live exchange positions — always visible when data exists */}
        <LivePositionsSection positions={livePos} />

        {/* Tab content */}
        {tab === "main"   && <MainSystemTab stats={stats} settings={settings} rows={strategyRows} directTrade={directTrade} />}
        {tab === "preset" && <PresetModeTab />}
        {tab === "bots"   && <BotsTab />}
      </div>
    </div>
  )
}

export default function LogisticsPage() {
  return (
    <AuthGuard>
      <LogisticsContent />
    </AuthGuard>
  )
}
