#!/usr/bin/env node
/**
 * What does each kind of Last-N lane select?
 *
 *   node scripts/regression/summarize-last-n-lane-types.mjs [--config=short0] [--stage=base] [--min-orders=60] \
 *        [--train=A,B --test=C,D] A=results-A1.json+results-A2.json B=results-B.json ... > types.md
 *
 * Input is the result of `last-n-stage-market-replay.ts --lane-configs=...`. For every lane type
 * (Long count, Short count + condition, Last count + condition) the harness records the trades that some
 * lane of that type carried past the stage, with their after-cost outcome inside the validation days.
 * A type's selection effect is its net per order minus the net per order of the whole unfiltered tape in
 * the same window: positive means the type picks trades that do better than taking everything.
 *
 * Trades are counted once for every type that carried them, so type rows overlap; group rows add up their
 * types (a trade carried by several lanes of a group counts for each of them). Both are lane-weighted views
 * for comparing kinds of lanes, not the order count of a configuration - that is what the lane-config
 * comparison reports.
 *
 * With --train and --test the types are chosen on the training windows only (a positive effect in every
 * training window, at least --min-orders orders there) and judged on the test windows they never saw.
 */
import { readFileSync } from "node:fs"

const args = process.argv.slice(2)
const option = (name, fallback) => (args.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback)
const STAGES = ["base", "main", "real", "exec"]
const stageIndex = STAGES.indexOf(option("stage", "base").toLowerCase())
if (stageIndex < 0) throw new Error("--stage must be base, main, real or exec")
const minOrders = Number(option("min-orders", "60"))
const wanted = option("config", "")
const csv = name => new Set(option(name, "").split(",").filter(Boolean))
const train = csv("train"), test = csv("test")
const windows = args.filter(arg => !arg.startsWith("--")).map(arg => {
  const separator = arg.indexOf("=")
  return { label: arg.slice(0, separator), files: arg.slice(separator + 1).split("+").filter(Boolean).map(path => JSON.parse(readFileSync(path, "utf8"))) }
})
if (windows.length === 0) throw new Error("Pass at least one LABEL=results.json[+more.json]")

const TYPE = /^l(\d+):s(\d+)([pn]?):m(\d+)([pn]?)$/
const parse = type => {
  const match = TYPE.exec(type)
  if (!match) throw new Error(`Unrecognised lane type ${type}`)
  return { long: `l${match[1]}`, short: `s${match[2]}${match[3]}`, last: `m${match[4]}${match[5]}` }
}
const pf = (gp, gl) => (gl > 0 ? gp / gl : gp > 0 ? Infinity : null)
const fmtPf = value => (value === null ? "n/a" : value === Infinity ? "inf" : value.toFixed(3))
const signed = (value, digits = 3) => (value >= 0 ? "+" : "") + value.toFixed(digits)
const pad = (text, width) => String(text).padEnd(width)
const num = (value, width) => String(value).padStart(width)

// ---- per window: type -> {n, gp, gl, net}; raw tape net per order ----
const perWindow = windows.map(({ label, files }) => {
  const candidatesByConfig = new Map()
  for (const data of files) for (const period of data.study) for (const candidate of period.candidates) {
    if (!candidate.laneTypeValidation) continue
    const list = candidatesByConfig.get(candidate.windows) ?? []
    list.push(candidate)
    candidatesByConfig.set(candidate.windows, list)
  }
  if (candidatesByConfig.size === 0) throw new Error(`Window ${label} has no per-type results; rerun it with the current harness`)
  const config = wanted || [...candidatesByConfig].sort(([, a], [, b]) =>
    b.reduce((sum, c) => sum + Object.keys(c.laneTypeValidation[stageIndex]).length, 0) -
    a.reduce((sum, c) => sum + Object.keys(c.laneTypeValidation[stageIndex]).length, 0))[0][0]
  const candidates = candidatesByConfig.get(config)
  if (!candidates) throw new Error(`Window ${label} has no config ${config}`)
  const types = new Map()
  let rawN = 0, rawNet = 0
  for (const candidate of candidates) {
    rawN += candidate.rawValidation.positions
    rawNet += candidate.rawValidation.netUsd
    for (const [type, value] of Object.entries(candidate.laneTypeValidation[stageIndex])) {
      const total = types.get(type) ?? { n: 0, gp: 0, gl: 0, net: 0 }
      total.n += value.positions; total.gp += value.grossProfit; total.gl += value.grossLoss; total.net += value.netUsd
      types.set(type, total)
    }
  }
  return { label, config, types, rawN, rawNet, rawPerOrder: rawN ? rawNet / rawN : 0 }
})
const configs = [...new Set(perWindow.map(w => w.config))]
if (configs.length !== 1) throw new Error(`Windows use different configs (${configs.join(", ")}); pass --config=`)

/** Pool rows over windows; the raw benchmark is weighted by the group's own orders in each window. */
function pooled(rowsByWindow, labels) {
  let n = 0, gp = 0, gl = 0, net = 0, benchmark = 0, positiveWindows = 0, usedWindows = 0
  for (const w of perWindow) {
    if (labels && !labels.has(w.label)) continue
    const row = rowsByWindow.get(w.label)
    if (!row || row.n === 0) continue
    n += row.n; gp += row.gp; gl += row.gl; net += row.net
    benchmark += row.n * w.rawPerOrder
    usedWindows++
    if (row.net / row.n > w.rawPerOrder) positiveWindows++
  }
  return { n, pf: pf(gp, gl), perOrder: n ? net / n : 0, effect: n ? (net - benchmark) / n : 0, positiveWindows, usedWindows, net, gp, gl }
}

const out = []
const print = (line = "") => out.push(line)
print(`# Lane types: what each kind of lane selects`)
print()
print(`Config \`${configs[0]}\`, stage ${STAGES[stageIndex]}, windows ${perWindow.map(w => w.label).join(", ")} (validation days only, after the 0.15% cost). Orders are lane-weighted (a trade counts once for every lane type that carried it).`)
print(`Unfiltered tape per order: ${perWindow.map(w => `${w.label} ${signed(w.rawPerOrder)} (${w.rawN} orders)`).join("; ")}. Effect = net per order minus that benchmark in the same window.`)
print()

// ---- feature groups ----
function groupTable(title, featureOf) {
  const groups = new Map()
  for (const w of perWindow) for (const [type, row] of w.types) {
    const key = featureOf(parse(type))
    const byWindow = groups.get(key) ?? new Map()
    const total = byWindow.get(w.label) ?? { n: 0, gp: 0, gl: 0, net: 0 }
    total.n += row.n; total.gp += row.gp; total.gl += row.gl; total.net += row.net
    byWindow.set(w.label, total)
    groups.set(key, byWindow)
  }
  print(`## ${title}`)
  print()
  print("```")
  print(`${pad("block", 10)}${num("orders", 9)}${num("PF", 8)}${num("net/ord", 9)}${num("effect", 9)}${num("windows+", 10)}   effect per window`)
  const rows = [...groups].map(([key, byWindow]) => ({ key, ...pooled(byWindow) })).sort((a, b) => b.effect - a.effect)
  for (const row of rows) {
    const byWindow = groups.get(row.key)
    const per = perWindow.map(w => {
      const value = byWindow.get(w.label)
      return value && value.n ? `${w.label}:${signed(value.net / value.n - w.rawPerOrder)}` : `${w.label}:-`
    }).join(" ")
    print(`${pad(row.key, 10)}${num(row.n, 9)}${num(fmtPf(row.pf), 8)}${num(signed(row.perOrder), 9)}${num(signed(row.effect), 9)}${num(`${row.positiveWindows}/${row.usedWindows}`, 10)}   ${per}`)
  }
  print("```")
  print()
}
groupTable("By Short block (count and condition; s0 = no Short block)", f => f.short)
groupTable("By Last block (count and condition; m0 = no Last block)", f => f.last)
groupTable("By Long block (l0 = no Long)", f => f.long)
groupTable("By Short and Last conditions together", f => `${f.short.replace(/\d+/, "#")} ${f.last.replace(/\d+/, "#")}`)

// ---- single types ----
const allTypes = new Map()
for (const w of perWindow) for (const [type, row] of w.types) {
  const byWindow = allTypes.get(type) ?? new Map()
  byWindow.set(w.label, row)
  allTypes.set(type, byWindow)
}
const typeRows = [...allTypes].map(([type, byWindow]) => ({ type, byWindow, ...pooled(byWindow) })).filter(row => row.n >= minOrders)
typeRows.sort((a, b) => b.effect - a.effect)
const show = rows => {
  print("```")
  print(`${pad("type (long:short:last)", 24)}${num("orders", 8)}${num("PF", 8)}${num("net/ord", 9)}${num("effect", 9)}${num("windows+", 10)}`)
  for (const row of rows) print(`${pad(row.type, 24)}${num(row.n, 8)}${num(fmtPf(row.pf), 8)}${num(signed(row.perOrder), 9)}${num(signed(row.effect), 9)}${num(`${row.positiveWindows}/${row.usedWindows}`, 10)}`)
  print("```")
  print()
}
print(`## Best and worst single types (at least ${minOrders} pooled orders; ${typeRows.length} types qualify)`)
print()
print("Best 12:")
print()
show(typeRows.slice(0, 12))
print("Worst 12:")
print()
show(typeRows.slice(-12).reverse())
const everywhere = typeRows.filter(row => row.usedWindows === perWindow.length && row.positiveWindows === perWindow.length)
print(`Types with a positive effect in every window: ${everywhere.length} of ${typeRows.length}. By chance alone about ${(typeRows.length / 2 ** perWindow.length).toFixed(1)} would be expected if effects were random coin flips (the types are strongly overlapping, so the real chance count is higher).`)
print()

// ---- train / test ----
if (train.size && test.size) {
  const chosen = typeRows.filter(row => {
    const inTrain = pooled(row.byWindow, train)
    return inTrain.usedWindows === train.size && inTrain.n >= minOrders && inTrain.positiveWindows === train.size
  }).map(row => row.type)
  print(`## Chosen on training windows ${[...train].join("+")}, judged on ${[...test].join("+")}`)
  print()
  print(`Rule: a positive effect in every training window and at least ${minOrders} training orders. ${chosen.length} of ${typeRows.length} types chosen.`)
  print()
  const sum = (labels, types) => {
    const rowsByWindow = new Map()
    for (const w of perWindow) {
      if (!labels.has(w.label)) continue
      const total = { n: 0, gp: 0, gl: 0, net: 0 }
      for (const type of types) {
        const row = w.types.get(type)
        if (row) { total.n += row.n; total.gp += row.gp; total.gl += row.gl; total.net += row.net }
      }
      rowsByWindow.set(w.label, total)
    }
    return pooled(rowsByWindow, labels)
  }
  const everyType = [...allTypes.keys()]
  print("```")
  print(`${pad("set of types", 26)}${pad("windows", 10)}${num("orders", 9)}${num("PF", 8)}${num("net/ord", 9)}${num("effect", 9)}${num("windows+", 10)}`)
  for (const [name, labels] of [["training", train], ["test", test]]) {
    for (const [setName, types] of [["chosen types", chosen], ["all types", everyType]]) {
      const row = sum(labels, types)
      print(`${pad(`${setName}`, 26)}${pad(name, 10)}${num(row.n, 9)}${num(fmtPf(row.pf), 8)}${num(signed(row.perOrder), 9)}${num(signed(row.effect), 9)}${num(`${row.positiveWindows}/${row.usedWindows}`, 10)}`)
    }
  }
  print("```")
  print()
  print(`Chosen types: ${chosen.join(" ") || "none"}`)
  print()
}
console.log(out.join("\n"))
