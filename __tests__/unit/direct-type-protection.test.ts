import { readFileSync } from "node:fs"
import { join } from "node:path"
import { DIRECT_PROTECTION_TYPES, DIRECT_TYPE_PROTECTION, deriveDirectTypeProtection } from "@/lib/strategy-coordinator"

// The direct 1-minute indication types use a fixed TP 3 / SL 1 geometry (walk-forward measured), not the
// PF-derived TP 0.40 / SL 0.60 that needs a ~68 % win rate at cost 0.08.
describe("direct indication type protection", () => {
  test("each direct type gets TP above SL at least the configured geometry", () => {
    for (const type of DIRECT_PROTECTION_TYPES) {
      const protection = deriveDirectTypeProtection(type)
      expect(protection).not.toBeNull()
      expect(protection!.stopLossPct).toBeCloseTo(DIRECT_TYPE_PROTECTION.stopLossPct, 6)
      expect(protection!.takeProfitPct).toBeGreaterThanOrEqual(DIRECT_TYPE_PROTECTION.takeProfitPct)
    }
  })

  test("other indication types keep their own protection", () => {
    for (const type of ["signal", "range", "special", "pattern", undefined, null, ""]) {
      expect(deriveDirectTypeProtection(type as string | undefined)).toBeNull()
    }
  })

  test("both dispatch paths and the type measurement use it", () => {
    const coordinator = readFileSync(join(process.cwd(), "lib/strategy-coordinator.ts"), "utf8")
    expect(coordinator).toContain("deriveDirectTypeProtection(set.indicationType) ?? (set.indicationType === \"signal\"")
    expect(coordinator).toContain("directProtection?.takeProfitPct ??")
    expect(coordinator).toContain("directProtection?.stopLossPct ??")
    const measurement = readFileSync(join(process.cwd(), "lib/trade-engine/type-measurement.ts"), "utf8")
    expect(measurement.match(/deriveDirectTypeProtection\(type\) \?\?/g)?.length).toBe(2)
  })
})
