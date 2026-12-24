import { NextResponse, type NextRequest } from "next/server"
import { BACKUP_INTERVAL_HOURS, getAutoBackupManager } from "@/lib/auto-backup"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const failure = (error: unknown) => NextResponse.json(
  { success: false, error: error instanceof Error ? error.message : "Backup action failed" },
  { status: error instanceof RangeError ? 400 : 500 },
)

/**
 * GET /api/backup/auto
 * Status and list of backups; `?download=<filename>` returns one file.
 */
export async function GET(request: NextRequest) {
  try {
    const manager = getAutoBackupManager()
    const download = request.nextUrl.searchParams.get("download")
    if (download !== null) {
      const body = await manager.readBackup(download)
      if (body === null) return NextResponse.json({ success: false, error: "Backup not found" }, { status: 404 })
      return new NextResponse(body, {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
          "Content-Disposition": `attachment; filename="${download}"`,
        },
      })
    }

    const backups = await manager.listBackups()
    return NextResponse.json({
      success: true,
      status: { ...manager.getStatus(), backupCount: backups.length },
      backups: backups.map((backup) => ({
        filename: backup.filename,
        size: backup.size,
        sizeKB: (backup.size / 1024).toFixed(2),
        created: backup.created.toISOString(),
      })),
    })
  } catch (error) {
    return failure(error)
  }
}

/**
 * POST /api/backup/auto
 * Start/stop auto-backup or trigger manual backup
 */
export async function POST(request: NextRequest) {
  try {
    const { action, intervalHours } = (await request.json().catch(() => null)) || {}
    const manager = getAutoBackupManager()

    switch (action) {
      case "start": {
        const hours = Number(intervalHours ?? BACKUP_INTERVAL_HOURS.default)
        const started = manager.start(hours)
        return NextResponse.json({
          success: true,
          message: started ? `Auto-backup started (interval: ${hours} hours)` : "Auto-backup is already running",
        })
      }

      case "stop":
        manager.stop()
        return NextResponse.json({ success: true, message: "Auto-backup stopped" })

      case "backup": {
        const result = await manager.performBackup()
        return NextResponse.json(result, { status: result.success ? 200 : 500 })
      }

      default:
        return NextResponse.json(
          { success: false, error: "Invalid action. Use: start, stop, or backup" },
          { status: 400 },
        )
    }
  } catch (error) {
    return failure(error)
  }
}
