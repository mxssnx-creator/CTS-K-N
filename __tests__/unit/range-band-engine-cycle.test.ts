import { IndicationSetsProcessor } from "@/lib/indication-sets-processor"
import { closedBars } from "@/lib/range-indication-grids"

/**
 * The engine builds a new processor every cycle and its stage tape holds 90 minutes: 6 band bars, fewer than any
 * Micro/Minimum/Short band needs. The bands read the cycle's Common history and remember what they fired on.
 */
// Default family settings: this suite is about the tape and the memory, not about stored settings.
jest.spyOn(IndicationSetsProcessor.prototype as any, "loadSettings").mockResolvedValue(undefined)

const MINUTE = 60_000
const START = Date.UTC(2026, 11, 1)

/** 30 hours of minutes ending on a bar close, drifting down and then turning up hard: a band signal on some bar. */
function minutes(count: number, seed: number) {
  let value = seed
  const random = () => { value = (value * 1103515245 + 12345) % 2147483648; return value / 2147483648 }
  let price = 100
  return Array.from({ length: count }, (_, index) => {
    price *= 1 + (random() - 0.5) * 0.004 + Math.sin(index / 90) * 0.0006
    return { timestamp: START + index * MINUTE, open: price, high: price, low: price, close: price, volume: 1 }
  })
}

type Bands = { signals: Array<{ name: string; direction: string; range: number }>; commit: () => void }

function cycle(connectionId: string, bars: ReturnType<typeof minutes>, mode: string | undefined, common = true): Bands {
  const processor = new IndicationSetsProcessor(connectionId) as any
  const through = bars[bars.length - 1].timestamp + MINUTE
  return processor.rangeBandSignalsOnBars("BTCUSDT", {
    candles: bars.slice(-90),
    ...(common ? { commonCandles: bars, __commonCompletedThroughMs: through } : {}),
    ...(mode ? { __indicationSnapshotMode: mode } : {}),
  }, bars.map((bar) => bar.close))
}

/** The first tape, cut at a 15-minute close, on which a band fires. */
function firingTape() {
  for (let seed = 1; seed < 40; seed++) {
    const all = minutes(1_860, seed)
    for (let count = 1_800; count <= 1_845; count += 15) {
      if (cycle(`probe-${seed}-${count}`, all.slice(0, count), "realtime").signals.length > 0) return { all, count }
    }
  }
  throw new Error("no tape fires a band")
}

describe("range bands in the engine cycle", () => {
  const { all, count } = firingTape()
  const tape = all.slice(0, count)

  test("the 90-minute stage tape alone is too short, the Common history is not", () => {
    expect(closedBars(tape.slice(-90)).closes.length).toBeLessThan(8)
    expect(cycle("short", tape, "realtime", false).signals).toEqual([])
    expect(cycle("long", tape, "realtime").signals.length).toBeGreaterThan(0)
  })

  test("a signal fires once per bar across the new processor of every cycle", () => {
    const first = cycle("once", tape, "realtime")
    first.commit()
    expect(cycle("once", tape, "realtime").signals).toEqual([])
    // Later in the same forming bar: still the same closed bar.
    expect(cycle("once", all.slice(0, count + 7), "realtime").signals).toEqual([])
    // Other connections are not affected.
    expect(cycle("other", tape, "realtime").signals).toEqual(first.signals)
  })

  test("a cycle that failed before it was stored fires again", () => {
    const failed = cycle("retry", tape, "realtime")
    expect(cycle("retry", tape, "realtime").signals).toEqual(failed.signals)
  })

  test("the memory is per bar: the same signal is new again on another closed bar", () => {
    cycle("next", tape, "realtime").commit()
    const shifted = tape.map((bar) => ({ ...bar, timestamp: bar.timestamp + 15 * MINUTE }))
    expect(cycle("next", shifted, "realtime").signals.length).toBeGreaterThan(0)
  })

  test("a historic replay neither uses nor changes the realtime memory", () => {
    cycle("modes", tape, "historical").commit()
    expect(cycle("modes", tape, "realtime").signals.length).toBeGreaterThan(0)
    cycle("modes", tape, undefined).commit()
    expect(cycle("modes", tape, "realtime").signals.length).toBeGreaterThan(0)
  })

  test("a bar counts as closed when its last minute is complete, not one minute later", () => {
    const bars = all.slice(0, 30)
    expect(closedBars(bars).closes).toHaveLength(1)
    expect(closedBars(bars, 15, START + 30 * MINUTE).closes).toHaveLength(2)
    expect(closedBars(bars.slice(0, 29), 15, START + 29 * MINUTE).closes).toHaveLength(1)
  })
})
