/**
 * Block and Axis configuration study on stage Sets.
 *
 * Input: SIM_DUMP of scripts/sim-25x3d-lastn.mts (every admitted trade: stage, config, entry, exit, net).
 * Each config's admitted trades at a stage are that stage's Set, in entry order. Block (Main and Real,
 * independently) and Axis (Main) lanes are built from that Set with the engine's rules
 * (lib/trade-simulation/block-axis-variants.ts), for every setting in the grid.
 *
 * Selection is on the first half of the period (by entry time), validation on the second half only,
 * so a setting is not judged on the data that chose it. PF of Block is volume-weighted (net x multiplier).
 *
 * Usage: node --import tsx scripts/block-axis-study.mts <admitted.json> [out.json]
 */
import { readFileSync, writeFileSync } from "node:fs"
import { axisLaneTrades, blockLaneTrades, type VariantParentTrade } from "../lib/trade-simulation/block-axis-variants.ts"

const COST = Number(process.env.SIM_COST ?? 0.1)
const [, , input, output] = process.argv
const rows = JSON.parse(readFileSync(input, "utf8")) as [string, string, number, number, number][]
const times = rows.map((row) => row[2]).sort((a, b) => a - b)
const mid = times[Math.floor(times.length / 2)]

type Book = { n: number; gp: number; gl: number }
const empty = (): Book => ({ n: 0, gp: 0, gl: 0 })
const add = (book: Book, net: number) => { book.n++; if (net > 0) book.gp += net; else book.gl -= net }
const pf = (book: Book) => book.gl > 0 ? book.gp / book.gl : book.gp > 0 ? Infinity : 0
const show = (book: Book) => ({ n: book.n, pf: Number(pf(book).toFixed(3)), net: Number((book.gp - book.gl).toFixed(2)) })

// Stage Sets per config.
const sets = new Map<string, Map<string, VariantParentTrade[]>>()
for (const [stage, coordinate, entryTime, exitTime, netPct] of rows) {
  let byConfig = sets.get(stage)
  if (!byConfig) sets.set(stage, byConfig = new Map())
  const list = byConfig.get(coordinate)
  const trade = { rule: coordinate, coordinate, entryTime, exitTime, netPct }
  if (list) list.push(trade)
  else byConfig.set(coordinate, [trade])
}

function baseline(stage: string) {
  const a = empty(), b = empty()
  for (const list of sets.get(stage)?.values() ?? []) for (const t of list) add(t.entryTime < mid ? a : b, t.netPct)
  return { select: show(a), validate: show(b) }
}

interface Result { variant: string; stage: string; setting: string; select: ReturnType<typeof show>; validate: ReturnType<typeof show>; baseSelect: number; baseValidate: number }
const results: Result[] = []

function score(stage: string, variant: string, setting: string, build: (parent: VariantParentTrade[]) => { entryTime: number; netPct: number }[]) {
  const a = empty(), b = empty()
  for (const list of sets.get(stage)?.values() ?? []) for (const t of build(list)) add(t.entryTime < mid ? a : b, t.netPct)
  const base = baseline(stage)
  results.push({ variant, stage, setting, select: show(a), validate: show(b), baseSelect: base.select.pf, baseValidate: base.validate.pf })
}

const STAGES = (process.env.STUDY_STAGES ?? "main,real").split(",")
for (const stage of STAGES) {
  for (const count of [1, 2, 3, 4, 5, 6])
    for (const ratio of [0.1, 0.2, 0.5, 1])
      for (const steps of [1, 2, 3, 6])
        for (const pauseRatio of [1, 2, 4])
          for (const mode of ["recovery", "momentum"] as const)
            score(stage, mode === "recovery" ? "block" : "block-momentum", `c${count}_r${ratio}_s${steps}_p${pauseRatio}`, (parent) => blockLaneTrades(parent, { counts: [count], ratio, steps, pauseRatio, mode }))
  for (const minPf of [1, 1.1, 1.2, 1.5, 2]) {
    // One pass per minPf builds every (prev, last, outcome) lane; split them afterwards.
    const lanes = new Map<string, { a: Book; b: Book }>()
    for (const list of sets.get(stage)?.values() ?? []) {
      for (const t of axisLaneTrades(list, { prev: [0, 4, 6, 8, 10, 12], last: [0, 1, 2, 3, 4], minPf, positionCostPct: COST })) {
        let lane = lanes.get(t.lane)
        if (!lane) lanes.set(t.lane, lane = { a: empty(), b: empty() })
        add(t.entryTime < mid ? lane.a : lane.b, t.netPct)
      }
    }
    const base = baseline(stage)
    for (const [lane, books] of lanes)
      results.push({ variant: "axis", stage, setting: `${lane}_m${minPf}`, select: show(books.a), validate: show(books.b), baseSelect: base.select.pf, baseValidate: base.validate.pf })
  }
}

const MIN_ORDERS = Number(process.env.STUDY_MIN_ORDERS ?? 100)
const summary: Record<string, unknown> = { mid: new Date(mid).toISOString(), baselines: Object.fromEntries(STAGES.map((stage) => [stage, baseline(stage)])) }
for (const stage of STAGES) for (const variant of ["block", "block-momentum", "axis"]) {
  const pool = results.filter((r) => r.stage === stage && r.variant === variant && r.select.n >= MIN_ORDERS)
  const chosen = [...pool].sort((x, y) => (y.select.pf - y.baseSelect) - (x.select.pf - x.baseSelect)).slice(0, 10)
  const liftValidated = pool.filter((r) => r.select.pf > r.baseSelect && r.validate.n >= MIN_ORDERS / 2 && r.validate.pf > r.baseValidate)
  summary[`${stage}:${variant}`] = {
    settings: pool.length,
    beatBaselineOnSelect: pool.filter((r) => r.select.pf > r.baseSelect).length,
    beatBaselineOnBoth: liftValidated.length,
    pfAbove1OnBoth: pool.filter((r) => r.select.pf > 1 && r.validate.pf > 1 && r.validate.n >= MIN_ORDERS / 2).length,
    topBySelect: chosen.map((r) => ({ setting: r.setting, select: r.select, validate: r.validate, base: [r.baseSelect, r.baseValidate] })),
  }
}
console.log(JSON.stringify(summary, null, 1))
if (output) writeFileSync(output, JSON.stringify(results))
