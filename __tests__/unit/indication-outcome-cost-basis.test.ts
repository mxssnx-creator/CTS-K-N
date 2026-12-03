import fs from "node:fs"
import path from "node:path"
import { IndicationSetsProcessor } from "@/lib/indication-sets-processor"

describe("indication outcome PositionCost basis", () => {
  test("keeps an ungraded realtime configuration neutral instead of auto-validating it", async () => {
    const processor = Object.create(IndicationSetsProcessor.prototype) as any
    processor.currentCyclePersistenceEnabled = true
    processor.baseMinimumPfRatio = 1.1
    processor.trendPositionCostPct = 0.1
    processor.outcomeHorizonCandles = 12
    processor.outcomeTakeProfitPct = 0.01
    processor.outcomeStopLossPct = 0.01
    processor.outcomeTakerFeePct = 0.001
    processor.outcomeSlippagePct = 0.0006
    processor.forwardCandleSeriesCache = new WeakMap()
    const pending: any[] = []
    const indication: any = { direction: "long", metadata: {} }

    const ratio = await processor.attachOutcomeBackedProfitFactor(
      "BTCUSDT",
      { executionPrice: 100, candles: [{ timestamp: Date.now(), close: 100 }] },
      "indication_set:test:BTCUSDT:direction:long:r2",
      indication,
      pending,
      [],
    )

    expect(ratio).toBe(1)
    expect(indication).toMatchObject({
      profitFactor: 1,
      validated: false,
      metadata: {
        outcomePending: true,
        validationState: "pending_forward_outcome",
      },
    })
    expect(pending).toHaveLength(1)
  })

  test("maps realized outcomes with one gross close cost as neutral", () => {
    const processor = Object.create(IndicationSetsProcessor.prototype) as any
    processor.trendPositionCostPct = 0.1

    // Outcome aggregates are stored as decimal returns, so 0.0015 = 0.15%.
    // The gross move pays the real round trip (0.15%) once, like every
    // simulated close; PositionCost (0.10%) is the unit of the ratio.
    expect(processor.outcomePerformanceFromStats(0.0015, 0, 1).positionCostRatio)
      .toBeCloseTo(1, 12)
    expect(processor.outcomePerformanceFromStats(0.0025, 0, 1).positionCostRatio)
      .toBeCloseTo(1.1, 12)
  })

  test("keeps execution-net PnL separate from the one-cost stage coordinate", () => {
    const processor = Object.create(IndicationSetsProcessor.prototype) as any
    processor.trendPositionCostPct = 0.1
    const sample = processor.createOutcomeSample({
      grossMoveFraction: 0.0025, // +0.25% gross market move
      netPnlPct: -0.06, // accounting result may include separate venue fees
      costPct: 0.26,
    })

    expect(sample).toMatchObject({
      basis: "gross_market_move_v2",
      profit: 0.0025,
      loss: 0,
      netPnlPct: -0.06,
    })
    // The stage consumes 0.25% gross and deducts the real 0.15% round trip
    // exactly once, independently of the accounting fee field (net +0.10% =
    // one PositionCost = ratio 1.10).
    expect(processor.outcomePerformanceFromStats(sample.profit, sample.loss, 1).positionCostRatio)
      .toBeCloseTo(1.1, 12)
  })

  test("keeps the atomic Lua update on the same net-cost mapping", () => {
    const source = fs.readFileSync(
      path.join(process.cwd(), "lib/indication-sets-processor.ts"),
      "utf8",
    )
    expect(source).toContain("local closeCostPct = tonumber(ARGV[6 + itemCount * 6]) or positionCostPct")
    expect(source).toContain("local netMovePct = averageMovePct - closeCostPct")
    expect(source).toContain("1 + (netMovePct / positionCostPct) * 0.1")
    // The TS side hands the script the same charged cost it uses itself.
    expect(source).toContain("String(simulatedCloseCostPercent(this.trendPositionCostPct)),")
    expect(source).toContain('const OUTCOME_SAMPLE_BASIS = "gross_market_move_v2"')
    expect(source).toContain("local basis = ARGV[5] or \"\"")
  })
})
