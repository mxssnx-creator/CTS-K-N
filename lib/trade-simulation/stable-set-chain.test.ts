import assert from "node:assert/strict"
import test from "node:test"
import { deriveConfigSignals } from "@/lib/historic-test-config-signals"
import { causalAxisAdmit, capOpenOrders, configKeepsSignal, positionCostRatio, rawRangeSignals } from "./stable-set-chain.ts"

test("a close that has not exited is not an axis outcome", () => {
  const trades = [
    { openedAt: 0, closedAt: 100, netPct: -2, signedResultR: -20, direction: "long" as const, symbol: "BTC-USDT" },
    { openedAt: 10, closedAt: 20, netPct: 0.5, signedResultR: 5, direction: "long" as const, symbol: "BTC-USDT" },
  ]
  const admitted = causalAxisAdmit(trades, { prev: 1, last: 1, cont: 1, pause: 0 })
  assert.deepEqual(admitted.map((trade) => trade.openedAt), [0, 10])
})

test("a losing close that is already known pauses the next entry", () => {
  const trades = [
    { openedAt: 0, closedAt: 10, netPct: -2, signedResultR: -20, direction: "long" as const, symbol: "BTC-USDT" },
    { openedAt: 11, closedAt: 20, netPct: 0.5, signedResultR: 5, direction: "long" as const, symbol: "BTC-USDT" },
    { openedAt: 12, closedAt: 30, netPct: 0.5, signedResultR: 5, direction: "long" as const, symbol: "BTC-USDT" },
  ]
  const admitted = causalAxisAdmit(trades, { prev: 1, last: 0, cont: 1, pause: 1 })
  assert.deepEqual(admitted.map((trade) => trade.openedAt), [0, 12])
})

test("each direction keeps its own open-order cap", () => {
  const trades = [
    { openedAt: 0, closedAt: 100, netPct: 1, signedResultR: 1, direction: "long" as const, symbol: "BTC-USDT" },
    { openedAt: 10, closedAt: 20, netPct: 1, signedResultR: 1, direction: "long" as const, symbol: "BTC-USDT" },
    { openedAt: 10, closedAt: 30, netPct: 1, signedResultR: 1, direction: "short" as const, symbol: "BTC-USDT" },
    { openedAt: 101, closedAt: 110, netPct: 1, signedResultR: 1, direction: "long" as const, symbol: "BTC-USDT" },
  ]
  assert.deepEqual(capOpenOrders(trades, 1).map((trade) => [trade.direction, trade.openedAt]), [
    ["long", 0],
    ["short", 10],
    ["long", 101],
  ])
  assert.equal(capOpenOrders(trades, 2).length, 4)
  assert.equal(capOpenOrders(trades, 9).length, 4)
})

test("position-cost ratio of +1 R is the 1.10 stage floor", () => {
  assert.ok(Math.abs((positionCostRatio([{ signedResultR: 1 }]) ?? 0) - 1.1) < 1e-9)
})

test("range signals match the engine config scan", () => {
  const closes = [100, 101, 102, 103, 104, 103, 101, 99, 98, 99, 101, 103, 104, 102, 100, 98, 97, 99, 101, 103]
  const candles = closes.map((close, index) => ({
    time: index * 60_000, open: close, high: close * 1.002, low: close * 0.998, close, volume: 1,
  }))
  const config = { range: 4, drawdownRatio: 1, lastPartRatio: 0.5, factorMultiplier: 1 }
  const fromEngine = deriveConfigSignals(candles, config)
  const fromScan = rawRangeSignals(Float64Array.from(closes), 4)
    .filter((signal) => configKeepsSignal(config, signal.reversalStrength))
  assert.deepEqual(fromScan.map((signal) => [signal.index, signal.direction]), fromEngine.map((signal) => [signal.index, signal.direction]))
})
