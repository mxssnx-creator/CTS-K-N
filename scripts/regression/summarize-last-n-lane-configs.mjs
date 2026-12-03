#!/usr/bin/env node
/**
 * Summarise `last-n-stage-market-replay.ts --lane-configs=...` results into one comparison.
 *
 *   node scripts/regression/summarize-last-n-lane-configs.mjs [--incumbent=ongoing] [--holdout=C,D] [--min-orders=30] \
 *        A=results-A1.json+results-A2.json B=results-B.json C=results-C.json > report.md
 *
 * Several result files of the same window (`LABEL=one.json+two.json`) are merged: they must cover the same
 * study; their configurations are listed side by side. A configuration missing from any window is left out
 * (and named), never silently averaged over fewer windows.
 *
 * Every figure is out-of-sample: the validation days of each window, after the 0.15% round-trip cost
 * (and, separately, the 0.26% stress cost), pooled over the eight starter plans and all symbols of the
 * window. A challenger replaces the incumbent only when ALL decision rules below hold; they were fixed
 * before any window was run.
 */
import { readFileSync } from "node:fs"

const args = process.argv.slice(2)
const option = (name, fallback) => (args.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback)
const incumbent = option("incumbent", "ongoing")
const holdoutLabels = new Set(option("holdout", "").split(",").filter(Boolean))
const minOrders = Number(option("min-orders", "30"))
const windows = args.filter(arg => !arg.startsWith("--")).map(arg => {
  const separator = arg.indexOf("=")
  const label = arg.slice(0, separator)
  const files = arg.slice(separator + 1).split("+").filter(Boolean).map(path => JSON.parse(readFileSync(path, "utf8")))
  if (!label || files.length === 0) throw new Error(`Cannot read ${arg}; expected LABEL=results.json[+more.json]`)
  return { label, files }
})
if (windows.length === 0) throw new Error("Pass at least one LABEL=results.json")

const STAGES = ["Base", "Main", "Real", "Exec"]
const pf = (gp, gl) => (gl > 0 ? gp / gl : gp > 0 ? Infinity : null)
const fmtPf = value => (value === null ? "  n/a" : value === Infinity ? "  inf" : value.toFixed(3))
const fmtNet = value => (value >= 0 ? "+" : "") + value.toFixed(1)
const pad = (text, width) => String(text).padEnd(width)
const num = (value, width) => String(value).padStart(width)

function pool(measures) {
  let positions = 0, gp = 0, gl = 0, net = 0, ddMax = 0, ddSum = 0, plans = 0, plansPositive = 0
  for (const m of measures) {
    positions += m.positions; gp += m.grossProfit; gl += m.grossLoss; net += m.netUsd
    ddMax = Math.max(ddMax, m.maxClosedEquityDrawdownPct); ddSum += m.maxClosedEquityDrawdownPct
    plans++; if (m.positions > 0 && m.netUsd > 0) plansPositive++
  }
  return { positions, gp, gl, pf: pf(gp, gl), net, ddMax, ddMean: plans ? ddSum / plans : 0, plans, plansPositive }
}

/** One window -> per config rows (pooled over plans). */
function windowRows(data) {
  const rows = new Map()
  for (const period of data.study) {
    for (const candidate of period.candidates) {
      const name = candidate.windows
      const row = rows.get(name) ?? {
        name, validation: [], stress: [], development: [], raw: [], rawStress: [], stage: [[], [], [], []],
        evaluated: [0, 0, 0, 0], passed: [0, 0, 0, 0], carried: [0, 0, 0, 0], opportunities: 0, laneTypes: [new Map(), new Map(), new Map(), new Map()],
      }
      row.validation.push(candidate.validation)
      row.stress.push(candidate.validationStress)
      row.development.push(candidate.development)
      if (candidate.rawValidation) row.raw.push(candidate.rawValidation)
      if (candidate.rawValidationStress) row.rawStress.push(candidate.rawValidationStress)
      candidate.stageValidation?.forEach((m, index) => row.stage[index].push(m))
      candidate.stageEvaluated.forEach((value, index) => { row.evaluated[index] += value })
      candidate.stagePassed.forEach((value, index) => { row.passed[index] += value })
      candidate.stageCarried?.forEach((value, index) => { row.carried[index] += value })
      row.opportunities += candidate.opportunities
      candidate.laneTypes?.forEach((types, index) => {
        for (const [type, [ev, pa]] of Object.entries(types)) {
          const total = row.laneTypes[index].get(type) ?? [0, 0]
          total[0] += ev; total[1] += pa
          row.laneTypes[index].set(type, total)
        }
      })
      rows.set(name, row)
    }
  }
  return rows
}

const perWindow = windows.map(({ label, files }) => {
  const rows = new Map()
  const grid = []
  for (const data of files) {
    for (const [name, row] of windowRows(data)) if (!rows.has(name)) rows.set(name, row)
    for (const entry of data.grid) if (!grid.some(known => known.name === entry.name)) grid.push(entry)
  }
  const data = { ...files[0], grid }
  return { label, data, rows, period: files[0].study.map(p => p.period.name).join(" + ") }
})
const everyConfig = [...new Set(perWindow.flatMap(w => [...w.rows.keys()]))]
const configs = everyConfig.filter(name => perWindow.every(w => w.rows.has(name)))
const missingConfigs = everyConfig.filter(name => !configs.includes(name))
if (configs.length === 0) throw new Error("No configuration is present in every window")
const out = []
const print = (line = "") => out.push(line)

print(`# Last-N lane configuration comparison`)
print()
print(`Windows (validation days only, all figures out-of-sample): ${perWindow.map(w => `${w.label} = ${w.period}`).join("; ")}`)
print(`Cost: 0.15% round trip (stress 0.26%). 100 USD notional per position, 8 starter plans pooled. Child limit: ${perWindow[0].data.maxChildren || "none"}.`)
if (missingConfigs.length) print(`Left out because a window has no result for them: ${missingConfigs.join(", ")}.`)
print()

for (const window of perWindow) {
  print(`## Window ${window.label}`)
  const first = window.rows.get(configs[0])
  const raw = pool(first.raw)
  print(`Unfiltered tape: ${raw.positions} positions, PF ${fmtPf(raw.pf)}, net ${fmtNet(raw.net)} USD, ${raw.positions ? (raw.net / raw.positions).toFixed(3) : "n/a"} USD per order (${first.opportunities} opportunities over development+validation). A configuration only adds value when its net per order beats this.`)
  print()
  print("```")
  print(`${pad("config", 22)}${pad("lanes/stage", 22)}${num("exec", 6)}${num("PF", 7)}${num("net", 8)}${num("net/ord", 8)}${num("plans+", 7)}${num("DD%", 6)}${num("PFstress", 9)}  | stage-admit  Base      Main      Real      Exec`)
  for (const name of configs) {
    const row = window.rows.get(name)
    const grid = window.data.grid.find(g => g.name === name)
    const exec = pool(row.validation), stress = pool(row.stress)
    const stages = row.stage.map(pool)
    print(
      `${pad(name, 22)}${pad(grid.lanesPerStage.join("/"), 22)}${num(exec.positions, 6)}${num(fmtPf(exec.pf), 7)}${num(fmtNet(exec.net), 8)}` +
      `${num(exec.positions ? (exec.net / exec.positions).toFixed(3) : "n/a", 8)}${num(`${exec.plansPositive}/${exec.plans}`, 7)}` +
      `${num(exec.ddMax.toFixed(2), 6)}${num(fmtPf(stress.pf), 9)}  |              ` +
      stages.map(s => `${num(s.positions, 4)}@${fmtPf(s.pf)}`.padEnd(10)).join(""),
    )
  }
  print("```")
  print()
}

// ---- pooled over windows ----
const pooled = new Map()
for (const name of configs) {
  const parts = perWindow.map(w => {
    const row = w.rows.get(name)
    return { label: w.label, exec: pool(row.validation), stress: pool(row.stress), stages: row.stage.map(pool), row }
  })
  const execAll = pool(parts.flatMap(p => p.exec.plans ? [{ positions: p.exec.positions, grossProfit: p.exec.gp, grossLoss: p.exec.gl, netUsd: p.exec.net, maxClosedEquityDrawdownPct: p.exec.ddMax }] : []))
  const stressAll = pool(parts.flatMap(p => [{ positions: p.stress.positions, grossProfit: p.stress.gp, grossLoss: p.stress.gl, netUsd: p.stress.net, maxClosedEquityDrawdownPct: p.stress.ddMax }]))
  const holdout = pool(parts.filter(p => holdoutLabels.has(p.label)).map(p => ({ positions: p.exec.positions, grossProfit: p.exec.gp, grossLoss: p.exec.gl, netUsd: p.exec.net, maxClosedEquityDrawdownPct: p.exec.ddMax })))
  const rawAll = pool(perWindow.map(w => pool(w.rows.get(name).raw)).map(p => ({ positions: p.positions, grossProfit: p.gp, grossLoss: p.gl, netUsd: p.net, maxClosedEquityDrawdownPct: p.ddMax })))
  const stageAll = STAGES.map((_, index) => pool(parts.map(p => ({ positions: p.stages[index].positions, grossProfit: p.stages[index].gp, grossLoss: p.stages[index].gl, netUsd: p.stages[index].net, maxClosedEquityDrawdownPct: p.stages[index].ddMax }))))
  const opportunities = parts.reduce((sum, p) => sum + p.row.opportunities, 0)
  const evaluated = [0, 0, 0, 0], passed = [0, 0, 0, 0], carried = [0, 0, 0, 0]
  for (const p of parts) for (let i = 0; i < 4; i++) { evaluated[i] += p.row.evaluated[i]; passed[i] += p.row.passed[i]; carried[i] += p.row.carried[i] }
  pooled.set(name, { name, parts, exec: execAll, stress: stressAll, holdout, raw: rawAll, stages: stageAll, opportunities, evaluated, passed, carried })
}

print(`## Pooled over windows ${perWindow.map(w => w.label).join(" + ")}`)
print()
print("```")
print(`${pad("config", 22)}${num("exec", 7)}${num("PF", 8)}${num("net", 9)}${num("net/ord", 9)}${num("vs raw", 9)}${num("plans+", 8)}${num("DDmax%", 8)}${num("PFstress", 9)}${num("PF/window", 28)}`)
const rawRef = pooled.get(configs[0]).raw
const rawPerOrder = rawRef.positions ? rawRef.net / rawRef.positions : 0
print(`${pad("(unfiltered tape)", 22)}${num(rawRef.positions, 7)}${num(fmtPf(rawRef.pf), 8)}${num(fmtNet(rawRef.net), 9)}${num(rawPerOrder.toFixed(3), 9)}`)
for (const name of configs) {
  const p = pooled.get(name)
  const perOrder = p.exec.positions ? p.exec.net / p.exec.positions : 0
  const plansPositive = p.parts.reduce((sum, x) => sum + x.exec.plansPositive, 0), plans = p.parts.reduce((sum, x) => sum + x.exec.plans, 0)
  print(`${pad(name, 22)}${num(p.exec.positions, 7)}${num(fmtPf(p.exec.pf), 8)}${num(fmtNet(p.exec.net), 9)}${num(p.exec.positions ? perOrder.toFixed(3) : "n/a", 9)}${num(p.exec.positions ? (perOrder - rawPerOrder >= 0 ? "+" : "") + (perOrder - rawPerOrder).toFixed(3) : "n/a", 9)}${num(`${plansPositive}/${plans}`, 8)}${num(p.exec.ddMax.toFixed(2), 8)}${num(fmtPf(p.stress.pf), 9)}   ${p.parts.map(x => `${x.label}:${fmtPf(x.exec.pf).trim()}(${x.exec.positions})`).join(" ")}`)
}
print("```")
print()
print("Per-stage PF of the trades each stage admits (pooled), with how many lanes were evaluated and carried:")
print()
print("```")
print(`${pad("config", 22)}${STAGES.map(s => num(`${s} n@PF`, 14)).join("")}   evaluated per opportunity (Base/Main/Real/Exec)   passed/carried per opportunity`)
for (const name of configs) {
  const p = pooled.get(name)
  const perOpp = values => values.map(v => (v / Math.max(1, p.opportunities)).toFixed(1)).join("/")
  print(`${pad(name, 22)}${p.stages.map(s => num(`${s.positions}@${fmtPf(s.pf).trim()}`, 14)).join("")}   ${pad(perOpp(p.evaluated), 40)}${perOpp(p.passed)} / ${perOpp(p.carried)}`)
}
print("```")
print()

// ---- decision rules ----
const challengerNames = configs.filter(name => name !== incumbent && name !== "scalar")
const base = pooled.get(incumbent)
if (base) {
  print(`## Decision against the incumbent \`${incumbent}\``)
  print()
  print("Rules, fixed in advance (a challenger must satisfy every one):")
  print("1. pooled PF at least 0.03 above the incumbent; 2. pooled net not below the incumbent; 3. at least 80% of the incumbent's orders;")
  print("4. stress-cost PF not below the incumbent; 5. higher PF than the incumbent in at least two thirds of the windows;")
  print(`6. holdout windows (${[...holdoutLabels].join(", ") || "none given"}) PF not below the incumbent; 7. Base lanes at most 1.25x the incumbent's; 8. drawdown not above 1.5x the incumbent's (or 0.5 points).`)
  print(`Sample rule: a profit factor from fewer than ${minOrders} pooled orders is not evidence. When the incumbent has fewer, the comparison is INCONCLUSIVE and the challenger is judged on its own absolute standing below; a challenger with fewer is never adopted.`)
  print()
  print("Efficiency rule (added after window C had been seen and before the other windows were run; it never replaces the rules above, it only names a cheaper default that is not worse):")
  print("E1. pooled PF not more than 0.03 below the incumbent; E2. net per order not more than 0.03 USD below; E3. at least 80% of the incumbent's orders; E4. stress-cost PF not more than 0.03 below;")
  print("E5. PF not more than 0.05 below the incumbent in at least three quarters of the windows; E6. lanes evaluated per opportunity (all stages) at most 60% of the incumbent's; E7. pooled net not below the incumbent's by more than 25% of its size.")
  print()
  const need = Math.ceil(perWindow.length * 2 / 3)
  const inf = value => (value === null ? -Infinity : value)
  for (const name of challengerNames) {
    const p = pooled.get(name)
    const wins = p.parts.filter((part, i) => inf(part.exec.pf) > inf(base.parts[i].exec.pf)).length
    const baseLanes = perWindow[0].data.grid.find(g => g.name === incumbent).lanesPerStage[0]
    const lanes = perWindow[0].data.grid.find(g => g.name === name).lanesPerStage[0]
    const rules = [
      ["PF +0.03", inf(p.exec.pf) >= inf(base.exec.pf) + 0.03],
      ["net >=", p.exec.net >= base.exec.net],
      ["orders >= 80%", p.exec.positions >= 0.8 * base.exec.positions],
      ["stress PF >=", inf(p.stress.pf) >= inf(base.stress.pf)],
      [`PF wins >= ${need}/${perWindow.length}`, wins >= need],
      ["holdout PF >=", holdoutLabels.size === 0 || inf(p.holdout.pf) >= inf(base.holdout.pf)],
      ["Base lanes <= 1.25x", lanes <= 1.25 * baseLanes],
      ["drawdown", p.exec.ddMax <= Math.max(1.5 * base.exec.ddMax, base.exec.ddMax + 0.5)],
    ]
    const challengerSampled = p.exec.positions >= minOrders
    const incumbentSampled = base.exec.positions >= minOrders
    const adopt = challengerSampled && incumbentSampled && rules.every(([, ok]) => ok)
    const verdict = !challengerSampled ? "keep incumbent (challenger sample too small)"
      : !incumbentSampled ? "INCONCLUSIVE (incumbent sample too small)"
      : adopt ? "ADOPT" : "keep incumbent"
    print(`- **${name}**: ${verdict} - ${rules.map(([label, ok]) => `${ok ? "pass" : "FAIL"} ${label}`).join(", ")} (PF ${fmtPf(p.exec.pf).trim()} vs ${fmtPf(base.exec.pf).trim()}, ${p.exec.positions} vs ${base.exec.positions} orders, net ${fmtNet(p.exec.net)} vs ${fmtNet(base.exec.net)}; wins ${wins}/${perWindow.length})`)
    const perOrder = value => (value.exec.positions ? value.exec.net / value.exec.positions : 0)
    const work = value => value.evaluated.reduce((sum, item) => sum + item, 0) / Math.max(1, value.opportunities)
    const near = perWindow.filter((_, i) => inf(p.parts[i].exec.pf) >= inf(base.parts[i].exec.pf) - 0.05).length
    const efficiency = [
      ["E1 PF", inf(p.exec.pf) >= inf(base.exec.pf) - 0.03],
      ["E2 net/order", perOrder(p) >= perOrder(base) - 0.03],
      ["E3 orders", p.exec.positions >= 0.8 * base.exec.positions],
      ["E4 stress PF", inf(p.stress.pf) >= inf(base.stress.pf) - 0.03],
      [`E5 windows ${near}/${perWindow.length}`, near >= Math.ceil(perWindow.length * 3 / 4)],
      [`E6 work ${(work(p) / Math.max(1e-9, work(base)) * 100).toFixed(0)}%`, work(p) <= 0.6 * work(base)],
      ["E7 net", p.exec.net >= base.exec.net - 0.25 * Math.abs(base.exec.net)],
    ]
    const cheaper = challengerSampled && incumbentSampled && efficiency.every(([, ok]) => ok)
    print(`  - efficiency: ${cheaper ? "NOT WORSE AND CHEAPER" : "no"} - ${efficiency.map(([label, ok]) => `${ok ? "pass" : "FAIL"} ${label}`).join(", ")}`)
  }
  print()
}

// ---- lane type coverage ----
print("## Lane types that qualified at least once (of those evaluated), pooled")
print()
print("```")
print(`${pad("config", 22)}${STAGES.map(s => num(s, 14)).join("")}`)
for (const name of configs) {
  const types = [0, 1, 2, 3].map(i => {
    const merged = new Map()
    for (const w of perWindow) for (const [type, [ev, pa]] of w.rows.get(name).laneTypes[i]) {
      const total = merged.get(type) ?? [0, 0]; total[0] += ev; total[1] += pa; merged.set(type, total)
    }
    return merged
  })
  print(`${pad(name, 22)}${types.map(map => num(`${[...map.values()].filter(([, pa]) => pa > 0).length}/${map.size}`, 14)).join("")}`)
}
print("```")
print()

// ---- absolute standing ----
const sampled = [...pooled.values()].filter(p => p.name !== "scalar" && p.exec.positions >= minOrders)
const best = (sampled.length ? sampled : [...pooled.values()]).sort((a, b) => (b.exec.pf ?? -1) - (a.exec.pf ?? -1))[0]
const positiveEverywhere = [...pooled.values()].filter(p => p.parts.every(part => part.exec.positions >= minOrders && (part.exec.pf ?? 0) >= 1.1 && part.exec.net > 0))
print("## Absolute standing")
print()
print(`Best pooled PF among configurations with at least ${minOrders} orders: ${best.name} ${fmtPf(best.exec.pf).trim()} on ${best.exec.positions} orders, net ${fmtNet(best.exec.net)} USD; the unfiltered tape is ${fmtPf(rawRef.pf).trim()}.`)
print(positiveEverywhere.length
  ? `Configurations with at least ${minOrders} orders, PF >= 1.10 and positive net in EVERY window: ${positiveEverywhere.map(p => p.name).join(", ")}.`
  : `No configuration has at least ${minOrders} orders, PF >= 1.10 and positive net in every window.`)
console.log(out.join("\n"))
