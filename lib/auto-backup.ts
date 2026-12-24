import { promises as fs } from "node:fs"
import * as path from "node:path"

import { listPresetConfigurationSets } from "@/lib/preset-configuration-sets"
import { query } from "@/lib/db"
import { parsePresetRow } from "@/lib/preset-rows"
import { getAllConnections, getAppSettings, initRedis } from "@/lib/redis-db"
import { buildSettingsBackup } from "@/lib/settings-backup"

const BACKUP_FILE = /^(cts-settings-)?backup-[\dTZ-]+\.json$/
const OWN_BACKUP_FILE = /^cts-settings-backup-[\dTZ-]+\.json$/
const KEEP_BACKUPS = 10

export const BACKUP_INTERVAL_HOURS = { min: 1, max: 168, default: 6 } as const

export interface BackupResult {
  success: boolean
  filename?: string
  size?: number
  records?: { settings: number; connections: number; presets: number; presetSets: number }
  error?: string
}

/**
 * Scheduled configuration backups: application settings, connections (without
 * credentials), presets and preset sets, in the document that
 * `/api/settings/import` accepts. The complete Redis state (positions, history,
 * credentials) is covered by `scripts/backup-local-redis.mjs`.
 */
export class AutoBackupManager {
  private backupInterval?: NodeJS.Timeout
  private running?: Promise<BackupResult>
  private lastResult: (BackupResult & { at: string }) | null = null
  readonly backupPath = process.env.BACKUP_PATH || "/tmp/backups"

  /** Returns false when the schedule is already running. */
  start(intervalHours: number = BACKUP_INTERVAL_HOURS.default): boolean {
    if (this.backupInterval) return false
    if (
      !Number.isFinite(intervalHours)
      || intervalHours < BACKUP_INTERVAL_HOURS.min
      || intervalHours > BACKUP_INTERVAL_HOURS.max
    ) {
      throw new RangeError(`The interval must be ${BACKUP_INTERVAL_HOURS.min} to ${BACKUP_INTERVAL_HOURS.max} hours`)
    }
    // performBackup reports failures in its result and never rejects.
    void this.performBackup()
    this.backupInterval = setInterval(() => void this.performBackup(), intervalHours * 60 * 60 * 1000)
    this.backupInterval.unref?.()
    return true
  }

  stop() {
    if (this.backupInterval) clearInterval(this.backupInterval)
    this.backupInterval = undefined
  }

  /** Overlapping requests share the backup that is already being written. */
  performBackup(): Promise<BackupResult> {
    this.running ??= this.writeBackup().finally(() => { this.running = undefined })
    return this.running
  }

  private async writeBackup(): Promise<BackupResult> {
    let result: BackupResult
    try {
      await initRedis()
      const [settings, connections, presetRows, presetSets] = await Promise.all([
        getAppSettings({ bypassCache: true }),
        getAllConnections(),
        query("SELECT * FROM presets ORDER BY created_at"),
        listPresetConfigurationSets(),
      ])
      const presets = presetRows.map(parsePresetRow)
      const document = { ...buildSettingsBackup(settings || {}, connections || []), presets, presetSets }
      const body = JSON.stringify(document, null, 2)
      const filename = `cts-settings-backup-${document.exportedAt.replace(/[:.]/g, "-")}.json`
      const target = path.join(this.backupPath, filename)

      await fs.mkdir(this.backupPath, { recursive: true, mode: 0o700 })
      // A crash while writing must not leave a truncated file that looks complete.
      await fs.writeFile(`${target}.partial`, body, { mode: 0o600 })
      await fs.rename(`${target}.partial`, target)

      result = {
        success: true,
        filename,
        size: Buffer.byteLength(body),
        records: {
          settings: Object.keys(document.settings).length,
          connections: document.connections.length,
          presets: presets.length,
          presetSets: presetSets.length,
        },
      }
      await this.cleanOldBackups()
    } catch (error) {
      console.error("[v0] Settings backup failed:", error)
      result = { success: false, error: error instanceof Error ? error.message : "Unknown error" }
    }
    this.lastResult = { ...result, at: new Date().toISOString() }
    return result
  }

  private async cleanOldBackups() {
    const expired = (await this.listBackups()).filter((file) => OWN_BACKUP_FILE.test(file.filename)).slice(KEEP_BACKUPS)
    await Promise.all(expired.map((file) =>
      fs.unlink(path.join(this.backupPath, file.filename)).catch((error) => {
        console.warn(`[v0] Could not remove old backup ${file.filename}:`, error)
      })))
  }

  /** Newest first. */
  async listBackups(): Promise<Array<{ filename: string; size: number; created: Date }>> {
    const names = await fs.readdir(this.backupPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [] as string[]
      throw error
    })
    const files = await Promise.all(names.filter((name) => BACKUP_FILE.test(name)).map(async (filename) => {
      const stats = await fs.stat(path.join(this.backupPath, filename)).catch(() => null)
      return stats ? { filename, size: stats.size, created: stats.mtime } : null
    }))
    return files
      .filter((file) => file !== null)
      .sort((a, b) => b.created.getTime() - a.created.getTime() || b.filename.localeCompare(a.filename))
  }

  /** The file's text, or null for a name that is not one of the listed backups. */
  async readBackup(filename: string): Promise<string | null> {
    if (!BACKUP_FILE.test(filename)) return null
    return fs.readFile(path.join(this.backupPath, filename), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null
      throw error
    })
  }

  getStatus() {
    return { running: this.backupInterval !== undefined, backupPath: this.backupPath, lastResult: this.lastResult }
  }
}

let autoBackupManager: AutoBackupManager | null = null

export function getAutoBackupManager(): AutoBackupManager {
  autoBackupManager ??= new AutoBackupManager()
  return autoBackupManager
}
