import assert from "node:assert/strict"
import test from "node:test"
import { defaultSignalReplayConfig, replaySignalConfigs, signalReplayGrid } from "./signal-replay"

function tape(moves: number[], start = 100): { timestamp: number; open: number; high: number; low: number; close: number; volume: number }[] {
  let price = start
  return moves.map((move, i) => {
    const open = price
    price = price * (1 + move / 100)
    return { timestamp: i * 60_000, open, high: Math.max(open, price) * 1.0002, low: Math.min(open, price) * 0.9998, close: price, volume: 100 }
  })
}

test("a steady rise gives long entries that close at the take-profit under a bracket exit", () => {
  const candles = tape([...Array(80).fill(0.02).map((v, i) => (i % 3 === 0 ? -0.01 : v)), ...Array(400).fill(0.05)])
  const config = { ...defaultSignalReplayConfig(), exit: "bracket" as const }
  const closes = replaySignalConfigs({ candles, configs: [config], positionCostPct: 0.1, costPct: 0.08, rangeStartMs: 0 })
  assert.ok(closes.length > 0)
  assert.ok(closes.every((close) => close.direction === "long" && close.exitTime > close.entryTime))
  assert.ok(closes.some((close) => close.reason === "take_profit" && close.netPct > 0))
})

test("a reversal after a long entry stops it out at a loss", () => {
  const candles = tape([...Array(80).fill(0.05), ...Array(200).fill(-0.2)])
  const config = { ...defaultSignalReplayConfig(), exit: "bracket" as const }
  const closes = replaySignalConfigs({ candles, configs: [config], positionCostPct: 0.1, costPct: 0.08, rangeStartMs: 0 })
  const long = closes.filter((close) => close.direction === "long")
  assert.ok(long.length > 0)
  assert.ok(long.some((close) => close.reason === "stop_loss" && close.netPct < 0))
})

test("no entry before the range start, and one open position per config and direction", () => {
  const candles = tape(Array(600).fill(0.03))
  const closes = replaySignalConfigs({ candles, configs: [defaultSignalReplayConfig()], positionCostPct: 0.1, costPct: 0.08, rangeStartMs: 300 * 60_000 })
  assert.ok(closes.every((close) => close.entryTime >= 300 * 60_000))
  const sorted = [...closes].sort((a, b) => a.entryTime - b.entryTime)
  for (let i = 1; i < sorted.length; i++) assert.ok(sorted[i].entryTime >= sorted[i - 1].exitTime)
})

test("the grid covers stop, reward/risk, strength, confidence and exit", () => {
  assert.equal(signalReplayGrid().length, 3 * 3 * 3 * 2 * 3)
})

test("the matrix exits at each config's own take-profit and stop-loss", async () => {
  const { replaySignalMatrix, distinctSignalSources } = await import("./signal-replay")
  const { buildSignalTradeConfigurations } = await import("../signal-config-matrix")
  const configs = buildSignalTradeConfigurations({ takeProfitValues: [1, 2], stopLossToTakeProfitValues: [0.5], trailingEnabled: false })
  const candles = tape([...Array(80).fill(0.05), ...Array(200).fill(0.03), ...Array(200).fill(-0.05)])
  const closes = replaySignalMatrix({ candles, configs, sources: distinctSignalSources().slice(0, 1), positionCostPct: 0.1, costPct: 0.08, rangeStartMs: 0 })
  const byConfig = (id: string) => closes.filter((close) => close.config === id)
  for (const config of configs) {
    const rows = byConfig(config.id)
    assert.ok(rows.length > 0, config.id)
    for (const row of rows.filter((close) => close.reason === "take_profit")) assert.ok(Math.abs(row.netPct - (config.takeProfitPct - 0.08)) < 1e-9)
    for (const row of rows.filter((close) => close.reason === "stop_loss")) assert.ok(row.netPct <= -config.stopLossPct - 0.08 + 1e-9)
  }
})
