"use client"

import { Badge } from "@/components/ui/badge"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import {
  LAST_N_STAGES,
  baseLongChoices,
  ensureProcessingStageLastN,
  lanePoliciesForParent,
  normalizeStageAutoPfRatio,
  stageBlockPolicies,
  stageLastNChoices,
  stageLongMode,
} from "@/lib/disjoint-last-n"
import {
  effectiveStageFloors,
  formatStagePf,
  positionCostUnits,
  type MainTradeStage,
} from "@/lib/main-trade-profit-factor"

const STAGE_LABEL: Record<MainTradeStage, string> = {
  base: "Base",
  main: "Main",
  real: "Real",
  live: "Live",
}

function laneCounts(settings: Record<string, unknown> | null | undefined): Record<MainTradeStage, number> | null {
  try {
    const policies = ensureProcessingStageLastN(
      stageBlockPolicies(settings?.lastNBlocks),
      normalizeStageAutoPfRatio(settings?.strategyAutoPfRatio),
    )
    const baseLong = baseLongChoices(policies)[0] ?? null
    const counts = {} as Record<MainTradeStage, number>
    for (const stage of LAST_N_STAGES) {
      const choices = stageLastNChoices(policies, stage)
      counts[stage] = stage === "base"
        ? choices.length
        : lanePoliciesForParent(choices, stageLongMode(policies, stage), baseLong).length
    }
    return counts
  } catch {
    return null
  }
}

/** The evaluation minimums the engine gates with, plus the independent lane count of each stage. */
export function StageFloorStats({ settings }: { settings?: Record<string, unknown> | null }) {
  const floors = effectiveStageFloors(settings)
  const lanes = laneCounts(settings)
  const stages: MainTradeStage[] = ["base", "main", "real", "live"]
  const rising = floors.main > floors.base && floors.real > floors.main && floors.live > floors.real

  return (
    <Card>
      <CardHeader>
        <CardTitle>Stage evaluation minimums</CardTitle>
        <CardDescription>
          Neutral is 1.00. Each later stage is a higher PositionCost-relative floor, and a Set is
          shown as passed only at or above the floor of the stage it reached. A saved slider below
          that floor is not the gate.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          {stages.map((stage, index) => {
            const value = floors[stage]
            const previous = index === 0 ? null : floors[stages[index - 1]]
            const lifted = previous !== null && value > previous
            return (
              <div key={stage} className="rounded-lg border p-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-sm font-medium">{STAGE_LABEL[stage]}</div>
                  <Badge variant={index === 0 || lifted ? "default" : "secondary"}>
                    {index === 0 ? "entry" : lifted ? "higher" : "flat"}
                  </Badge>
                </div>
                <div className="mt-1 text-2xl font-bold tabular-nums">{formatStagePf(value)}</div>
                <div className="text-xs text-muted-foreground tabular-nums">
                  {positionCostUnits(value).toFixed(2)}× PositionCost
                  {lanes ? ` · ${lanes[stage].toLocaleString()} lanes` : ""}
                </div>
              </div>
            )
          })}
        </div>
        <p className="text-xs text-muted-foreground">
          {rising
            ? "Post stages stay strictly above the stage before them."
            : "The ladder is not strictly rising. A later stage would admit the same result again."}
        </p>
      </CardContent>
    </Card>
  )
}
