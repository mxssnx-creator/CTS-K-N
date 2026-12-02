#!/usr/bin/env node

/** Start Next development with one boot identity inherited by every worker. */

import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { totalmem } from "node:os"
import { resolve } from "node:path"
import process from "node:process"

const forwarded = process.argv.slice(2)
const hasPort = forwarded.some((arg) => arg === "-p" || arg === "--port" || arg.startsWith("--port="))
const smallHost = totalmem() < 6 * 1024 * 1024 * 1024
const DEV_HEAP_MB = smallHost ? "1400" : "1792"
const useTurbo = smallHost
  && process.env.CTS_DEV_TURBOPACK !== "0"
  && !forwarded.some((arg) => arg === "--turbopack" || arg === "--turbo" || arg === "--no-turbopack")
const nextArgs = [
  "dev",
  ...(hasPort ? [] : ["-p", String(process.env.PORT || "3000")]),
  ...(useTurbo ? ["--turbopack"] : []),
  ...forwarded,
]
const runtimeStartedAt = process.env.CTS_RUNTIME_STARTED_AT || new Date().toISOString()
const runtimeBootId = process.env.CTS_RUNTIME_BOOT_ID ||
  `dev_${Date.now()}_${process.pid}_${randomUUID().slice(0, 12)}`

// A 4GB host cannot honor the production 4–5GB heap. Uncapped V8 grows until
// the OOM killer takes the process, and the engine's GC watchdog assumes
// 5632MB unless CTS_NODE_HEAP_MB matches the real ceiling. Webpack dev plus
// a long prehistoric scan exceeded 3.4GB RSS here; Turbopack and a 1400MB
// heap are what stayed up.
const nodeOptions = (() => {
  let current = String(process.env.NODE_OPTIONS || "")
  if (smallHost) {
    current = current.replace(/--max-old-space-size=\d+/, `--max-old-space-size=${DEV_HEAP_MB}`)
  }
  if (!current.includes("max-old-space-size")) {
    current = `${current} --max-old-space-size=${DEV_HEAP_MB} --max-semi-space-size=${smallHost ? "16" : "32"}`.trim()
  }
  if (!current.includes("expose-gc")) current = `${current} --expose-gc`.trim()
  if (!current.includes("suppress-next-dev-memory-restart")) {
    current = `${current} --require=./scripts/suppress-next-dev-memory-restart.cjs`.trim()
  }
  return current
})()
const heapMatch = nodeOptions.match(/--max-old-space-size=(\d+)/)
const heapMb = smallHost ? DEV_HEAP_MB : (process.env.CTS_NODE_HEAP_MB || heapMatch?.[1] || DEV_HEAP_MB)

const child = spawn(process.execPath, [resolve("node_modules/next/dist/bin/next"), ...nextArgs], {
  cwd: process.cwd(),
  env: {
    ...process.env,
    NODE_OPTIONS: nodeOptions,
    CTS_NODE_HEAP_MB: heapMb,
    CTS_DISABLE_DEV_MEMORY_RESTART: process.env.CTS_DISABLE_DEV_MEMORY_RESTART || "1",
    CTS_RUNTIME_BOOT_ID: runtimeBootId,
    CTS_RUNTIME_STARTED_AT: runtimeStartedAt,
  },
  stdio: "inherit",
})

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    if (!child.killed) child.kill(signal)
  })
}

child.once("error", (error) => {
  console.error(`[development-start] failed: ${error.message}`)
  process.exitCode = 1
})
child.once("exit", (code, signal) => {
  if (signal) {
    process.exitCode = signal === "SIGTERM" || signal === "SIGINT" ? 0 : 1
    return
  }
  process.exitCode = code ?? 1
})
