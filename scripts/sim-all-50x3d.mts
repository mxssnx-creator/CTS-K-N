/**
 * 50 symbols, last 3 days, every indication family and strategy overlay.
 * Public BingX 15-minute bars. Writes an HTML report with diagrams and heatmaps.
 */
import { mkdirSync, writeFileSync } from "node:fs"
import {
  evaluateIndicationFamilies,
  holdReturnPct,
  normalizeFamilySettings,
  signalHoldBars,
} from "../lib/indication-families.ts"
import {
  RANGE_INDICATION_PROFILES,
  rangeContinuationSignal,
  rangeTradePnl,
} from "../lib/range-indication-grids.ts"
import { buildSignalRangeConfigs, dominatedDirection } from "../lib/signal-range-sets.ts"

const SYMBOLS = [
  "BTC", "ETH", "SOL", "BNB", "XRP", "DOGE", "ADA", "AVAX", "LINK", "DOT",
  "ATOM", "LTC", "UNI", "NEAR", "OP", "ARB", "APT", "SUI", "INJ", "TIA",
  "SEI", "WLD", "PYTH", "JUP", "TRX", "ETC", "FIL", "AAVE", "RUNE", "BCH",
  "PEPE", "WIF", "ORDI", "STX", "IMX", "GRT", "SAND", "GALA", "EGLD", "ALGO",
  "XLM", "VET", "SNX", "CRV", "LDO", "PENDLE", "ENA", "ONDO", "W", "TON",
].map((base) => `${base}-USDT`)

const STRATEGIES = ["normal", "trailing-fixed", "trailing-dynamic", "block", "dca"] as const
type Strategy = (typeof STRATEGIES)[number]
const COST = 0.08
const DAYS = 3
const INTERVAL = "15m"
const BAR_MS = 15 * 60_000

interface Bar { t: number; o: number; h: number; l: number; c: number; v: number }
interface Trade { symbol: string; family: string; name: string; strategy: Strategy; pnl: number; day: string }

function num(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

async function fetchBars(symbol: string, start: number, end: number): Promise<Bar[]> {
  const url = `https://open-api.bingx.com/openApi/swap/v3/quote/klines?symbol=${encodeURIComponent(symbol)}&interval=${INTERVAL}&startTime=${start}&endTime=${end}&limit=1000`
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000) })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const json = await response.json() as { code?: number; msg?: string; data?: unknown }
  if (json.code !== 0) throw new Error(`${json.code} ${json.msg || ""}`)
  const rows = Array.isArray(json.data) ? json.data : []
  const bars: Bar[] = []
  for (const row of rows) {
    const item = row as Record<string, unknown>
    const bar = {
      t: num(item.time ?? item.t),
      o: num(item.open ?? item.o),
      h: num(item.high ?? item.h),
      l: num(item.low ?? item.l),
      c: num(item.close ?? item.c),
      v: num(item.volume ?? item.v),
    }
    if (bar.t >= start && bar.t < end && bar.c > 0) bars.push(bar)
  }
  bars.sort((a, b) => a.t - b.t)
  return bars
}

function dayKey(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 10)
}

function strategyPnl(bars: Bar[], index: number, direction: "long" | "short", hold: number, strategy: Strategy): number | null {
  const entryBar = bars[index]
  const entry = entryBar?.c
  if (!(entry > 0)) return null
  const last = Math.min(bars.length - 1, index + hold)
  if (last <= index) return null
  const sign = direction === "long" ? 1 : -1
  if (strategy === "normal" || strategy === "block") {
    const move = (bars[last].c - entry) / entry * 100 * sign
    const pnl = move - COST
    return strategy === "block" ? pnl * 1.2 : pnl
  }
  if (strategy === "dca") {
    let added = false
    let average = entry
    for (let step = index + 1; step <= last; step++) {
      const adverse = (entry - (direction === "long" ? bars[step].l : bars[step].h)) / entry * 100 * (direction === "long" ? 1 : -1)
      if (!added && adverse >= 0.35) {
        const fill = direction === "long" ? Math.min(bars[step].o, entry * (1 - 0.0035)) : Math.max(bars[step].o, entry * (1 + 0.0035))
        average = (entry + fill) / 2
        added = true
        break
      }
    }
    const move = (bars[last].c - average) / average * 100 * sign
    return (move - COST) * (added ? 2 : 1)
  }
  let peak = 0
  let stopPrice = direction === "long" ? entry * (1 - 0.008) : entry * (1 + 0.008)
  for (let step = index + 1; step <= last; step++) {
    const bar = bars[step]
    const worst = direction === "long" ? bar.l : bar.h
    const best = direction === "long" ? bar.h : bar.l
    const stopped = direction === "long" ? worst <= stopPrice : worst >= stopPrice
    if (stopped) {
      const fill = direction === "long" ? Math.min(stopPrice, bar.o) : Math.max(stopPrice, bar.o)
      return ((fill - entry) / entry * 100 * sign) - COST
    }
    const favorable = Math.max(0, (best - entry) / entry * 100 * sign)
    if (favorable > peak) peak = favorable
    if (peak >= 0.3) {
      const gap = strategy === "trailing-fixed" ? 0.8 : Math.max(0.15, peak * 0.2)
      const next = direction === "long"
        ? entry * (1 + (peak - gap) / 100)
        : entry * (1 - (peak - gap) / 100)
      stopPrice = direction === "long" ? Math.max(stopPrice, next) : Math.min(stopPrice, next)
    }
  }
  return ((bars[last].c - entry) / entry * 100 * sign) - COST
}

function stats(trades: Trade[]) {
  let win = 0
  let loss = 0
  let net = 0
  let peak = 0
  let equity = 0
  let drawdown = 0
  for (const trade of trades) {
    if (trade.pnl > 0) win += trade.pnl
    else loss += -trade.pnl
    net += trade.pnl
    equity += trade.pnl
    peak = Math.max(peak, equity)
    drawdown = Math.max(drawdown, peak - equity)
  }
  return {
    trades: trades.length,
    net: +net.toFixed(2),
    profitFactor: loss > 0 ? +(win / loss).toFixed(3) : win > 0 ? 999 : 0,
    drawdown: +drawdown.toFixed(2),
    winRate: trades.length ? +(trades.filter((trade) => trade.pnl > 0).length / trades.length * 100).toFixed(1) : 0,
  }
}

function color(value: number): string {
  if (!Number.isFinite(value) || value === 0) return "#2a3142"
  if (value >= 1.5) return "#1f8a4c"
  if (value >= 1.05) return "#3d7a44"
  if (value >= 0.95) return "#8a6a2f"
  return "#8a3340"
}

function heatmap(title: string, rows: string[], cols: string[], value: (row: string, col: string) => number, format: (n: number) => string, paint: (n: number) => string = color): string {
  const head = cols.map((col) => `<th>${col}</th>`).join("")
  const body = rows.map((row) => {
    const cells = cols.map((col) => {
      const n = value(row, col)
      return `<td style="background:${paint(n)}">${format(n)}</td>`
    }).join("")
    return `<tr><th>${row}</th>${cells}</tr>`
  }).join("")
  return `<section><h2>${title}</h2><div class="scroll"><table class="heat"><thead><tr><th></th>${head}</tr></thead><tbody>${body}</tbody></table></div></section>`
}

function barsSvg(title: string, labels: string[], values: number[], width = 920): string {
  const height = 28 * labels.length + 24
  const max = Math.max(1, ...values.map((value) => Math.abs(value)))
  const rows = labels.map((label, index) => {
    const value = values[index] || 0
    const w = Math.abs(value) / max * (width - 280)
    const y = 16 + index * 28
    const fill = value >= 0 ? "#3ddc97" : "#ff6b6b"
    return `<text x="0" y="${y + 12}" fill="#c9d4e5" font-size="12">${label}</text>
      <rect x="170" y="${y}" width="${w.toFixed(1)}" height="16" fill="${fill}" rx="3"></rect>
      <text x="${180 + w}" y="${y + 12}" fill="#c9d4e5" font-size="12">${value.toFixed(2)}</text>`
  }).join("")
  return `<section><h2>${title}</h2><svg viewBox="0 0 ${width} ${height}" width="100%">${rows}</svg></section>`
}

function lineSvg(title: string, series: { name: string; color: string; points: number[] }[]): string {
  const width = 920
  const height = 280
  const flat = series.flatMap((item) => item.points)
  const min = Math.min(0, ...flat)
  const max = Math.max(1, ...flat)
  const span = max - min || 1
  const path = (points: number[]) => points.map((point, index) => {
    const x = 40 + (index / Math.max(1, points.length - 1)) * (width - 60)
    const y = 20 + (1 - (point - min) / span) * (height - 50)
    return `${index === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`
  }).join(" ")
  const lines = series.map((item) => `<path d="${path(item.points)}" fill="none" stroke="${item.color}" stroke-width="2"></path>`).join("")
  const legend = series.map((item, index) => `<text x="${40 + index * 180}" y="${height - 8}" fill="${item.color}" font-size="12">${item.name}</text>`).join("")
  return `<section><h2>${title}</h2><svg viewBox="0 0 ${width} ${height}" width="100%">${lines}${legend}</svg></section>`
}

async function main() {
  const end = Date.now()
  const start = end - DAYS * 24 * 60 * 60_000
  const settings = normalizeFamilySettings({})
  const signalConfigs = buildSignalRangeConfigs()
  const trades: Trade[] = []
  const missed: string[] = []
  const loaded: { symbol: string; bars: number }[] = []
  for (let index = 0; index < SYMBOLS.length; index += 5) {
    const batch = SYMBOLS.slice(index, index + 5)
    const pages = await Promise.all(batch.map(async (symbol) => {
      try {
        const bars = await fetchBars(symbol, start, end)
        return { symbol, bars, error: "" }
      } catch (error) {
        return { symbol, bars: [] as Bar[], error: error instanceof Error ? error.message : String(error) }
      }
    }))
    for (const page of pages) {
      if (page.bars.length < 80) {
        missed.push(`${page.symbol}: ${page.error || `${page.bars.length} bars`}`)
        continue
      }
      loaded.push({ symbol: page.symbol, bars: page.bars.length })
      const closes = page.bars.map((bar) => bar.c)
      const busy = new Map<string, number>()
      for (let bar = 40; bar < page.bars.length - 8; bar++) {
        for (const [key, until] of busy) if (until <= bar) busy.delete(key)
        const entries: { family: string; name: string; direction: "long" | "short"; hold: number; pnl: (strategy: Strategy) => number | null }[] = []
        for (const signal of evaluateIndicationFamilies(closes.slice(0, bar + 1), settings)) {
          if (signal.family === "range") continue
          entries.push({
            family: signal.family,
            name: signal.name,
            direction: signal.direction,
            hold: signalHoldBars(signal),
            pnl: (strategy) => strategy === "normal"
              ? holdReturnPct(closes, bar, signal.direction, signalHoldBars(signal), COST)
              : strategyPnl(page.bars, bar, signal.direction, signalHoldBars(signal), strategy),
          })
        }
        for (const profile of RANGE_INDICATION_PROFILES) {
          const signal = rangeContinuationSignal(closes.slice(0, bar + 1), profile)
          if (!signal) continue
          entries.push({
            family: "range",
            name: `${profile.band}-${profile.density}`,
            direction: signal.direction,
            hold: profile.holdBars,
            pnl: (strategy) => strategy === "normal"
              ? rangeTradePnl(closes, bar, signal.direction, profile, signal.size)
              : strategyPnl(page.bars, bar, signal.direction, profile.holdBars, strategy),
          })
        }
        for (const config of signalConfigs) {
          const direction = dominatedDirection(closes.slice(0, bar + 1), bar, config.sourcesRequired)
          if (!direction) continue
          entries.push({
            family: "signal",
            name: config.id,
            direction,
            hold: Math.min(config.holdBars, 48),
            pnl: (strategy) => strategyPnl(page.bars, bar, direction, Math.min(config.holdBars, 48), strategy),
          })
        }
        for (const entry of entries) {
          const key = `${entry.family}|${entry.name}|${entry.direction}`
          if (busy.has(key)) continue
          for (const strategy of STRATEGIES) {
            const pnl = entry.pnl(strategy)
            if (pnl === null || !Number.isFinite(pnl)) continue
            trades.push({ symbol: page.symbol, family: entry.family, name: entry.name, strategy, pnl, day: dayKey(page.bars[bar].t) })
          }
          busy.set(key, bar + entry.hold)
        }
      }
    }
    process.stdout.write(`loaded ${Math.min(index + 5, SYMBOLS.length)}/${SYMBOLS.length}\n`)
  }

  const families = [...new Set(trades.map((trade) => trade.family))].sort()
  const symbols = loaded.map((item) => item.symbol)
  const by = (family: string, strategy: Strategy) => stats(trades.filter((trade) => trade.family === family && trade.strategy === strategy))
  const equity: Record<Strategy, number[]> = { normal: [0], "trailing-fixed": [0], "trailing-dynamic": [0], block: [0], dca: [0] }
  for (const strategy of STRATEGIES) {
    let running = 0
    for (const trade of trades.filter((item) => item.strategy === strategy)) {
      running += trade.pnl
      equity[strategy].push(+running.toFixed(2))
    }
  }
  const overall = stats(trades.filter((trade) => trade.strategy === "normal"))
  const report = {
    generatedAt: new Date().toISOString(),
    window: { start: new Date(start).toISOString(), end: new Date(end).toISOString(), interval: INTERVAL },
    symbols: loaded,
    missed,
    overallNormal: overall,
    byFamily: Object.fromEntries(families.map((family) => [family, Object.fromEntries(STRATEGIES.map((strategy) => [strategy, by(family, strategy)]))])),
  }
  const outDir = "/workspace/artifacts"
  mkdirSync(outDir, { recursive: true })
  writeFileSync(`${outDir}/trade-sim-50x3d.json`, JSON.stringify(report, null, 2))

  const familyNet = families.map((family) => stats(trades.filter((trade) => trade.family === family && trade.strategy === "normal")).net)
  const strategyNet = STRATEGIES.map((strategy) => stats(trades.filter((trade) => trade.strategy === strategy)).net)
  const symbolNet = symbols.map((symbol) => stats(trades.filter((trade) => trade.symbol === symbol && trade.strategy === "normal")).net)
  const days = [...new Set(trades.map((trade) => trade.day))].sort()
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>50 symbols, 3 days</title>
<style>
  body{margin:0;background:#10141c;color:#e7eef8;font:14px/1.45 ui-sans-serif,system-ui}
  main{max-width:1100px;margin:auto;padding:28px}
  h1{font-size:28px;margin:0 0 8px} h2{font-size:18px;margin:0 0 10px}
  .cards{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin:18px 0}
  .card,.section,section{background:#191f2b;border:1px solid #2c3548;border-radius:12px;padding:14px;margin:12px 0}
  .num{font-size:22px;font-weight:700} .muted{color:#93a0b5}
  table{border-collapse:collapse;width:100%} td,th{padding:6px 8px;text-align:right;font-size:12px}
  th:first-child,td:first-child{text-align:left}
  .heat td,.heat th{min-width:72px;color:#fff;text-align:center}
  .scroll{overflow:auto}
</style></head><body><main>
<h1>Trade simulation: all indications and strategies</h1>
<p class="muted">${loaded.length} symbols with data, ${INTERVAL} BingX public bars, ${new Date(start).toISOString().slice(0, 16)} to ${new Date(end).toISOString().slice(0, 16)} UTC. One open trade per symbol, indication and direction. Cost ${COST}% round trip.</p>
<div class="cards">
  <div class="card"><div class="muted">Symbols loaded</div><div class="num">${loaded.length}</div></div>
  <div class="card"><div class="muted">Normal trades</div><div class="num">${overall.trades}</div></div>
  <div class="card"><div class="muted">Normal profit factor</div><div class="num">${overall.profitFactor}</div></div>
  <div class="card"><div class="muted">Normal net %</div><div class="num">${overall.net}</div></div>
</div>
${lineSvg("Equity by strategy, summed trade percent", STRATEGIES.map((strategy, index) => ({ name: strategy, color: ["#7eb6ff", "#3dcc9a", "#f0c14a", "#d18bff", "#ff8b6a"][index], points: equity[strategy].filter((_, point) => point % Math.ceil(equity[strategy].length / 180) === 0) })))}
${barsSvg("Net percent by indication, normal strategy", families, familyNet)}
${barsSvg("Net percent by strategy, all indications", [...STRATEGIES], strategyNet)}
${heatmap("Profit factor heatmap: indication × strategy", families, [...STRATEGIES], (family, strategy) => by(family, strategy as Strategy).profitFactor, (n) => n ? n.toFixed(2) : "–")}
${heatmap("Trades heatmap: indication × day", families, days, (family, day) => trades.filter((trade) => trade.family === family && trade.day === day && trade.strategy === "normal").length, (n) => n ? String(n) : "0", (n) => n <= 0 ? "#2a3142" : `rgba(126,182,255,${Math.min(0.95, 0.2 + n / 80)})`)}
${barsSvg("Net percent by symbol, normal strategy", symbols, symbolNet)}
<section><h2>Detail</h2><div class="scroll"><table><thead><tr><th>Indication</th>${STRATEGIES.map((strategy) => `<th>${strategy}</th>`).join("")}</tr></thead><tbody>
${families.map((family) => `<tr><th>${family}</th>${STRATEGIES.map((strategy) => {
    const row = by(family, strategy)
    return `<td>PF ${row.profitFactor}<br>${row.net}% · ${row.trades} · DD ${row.drawdown}</td>`
  }).join("")}</tr>`).join("")}
</tbody></table></div></section>
<section><h2>Symbols without a usable book</h2><p class="muted">${missed.length ? missed.join(" · ") : "None"}</p></section>
</main></body></html>`
  writeFileSync(`${outDir}/trade-sim-50x3d.html`, html)
  console.log(JSON.stringify({ loaded: loaded.length, missed: missed.length, normal: overall, strategies: Object.fromEntries(STRATEGIES.map((strategy) => [strategy, stats(trades.filter((trade) => trade.strategy === strategy))])) }, null, 2))
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
