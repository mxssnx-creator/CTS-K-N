/**
 * 25 symbols, last 3 days, every indication, then Last-N the way live progress does.
 * Base, Main, Real and Exec each use that stage's own policy grid. A policy that
 * validates becomes its own Set, and the next stage only sees that Set's entries.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { LAST_N_STAGES, ensureProcessingStageLastN, stageLastNChoices } from "../lib/disjoint-last-n.ts"
import {
  evaluateIndicationFamilies,
  holdReturnPct,
  normalizeFamilySettings,
  signalHoldBars,
} from "../lib/indication-families.ts"
import { MAIN_TRADE_STAGE_PF_DEFAULTS, movePctToMainTradePfRatio } from "../lib/main-trade-profit-factor.ts"
import { RANGE_INDICATION_PROFILES, rangeContinuationSignal, rangeTradePnl } from "../lib/range-indication-grids.ts"
import { buildSignalRangeConfigs, dominatedDirection } from "../lib/signal-range-sets.ts"
import { progressLastNLanes, type LastNAdmittedTrade, type LastNStage } from "../lib/trade-simulation/last-n-stage-score.ts"

const SYMBOLS = [
  "BTC", "ETH", "SOL", "BNB", "XRP", "DOGE", "ADA", "AVAX", "LINK", "DOT",
  "ATOM", "LTC", "UNI", "NEAR", "OP", "ARB", "APT", "SUI", "INJ", "TIA",
  "SEI", "WLD", "PYTH", "JUP", "TRX",
].map((base) => `${base}-USDT`)

const COST = 0.08
// SIM_DAYS up to 10: one 1000-bar page of 15m bars per symbol.
const DAYS = Math.min(10, Math.max(1, Number(process.env.SIM_DAYS) || 3))
const INTERVAL = "15m"
const BAR_MS = 15 * 60_000
const STAKE = 10

interface Bar { t: number; c: number }
interface RawTrade {
  symbol: string
  type: string
  direction: string
  rule: string
  entryTime: number
  exitTime: number
  netPct: number
  booked: true
  validAt: number | null
}
interface OpenPosition {
  symbol: string
  type: string
  direction: string
  rule: string
  entryTime: number
  exitTime: number
  netPct: number
  booked: false
  validAt: number | null
}

/** Mark (net %) when each position first became valid, keyed by trade identity. */
const validMarks = new Map<string, number>()
const tradeId = (t: { symbol: string; type: string; direction: string; rule: string; entryTime: number }) =>
  `${t.symbol}|${t.type}|${t.direction}|${t.rule}|${t.entryTime}`

/** First bar time after entry, up to `last`, where the open mark is above 1 (net of cost). Null: never. */
function firstValidAt(bars: Bar[], bar: number, last: number, direction: "long" | "short", id?: string): number | null {
  const entry = bars[bar]?.c
  if (!(entry > 0)) return null
  const sign = direction === "long" ? 1 : -1
  for (let index = bar + 1; index <= last && index < bars.length; index++) {
    const mark = (bars[index].c - entry) / entry * 100 * sign - COST
    if (movePctToMainTradePfRatio(mark, COST) > 1) {
      if (id) validMarks.set(id, mark)
      return bars[index].t
    }
  }
  return null
}

function unrealizedPct(closes: number[], bar: number, direction: "long" | "short"): number | null {
  if (bar >= closes.length - 1) return null
  const entry = closes[bar]
  const last = closes[closes.length - 1]
  if (!(entry > 0) || !(last > 0)) return null
  const sign = direction === "long" ? 1 : -1
  return ((last - entry) / entry * 100 * sign) - COST
}

function num(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

async function fetchBars(symbol: string, start: number, end: number): Promise<Bar[]> {
  const url = `https://open-api.bingx.com/openApi/swap/v3/quote/klines?symbol=${encodeURIComponent(symbol)}&interval=${INTERVAL}&startTime=${start}&endTime=${end}&limit=1000`
  let last = "failed"
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 700 * attempt))
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(20_000) })
      if (!response.ok) { last = `HTTP ${response.status}`; continue }
      const json = await response.json() as { code?: number; msg?: string; data?: unknown }
      if (json.code !== 0) { last = `${json.code} ${json.msg || ""}`; continue }
      const rows = Array.isArray(json.data) ? json.data : []
      const bars: Bar[] = []
      for (const row of rows) {
        const item = row as Record<string, unknown>
        const bar = { t: num(item.time ?? item.t), c: num(item.close ?? item.c) }
        if (bar.t >= start && bar.t < end && bar.c > 0) bars.push(bar)
      }
      bars.sort((a, b) => a.t - b.t)
      return bars
    } catch (error) {
      last = error instanceof Error ? error.message : String(error)
    }
  }
  throw new Error(last)
}

function bookStats(trades: { netPct: number }[]) {
  let win = 0
  let loss = 0
  let net = 0
  let peak = 0
  let equity = 0
  let drawdown = 0
  let wins = 0
  for (const trade of trades) {
    if (trade.netPct > 0) { win += trade.netPct; wins++ }
    else loss += -trade.netPct
    net += trade.netPct
    equity += trade.netPct
    peak = Math.max(peak, equity)
    drawdown = Math.max(drawdown, peak - equity)
  }
  return {
    trades: trades.length,
    net: +net.toFixed(2),
    profitFactor: loss > 0 ? +(win / loss).toFixed(3) : win > 0 ? 999 : 0,
    drawdown: +drawdown.toFixed(2),
    winRate: trades.length ? +(wins / trades.length * 100).toFixed(1) : 0,
  }
}

function pfLabel(value: { value: number | null; infinite: boolean } | undefined): string {
  if (!value) return "–"
  if (value.infinite) return "∞"
  return value.value == null ? "–" : value.value.toFixed(3)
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
  const body = rows.map((row) => `<tr><th>${row}</th>${cols.map((col) => {
    const n = value(row, col)
    return `<td style="background:${paint(n)}">${format(n)}</td>`
  }).join("")}</tr>`).join("")
  return `<section><h2>${title}</h2><div class="scroll"><table class="heat"><thead><tr><th></th>${head}</tr></thead><tbody>${body}</tbody></table></div></section>`
}

function barsSvg(title: string, labels: string[], values: number[]): string {
  const width = 920
  const height = 28 * Math.max(1, labels.length) + 24
  const max = Math.max(1, ...values.map((value) => Math.abs(value)))
  const rows = labels.map((label, index) => {
    const value = values[index] || 0
    const w = Math.abs(value) / max * (width - 280)
    const y = 16 + index * 28
    return `<text x="0" y="${y + 12}" fill="#c9d4e5" font-size="12">${label}</text>
      <rect x="170" y="${y}" width="${w.toFixed(1)}" height="16" fill="${value >= 0 ? "#3ddc97" : "#ff6b6b"}" rx="3"></rect>
      <text x="${180 + w}" y="${y + 12}" fill="#c9d4e5" font-size="12">${value.toFixed(2)}</text>`
  }).join("")
  return `<section><h2>${title}</h2><svg viewBox="0 0 ${width} ${height}" width="100%">${rows}</svg></section>`
}

function lineSvg(title: string, series: { name: string; color: string; points: number[] }[]): string {
  const width = 920
  const height = 280
  const flat = series.flatMap((item) => item.points)
  const min = Math.min(0, ...flat, 0)
  const max = Math.max(1, ...flat, 0)
  const span = max - min || 1
  const path = (points: number[]) => points.map((point, index) => {
    const x = 40 + (index / Math.max(1, points.length - 1)) * (width - 60)
    const y = 20 + (1 - (point - min) / span) * (height - 50)
    return `${index === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`
  }).join(" ")
  const lines = series.map((item) => `<path d="${path(item.points)}" fill="none" stroke="${item.color}" stroke-width="2"></path>`).join("")
  const legend = series.map((item, index) => `<text x="${40 + index * 160}" y="${height - 8}" fill="${item.color}" font-size="12">${item.name}</text>`).join("")
  return `<section><h2>${title}</h2><svg viewBox="0 0 ${width} ${height}" width="100%">${lines}${legend}</svg></section>`
}

function equityOf(trades: LastNAdmittedTrade[]): number[] {
  const ordered = trades.slice().sort((a, b) => a.exitTime - b.exitTime || a.entryTime - b.entryTime)
  const points = [0]
  let running = 0
  for (const trade of ordered) {
    running += trade.netPct
    points.push(+running.toFixed(2))
  }
  const step = Math.ceil(points.length / 180)
  return points.filter((_, index) => index % step === 0 || index === points.length - 1)
}

/** SIM_BARS=<dir> keeps fetched bars there and reuses them, so two runs compare on the same data. */
async function cachedBars(symbol: string, start: number, end: number): Promise<Bar[]> {
  const dir = process.env.SIM_BARS
  if (!dir) return fetchBars(symbol, start, end)
  const file = `${dir}/${symbol}-${INTERVAL}-${start}-${end}.json`
  if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8")) as Bar[]
  const bars = await fetchBars(symbol, start, end)
  mkdirSync(dir, { recursive: true })
  if (bars.length > 0) writeFileSync(file, JSON.stringify(bars))
  return bars
}

async function main() {
  // SIM_END pins the window so two runs (before and after a change) see the same bars.
  const end = Number(process.env.SIM_END) || Date.now()
  const start = end - DAYS * 24 * 60 * 60_000
  const settings = normalizeFamilySettings({})
  const signalConfigs = buildSignalRangeConfigs()
  const blocks = ensureProcessingStageLastN({}, 4, "full")
  const policiesByStage = Object.fromEntries(LAST_N_STAGES.map((stage) => [stage, stageLastNChoices(blocks, stage)])) as Record<LastNStage, ReturnType<typeof stageLastNChoices>>
  const trades: RawTrade[] = []
  const opens: OpenPosition[] = []
  const missed: string[] = []
  const loaded: { symbol: string; bars: number }[] = []

  for (let index = 0; index < SYMBOLS.length; index += 5) {
    const batch = SYMBOLS.slice(index, index + 5)
    const pages = await Promise.all(batch.map(async (symbol) => {
      try {
        return { symbol, bars: await cachedBars(symbol, start, end), error: "" }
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
        const entries: { family: string; name: string; direction: "long" | "short"; hold: number; pnl: number; open?: boolean }[] = []
        for (const signal of evaluateIndicationFamilies(closes.slice(0, bar + 1), settings)) {
          const hold = signalHoldBars(signal)
          const pnl = holdReturnPct(closes, bar, signal.direction, hold, COST)
          if (pnl === null || !Number.isFinite(pnl)) {
            if (bar + hold >= closes.length) {
              const mark = unrealizedPct(closes, bar, signal.direction)
              if (mark !== null) entries.push({ family: signal.family, name: signal.name, direction: signal.direction, hold, pnl: mark, open: true })
            }
            continue
          }
          entries.push({ family: signal.family, name: signal.name, direction: signal.direction, hold, pnl })
        }
        for (const profile of RANGE_INDICATION_PROFILES) {
          const signal = rangeContinuationSignal(closes.slice(0, bar + 1), profile)
          if (!signal) continue
          const pnl = rangeTradePnl(closes, bar, signal.direction, profile, signal.size)
          if (pnl === null || !Number.isFinite(pnl)) {
            if (bar + profile.holdBars >= closes.length) {
              const mark = unrealizedPct(closes, bar, signal.direction)
              if (mark !== null) entries.push({ family: "range", name: `${profile.band}-${profile.density}`, direction: signal.direction, hold: profile.holdBars, pnl: mark, open: true })
            }
            continue
          }
          entries.push({ family: "range", name: `${profile.band}-${profile.density}`, direction: signal.direction, hold: profile.holdBars, pnl })
        }
        for (const config of signalConfigs) {
          const direction = dominatedDirection(closes.slice(0, bar + 1), bar, config.sourcesRequired)
          if (!direction) continue
          const hold = Math.min(config.holdBars, 48)
          const entry = page.bars[bar].c
          if (!(entry > 0)) continue
          if (bar + hold >= page.bars.length) {
            const mark = unrealizedPct(closes, bar, direction)
            if (mark !== null) entries.push({ family: "signal", name: config.id, direction, hold, pnl: mark, open: true })
            continue
          }
          const last = bar + hold
          const sign = direction === "long" ? 1 : -1
          const pnl = ((page.bars[last].c - entry) / entry * 100 * sign) - COST
          entries.push({ family: "signal", name: config.id, direction, hold, pnl })
        }
        for (const entry of entries) {
          const key = `${entry.family}|${entry.name}|${entry.direction}`
          if (busy.has(key)) continue
          busy.set(key, bar + entry.hold)
          if (entry.open) {
            opens.push({
              symbol: page.symbol,
              type: entry.family,
              direction: entry.direction,
              rule: entry.name,
              entryTime: page.bars[bar].t,
              exitTime: page.bars[page.bars.length - 1].t,
              netPct: entry.pnl,
              booked: false,
              validAt: firstValidAt(page.bars, bar, page.bars.length - 1, entry.direction),
            })
            continue
          }
          trades.push({
            symbol: page.symbol,
            type: entry.family,
            direction: entry.direction,
            rule: entry.name,
            entryTime: page.bars[bar].t,
            exitTime: page.bars[Math.min(page.bars.length - 1, bar + entry.hold)].t,
            netPct: entry.pnl,
            booked: true,
            // Before the exit bar: a position is filled while it is still open.
            validAt: firstValidAt(page.bars, bar, Math.min(page.bars.length - 1, bar + entry.hold) - 1, entry.direction,
              tradeId({ symbol: page.symbol, type: entry.family, direction: entry.direction, rule: entry.name, entryTime: page.bars[bar].t })),
          })
        }
      }
    }
    process.stdout.write(`loaded ${Math.min(index + 5, SYMBOLS.length)}/${SYMBOLS.length} trades ${trades.length}\n`)
  }

  const seen = new Set<string>()
  const book = trades.filter((trade) => {
    const key = `${trade.symbol}|${trade.type}|${trade.direction}|${trade.entryTime}|${trade.netPct.toFixed(4)}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })

  const progress = progressLastNLanes({
    trades: book,
    openPositions: opens,
    policiesByStage,
    stages: LAST_N_STAGES,
    stagePf: MAIN_TRADE_STAGE_PF_DEFAULTS,
    positionCostPct: COST,
    stakeUsd: STAKE,
  })
  const raw = bookStats(book)
  const families = [...new Set(book.map((trade) => trade.type))].sort()
  const symbols = loaded.map((item) => item.symbol)
  const stageNames = LAST_N_STAGES.map((stage) => stage)
  const admittedOf = (stage: string) => progress.admitted.filter((trade) => trade.stage === stage)
  const stageBook = Object.fromEntries(stageNames.map((stage) => [stage, bookStats(admittedOf(stage))]))
  // The ledger books a position from its entry. A new order opened when the position joined the Set (mark above 1)
  // would only earn the rest of the move and pay the cost again: net - mark at join - cost.
  const joinBook = Object.fromEntries(stageNames.map((stage) => [stage, bookStats(admittedOf(stage).map((trade) => ({
    netPct: trade.netPct - (validMarks.get(tradeId(trade)) ?? 0) - (validMarks.has(tradeId(trade)) ? COST : 0),
  })))]))
  const familyStage = (family: string, stage: string) => bookStats(admittedOf(stage).filter((trade) => trade.type === family))
  const symbolStage = (symbol: string, stage: string) => bookStats(admittedOf(stage).filter((trade) => trade.symbol === symbol))
  const days = [...new Set(book.map((trade) => new Date(trade.entryTime).toISOString().slice(0, 10)))].sort()
  const colors = ["#7eb6ff", "#3dcc9a", "#f0c14a", "#d18bff"]
  const report = {
    generatedAt: new Date().toISOString(),
    window: { start: new Date(start).toISOString(), end: new Date(end).toISOString(), interval: INTERVAL },
    model: progress.model,
    stagePf: MAIN_TRADE_STAGE_PF_DEFAULTS,
    policies: Object.fromEntries(stageNames.map((stage) => [stage, policiesByStage[stage].length])),
    symbols: loaded,
    missed,
    raw: { ...raw, stacked: trades.length },
    coordinates: progress.coordinates,
    stages: progress.stages,
    stageBook,
    joinBook,
    entryDiff: progress.stages.map((row) => {
      return {
        stage: row.stage,
        setsCreatedEmpty: row.setsCreatedEmpty ?? 0,
        stillEmpty: row.setsStillEmpty ?? 0,
        filledOpen: row.entriesFilledOpen ?? 0,
        oldCopiedCloses: row.entriesCopiedBefore ?? 0,
        laneEntries: row.laneEntries,
        lanes: row.laneSets,
        closedOrders: row.uniqueBookedTrades,
        closedProfitFactor: row.bookedProfitFactor,
        closedNet: row.bookedNetUsd,
        openOrders: row.openOrders ?? 0,
        openProfitFactor: row.openProfitFactor ?? null,
        openNetPct: row.openNetPct ?? 0,
        droppedLowPf: row.opensDroppedLowPf ?? 0,
        openMinRatio: row.openMinRatio ?? null,
        windowPf: row.evalMinRatio,
      }
    }),
    openPositions: opens.length,
    sampleLanes: progress.sampleLanes.map((lane) => ({ ...lane, window: lane.window.map((net) => +net.toFixed(3)) })),
    laneDiffs: progress.laneDiffs ?? [],
  }
  const outDir = process.env.SIM_OUT || "/workspace/artifacts"
  mkdirSync(outDir, { recursive: true })
  writeFileSync(`${outDir}/trade-sim-25x3d-lastn.json`, JSON.stringify(report))
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>25 symbols, 3 days, Last-N live progress</title>
<style>
  body{margin:0;background:#10141c;color:#e7eef8;font:14px/1.45 ui-sans-serif,system-ui}
  main{max-width:1100px;margin:auto;padding:28px}
  h1{font-size:28px;margin:0 0 8px} h2{font-size:18px;margin:0 0 10px}
  .cards{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin:18px 0}
  section{background:#191f2b;border:1px solid #2c3548;border-radius:12px;padding:14px;margin:12px 0}
  .num{font-size:22px;font-weight:700} .muted{color:#93a0b5}
  table{border-collapse:collapse;width:100%} td,th{padding:6px 8px;text-align:right;font-size:12px}
  th:first-child,td:first-child{text-align:left}
  .heat td,.heat th{min-width:72px;color:#fff;text-align:center}
  .scroll{overflow:auto} code{font-size:11px;color:#d5e2f5}
</style></head><body><main>
<h1>Last-N live progress, 25 symbols, 3 days</h1>
<p class="muted">${loaded.length} symbols, ${INTERVAL} BingX public bars, ${new Date(start).toISOString().slice(0, 16)} to ${new Date(end).toISOString().slice(0, 16)} UTC. Cost ${COST}% round trip. Every indication is processed. Configs that take the same bar the same way count once, so a Last-N window is not copies of one fill. A policy that validates becomes its own Set; the next stage sees only that Set's entries. Stage floors ${stageNames.map((stage) => `${stage} ${MAIN_TRADE_STAGE_PF_DEFAULTS[stage]}`).join(", ")}. Policies ${stageNames.map((stage) => `${stage} ${policiesByStage[stage].length}`).join(", ")}.</p>
<div class="cards">
  ${[
    ["Symbols", String(loaded.length)],
    ["Raw trades", String(raw.trades)],
    ["Raw profit factor", String(raw.profitFactor)],
    ["Raw net %", String(raw.net)],
    ...stageNames.map((stage) => [`${stage} lane sets`, String(progress.stages.find((row) => row.stage === stage)?.laneSets ?? 0)] as [string, string]),
  ].map(([label, value]) => `<section><div class="muted">${label}</div><div class="num">${value}</div></section>`).join("")}
</div>
${lineSvg("Unique continued trades, cumulative net percent", stageNames.map((stage, index) => ({ name: stage, color: colors[index], points: equityOf(admittedOf(stage)) })))}
${barsSvg("Net percent of unique trades that a validated lane continued", stageNames, stageNames.map((stage) => stageBook[stage].net))}
${heatmap("Profit factor of continued trades: indication × stage", families, stageNames, (family, stage) => familyStage(family, stage).profitFactor, (n) => n ? n.toFixed(2) : "–")}
${heatmap("Lane admissions: indication × stage", families, stageNames, (family, stage) => admittedOf(stage).filter((trade) => trade.type === family).reduce((sum, trade) => sum + trade.lanes, 0), (n) => n ? String(n) : "0", (n) => n <= 0 ? "#2a3142" : `rgba(61,204,154,${Math.min(0.95, 0.18 + Math.log10(n + 1) / 4)})`)}
${heatmap("Trades continued: indication × day (base)", families, days, (family, day) => admittedOf("base").filter((trade) => trade.type === family && new Date(trade.entryTime).toISOString().slice(0, 10) === day).length, (n) => String(n), (n) => n <= 0 ? "#2a3142" : `rgba(126,182,255,${Math.min(0.95, 0.2 + n / 40)})`)}
${barsSvg("Base continued net percent by symbol", symbols, symbols.map((symbol) => symbolStage(symbol, "base").net))}
<section><h2>Stage computation</h2><div class="scroll"><table>
<thead><tr><th>Stage</th><th>Parents</th><th>Policies</th><th>Lane sets</th><th>Lane entries</th><th>Unique trades</th><th>Net %</th><th>PF</th><th>Win %</th><th>DD</th><th>Qualified evals</th><th>Failed</th><th>Short window</th><th>Bootstrapped</th><th>Also clear ratio</th></tr></thead>
<tbody>
${progress.stages.map((row) => {
    const book = stageBook[row.stage]
    return `<tr><th>${row.stage}</th><td>${row.parents}</td><td>${row.policies}</td><td>${row.laneSets}</td><td>${row.laneEntries}</td><td>${row.uniqueBookedTrades}</td><td>${book.net}</td><td>${book.profitFactor}</td><td>${book.winRate}</td><td>${book.drawdown}</td><td>${row.qualifiedEvaluations}</td><td>${row.failedEvaluations}</td><td>${row.insufficientEvaluations}</td><td>${row.bootstrappedEvaluations}</td><td>${row.lanesClearingPositionCost}</td></tr>`
  }).join("")}
</tbody></table></div>
</section>
<p class="muted">A new lane Set is created with no entries. It is filled only with the entries its lane took while valid: those that closed later (closed orders, booked once per stage) and those still open at the end whose mark is already above 1 (open orders). The closed window that used to be copied in is not in the Set. The next stage evaluates the Set from new on its own closes. Window PF is the lowest PositionCost ratio that cleared the stage floor. Open PF is the mark-to-market of the distinct open orders.</p>
<section><h2>Orders and profit factor</h2><div class="scroll"><table>
<thead><tr><th>Stage</th><th>Closed orders</th><th>Closed PF</th><th>Closed net USD</th><th>Open orders</th><th>Open PF</th><th>Open net %</th><th>Dropped PF ≤ 1</th><th>Open min ratio</th><th>Window PF</th><th>Floor</th></tr></thead>
<tbody>
${progress.stages.map((row) => {
    return `<tr><th>${row.stage}</th><td>${row.uniqueBookedTrades}</td><td>${pfLabel(row.bookedProfitFactor)}</td><td>${row.bookedNetUsd}</td><td>${row.openOrders ?? 0}</td><td>${pfLabel(row.openProfitFactor)}</td><td>${row.openNetPct ?? 0}</td><td>${row.opensDroppedLowPf ?? 0}</td><td>${row.openMinRatio ?? "–"}</td><td>${row.evalMinRatio ?? "–"}</td><td>${row.appliedFloorMin ?? "–"}</td></tr>`
  }).join("")}
</tbody></table></div>
<p class="muted">Raw book ${raw.trades} closed orders, profit factor ${raw.profitFactor}, net ${raw.net}%. ${opens.length} positions were still open. A lane takes an open position only if it was valid at that entry and the mark is above 1. Open orders are counted once per stage, not once per lane.</p>
</section>
<section><h2>Set diffs</h2><div class="scroll"><table>
<thead><tr><th>Stage</th><th>Set</th><th>Before closed</th><th>Created</th><th>Dropped PF ≤ 1</th><th>Filled</th><th>Filled ratios</th></tr></thead>
<tbody>
${(progress.laneDiffs ?? []).map((row) => `<tr><th>${row.stage}</th><td><code>${row.setKey}</code></td><td>${row.beforeClosed}</td><td>${row.createdEntries}</td><td>${row.droppedLowPf}</td><td>${row.filled}</td><td>${row.filledRatios.join(", ") || "–"}</td></tr>`).join("")}
</tbody></table></div></section>
<section><h2>Sample lane sets and the window that validated them</h2><div class="scroll"><table>
<thead><tr><th>Stage</th><th>Set</th><th>Entries</th><th>Net %</th><th>PF</th><th>Ratio</th><th>Newest-first window</th></tr></thead>
<tbody>
${progress.sampleLanes.map((lane) => `<tr><th>${lane.stage}</th><td><code>${lane.setKey}</code></td><td>${lane.entries}</td><td>${lane.bookedNetPct}</td><td>${lane.bookedProfitFactor.infinite ? "∞" : lane.bookedProfitFactor.value ?? "–"}</td><td>${lane.positionCostRatio}</td><td><code>${lane.window.map((net) => net.toFixed(2)).join(", ")}</code></td></tr>`).join("") || `<tr><td colspan="7">No lane admitted a booked trade.</td></tr>`}
</tbody></table></div></section>
<section><h2>Raw book before Last-N, by indication</h2><div class="scroll"><table>
<thead><tr><th>Indication</th><th>Trades</th><th>PF</th><th>Net %</th><th>DD</th></tr></thead>
<tbody>
${families.map((family) => {
    const row = bookStats(book.filter((trade) => trade.type === family))
    return `<tr><th>${family}</th><td>${row.trades}</td><td>${row.profitFactor}</td><td>${row.net}</td><td>${row.drawdown}</td></tr>`
  }).join("")}
</tbody></table></div></section>
<section><h2>Symbols without a usable book</h2><p class="muted">${missed.length ? missed.join(" · ") : "None"}</p></section>
</main></body></html>`
  writeFileSync(`${outDir}/trade-sim-25x3d-lastn.html`, html)
  console.log(JSON.stringify({
    loaded: loaded.length,
    missed,
    raw: { ...raw, stacked: trades.length },
    families: Object.fromEntries(families.map((family) => [family, bookStats(book.filter((trade) => trade.type === family))])),
    continued: Object.fromEntries(stageNames.map((stage) => [stage, Object.fromEntries(families.map((family) => [family, familyStage(family, stage)]))])),
    coordinates: progress.coordinates,
    stages: progress.stages.map((row) => ({
      stage: row.stage,
      parents: row.parents,
      laneSets: row.laneSets,
      unique: row.uniqueBookedTrades,
      net: stageBook[row.stage].net,
      pf: stageBook[row.stage].profitFactor,
      qualified: row.qualifiedEvaluations,
      failed: row.failedEvaluations,
      insufficient: row.insufficientEvaluations,
    })),
    openPositions: opens.length,
    entryDiff: progress.stages.map((row) => {
      return {
        stage: row.stage,
        createdEmpty: row.setsCreatedEmpty ?? 0,
        stillEmpty: row.setsStillEmpty ?? 0,
        filledOpen: row.entriesFilledOpen ?? 0,
        oldCopied: row.entriesCopiedBefore ?? 0,
        entries: row.laneEntries,
        lanes: row.laneSets,
        closedOrders: row.uniqueBookedTrades,
        closedPf: pfLabel(row.bookedProfitFactor),
        closedNet: row.bookedNetUsd,
        openOrders: row.openOrders ?? 0,
        openPf: pfLabel(row.openProfitFactor),
        openNet: row.openNetPct ?? 0,
        droppedLowPf: row.opensDroppedLowPf ?? 0,
        openMinRatio: row.openMinRatio,
        windowPf: row.evalMinRatio,
        floor: row.appliedFloorMin,
      }
    }),
  }, null, 2))
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
