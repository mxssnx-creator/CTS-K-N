import { spawnSync } from "node:child_process"

// Renders the real Strategy settings tab with the application's TSX loader, like the other rendering tests.
function render(settings: Record<string, unknown>, extraEnv: Record<string, string> = {}): string {
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import React from 'react';
    import {renderToStaticMarkup} from 'react-dom/server';
    import * as tabModule from './components/settings/tabs/strategy-tab.tsx';
    import * as tabsUi from './components/ui/tabs.tsx';
    const pick = (mod, name) => mod[name] ?? mod.default?.[name];
    globalThis.React = React;
    const settings = JSON.parse(process.env.EDITOR_SETTINGS);
    process.stdout.write(renderToStaticMarkup(React.createElement(pick(tabsUi, 'Tabs'), {defaultValue: 'strategy'},
      React.createElement(pick(tabModule, 'StrategyTab'), {settings, handleSettingChange: () => {}}))));
  `], {
    cwd: process.cwd(), encoding: "utf8", timeout: 60_000, maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, ...extraEnv, EDITOR_SETTINGS: JSON.stringify(settings) },
  })
  if (result.status !== 0) throw new Error(result.stderr || String(result.error))
  return result.stdout
}

const section = (html: string, from: string, to: string) => {
  const start = html.indexOf(from)
  const end = html.indexOf(to, start + from.length)
  expect(start).toBeGreaterThanOrEqual(0)
  return html.slice(start, end > start ? end : undefined)
}

let empty: string
let leanGrid: string
beforeAll(() => {
  empty = render({})
  leanGrid = render({}, { STRATEGY_LASTN_DEFAULT_GRID: "lean" })
}, 90_000)

test("empty settings show the lanes the engine actually runs, with their counts", () => {
  const base = section(empty, "base Last-N blocks", "main Last-N blocks")
  // Default grid is full (operator ranges): Base 210 lanes per Set, Main 41 per parent lane (no Long), Real and Exec 11
  // per parent lane (no Short). Lean (no Last block at Base: 40 lanes) is an opt-in.
  expect(base).toContain("210 lanes per Set")
  expect(section(leanGrid, "base Last-N blocks", "main Last-N blocks")).toContain("40 lanes per Set")
  expect(section(empty, "main Last-N blocks", "real Last-N blocks")).toContain("41 lanes per parent lane")
  expect(section(empty, "real Last-N blocks", "live Last-N blocks")).toContain("11 lanes per parent lane")
  expect(empty.slice(empty.indexOf("Exec / Live Last-N blocks"))).toContain("11 lanes per parent lane")
})

test("Short and Last are edited as explicit window choices, and an omitted block is a choice", () => {
  const main = section(empty, "main Last-N blocks", "real Last-N blocks")
  for (const label of ["main Short 4 positive", "main Short 4 negative", "main Short 8 negative", "main Short 12 positive", "main Short omitted"]) {
    expect(main).toContain(`aria-label="${label}"`)
  }
  for (const label of ["main Last 1 negative", "main Last 4 negative", "main Last omitted"]) {
    expect(main).toContain(`aria-label="${label}"`)
  }
  // The ongoing grid: 12 only on positive results, Last on negative results only.
  expect(main).toMatch(/aria-label="main Short 12 positive" checked=""/)
  expect(main).not.toMatch(/aria-label="main Short 12 negative" checked=""/)
  expect(main).not.toMatch(/aria-label="main Last 1 positive" checked=""/)
  expect(main).toMatch(/aria-label="main Last 1 negative" checked=""/)
  expect(main).toMatch(/aria-label="main Last omitted" checked=""/)
  expect(main).not.toContain("\\u2212")
})

test("the Base editor: Short 0-16 step 4 (4 and 8 also negative), Last 0-5 on negative results only (the lean opt-in leaves Last out)", () => {
  const leanBase = section(leanGrid, "base Last-N blocks", "main Last-N blocks")
  expect(leanBase).not.toMatch(/aria-label="base Last 1 negative" checked=""/)
  const base = section(empty, "base Last-N blocks", "main Last-N blocks")
  for (const count of [4, 8, 12, 16]) {
    expect(base).toMatch(new RegExp(`aria-label="base Short ${count} positive" checked=""`))
  }
  for (const count of [4, 8]) expect(base).toMatch(new RegExp(`aria-label="base Short ${count} negative" checked=""`))
  expect(base).not.toMatch(/aria-label="base Short 12 negative" checked=""/)
  for (const count of [1, 2, 3, 4, 5]) {
    expect(base).toMatch(new RegExp(`aria-label="base Last ${count} negative" checked=""`))
    expect(base).not.toMatch(new RegExp(`aria-label="base Last ${count} positive" checked=""`))
  }
})

test("Long follows each lane's own Base Long on the ongoing stages, and Main has no Long", () => {
  const main = section(empty, "main Last-N blocks", "real Last-N blocks")
  expect(main).toContain("No Long window.")
  expect(main).not.toContain("Long follows each lane&#x27;s own Base Long")
  expect(main).not.toContain('aria-label="main Long choices"')
  const real = section(empty, "real Last-N blocks", "live Last-N blocks")
  expect(real).toContain("Long follows each lane&#x27;s own Base Long, or no Long.")
  expect(section(empty, "base Last-N blocks", "main Last-N blocks")).toContain('aria-label="base Long choices"')
})

test("the child limit and the Live exposure caps are editable with their defaults visible", () => {
  expect(empty).toContain('aria-label="Best lanes a parent passes on"')
  expect(empty).toContain("Restore the default lanes")
  const caps = empty.slice(empty.indexOf("Live exposure caps"))
  for (const label of ["per symbol", "per symbol and direction", "per symbol, direction and indication", "per configuration"]) {
    expect(caps).toContain(`aria-label="Live positions ${label}"`)
  }
  expect(caps).toContain("No limit (default)")
  expect(caps).not.toContain("1 (default)")
})

test("stored settings are shown as stored: a custom grid and caps", () => {
  const html = render({
    liveMaxPositionsPerConfig: 2, lastNMaxChildrenPerParent: 4,
    lastNBlocks: { base: {
      long: 10, short: 12, minimal: 1, shortPolarity: "positive", minimalPolarity: "positive",
      grid: { long: [10, 20], short: [12], minimal: [1], shortPolarity: ["positive"], minimalPolarity: ["positive"] },
    } },
  })
  expect(section(html, "base Last-N blocks", "main Last-N blocks")).toContain("2 lanes per Set")
  expect(section(html, 'aria-label="Best lanes a parent passes on"', "</select>")).toContain('<option value="4" selected="">4</option>')
  // The per-configuration cap was switched on (default: no limit) and set to 2; the others keep their defaults.
  expect(section(html, 'aria-label="Live positions per configuration"', "</select>")).toContain('<option value="2" selected="">2</option>')
  expect(section(html, 'aria-label="Live positions per symbol"', "</select>")).toContain('<option value="0" selected="">No limit (default)</option>')
})
