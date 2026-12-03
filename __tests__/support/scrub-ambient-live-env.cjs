/**
 * Unit suites never inherit live-trading capability or exchange credentials from the shell they run in.
 *
 * A developer or operator shell may export exchange keys and live-order switches (FORCE_LIVE,
 * ALLOW_LIVE_ORDER_PLACEMENT, BINGX_API_KEY, ...). Left in place they leak into suites that assert the behaviour
 * of an EMPTY environment: "FORCE_SIMULATED wins", "an empty API key is invalid", "a paper process stays offline"
 * all failed on such a shell although the code was right. Every suite that needs one of these sets it itself, so the
 * clean environment CI runs in is the one the suites were written for. Nothing is printed and nothing is stored.
 */
const exact = [
  "FORCE_LIVE",
  "ALLOW_LIVE_ORDER_PLACEMENT",
  "LIVE_ORDER_CONNECTION_IDS",
  "BINGX_X01_MAINNET_LIVE",
  "CTS_LIVE_TRADING_CONFIGURED",
  "ALLOW_INLINE_REDIS_LIVE_TRADING",
  "ALLOW_PROD_INLINE_REDIS",
]
const credential = /^(BINGX|BYBIT|BINANCE|OKX|BITGET|KUCOIN|MEXC|GATEIO|HUOBI|PIONEX|ORANGEX)_(API_KEY|API_SECRET|SECRET_KEY|PASSPHRASE)$/
for (const name of Object.keys(process.env)) {
  if (exact.includes(name) || credential.test(name)) delete process.env[name]
}
