import { BinanceConnector } from "@/lib/exchange-connectors/binance-connector"
import { OKXConnector } from "@/lib/exchange-connectors/okx-connector"
import { setupLiveOrderMarginAndLeverage } from "@/lib/live-order-service"

jest.mock("nanoid", () => ({ nanoid: () => "test-id" }))

const reply = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), {
  status,
  headers: { "content-type": "application/json" },
})

const binance = () => new BinanceConnector({ apiKey: "k", apiSecret: "s", isTestnet: true, apiType: "perpetual_futures" })
const okx = (extra: Record<string, unknown> = {}) => new OKXConnector({
  apiKey: "k", apiSecret: "s", apiPassphrase: "p", isTestnet: true, apiType: "perpetual_futures", marginType: "cross", ...extra,
} as any)

let fetchMock: jest.SpyInstance
beforeEach(() => { fetchMock = jest.spyOn(global, "fetch") })
afterEach(() => jest.restoreAllMocks())

const request = (index: number) => {
  const [url, init] = fetchMock.mock.calls[index] as [string, RequestInit]
  return { url: new URL(String(url)), init, body: init?.body ? JSON.parse(String(init.body)) : undefined }
}

describe("Binance connector", () => {
  test("closes a one-way long with a reduce-only sell", async () => {
    fetchMock
      .mockResolvedValueOnce(reply([{ symbol: "BTCUSDT", positionSide: "BOTH", positionAmt: "0.5" }]))
      .mockResolvedValueOnce(reply({ orderId: 1 }))
    await expect(binance().closePosition("BTCUSDT")).resolves.toEqual({ success: true })
    const { url } = request(1)
    expect(url.searchParams.get("side")).toBe("SELL")
    expect(url.searchParams.get("quantity")).toBe("0.5")
    expect(url.searchParams.get("reduceOnly")).toBe("true")
  })

  test("closes the requested hedge leg, not the first row", async () => {
    fetchMock
      .mockResolvedValueOnce(reply([
        { positionSide: "BOTH", positionAmt: "0" },
        { positionSide: "LONG", positionAmt: "0.5" },
        { positionSide: "SHORT", positionAmt: "-0.2" },
      ]))
      .mockResolvedValueOnce(reply({ orderId: 2 }))
    await binance().closePosition("BTCUSDT", "short")
    const { url } = request(1)
    expect(url.searchParams.get("side")).toBe("BUY")
    expect(url.searchParams.get("quantity")).toBe("0.2")
    expect(url.searchParams.get("positionSide")).toBe("SHORT")
  })

  test("sends nothing when only empty rows exist", async () => {
    fetchMock.mockResolvedValueOnce(reply([{ positionSide: "BOTH", positionAmt: "0" }]))
    await expect(binance().closePosition("BTCUSDT")).resolves.toMatchObject({ success: false })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  test("recognises the venue's success replies", async () => {
    const connector = binance()
    fetchMock.mockResolvedValueOnce(reply({ orderId: 7, status: "CANCELED" }))
    await expect(connector.cancelOrder("BTCUSDT", "7")).resolves.toEqual({ success: true })
    fetchMock.mockResolvedValueOnce(reply({ leverage: 5, symbol: "BTCUSDT" }))
    await expect(connector.setLeverage("BTCUSDT", 5)).resolves.toEqual({ success: true })
    fetchMock.mockResolvedValueOnce(reply({ code: 200, msg: "success" }))
    await expect(connector.setMarginType("BTCUSDT", "cross")).resolves.toEqual({ success: true })
    fetchMock.mockResolvedValueOnce(reply({ code: -4046, msg: "No need to change margin type." }, 400))
    await expect(connector.setMarginType("BTCUSDT", "cross")).resolves.toEqual({ success: true })
    fetchMock.mockResolvedValueOnce(reply({ code: -4059, msg: "No need to change position side." }, 400))
    await expect(connector.setPositionMode(true)).resolves.toEqual({ success: true })
    fetchMock.mockResolvedValueOnce(reply({ code: -2011, msg: "Unknown order sent." }, 400))
    await expect(connector.cancelOrder("BTCUSDT", "7")).resolves.toMatchObject({ success: false })
  })

  test("a failed positions request is not reported as an empty account", async () => {
    const connector = binance()
    fetchMock.mockResolvedValueOnce(reply({ code: -1021, msg: "Timestamp" }, 400))
    await expect(connector.getPositions()).resolves.toEqual([])
    expect(connector.getLastPositionsSnapshotStatus().ok).toBe(false)
    fetchMock.mockResolvedValueOnce(reply([]))
    await connector.getPositions()
    expect(connector.getLastPositionsSnapshotStatus().ok).toBe(true)
  })
})

describe("OKX connector", () => {
  const header = (index: number, name: string) => (request(index).init.headers as Record<string, string>)[name]

  test("a testnet connection always marks its requests as demo trading", async () => {
    fetchMock.mockImplementation(async () => reply({ code: "0", data: [{ ordId: "1", sCode: "0" }] }))
    const demo = okx()
    await demo.placeOrder("BTC-USDT-SWAP", "buy", 1, undefined, "market")
    await demo.cancelOrder("BTCUSDT", "1")
    await demo.getPositions()
    expect([0, 1, 2].map((index) => header(index, "x-simulated-trading"))).toEqual(["1", "1", "1"])
    await okx({ isTestnet: false }).getPositions()
    expect(header(3, "x-simulated-trading")).toBeUndefined()
  })

  test("flattens a net long through the close endpoint", async () => {
    fetchMock
      .mockResolvedValueOnce(reply({ code: "0", data: [{ posSide: "net", pos: "3", mgnMode: "isolated" }] }))
      .mockResolvedValueOnce(reply({ code: "0", data: [{}] }))
    await expect(okx().closePosition("BTCUSDT")).resolves.toEqual({ success: true })
    expect(request(0).url.searchParams.get("instId")).toBe("BTC-USDT-SWAP")
    expect(request(1).url.pathname).toBe("/api/v5/trade/close-position")
    expect(request(1).body).toEqual({ instId: "BTC-USDT-SWAP", mgnMode: "isolated" })
  })

  test("closes the requested hedge leg", async () => {
    fetchMock
      .mockResolvedValueOnce(reply({ code: "0", data: [
        { posSide: "long", pos: "3", mgnMode: "cross" }, { posSide: "short", pos: "2", mgnMode: "cross" },
      ] }))
      .mockResolvedValueOnce(reply({ code: "0", data: [{}] }))
    await okx().closePosition("BTC-USDT-SWAP", "short")
    expect(request(1).body).toMatchObject({ posSide: "short" })
  })

  test("a per-order cancel error is a failure", async () => {
    fetchMock.mockResolvedValueOnce(reply({ code: "1", data: [{ sCode: "51400", sMsg: "Order does not exist" }] }))
    await expect(okx().cancelOrder("BTCUSDT", "9")).resolves.toMatchObject({
      success: false, error: expect.stringContaining("Order does not exist"),
    })
  })

  test("leverage carries the margin mode the venue requires", async () => {
    fetchMock.mockImplementation(async () => reply({ code: "0", data: [{}] }))
    await expect(okx().setLeverage("BTCUSDT", 4)).resolves.toEqual({ success: true })
    expect(request(0).body).toEqual({ instId: "BTC-USDT-SWAP", lever: "4", mgnMode: "cross" })
    await okx({ marginType: "isolated", positionMode: "hedge" }).setLeverage("BTCUSDT", 4)
    expect([request(1).body.posSide, request(2).body.posSide]).toEqual(["long", "short"])
  })

  test("refuses an order whose size could be coins instead of contracts", async () => {
    await expect(okx().placeOrder("BTCUSDT", "buy", 0.01, undefined, "market")).resolves.toMatchObject({
      success: false, error: expect.stringContaining("contracts"),
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe("exchanges without a stop-loss order", () => {
  test.each([["Binance", binance], ["OKX", okx]])("%s: no stop is sent as a limit and no entry is prepared", async (_name, create) => {
    const connector = create()
    await expect(connector.placeStopOrder("BTC-USDT-SWAP", "sell", 1, 90, "stop_loss")).resolves.toMatchObject({ success: false })
    await expect(setupLiveOrderMarginAndLeverage(connector, "BTCUSDT", { marginType: "cross", leverage: 3 }))
      .rejects.toMatchObject({ mode: "live_protection_capability_missing" })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
