import { readFileSync } from "node:fs"
import { join } from "node:path"
import { deriveProtectionFromActiveOutbreak } from "@/lib/strategy-coordinator"
import { RANGE_INDICATION_PROFILES } from "@/lib/range-indication-grids"

// Range band Sets (micro/minimum/short) carry their own TP/SL profile; the
// engine must place it on their positions instead of the PF-derived geometry.
describe("range Set protection", () => {
  const source = readFileSync(join(process.cwd(), "lib/strategy-coordinator.ts"), "utf8")

  test("every band profile yields a protection with TP above SL", () => {
    for (const profile of RANGE_INDICATION_PROFILES) {
      const protection = deriveProtectionFromActiveOutbreak({ stopLossPct: profile.stopLossPct, takeProfitPct: profile.takeProfitPct })
      expect(protection).not.toBeNull()
      expect(protection!.takeProfitPct).toBeGreaterThan(protection!.stopLossPct)
    }
  })

  test("range entries carry the profile TP/SL from their indication config", () => {
    expect(source).toContain('group.indicationType === "range" ? Number(ind.config?.stopLossPct')
    expect(source).toContain('group.indicationType === "range" ? Number(ind.config?.takeProfitPct')
  })

  test("both dispatch paths use the range protection before PF-derived fallbacks", () => {
    expect(source.match(/const rangeProtection = bestEntry\.rangeStopLossPct && bestEntry\.rangeTakeProfitPct/g)?.length).toBe(2)
    expect(source).toContain("activeOutbreakProtection ?? rangeProtection ??")
    expect(source).toContain("rangeProtection?.takeProfitPct ??")
    expect(source).toContain("rangeProtection?.stopLossPct ??")
  })
})
