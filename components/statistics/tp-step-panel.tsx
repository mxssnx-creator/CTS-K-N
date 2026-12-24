"use client"

import { useCallback, useEffect, useState } from "react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { RefreshCw } from "lucide-react"
import type { TpStepReport, TpStepSide } from "@/lib/tp-step-status"

const duration = (minutes: number) => minutes <= 0 ? "no limit" : minutes < 60 ? `${minutes} min` : `${Number((minutes / 60).toFixed(1))} h`

function SideCell({ side }: { side: TpStepSide }) {
  const pf = side.noLoss ? "no loss" : side.profitFactor === null ? "–" : side.profitFactor.toFixed(2)
  return (
    <td className="px-2 py-1.5 whitespace-nowrap" title={side.reason}>
      <Badge variant={side.open ? "default" : "secondary"}>{side.open ? "Allowed" : "Paper"}</Badge>
      <span className="ml-2 tabular-nums">{pf} <span className="text-muted-foreground">({side.closes})</span></span>
    </td>
  )
}

/** Per take-profit step: PF floors, hold, pause, and whether real orders are open for Long and Short. */
export function TpStepPanel() {
  const [reports, setReports] = useState<TpStepReport[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const response = await fetch("/api/statistics/tp-steps", { cache: "no-store" })
      const body = await response.json()
      if (!response.ok) throw new Error(body?.error || `HTTP ${response.status}`)
      setReports(Array.isArray(body.reports) ? body.reports : [])
      setError(null)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setLoading(false)
    }
  }, [])
  useEffect(() => { void load() }, [load])

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-4">
        <div className="space-y-1.5">
          <CardTitle>Take-profit steps</CardTitle>
          <CardDescription>
            One step is 0.1 % of the market price. Long and Short show the PF of closed Live orders, exchange and simulated, with
            the number of closes. “Paper” means new orders are simulated. “Allowed” means this gate lets real orders through; the
            connection-wide guard and the trading switches still apply.
          </CardDescription>
        </div>
        <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading} aria-label="Refresh take-profit steps">
          <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
        </Button>
      </CardHeader>
      <CardContent className="space-y-6">
        {error && <p className="text-sm text-destructive">{error}</p>}
        {reports?.length === 0 && <p className="text-sm text-muted-foreground">No managed connection.</p>}
        {reports?.map((report) => (
          <div key={report.connectionId} className="space-y-2">
            <p className="text-sm">
              <span className="font-medium">{report.connectionId}</span>
              <span className="text-muted-foreground">
                {" "}· auto PF ratio {report.autoPfRatio} adds up to {report.maxRaise.toFixed(2)} · cost {report.costPct} % ·{" "}
                {report.proofGateEnabled ? `real orders need PF ${report.minPf} over at least ${report.minCloses} closes` : "proof gate off"}
              </span>
            </p>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="text-left text-xs text-muted-foreground">
                  <tr>
                    {["Step", "Long", "Short", "Range", "Floor Base / Main / Real / Live", "Hold", "Pause won", "Pause lost"].map((head) => (
                      <th key={head} className="px-2 py-1 font-medium whitespace-nowrap">{head}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {report.rows.map((row) => (
                    <tr key={row.step} className="border-t">
                      <td className="px-2 py-1.5 tabular-nums whitespace-nowrap">{row.step} <span className="text-muted-foreground">({row.takeProfitPct} %)</span></td>
                      <SideCell side={row.long} />
                      <SideCell side={row.short} />
                      <td className="px-2 py-1.5 capitalize">{row.range}</td>
                      <td className="px-2 py-1.5 tabular-nums whitespace-nowrap">
                        {[row.floors.base, row.floors.main, row.floors.real, row.floors.live].map((floor) => floor.toFixed(3)).join(" / ")}
                      </td>
                      <td className="px-2 py-1.5 tabular-nums whitespace-nowrap">{duration(row.holdMinutes)}</td>
                      <td className="px-2 py-1.5 tabular-nums whitespace-nowrap">{row.pauseWon.seconds} s · {row.pauseWon.distancePct} %</td>
                      <td className="px-2 py-1.5 tabular-nums whitespace-nowrap">{row.pauseLost.seconds} s · {row.pauseLost.distancePct} %</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ))}
        <p className="text-xs text-muted-foreground">
          Hold applies to Main and Signal positions. Pauses are the starting values; each indication lane adjusts its own after enough results.
        </p>
      </CardContent>
    </Card>
  )
}
