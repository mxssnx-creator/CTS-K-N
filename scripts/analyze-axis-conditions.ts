/**
 * Causal evaluation of the live Axis definition on trade-window simulator output.
 *
 * Live Axis (`expandAxisSets` in lib/strategy-coordinator.ts) works per parent Set:
 *   - `prev` gates on the mean PositionCost ratio of the Set's last `prev` closed results (>= PREVIOUS_POSITION_MIN_PF_RATIO, 1.1);
 *   - `last` tags the Set "pos" or "neg" from the mean pnl of its last `last` closed results.
 * This script applies that definition to the booked trades of two simulator runs, using only results
 * whose trade had already closed at each entry, and reports every condition's PF on a selection window
 * and on an out-of-sample window. Tune on the first window only; read the second once.
 *
 * Usage (both folders come from `scripts/simulate-trade-window.ts` run with SIM_DUMP_TRADES=1):
 *   node --import tsx scripts/analyze-axis-conditions.ts <selection-dir> <out-of-sample-dir> [out.json]
 *
 * Reads files only. No keys, no orders, no engine state.
 */
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { movePctToMainTradePfRatio } from "@/lib/main-trade-profit-factor"

interface BookedTrade {
  symbol: string
  type: string
  direction: string
  entryTime: number
  exitTime: number
  netPct: number
}

const PREV = [4, 6, 8, 10, 12] // AXIS_PREV
const LAST = [1, 2, 3, 4] // AXIS_LAST
const GATES = [1.0, 1.1, 1.2, 1.3] // 1.1 is the live gate
const OUTCOMES = ["pos", "neg"] as const
const MIN_SELECTION_TRADES = 400
const MIN_OOS_TRADES = 100

interface Acc { n: number; wins: number; gp: number; gl: number; net: number }
const emptyAcc = (): Acc => ({ n: 0, wins: 0, gp: 0, gl: 0, net: 0 })
function add(a: Acc, pct: number): void {
  a.n++
  a.net += pct
  if (pct > 0) { a.wins++; a.gp += pct } else if (pct < 0) a.gl -= pct
}
const profitFactor = (a: Acc): number => (a.gl > 0 ? a.gp / a.gl : a.gp > 0 ? Infinity : Number.NaN)

function loadBooked(dir: string): { trades: BookedTrade[]; positionCostPct: number } {
  const dump = JSON.parse(readFileSync(join(dir, "trade-window-trades.json"), "utf8"))
  return { trades: dump.booked as BookedTrade[], positionCostPct: Number(dump.positionCostPct) }
}

const conditionKey = (prev: number, last: number, outcome: string, gate: number) => `${prev}|${last}|${outcome}|${gate}`

function evaluate(trades: readonly BookedTrade[], positionCostPct: number) {
  const groups = new Map<string, BookedTrade[]>()
  for (const trade of trades) {
    const key = `${trade.symbol}|${trade.type}|${trade.direction}`
    const list = groups.get(key)
    if (list) list.push(trade)
    else groups.set(key, [trade])
  }
  const conditions = new Map<string, Acc>()
  for (const prev of PREV) for (const last of LAST) for (const outcome of OUTCOMES) for (const gate of GATES) {
    conditions.set(conditionKey(prev, last, outcome, gate), emptyAcc())
  }
  const baseline = emptyAcc()

  for (const list of groups.values()) {
    const byEntry = [...list].sort((a, b) => a.entryTime - b.entryTime || a.exitTime - b.exitTime)
    const byExit = [...list].sort((a, b) => a.exitTime - b.exitTime || a.entryTime - b.entryTime)
    const closed: number[] = [] // exit-time ascending; the newest result is last
    let released = 0
    for (const trade of byEntry) {
      while (released < byExit.length && byExit[released].exitTime <= trade.entryTime) closed.push(byExit[released++].netPct)
      add(baseline, trade.netPct)
      for (const prev of PREV) {
        if (closed.length < prev) continue
        let ratio = 0
        for (let i = 0; i < prev; i++) ratio += movePctToMainTradePfRatio(closed[closed.length - 1 - i], positionCostPct)
        ratio /= prev
        for (const last of LAST) {
          if (closed.length < last) continue
          let mean = 0
          for (let i = 0; i < last; i++) mean += closed[closed.length - 1 - i]
          const outcome = mean / last >= 0 ? "pos" : "neg"
          for (const gate of GATES) if (ratio >= gate) add(conditions.get(conditionKey(prev, last, outcome, gate))!, trade.netPct)
        }
      }
    }
  }
  return { conditions, baseline }
}

function spearman(x: readonly number[], y: readonly number[]): number {
  const rank = (values: readonly number[]) => {
    const order = values.map((v, i) => [v, i] as const).sort((a, b) => a[0] - b[0])
    const out = new Array<number>(values.length)
    order.forEach(([, index], position) => { out[index] = position })
    return out
  }
  const a = rank(x), b = rank(y), n = a.length
  const ma = a.reduce((s, v) => s + v, 0) / n, mb = b.reduce((s, v) => s + v, 0) / n
  let sab = 0, saa = 0, sbb = 0
  for (let i = 0; i < n; i++) { sab += (a[i] - ma) * (b[i] - mb); saa += (a[i] - ma) ** 2; sbb += (b[i] - mb) ** 2 }
  return sab / Math.sqrt(saa * sbb)
}

const fmt = (v: number, digits = 3) => (Number.isFinite(v) ? v.toFixed(digits) : v === Infinity ? "inf" : "—")

function main(): void {
  const [selectionDir, oosDir, outFile] = process.argv.slice(2)
  if (!selectionDir || !oosDir) {
    console.error("usage: node --import tsx scripts/analyze-axis-conditions.ts <selection-dir> <out-of-sample-dir> [out.json]")
    process.exit(2)
  }
  const sel = loadBooked(selectionDir), oos = loadBooked(oosDir)
  const S = evaluate(sel.trades, sel.positionCostPct)
  const O = evaluate(oos.trades, oos.positionCostPct)

  const rows = [...S.conditions.keys()].map((key) => {
    const s = S.conditions.get(key)!, o = O.conditions.get(key)!
    return { key, selN: s.n, selPF: profitFactor(s), selNetPct: s.net, oosN: o.n, oosPF: profitFactor(o), oosNetPct: o.net }
  })
  const eligible = rows.filter((r) => r.selN >= MIN_SELECTION_TRADES && r.oosN >= MIN_OOS_TRADES)

  console.log(`baseline (all booked)  selection n=${S.baseline.n} PF ${fmt(profitFactor(S.baseline))} | out of sample n=${O.baseline.n} PF ${fmt(profitFactor(O.baseline))}`)
  console.log(`conditions ${rows.length}; eligible (selection n>=${MIN_SELECTION_TRADES}, out-of-sample n>=${MIN_OOS_TRADES}) ${eligible.length}`)
  console.log(`PF>1 on selection ${eligible.filter((r) => r.selPF > 1).length}; out of sample ${eligible.filter((r) => r.oosPF > 1).length}; both ${eligible.filter((r) => r.selPF > 1 && r.oosPF > 1).length}`)
  if (eligible.length > 2) console.log(`Spearman(selection PF, out-of-sample PF) ${fmt(spearman(eligible.map((r) => r.selPF), eligible.map((r) => r.oosPF)))}`)
  console.log("\nTop 12 by selection PF, with the out-of-sample result (prev|last|outcome|gate):")
  for (const r of [...eligible].sort((x, y) => y.selPF - x.selPF).slice(0, 12)) {
    console.log(`${r.key.padEnd(18)} sel n=${String(r.selN).padStart(5)} PF ${fmt(r.selPF)} | oos n=${String(r.oosN).padStart(5)} PF ${fmt(r.oosPF)} net% ${fmt(r.oosNetPct, 1)}`)
  }
  if (outFile) writeFileSync(outFile, JSON.stringify({ baseline: { selection: { n: S.baseline.n, pf: profitFactor(S.baseline) }, outOfSample: { n: O.baseline.n, pf: profitFactor(O.baseline) } }, rows }, null, 1))
}

main()
