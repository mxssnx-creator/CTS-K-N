/**
 * One cost basis for every realised or measured result.
 *
 * A simulated close pays the real round trip once (`simulatedCloseCostPercent`:
 * 0.15 % systemwide, never less than the configured PositionCost). PositionCost
 * is the UNIT results are expressed in (ratio 1.10 = net +1 PositionCost) and
 * the per-trade risk budget; it is not the fee. Before this contract several
 * paths charged PositionCost alone (0.10 %), so the same close was 0.05
 * percentage points better in a Signal lane, the legacy position flow, the
 * backtest, the preset ranking and the indication pre-screen than it was in
 * the Set outcome of the very same position.
 */
import fs from "node:fs"
import path from "node:path"

jest.mock("@/lib/redis-db", () => ({
  getSettings: jest.fn(),
  setSettings: jest.fn(),
}))
jest.mock("@/lib/db", () => ({ sql: jest.fn() }))

import { BacktestEngine } from "@/lib/backtest-engine"
import { IndicationSetsProcessor } from "@/lib/indication-sets-processor"
import { netPositionCostMultiple } from "@/lib/preset-optimizer"
import { calculateSignedResultR } from "@/lib/profit-factor"
import { calculatePseudoClosePnl } from "@/lib/pseudo-position-costs"
import { movePctToMainTradePfRatio, netMovePctAfterPositionCost } from "@/lib/main-trade-profit-factor"
import { roundTripCostPercent, simulatedCloseCostPercent } from "@/lib/trading-round-trip-cost"

const read = (relative: string) => fs.readFileSync(path.join(process.cwd(), relative), "utf8")

/** Gross moves in percent: losers, the old neutral point, the new one, winners. */
const GROSS_MOVES = [-1, -0.3, 0, 0.1, 0.15, 0.2, 0.25, 0.5, 1.2]
const POSITION_COSTS = [0.1, 0.05, 0.2]

describe("a single charged cost for every simulated close", () => {
  test("the charged cost is the real round trip, never below PositionCost", () => {
    expect(roundTripCostPercent()).toBeCloseTo(0.15, 12)
    expect(simulatedCloseCostPercent(0.1)).toBeCloseTo(0.15, 12)
    expect(simulatedCloseCostPercent(0.05)).toBeCloseTo(0.15, 12)
    // A stored PositionCost above the round trip is respected, not reverted.
    expect(simulatedCloseCostPercent(0.3)).toBeCloseTo(0.3, 12)
  })

  test.each(POSITION_COSTS)("pseudo close, signed R, optimizer value and backtest trade agree at PositionCost %p", (positionCost) => {
    const charged = simulatedCloseCostPercent(positionCost)
    for (const gross of GROSS_MOVES) {
      const expectedNet = gross - charged
      const expectedR = expectedNet / positionCost

      const close = calculatePseudoClosePnl({
        entryPrice: 100,
        currentPrice: 100 * (1 + gross / 100),
        quantity: 1,
        side: "long",
        positionCostPct: positionCost,
      })
      expect(close.netPnlPct).toBeCloseTo(expectedNet, 9)

      expect(calculateSignedResultR(100, 100 * (1 + gross / 100), "long", positionCost, charged))
        .toBeCloseTo(expectedR, 9)
      // The same close, short side.
      expect(calculateSignedResultR(100, 100 * (1 - gross / 100), "short", positionCost, charged))
        .toBeCloseTo(expectedR, 9)

      expect(netPositionCostMultiple(gross, positionCost, charged)).toBeCloseTo(expectedR, 9)

      // The PF coordinate of that net result: 1.00 neutral, +0.10 per PositionCost.
      expect(movePctToMainTradePfRatio(netMovePctAfterPositionCost(gross, charged), positionCost))
        .toBeCloseTo(1 + 0.1 * expectedR, 9)
    }
  })

  test("the legacy single-number contract is unchanged when no charged cost is given", () => {
    expect(calculateSignedResultR(100, 100.2, "long", 0.1)).toBeCloseTo(1, 12)
    expect(netPositionCostMultiple(0.2, 0.1)).toBeCloseTo(1, 12)
  })

  test("the backtest engine pays the real round trip once and keeps PositionCost as the unit", () => {
    const engine = new BacktestEngine("preset", "conn", new Date(0), new Date(1), [])
    for (const gross of [0.5, 1]) {
      const trade = (engine as any).simulateTrade(
        "BTCUSDT",
        [
          { price: 100, timestamp: "2026-08-21T00:00:00.000Z" },
          { price: 100 + gross, timestamp: "2026-08-21T00:01:00.000Z" },
        ],
        0,
        {
          takeprofit_factor: gross / 0.1,
          stoploss_ratio: 1,
          position_cost: 0.1,
          trailing_enabled: false,
          position_timeout_hours: 1,
        },
      )
      expect(trade.gross_profit_loss).toBeCloseTo(gross, 9)
      expect(trade.close_cost).toBeCloseTo(0.15, 9)
      expect(trade.profit_loss).toBeCloseTo(gross - 0.15, 9)
      expect(trade.position_cost).toBeCloseTo(0.1, 9)
      expect(trade.signedResultR).toBeCloseTo((gross - 0.15) / 0.1, 9)
    }
  })

  test("the indication outcome ratio uses the same net basis", () => {
    const processor = Object.create(IndicationSetsProcessor.prototype) as any
    for (const positionCost of POSITION_COSTS) {
      processor.trendPositionCostPct = positionCost
      const charged = simulatedCloseCostPercent(positionCost)
      for (const gross of GROSS_MOVES.filter((value) => value >= 0)) {
        // Outcome aggregates are decimal returns (0.0025 = 0.25 %).
        const ratio = processor.outcomePerformanceFromStats(gross / 100, 0, 1).positionCostRatio
        expect(ratio).toBeCloseTo(1 + 0.1 * ((gross - charged) / positionCost), 9)
      }
    }
  })

  test("a close the venue already settled is never charged a second time", () => {
    // `pnlPctIsNet` is the one switch: a real close arrives venue-net.
    const source = read("lib/signal-indication.ts")
    expect(source).toContain("input.pnlPctIsNet === true")
    expect(source).toContain("netMovePctAfterPositionCost(grossMarketMovePct, simulatedCloseCostPercent(positionCostPct))")
  })

  test("no measurement path deducts PositionCost alone any more", () => {
    // Every site that turns a gross move into a result must hand the charged
    // cost (the real round trip) to the conversion, never the bare setting.
    const flow = read("lib/position-flow-coordinator.ts")
    expect(flow).toContain("simulatedCloseCostPercent(stageSettings.positionCostPct)")
    expect(flow).not.toMatch(/netMovePctAfterPositionCost\(\s*grossProfitLoss,\s*stageSettings\.positionCostPct\s*\)/)

    const optimizer = read("lib/preset-optimizer.ts")
    expect(optimizer).toContain("netPositionCostMultiple(rawMovePct, positionCostPct, chargedCostPct)")

    const tester = read("lib/preset-tester.ts")
    expect(tester).toContain("grossPnlPercent - simulatedCloseCostPercent(positionCostPct)")

    const indications = read("lib/indications.ts")
    expect(indications).toContain("simulatedCloseCostPercent(positionCostPct),")

    const sets = read("lib/indication-sets-processor.ts")
    expect(sets).toContain("netMovePctAfterPositionCost(averageMovePct, simulatedCloseCostPercent(this.trendPositionCostPct))")
    expect(sets).toContain("local netMovePct = averageMovePct - closeCostPct")
  })
})
