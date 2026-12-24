import { NextResponse } from "next/server"

export const dynamic = "force-dynamic"

/** This route used to report success without doing anything. */
export async function DELETE() {
  return NextResponse.json({ success: false, error: "Nothing was deleted. Backups are kept on the server; the ten newest are retained." }, { status: 501 })
}
