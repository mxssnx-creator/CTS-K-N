import { NextResponse } from "next/server"

export const dynamic = "force-dynamic"

/** This route used to report success without doing anything. */
export async function POST() {
  return NextResponse.json({ success: false, error: "Nothing was restored. Import a backup file with POST /api/settings/import." }, { status: 501 })
}
