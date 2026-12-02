/**
 * Next.js instrumentation hook — the deterministic, once-per-process server
 * boot entry point. `register()` runs a single time when each server process
 * starts, BEFORE any request is handled.
 *
 * Edge compilation of this file must stay empty of the trade-engine graph.
 * A static import of `lib/error-handler` pulled Redis, the engine, and every
 * Node built-in into the Edge instrumentation bundle. Turbopack then rebuilt
 * that graph on dev compiles, stalled the event loop, and exhausted a 4GB
 * host during Historic. Node boot lives in `instrumentation.node.ts`.
 *
 * Only skip the Edge runtime. In `next start` / OpenNext production workers
 * `NEXT_RUNTIME` can be undefined during instrumentation registration, while
 * the runtime is still a normal Node-compatible server process. Requiring the
 * value to be exactly "nodejs" skipped deterministic boot in production.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === "edge") return
  const { registerNodeInstrumentation } = await import("./instrumentation.node")
  await registerNodeInstrumentation()
}
