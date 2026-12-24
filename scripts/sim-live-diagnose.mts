// Per-configuration diagnostics for the Live stage: which Live-admitted configurations lose after the join.
// Usage: node --import tsx scripts/sim-live-diagnose.mts <book.json> [tactic-name]
import { readFileSync } from "node:fs"
import { TACTICS, runTactic, type Tactic } from "./sim-tactics.mts"

type Admitted = { stage: string; type: string; direction: string; rule: string; symbol: string; netPct: number; joinNetPct?: number }

function pf(nets: number[]): number {
  let gain = 0
  let loss = 0
  for (const net of nets) { if (net > 0) gain += net; else loss -= net }
  return loss > 0 ? +(gain / loss).toFixed(3) : gain > 0 ? 999 : 0
}

const book = JSON.parse(readFileSync(process.argv[2], "utf8"))
const name = process.argv[3] ?? "V0"
const tactic: Tactic = TACTICS.find((t) => t.name.startsWith(name)) as Tactic
const result = runTactic(book, tactic) as unknown as { admitted: Admitted[]; rows: { stage: string; pfJoin: number; orders: number }[] }

const live = result.admitted.filter((t) => t.stage === "live" && Number.isFinite(t.joinNetPct))
const real = result.admitted.filter((t) => t.stage === "real" && Number.isFinite(t.joinNetPct))
console.log(`${tactic.name}: live ${live.length} joined, PF join ${pf(live.map((t) => t.joinNetPct as number))}; real ${real.length}, PF join ${pf(real.map((t) => t.joinNetPct as number))}`)

// Configuration = family, direction, and the rule's config part (rule without its timeframe prefix and strategy suffix).
const configOf = (t: Admitted) => `${t.type} ${t.direction} ${t.rule.split("|").slice(1, -1).join("|") || t.rule}`
const groups = (rows: Admitted[]) => {
  const m = new Map<string, Admitted[]>()
  for (const t of rows) { const k = configOf(t); const list = m.get(k) ?? []; list.push(t); m.set(k, list) }
  return m
}
const liveG = groups(live)
const realG = groups(real)

const table = [...liveG].map(([key, rows]) => {
  const nets = rows.map((t) => t.joinNetPct as number)
  const up = realG.get(key)?.map((t) => t.joinNetPct as number) ?? []
  return { key, n: rows.length, pfLive: pf(nets), net: +nets.reduce((s, v) => s + v, 0).toFixed(1), pfReal: pf(up), nReal: up.length }
}).filter((r) => r.n >= 30)

console.log("\nLive configurations (n >= 30), by net:")
table.sort((a, b) => a.net - b.net)
for (const r of table.slice(0, 15)) console.log(`  ${String(r.net).padStart(9)}  n=${String(r.n).padStart(5)}  live PF ${String(r.pfLive).padStart(6)}  | real PF ${String(r.pfReal).padStart(6)} n=${r.nReal}  ${r.key}`)
console.log("  ...")
for (const r of table.slice(-8)) console.log(`  ${String(r.net).padStart(9)}  n=${String(r.n).padStart(5)}  live PF ${String(r.pfLive).padStart(6)}  | real PF ${String(r.pfReal).padStart(6)} n=${r.nReal}  ${r.key}`)

// Persistence: configurations positive at Real but negative at Live, and the reverse.
const flips = table.filter((r) => r.pfReal > 1 && r.pfLive < 1).length
const stays = table.filter((r) => r.pfReal > 1 && r.pfLive >= 1).length
console.log(`\nReal-positive configs: ${flips + stays}; still positive at Live ${stays}; turn negative at Live ${flips}`)
const byFamily = new Map<string, Admitted[]>()
for (const t of live) { const list = byFamily.get(t.type) ?? []; list.push(t); byFamily.set(t.type, list) }
console.log("\nLive by family, PF join:")
for (const [family, rows] of [...byFamily].sort((a, b) => b[1].length - a[1].length)) {
  console.log(`  ${family.padEnd(16)} n=${String(rows.length).padStart(5)}  PF ${pf(rows.map((t) => t.joinNetPct as number))}`)
}
