import { type NextRequest, NextResponse } from "next/server"
import {
  deletePresetConfigurationSet,
  getPresetConfigurationSet,
  PresetConfigurationSetInputError,
  updatePresetConfigurationSet,
} from "@/lib/preset-configuration-sets"

export const dynamic = "force-dynamic"

type Context = { params: Promise<{ id: string }> }

const notFound = () => NextResponse.json({ error: "Set not found" }, { status: 404 })

// GET /api/preset-sets/[id] - Get single configuration set
export async function GET(_request: NextRequest, { params }: Context) {
  try {
    const set = await getPresetConfigurationSet((await params).id)
    return set ? NextResponse.json(set) : notFound()
  } catch (error) {
    console.error("[v0] Failed to fetch preset set:", error)
    return NextResponse.json({ error: "Failed to fetch preset set" }, { status: 500 })
  }
}

// PUT /api/preset-sets/[id] - Update configuration set
export async function PUT(request: NextRequest, { params }: Context) {
  try {
    const set = await updatePresetConfigurationSet((await params).id, await request.json().catch(() => null))
    return set ? NextResponse.json(set) : notFound()
  } catch (error) {
    if (error instanceof PresetConfigurationSetInputError) {
      return NextResponse.json({ error: error.message }, { status: 400 })
    }
    console.error("[v0] Failed to update preset set:", error)
    return NextResponse.json({ error: "Failed to update preset set" }, { status: 500 })
  }
}

// DELETE /api/preset-sets/[id] - Delete configuration set
export async function DELETE(_request: NextRequest, { params }: Context) {
  try {
    return (await deletePresetConfigurationSet((await params).id)) ? NextResponse.json({ success: true }) : notFound()
  } catch (error) {
    console.error("[v0] Failed to delete preset set:", error)
    return NextResponse.json({ error: "Failed to delete preset set" }, { status: 500 })
  }
}
