import blockVolume from "@/lib/block-volume-ratio.cjs"
import { deriveAxisTrades, deriveBlockTrades, deriveLiveAxisTrades, liveAxisAdmission } from "@/lib/historic-test-family-derivations"

const t = (r: number, i = 0) => ({ signedResultR: r, openedAt: 1_000 + i, closedAt: 2_000 + i })
const results = (rows: Array<{ signedResultR: number }>) => rows.map((r) => Number(r.signedResultR.toFixed(6)))

describe("Block derivation scales volume, never entries or exits", () => {
  test("the first trade runs at base volume — a Block add-on exists only after a settled loss", () => {
    expect(results(deriveBlockTrades([t(2)], { volumeRatio: 1, incrementSteps: 3, maxStack: 3 }))).toEqual([2])
  })

  test("a loss raises the count, so the next trade carries the additive multiplier", () => {
    const out = deriveBlockTrades([t(-1), t(2)], { volumeRatio: 1, incrementSteps: 3, maxStack: 3 })
    const multiplier = blockVolume.blockVolumeMultiplier(1, 1, 3, 1)
    expect(results(out)).toEqual([-1, Number((2 * multiplier).toFixed(6))])
    expect(multiplier).toBe(2)
  })

  test("Block magnifies losses that follow losses just as much as recovery wins", () => {
    const out = deriveBlockTrades([t(-1), t(-1), t(-1)], { volumeRatio: 1, incrementSteps: 3, maxStack: 3 })
    // Counts 0, 1, 2 -> multipliers 1, 2, and at least 3 on the third attempt.
    expect(out[0].signedResultR).toBe(-1)
    expect(out[1].signedResultR).toBeLessThan(-1)
    expect(out[2].signedResultR).toBeLessThan(out[1].signedResultR)
  })

  test("a positive result returns the lane to base volume", () => {
    const out = deriveBlockTrades([t(-1), t(1), t(3)], { volumeRatio: 1, incrementSteps: 3, maxStack: 3 })
    // After the win at index 1 the count resets, so index 2 runs at base.
    expect(out[2].signedResultR).toBe(3)
  })

  test("the count never exceeds the configured stack and timestamps are preserved", () => {
    const losses = Array.from({ length: 10 }, (_, i) => t(-1, i))
    const out = deriveBlockTrades(losses, { volumeRatio: 1, incrementSteps: 1, maxStack: 2 })
    const capped = blockVolume.blockVolumeMultiplier(2, 1, 1, 1)
    expect(Math.min(...out.map((r) => r.signedResultR))).toBe(-capped)
    expect(out[0].openedAt).toBe(1_000)
    expect(out[0].closedAt).toBe(2_000)
  })
})

describe("Axis derivation filters admissions, never results", () => {
  // Each trade closes before the next one opens, so every earlier result is known when a later entry is judged.
  const seq = (r: number, i = 0) => ({ signedResultR: r, openedAt: 10_000 * i + 1_000, closedAt: 10_000 * i + 2_000 })

  test("a result still open at a later entry is not visible to it", () => {
    // A and B are both open when C opens; their losses are not yet results, so C is judged on an empty window.
    const rows = [
      { signedResultR: -1, openedAt: 0, closedAt: 100 },
      { signedResultR: -1, openedAt: 10, closedAt: 200 },
      { signedResultR: 5, openedAt: 50, closedAt: 60 },
    ]
    expect(results(deriveAxisTrades(rows, { prev: 2, last: 2, cont: 99, pause: 0 }))).toEqual([-1, -1, 5])
  })

  test("a result that closed before an entry is visible to it", () => {
    // A closed at 100 and B at 130: when C opens at 140 both losses are known, so C is refused.
    const rows = [
      { signedResultR: -1, openedAt: 0, closedAt: 100 },
      { signedResultR: -1, openedAt: 120, closedAt: 130 },
      { signedResultR: 5, openedAt: 140, closedAt: 150 },
    ]
    expect(results(deriveAxisTrades(rows, { prev: 2, last: 2, cont: 99, pause: 0 }))).toEqual([-1, -1])
  })

  test("entries before the window is filled are admitted unchanged", () => {
    const rows = [seq(1, 0), seq(-1, 1), seq(1, 2)]
    expect(results(deriveAxisTrades(rows, { prev: 12, last: 4, cont: 8, pause: 8 }))).toEqual([1, -1, 1])
  })

  test("once the window is filled, admission needs the required positives inside it", () => {
    // Window of 2 requiring 2 positives: after two losses nothing is admitted.
    const rows = [seq(-1, 0), seq(-1, 1), seq(5, 2), seq(5, 3)]
    const out = deriveAxisTrades(rows, { prev: 2, last: 2, cont: 99, pause: 0 })
    // The first two fill the window; the third is judged on [-1,-1] -> refused;
    // the fourth on [-1,5] -> still short of 2 positives.
    expect(results(out)).toEqual([-1, -1])
  })

  test("consecutive losses trigger a pause that skips the configured number of entries", () => {
    const rows = [seq(-1, 0), seq(-1, 1), seq(9, 2), seq(9, 3), seq(9, 4)]
    const out = deriveAxisTrades(rows, { prev: 99, last: 0, cont: 2, pause: 2 })
    // Window never fills (prev 99) so admission is open, but the pause after
    // two consecutive losses skips the next two entries.
    expect(results(out)).toEqual([-1, -1, 9])
  })

  test("a skipped entry still counts in the outcome history, because the market happened anyway", () => {
    const rows = [seq(-1, 0), seq(-1, 1), seq(-1, 2), seq(4, 3)]
    const out = deriveAxisTrades(rows, { prev: 99, last: 0, cont: 2, pause: 1 })
    // Entry 3 is paused; its loss still feeds the history, so the streak continues.
    expect(results(out)).toEqual([-1, -1, 4])
  })

  test("results themselves are never altered by the axis", () => {
    const rows = [seq(3, 0), seq(-2, 1), seq(7, 2)]
    const out = deriveAxisTrades(rows, { prev: 1, last: 0, cont: 99, pause: 0 })
    expect(results(out)).toEqual([3, -2, 7])
  })
})

describe("each Block count is an independent config", () => {
  const { deriveBlockTrades } = require("@/lib/historic-test-family-derivations")
  const { parseBlockCountVariant } = require("@/lib/historic-test-replay")
  const baseline = [{ signedResultR: -1 }, { signedResultR: -1 }, { signedResultR: 2 }, { signedResultR: -1 }]

  test("a variant names the count it replays", () => {
    expect(parseBlockCountVariant("2")).toBe(2)
    expect(parseBlockCountVariant("count:3")).toBe(3)
    expect(parseBlockCountVariant("block:6")).toBe(6)
    expect(parseBlockCountVariant("")).toBeNull()
    expect(parseBlockCountVariant(undefined)).toBeNull()
    expect(parseBlockCountVariant("0")).toBeNull()
  })

  test("a fixed count sizes its RECOVERY attempts at that count's add-on", () => {
    const evolving = deriveBlockTrades(baseline, { volumeRatio: 1, incrementSteps: 3, maxStack: 3 })
    const count2 = deriveBlockTrades(baseline, { volumeRatio: 1, incrementSteps: 3, maxStack: 3, fixedCount: 2 })
    // Superseded intent: a fixed count used to run EVERY attempt at its add-on,
    // including the first entry and every entry after a win. That made each
    // count lane a constant rescaling of the same stream — ProfitFactor minus
    // one scaled linearly with the count, so comparing counts carried no
    // information, and the lane amplified winners and losses alike.
    // A fixed count now fixes the count's IDENTITY, not the sizing of entries
    // that are not recovering, so the lanes differ in WHICH entries they
    // enlarge and the comparison is meaningful.
    expect(evolving[0].signedResultR).toBeCloseTo(-1, 10)
    expect(count2[0].signedResultR).toBeCloseTo(-1, 10)
    // Different counts must produce different results — that is the point of
    // validating them independently.
    const count1 = deriveBlockTrades(baseline, { volumeRatio: 1, incrementSteps: 3, maxStack: 3, fixedCount: 1 })
    expect(count1.map((t) => t.signedResultR)).not.toEqual(count2.map((t) => t.signedResultR))
  })

  test("a positive result resets the level but never the count's identity", () => {
    const count2 = deriveBlockTrades([{ signedResultR: -1 }, { signedResultR: 5 }, { signedResultR: -1 }], {
      volumeRatio: 1, incrementSteps: 3, maxStack: 3, fixedCount: 2,
    })
    // The lane is still count 2 after the win — its identity never resets —
    // but the entry that FOLLOWS a win is not a recovery entry, so it runs at
    // base size. The count reasserts itself on the next recovery attempt.
    expect(count2[2].signedResultR).toBeCloseTo(-1, 10)
    const recovering = deriveBlockTrades(
      [{ signedResultR: -1 }, { signedResultR: 5 }, { signedResultR: -1 }, { signedResultR: 5 }],
      { volumeRatio: 1, incrementSteps: 3, maxStack: 3, fixedCount: 2 },
    )
    expect(recovering[3].signedResultR).toBeCloseTo(15, 10) // 5 x (1 + 2 x 1)
  })
})

describe("live Axis admission (expandAxisSets): per Set, closed results only, PositionCost ratio gate", () => {
  // Result R = 2 is a ratio of 1.2; R = -2 is 0.8. The live gate is 1.1.
  const seq = (values: number[]) => values.map((r, i) => ({ signedResultR: r, openedAt: i * 10, closedAt: i * 10 + 5 }))

  test("an entry needs prev closed results; before that nothing is admitted", () => {
    const admit = liveAxisAdmission(seq([2, 2, 2, 2, 2]), { prev: [4] })
    expect(admit).toEqual([false, false, false, false, true])
  })

  test("the mean ratio of the last prev results must reach the gate", () => {
    // Four +2 results (ratio 1.2) then four -2 (0.8): after the losses the mean falls below 1.1 and entries stop.
    const admit = liveAxisAdmission(seq([2, 2, 2, 2, -2, -2, -2, -2, 0, 0]), { prev: [4] })
    expect(admit.slice(4, 6)).toEqual([true, true]) // last four still +2,+2,+2,+2 then +2,+2,+2,-2 (mean 1.1)
    expect(admit[8]).toBe(false)
    expect(admit[9]).toBe(false)
  })

  test("a trade that is still open is not a result", () => {
    const rows = [
      { signedResultR: 2, openedAt: 0, closedAt: 5 },
      { signedResultR: 2, openedAt: 1, closedAt: 100 }, // closes after the last entry opens
      { signedResultR: 2, openedAt: 20, closedAt: 25 },
    ]
    // With prev 2 the third entry has only one closed result (the second trade is open), so it is not admitted.
    expect(liveAxisAdmission(rows, { prev: [2] })).toEqual([false, false, false])
  })

  test("any live prev window that clears the gate admits the entry", () => {
    // Older results are poor, the newest four are strong: prev 4 passes while prev 12 does not.
    const rows = seq([...Array(8).fill(-2), 3, 3, 3, 3, 0])
    const admit = liveAxisAdmission(rows)
    expect(admit[12]).toBe(true)
    expect(liveAxisAdmission(rows, { prev: [12] })[12]).toBe(false)
  })

  test("the last-N tag selects the pos or neg Set", () => {
    const rows = seq([2, 2, 2, 2, -1, 0])
    expect(liveAxisAdmission(rows, { prev: [4], outcome: { last: 1, sign: "neg" } })[5]).toBe(true)
    expect(liveAxisAdmission(rows, { prev: [4], outcome: { last: 1, sign: "pos" } })[5]).toBe(false)
  })

  test("deriveLiveAxisTrades returns the admitted rows with their timestamps", () => {
    const out = deriveLiveAxisTrades(seq([2, 2, 2, 2, 2]), { prev: [4] })
    expect(out).toHaveLength(1)
    expect(out[0]).toEqual({ signedResultR: 2, openedAt: 40, closedAt: 45 })
  })
})
