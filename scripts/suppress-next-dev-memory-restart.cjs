"use strict"

// Next.js dev calls process.exit(77) after every request once used heap
// exceeds 80% of the V8 limit. On a 4GB host that restart throws away a
// half-finished prehistoric scan and the replacement process OOMs. The
// engine already collects at CTS_NODE_HEAP_MB; keep the process up.
if (process.env.CTS_DISABLE_DEV_MEMORY_RESTART === "1" && !process.exit.__ctsSuppressRestart) {
  const exit = process.exit.bind(process)
  const wrapped = function ctsExit(code) {
    if (code === 77) {
      console.warn("[cts] suppressed Next.js dev restart (exit 77)")
      return
    }
    return exit(code)
  }
  wrapped.__ctsSuppressRestart = true
  process.exit = wrapped
}
