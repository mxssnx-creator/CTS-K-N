import { NextResponse } from "next/server"
import { getAutoBackupManager } from "@/lib/auto-backup"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/** Writes a settings backup now; the same files as `/api/backup/auto`. */
export async function POST() {
  const result = await getAutoBackupManager().performBackup()
  return NextResponse.json(result, { status: result.success ? 200 : 500 })
}
