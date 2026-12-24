import { type NextRequest, NextResponse } from "next/server"

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"])

/**
 * A page on another website must not be able to start engines, switch live
 * trading or change settings through the browser of someone who can reach this
 * app. Browsers mark such requests with `Sec-Fetch-Site: cross-site`; the
 * dashboard's own calls are same-origin, and servers, schedulers and scripts do
 * not send the header, so none of them reach this function.
 */
export function middleware(request: NextRequest) {
  if (READ_METHODS.has(request.method)) return NextResponse.next()
  return NextResponse.json({ success: false, error: "Cross-site requests are not accepted" }, { status: 403 })
}

export const config = {
  matcher: [{
    source: "/api/:path*",
    has: [{ type: "header", key: "sec-fetch-site", value: "cross-site" }],
  }],
}
