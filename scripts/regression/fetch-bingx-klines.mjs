// Fetch BingX public 1m klines for a UTC window and write the harness CSV (time,open,high,low,close,volume), one file per
// symbol plus manifest.json (bar count, contiguity, sha256). Public market data only; no credentials are read or sent.
//
//   node scripts/regression/fetch-bingx-klines.mjs <outDir> <fromIso> <toIso> BTC-USDT ETH-USDT ...
//   node scripts/regression/fetch-bingx-klines.mjs data50-C 2026-11-25T00:00:00Z 2026-12-02T00:00:00Z BTC-USDT ETH-USDT
//
// The windows and per-file digests used by docs/verification/last-n-ongoing-lanes-20261203.md are in
// docs/verification/last-n-ongoing-lanes-20261203/windows.json; compare the digests to confirm identical data.
import { writeFileSync, mkdirSync } from "node:fs"
import { createHash } from "node:crypto"
import { join } from "node:path"
const [outDir, fromIso, toIso, ...symbols] = process.argv.slice(2)
const MIN = 60_000, PAGE = 500
const from = Date.parse(fromIso), to = Date.parse(toIso)
let next = 0
const pace = 400; let nextAt = 0
async function get(url) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const now = Date.now(); const at = Math.max(now, nextAt); nextAt = at + pace
    if (at > now) await new Promise(r => setTimeout(r, at - now))
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20000) })
      const json = await res.json()
      if (json.code === 100410 || res.status === 429 || res.status >= 500) throw new Error("retry " + (json.code ?? res.status))
      return json
    } catch (e) { await new Promise(r => setTimeout(r, Math.min(30000, 1500 * 2 ** attempt))) }
  }
  throw new Error("fetch failed " + url)
}
mkdirSync(outDir, { recursive: true })
const manifest = []
for (const symbol of symbols) {
  const bars = new Map()
  for (let s = from; s < to; s += PAGE * MIN) {
    const e = Math.min(to, s + PAGE * MIN)
    const json = await get(`https://open-api.bingx.com/openApi/swap/v3/quote/klines?symbol=${symbol}&interval=1m&startTime=${s}&endTime=${e}&limit=${PAGE}`)
    if (json.code !== 0) { console.log(symbol, "SKIPPED code", json.code); bars.clear(); break }
    for (const k of json.data || []) { const t = Number(k.time); if (t >= from && t < to) bars.set(t, [t, Number(k.open), Number(k.high), Number(k.low), Number(k.close), Number(k.volume)]) }
  }
  if (bars.size === 0) { manifest.push({ symbol, skipped: true }); continue }
  const rows = [...bars.values()].sort((a, b) => a[0] - b[0])
  const expected = (to - from) / MIN
  const contiguous = rows.length === expected && rows.every((r, i) => r[0] === from + i * MIN)
  const text = rows.map(r => r.join(",")).join("\n") + "\n"
  const file = join(outDir, `${symbol}.csv`)
  writeFileSync(file, text)
  const sha256 = createHash("sha256").update(text).digest("hex")
  manifest.push({ symbol, path: file, sha256, bars: rows.length, expected, contiguous })
  console.log(symbol, rows.length, "/", expected, contiguous ? "contiguous" : "GAPS")
}
writeFileSync(join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2))
