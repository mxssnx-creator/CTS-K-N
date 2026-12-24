import { type NextRequest, NextResponse } from "next/server"
import { getAutoBackupManager } from "@/lib/auto-backup"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(request: NextRequest) {
  const filename = request.nextUrl.searchParams.get("backup_id") || ""
  if (!filename) return NextResponse.json({ error: "Backup ID is required" }, { status: 400 })
  try {
    const body = await getAutoBackupManager().readBackup(filename)
    if (body === null) return NextResponse.json({ error: "Backup not found" }, { status: 404 })
    return new NextResponse(body, {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        "Content-Disposition": `attachment; filename="${filename}"`,
      },
    })
  } catch (error) {
    console.error("[v0] Failed to download backup:", error)
    return NextResponse.json({ error: "Failed to download backup" }, { status: 500 })
  }
}
