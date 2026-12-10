import {
  MAIN_TRADE_PF_RATIO_MAX,
  MAIN_TRADE_PF_RATIO_MIN,
  MAIN_TRADE_PF_RATIO_STEP,
  MAIN_TRADE_STAGE_PF_DEFAULTS,
  baseMinPfFromTakeProfit,
  nextStageMinPf,
  effectiveStageFloors,
  formatStagePf,
  stageThresholdsFromTakeProfit,
  takeProfitStepsToMarketPercent,
  mainTradePfRatioToGrossMovePct,
  mainTradeStagePfMin,
  mainTradePfRatioPasses,
  mainTradePfRatioToMovePct,
  mainTradePfRatioToSignedResultR,
  movePctToMainTradePfRatio,
  netMovePctAfterPositionCost,
  normalizeMainTradePfRatio,
  normalizeMainTradeStagePfRatio,
  scaleMainTradePfCoordinate,
  signedResultRToMainTradePfRatio,
} from "@/lib/main-trade-profit-factor"
import { derivePosWindowStats } from "@/lib/pos-history"
import fs from "node:fs"
import path from "node:path"

describe("Main Trade PositionCost-relative PF ratios", () => {
  test("uses the exact systemwide range, grid, and stage defaults", () => {
    expect(MAIN_TRADE_PF_RATIO_MIN).toBe(1.02)
    expect(MAIN_TRADE_PF_RATIO_MAX).toBe(2.3)
    expect(MAIN_TRADE_PF_RATIO_STEP).toBe(0.02)
    expect(MAIN_TRADE_STAGE_PF_DEFAULTS).toEqual({
      base: 1.1,
      main: 1.11,
      real: 1.121,
      live: 1.1331,
    })
    expect(normalizeMainTradePfRatio(0.079)).toBe(1.02)
    expect(normalizeMainTradePfRatio(1.0)).toBe(1.02)
    expect(normalizeMainTradePfRatio(1.019)).toBe(1.02)
    expect(normalizeMainTradePfRatio(1.021)).toBe(1.02)
    expect(normalizeMainTradePfRatio(1.081)).toBe(1.08)
    expect(normalizeMainTradePfRatio(1.09)).toBe(1.1)
    expect(normalizeMainTradePfRatio(1.1)).toBe(1.1)
    expect(normalizeMainTradePfRatio(1.15)).toBe(1.16)
    expect(normalizeMainTradePfRatio(99)).toBe(2.3)
    expect(takeProfitStepsToMarketPercent(1)).toBe(0.1)
    expect(takeProfitStepsToMarketPercent(5)).toBe(0.5)
    expect(baseMinPfFromTakeProfit(0.5, 2)).toBe(1.1)
    expect(baseMinPfFromTakeProfit(5, 2)).toBe(2)
    expect(nextStageMinPf(1.2, 1)).toBe(1.22)
    expect(stageThresholdsFromTakeProfit()).toEqual(MAIN_TRADE_STAGE_PF_DEFAULTS)
    expect(stageThresholdsFromTakeProfit(0.5, 2, 1)).toEqual(MAIN_TRADE_STAGE_PF_DEFAULTS)
    expect(stageThresholdsFromTakeProfit(5, 2, 1)).toEqual({ base: 2, main: 2.1, real: 2.21, live: 2.331 })
    expect(stageThresholdsFromTakeProfit(takeProfitStepsToMarketPercent(5), 2, 1).base).toBe(1.1)
    expect(stageThresholdsFromTakeProfit(5, 2, 1).live).toBeGreaterThan(stageThresholdsFromTakeProfit(5, 2, 1).real)
    const higher = stageThresholdsFromTakeProfit(8, 2, 1)
    expect(higher.base).toBeGreaterThan(2.3)
    expect(higher.main).toBeGreaterThan(higher.base)
    expect(higher.real).toBeGreaterThan(higher.main)
    expect(higher.live).toBeGreaterThan(higher.real)
    expect(effectiveStageFloors(null)).toEqual(MAIN_TRADE_STAGE_PF_DEFAULTS)
    expect(effectiveStageFloors({ baseProfitFactor: 1.02 }).base).toBe(1.1)
    expect(effectiveStageFloors({ takeProfitPositionCostRatio: 10 }).base).toBe(1.2)
    const savedAbove = effectiveStageFloors({ baseProfitFactor: 1.2, mainProfitFactor: 1.3 })
    expect(savedAbove.base).toBe(1.2)
    expect(savedAbove.main).toBe(1.3)
    expect(savedAbove.real).toBeGreaterThan(savedAbove.main)
    expect(effectiveStageFloors({ baseProfitFactor: 7 }).base).toBe(1.1)
    const raised = effectiveStageFloors({ mainProfitFactor: 2.2 })
    expect(raised.main).toBe(2.2)
    expect(raised.real).toBeGreaterThan(raised.main)
    expect(raised.live).toBeGreaterThan(raised.real)
    expect(formatStagePf(2.331)).toBe("2.331")
  })

  test("enforces the systemwide PF stage floors", () => {
    expect(mainTradeStagePfMin("base")).toBe(0.8)
    expect(mainTradeStagePfMin("main")).toBe(1.02)
    expect(normalizeMainTradeStagePfRatio("base", 0.08)).toBe(0.8)
    expect(normalizeMainTradeStagePfRatio("base", 1.08)).toBe(1.08)
    expect(normalizeMainTradeStagePfRatio("base", 1.12)).toBe(1.12)
    expect(normalizeMainTradeStagePfRatio("main", 0.08)).toBe(1.02)
  })

  test("maps PF to PositionCost-relative positive move", () => {
    // 1.00 is intentionally below the selectable gate minimum: it remains
    // the neutral calculation coordinate.
    expect(mainTradePfRatioToMovePct(1.0, 0.1)).toBe(0)
    expect(mainTradePfRatioToMovePct(1.1, 0.1)).toBeCloseTo(0.1, 12)
    expect(mainTradePfRatioToMovePct(1.2, 0.1)).toBeCloseTo(0.2, 12)
    expect(mainTradePfRatioToMovePct(1.2, 0.2)).toBeCloseTo(0.4, 12)
    expect(mainTradePfRatioToGrossMovePct(1.0, 0.1)).toBeCloseTo(0.1, 12)
    expect(mainTradePfRatioToGrossMovePct(1.1, 0.1)).toBeCloseTo(0.2, 12)
    expect(mainTradePfRatioToGrossMovePct(1.2, 0.2)).toBeCloseTo(0.6, 12)
    expect(movePctToMainTradePfRatio(0, 0.1)).toBe(1)
    expect(movePctToMainTradePfRatio(0.1, 0.1)).toBeCloseTo(1.1, 12)
    expect(movePctToMainTradePfRatio(0.2, 0.1)).toBeCloseTo(1.2, 12)
    expect(mainTradePfRatioToSignedResultR(1)).toBe(0)
    expect(mainTradePfRatioToSignedResultR(1.1)).toBeCloseTo(1, 12)
    expect(mainTradePfRatioToSignedResultR(0.9)).toBeCloseTo(-1, 12)
    expect(signedResultRToMainTradePfRatio(0)).toBe(1)
    expect(signedResultRToMainTradePfRatio(0.6)).toBeCloseTo(1.06, 12)
    expect(signedResultRToMainTradePfRatio(-1)).toBeCloseTo(0.9, 12)
    // 0.104% is 1.104× PositionCost-relative PF and therefore clears 1.10.
    expect(mainTradePfRatioPasses(0.104, 0.1, 1.1)).toBe(true)
    expect(mainTradePfRatioPasses(0.1, 0.1, 1.1)).toBe(true)
    // Ratio 1.00 is neutral after one PositionCost; 1.10 needs two costs
    // gross, so the net result is one PositionCost.
    expect(netMovePctAfterPositionCost(0.1, 0.1)).toBe(0)
    expect(netMovePctAfterPositionCost(0.2, 0.1)).toBeCloseTo(0.1, 12)
  })

  test("keeps the neutral/PositionCost identity across the full operator grid", () => {
    for (const positionCostPct of [0.02, 0.1, 0.25, 1]) {
      for (const signedResultR of [-1, 0, 0.2, 1, 5, 12.8]) {
        const coordinate = signedResultRToMainTradePfRatio(signedResultR)
        const netMove = mainTradePfRatioToMovePct(coordinate, positionCostPct)
        const grossMove = mainTradePfRatioToGrossMovePct(coordinate, positionCostPct)
        expect(netMove).toBeCloseTo(positionCostPct * signedResultR, 8)
        expect(grossMove).toBeCloseTo(positionCostPct * (signedResultR + 1), 8)
        expect(netMovePctAfterPositionCost(grossMove, positionCostPct)).toBeCloseTo(netMove, 8)
        expect(movePctToMainTradePfRatio(netMove, positionCostPct)).toBeCloseTo(coordinate, 8)
      }
    }
  })

  test("scales tuning around neutral instead of multiplying the coordinate", () => {
    expect(scaleMainTradePfCoordinate(1, 0.6)).toBe(1)
    expect(scaleMainTradePfCoordinate(1.2, 0.5)).toBe(1.1)
    expect(scaleMainTradePfCoordinate(0.8, 0.5)).toBe(0.9)
    expect(scaleMainTradePfCoordinate(1.2, 1.5)).toBe(1.3)
  })

  test("does not let a selectable threshold round measured results into a pass", () => {
    expect(mainTradePfRatioPasses(0.019, 0.1, 1.02)).toBe(false)
    expect(mainTradePfRatioPasses(0.02, 0.1, 1.02)).toBe(true)
    expect(mainTradePfRatioPasses(0.099, 0.1, 1.1)).toBe(false)
    expect(mainTradePfRatioPasses(0.1, 0.1, 1.1)).toBe(true)
    expect(mainTradePfRatioPasses(0.101, 0.1, 1.1)).toBe(true)
  })

  test("keeps classic PF diagnostic separate from the stage ratio", () => {
    const stats = derivePosWindowStats([
      "10|0|2|0.30|0.10",
      "-1|0|4|-0.10|0.10",
    ], 2)

    // Classic PF on the net percent every writer supplies (0.30 / 0.10), not
    // on the quote-currency field whose unit differs between writers.
    expect(stats.profitFactor).toBeCloseTo(3, 12)
    expect(stats.averagePnlPct).toBeCloseTo(0.1, 12)
    expect(stats.positionCostRatio).toBeCloseTo(1.1, 12)
    expect(stats.positionCostRatioCount).toBe(2)
  })

  test("disjoint signed blocks require all 33 own settled closes and report their complete PF", () => {
    const blocks={long:20,short:10,minimal:3,shortPolarity:"negative" as const,minimalPolarity:"negative" as const}
    const records=[...Array(13).fill("-100|30|1|-1|0.1"),...Array(20).fill("200|40|1|2|0.1")]
    const stats=derivePosWindowStats(records,20,blocks)
    expect(stats.count).toBe(33);expect(stats.profitFactor).toBeCloseTo(40/13);expect(stats.averagePnlPct).toBeCloseTo(27/33)
    expect(stats.blockDecision?.state).toBe("qualified");expect(stats.hasSignal).toBe(true)
    expect(derivePosWindowStats(records.slice(1),20,blocks).blockDecision?.state).toBe("insufficient")
    expect(derivePosWindowStats(["-1|0|1||",...records.slice(1)],20,blocks).blockDecision?.state).toBe("unknown")
  })

  test("a Short and Last path can omit Long and still requires positive full return PF", () => {
    const blocks={long:0,short:4,minimal:1,shortPolarity:"negative" as const,minimalPolarity:"positive" as const}
    const rows=(last:number)=>[last,-.2,-.2,-.2,-.2].map(p=>`${p}|0|1|${p}|0.1`)
    const losing=derivePosWindowStats(rows(.4),5,blocks)
    expect(losing.profitFactor).toBeCloseTo(.5)
    expect(losing.blockDecision?.state).toBe("failed")
    expect(derivePosWindowStats(rows(1.2),5,blocks).blockDecision?.state).toBe("qualified")
  })

  test("fees already included in realised returns never enter the PF denominator again", () => {
    const records=["10|20|2|0.30|0.10","-1|30|4|-0.10|0.10"]
    const withDiagnosticFees=derivePosWindowStats(records,2)
    expect(withDiagnosticFees.profitFactor).toBeCloseTo(3,12)
    expect(withDiagnosticFees.hasSignal).toBe(true)
    expect(withDiagnosticFees.profitFactor).toBe(derivePosWindowStats(records.map(r=>r.replace(/\|[^|]+\|/,"|0|")),2).profitFactor)
  })

  test("mixed legacy quote and canonical percentage rows cannot qualify a complete PF window", () => {
    const result=derivePosWindowStats(["-4|0|1||","200|0|1|0.20|0.10"],2)
    expect(result.count).toBe(2)
    expect(result.hasSignal).toBe(false)
    expect(result.profitFactor).toBe(0)
  })

  test("mixed writers share one unit: a USDT pseudo close and a percent measurement", () => {
    // A pseudo close of +2 USDT (+0.2 %) and a measured close of -0.3 %
    // booked as pnl -0.3: the window PF compares 0.2 % with 0.3 %.
    const stats = derivePosWindowStats(["2|0|1|0.20|0.10", "-0.3|0|1|-0.30|0.10"], 2)
    expect(stats.profitFactor).toBeCloseTo(0.2 / 0.3, 12)
    expect(stats.recentPnls).toEqual([0.2, -0.3])
  })

  test("a row without a ratio keeps its quote-currency PnL, never 0 %", () => {
    const stats = derivePosWindowStats(["-4|0|1||", "2|0|1|0.20|0.10"], 2)
    expect(stats.recentPnls).toEqual([-4, 0.2])
    expect(stats.successRate).toBe(0.5)
  })

  test("does not reinterpret legacy quote-currency rows as percentages", () => {
    const stats = derivePosWindowStats(["25|0|3", "-5|0|4"], 2)
    expect(stats.profitFactor).toBe(5)
    expect(stats.positionCostRatio).toBe(0)
    expect(stats.positionCostRatioCount).toBe(0)
  })

  test("never weakens Main or Real PF/history gates when Live is enabled", () => {
    const source = fs.readFileSync(
      path.join(process.cwd(), "lib/strategy-coordinator.ts"),
      "utf8",
    )
    expect(source).not.toContain("relaxed minProfitFactor")
    expect(source).not.toMatch(/Math\.min\([^)]*minProfitFactor[^)]*0\.75/)
    expect(source).not.toContain("injecting synthetic Real set")
    expect(source).not.toContain("promoted top REAL set for live dispatch")
    expect(source).toContain(
      "const mainMinPos = this._coordinationSettings.mainEvalPosCount",
    )
    expect(source).toContain("const baseValidSetKeys = new Set<string>()")
    expect(source).toContain("const metricsBase = this.METRICS.base")
    expect(source).toContain("const metricsMain = this.METRICS.main")
    expect(source).not.toContain("if (pf < this.PF_BASE_MIN) continue")
    expect(source).toContain(
      "const realMinPos = this._coordinationSettings.realEvalPosCount",
    )
  })
})
