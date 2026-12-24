/** @jest-environment node */
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { NextRequest } from "next/server"

jest.mock("nanoid", () => ({ nanoid: () => `backup-${Math.random()}` }))

import { GET, POST } from "@/app/api/backup/auto/route"
import { POST as CREATE_SET } from "@/app/api/preset-sets/route"
import { AutoBackupManager } from "@/lib/auto-backup"
import { parseSettingsBackup } from "@/lib/settings-backup"

const url = "http://localhost/api/backup/auto"
const post = (body: unknown) => POST(new NextRequest(url, { method: "POST", body: JSON.stringify(body) }))

describe("settings backups", () => {
  const directory = mkdtempSync(join(tmpdir(), "cts-backup-"))
  const previous = process.env.BACKUP_PATH
  beforeAll(() => { process.env.BACKUP_PATH = directory })
  afterAll(() => {
    if (previous === undefined) delete process.env.BACKUP_PATH
    else process.env.BACKUP_PATH = previous
    rmSync(directory, { recursive: true, force: true })
  })

  test("a backup holds the real records, can be downloaded and is importable", async () => {
    await CREATE_SET(new NextRequest(url, { method: "POST", body: JSON.stringify({ name: "Kept", indication_type: "rsi" }) }))
    const result = await (await post({ action: "backup" })).json()
    expect(result).toMatchObject({ success: true, records: { presetSets: 1 } })
    expect(statSync(join(directory, result.filename)).mode & 0o777).toBe(0o600)

    const listed = await (await GET(new NextRequest(url))).json()
    expect(listed.backups.map((backup: any) => backup.filename)).toEqual([result.filename])
    expect(listed.status).toMatchObject({ running: false, backupCount: 1 })

    const file = await (await GET(new NextRequest(`${url}?download=${result.filename}`))).json()
    expect(file.presetSets).toEqual([expect.objectContaining({ name: "Kept" })])
    expect(() => parseSettingsBackup(file)).not.toThrow()
  })

  test("only listed file names can be read and bad intervals are refused", async () => {
    writeFileSync(join(directory, "secret.json"), "{}")
    for (const name of ["secret.json", "../secret.json", "cts-settings-backup-/../secret.json"]) {
      expect((await GET(new NextRequest(`${url}?download=${encodeURIComponent(name)}`))).status).toBe(404)
    }
    for (const intervalHours of [0, -1, "x", 1e9]) expect((await post({ action: "start", intervalHours })).status).toBe(400)
  })

  test("keeps ten of its own files and leaves older formats alone", async () => {
    for (let index = 10; index < 25; index++) writeFileSync(join(directory, `cts-settings-backup-2026-01-${index}.json`), "{}")
    writeFileSync(join(directory, "backup-2025-01-01.json"), "{}")
    await new AutoBackupManager().performBackup()
    const names = readdirSync(directory)
    expect(names.filter((name) => name.startsWith("cts-settings-backup-"))).toHaveLength(10)
    expect(names).toContain("backup-2025-01-01.json")
  })

  test("a failed write is reported as a failure", async () => {
    jest.spyOn(console, "error").mockImplementation(() => undefined)
    writeFileSync(join(directory, "file"), "")
    process.env.BACKUP_PATH = join(directory, "file")
    await expect(new AutoBackupManager().performBackup()).resolves.toMatchObject({ success: false })
    process.env.BACKUP_PATH = directory
  })
})
