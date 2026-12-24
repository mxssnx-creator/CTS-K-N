let mockId = 0
jest.mock("nanoid", () => ({ nanoid: () => `gen-${++mockId}` }))

import { execute, query, sql } from "@/lib/db"
import { parseSqlInsert, parseSqlStatement } from "@/lib/db-statement"
import { getRedisClient, initRedis } from "@/lib/redis-db"

describe("SQL subset parser", () => {
  test("reads positional and numbered parameters in statement order", () => {
    expect(parseSqlStatement("UPDATE t SET a = ?, b = 'x''y', c = NULL WHERE id = ? RETURNING *", [1, "r"])).toMatchObject({
      kind: "update",
      table: "t",
      assignments: [{ column: "a", value: 1 }, { column: "b", value: "x'y" }, { column: "c", value: null }],
      where: [[{ column: "id", op: "=", values: ["r"] }]],
    })
    expect(parseSqlStatement("SELECT * FROM t WHERE 1=1 AND a >= $2 LIMIT $1", [5, 2])).toMatchObject({
      limit: 5, where: [[{ op: "true" }, { column: "a", op: ">=", values: [2] }]],
    })
  })

  test.each([
    "SELECT a.* FROM a LEFT JOIN b ON a.id = b.id",
    "SELECT COUNT(*) FROM t",
    "UPDATE t SET n = n + 1 WHERE id = 'x'",
    "DELETE FROM t WHERE id = $3",
    "SELECT * FROM t WHERE a = ANY($1)",
    "DELETE FROM t WHERE (a = 1 OR b = 2) AND c = 3",
  ])("refuses what it cannot run: %s", (text) => {
    expect(parseSqlStatement(text, ["p"])).toBeNull()
  })

  test("INSERT maps literals and parameters to their own columns", () => {
    expect(parseSqlInsert("INSERT INTO t (a, b, c, d) VALUES (?, true, ?, NULL)", ["x", "y"])).toMatchObject({
      columns: ["a", "b", "c", "d"], values: ["x", true, "y", null],
    })
  })
})

describe("SQL shim over Redis", () => {
  const client = () => getRedisClient() as any
  beforeAll(() => initRedis())
  beforeEach(() => { jest.spyOn(console, "warn").mockImplementation(() => undefined) })
  afterEach(() => jest.restoreAllMocks())

  test("UPDATE changes the matching rows only and returns them", async () => {
    await execute("INSERT INTO shim_u (id, name, active, note) VALUES (?, ?, ?, ?)", ["1", "one", true, "n"])
    await execute("INSERT INTO shim_u (id, name, active) VALUES (?, ?, ?)", ["2", "two", true])
    const rows = await sql`UPDATE shim_u SET name = ${"uno"}, active = ${false}, note = ${null} WHERE id = ${"1"} RETURNING *`
    expect(rows).toEqual([{ id: "1", name: "uno", active: "false", created_at: expect.any(String) }])
    expect(await query("SELECT * FROM shim_u ORDER BY id")).toEqual([
      { id: "1", name: "uno", active: "false", created_at: expect.any(String) },
      { id: "2", name: "two", active: "true", created_at: expect.any(String) },
    ])
    expect((await execute("UPDATE shim_u SET name = ? WHERE id = ?", ["x", "missing"])).rowCount).toBe(0)
  })

  test("an undefined value leaves the stored field alone", async () => {
    await execute("INSERT INTO shim_p (id, name, size) VALUES (?, ?, ?)", ["1", "one", 3])
    await sql`UPDATE shim_p SET name = ${undefined}, size = ${4} WHERE id = ${"1"}`
    expect(await query("SELECT * FROM shim_p WHERE id = ?", ["1"])).toEqual([{ id: "1", name: "one", size: "4", created_at: expect.any(String) }])
  })

  test("DELETE removes the row and its index entry", async () => {
    await execute("INSERT INTO shim_d (id, name) VALUES (?, ?)", ["1", "one"])
    expect((await execute("DELETE FROM shim_d WHERE id = ?", ["1"])).rowCount).toBe(1)
    expect(await client().exists("shim_d:1")).toBe(0)
    expect(await client().smembers("shim_d")).toEqual([])
  })

  test("SELECT filters by column, orders numerically and applies the limit", async () => {
    for (const [id, owner, pf, active] of [["a", "p1", 1.5, true], ["b", "p1", 10.2, true], ["c", "p1", 9, false], ["d", "p2", 99, true]] as const) {
      await execute("INSERT INTO shim_s (id, owner, pf, active) VALUES (?, ?, ?, ?)", [id, owner, pf, active])
    }
    const rows = await query("SELECT * FROM shim_s WHERE owner = ? AND active = 1 ORDER BY pf DESC LIMIT 10", ["p1"])
    expect(rows.map((row) => row.id)).toEqual(["b", "a"])
    expect((await query("SELECT id FROM shim_s WHERE pf IN (9, 99) ORDER BY pf")).map((row) => row.id)).toEqual(["c", "d"])
  })

  test("ON CONFLICT keeps one row per key", async () => {
    const write = (pf: number) => sql`
      INSERT INTO shim_c (owner, config, pf) VALUES (${"p"}, ${"c:1"}, ${pf})
      ON CONFLICT (owner, config) DO UPDATE SET pf = EXCLUDED.pf`
    await write(1)
    await write(2)
    expect(await query("SELECT * FROM shim_c")).toEqual([expect.objectContaining({ pf: "2" })])
    await execute("INSERT OR IGNORE INTO shim_c (id, pf) VALUES (?, ?)", ["p:c%3A1", 7])
    expect((await query("SELECT * FROM shim_c"))[0].pf).toBe("2")
  })

  test("never touches natively stored records and does not claim it did", async () => {
    await client().hset("connection:shim-x", { id: "shim-x", is_live_trade: "1" })
    await client().sadd("connections", "shim-x")
    for (const text of [
      "UPDATE exchange_connections SET is_live_trade = FALSE",
      "UPDATE trade_engine_state SET status = 'stopped'",
      "DELETE FROM connections",
      "DELETE FROM positions WHERE id = 'x'",
    ]) expect((await execute(text)).rowCount).toBe(0)
    expect((await client().hgetall("connection:shim-x")).is_live_trade).toBe("1")
  })
})
