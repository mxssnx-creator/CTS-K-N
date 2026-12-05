/**
 * A long prehistoric range produces indication batches of hundreds of thousands of rows. The result list keeps only
 * its newest entries, so a batch must be bounded before it becomes call arguments: the unbounded call overflowed the
 * stack and silently dropped whole geometry groups of indications.
 */
import { initRedis, getRedisClient } from "@/lib/redis-db"
import { IndicationConfigManager } from "@/lib/indication-config-manager"

const rows = (count: number) => Array.from({ length: count }, (_, index) => ({
  timestamp: 1_700_000_000_000 + index, symbol: "BTCUSDT", value: index, signal: index % 2 ? "buy" : "sell",
})) as any[]

describe("indication result batches", () => {
  it.each([undefined, "scope-a"])("accepts a 400,000 row batch and keeps the newest 250 (dedupe=%s)", async (scope) => {
    await initRedis()
    const manager = new IndicationConfigManager(`large-batch-${scope ?? "plain"}`)
    const accepted = await manager.addResults("cfg-1", rows(400_000), scope)
    expect(accepted).toBe(400_000)
    const stored = await manager.getResults("cfg-1", 1_000)
    expect(stored.length).toBeLessThanOrEqual(250)
    expect(stored[0].value).toBe(399_999)
    if (scope) expect(await manager.addResults("cfg-1", rows(400_000), scope)).toBe(0)
  })
})
afterAll(async () => { await getRedisClient().close?.() })
