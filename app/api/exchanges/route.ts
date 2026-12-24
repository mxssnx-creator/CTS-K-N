import { NextResponse } from "next/server"
import { EXCHANGE_API_TYPES } from "@/lib/connection-predefinitions"

export const dynamic = "force-dynamic"

const DISPLAY_NAMES: Record<string, string> = {
  bingx: "BingX", okx: "OKX", gateio: "Gate.io", kucoin: "KuCoin", mexc: "MEXC", orangex: "OrangeX", instaforex: "InstaForex",
}

/** The exchanges a connection can be created for, from the connection catalogue. */
export async function GET() {
  const exchanges = Object.entries(EXCHANGE_API_TYPES).map(([name, apiTypes]) => ({
    id: name,
    name,
    display_name: DISPLAY_NAMES[name] ?? `${name[0].toUpperCase()}${name.slice(1)}`,
    is_active: true,
    supports_spot: apiTypes.includes("spot"),
    supports_futures: apiTypes.some((type) => /futures|perpetual|contract|swap|inverse|unified/.test(type)),
    supports_margin: apiTypes.includes("margin"),
    api_types: apiTypes,
  }))
  return NextResponse.json(exchanges.sort((a, b) => a.display_name.localeCompare(b.display_name)))
}
