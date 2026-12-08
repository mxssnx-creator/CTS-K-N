import {
  classifyStrategyExecutionFamily,
  isStrategySetExecutionEnabled,
  hasAnyStrategyExecutionVariantEnabled,
  isStrategyExecutionFamilyEnabled,
  normalizeStrategyExecutionPolicy,
} from "@/lib/strategy-execution-policy"

describe("strategy execution family policy", () => {
  test("defaults every family on except DCA (off by default) and ignores the retired -only aliases", () => {
    expect(normalizeStrategyExecutionPolicy({ blockOnly: true, variantBlockOnly: true })).toEqual({
      normalEnabled: true,
      axisEnabled: true,
      trailingEnabled: true,
      blockEnabled: true,
      dcaEnabled: false,
      signalEnabled: true,
    })
    expect(normalizeStrategyExecutionPolicy({ variantDcaEnabled: true })).toMatchObject({
      dcaEnabled: true,
      normalEnabled: true,
    })
    expect(normalizeStrategyExecutionPolicy({ variantDcaEnabled: false })).toMatchObject({
      dcaEnabled: false,
      normalEnabled: true,
    })
  })

  test("classifies independent main families", () => {
    expect(classifyStrategyExecutionFamily({ variant: "default" })).toBe("normal")
    expect(classifyStrategyExecutionFamily({ variant: "trailing" })).toBe("trailing")
    expect(classifyStrategyExecutionFamily({ variant: "default", trailingProfile: { mode: "fixed" } })).toBe("trailing")
    expect(classifyStrategyExecutionFamily({ variant: "block" })).toBe("block")
    expect(classifyStrategyExecutionFamily({ variant: "dca" })).toBe("dca")
    expect(classifyStrategyExecutionFamily({ indicationType: "signal", variant: "block" })).toBe("signal")
    expect(classifyStrategyExecutionFamily({ variant: "default", axisWindows: { direction: "long" }, posCountsVolumeRatio: 0.1 })).toBe("axis")
  })

  test("all families off is a physical-dispatch stop while evaluation can continue", () => {
    const policy = normalizeStrategyExecutionPolicy({
      normalEnabled: false,
      axisEnabled: false,
      trailingEnabled: false,
      blockEnabled: false,
      dcaEnabled: false,
    })
    expect(hasAnyStrategyExecutionVariantEnabled(policy)).toBe(false)
    expect(isStrategyExecutionFamilyEnabled("normal", policy)).toBe(false)
    expect(isStrategyExecutionFamilyEnabled("trailing", policy)).toBe(false)
    expect(isStrategyExecutionFamilyEnabled("block", policy)).toBe(false)
    expect(isStrategyExecutionFamilyEnabled("dca", policy)).toBe(false)
    expect(isStrategyExecutionFamilyEnabled("signal", policy)).toBe(true)
  })

  test("switching every other family off dispatches Block and the independent Signal lane only", () => {
    const policy = normalizeStrategyExecutionPolicy({
      normalEnabled: false,
      axisEnabled: false,
      trailingEnabled: false,
      blockEnabled: true,
      dcaEnabled: false,
    })
    expect(hasAnyStrategyExecutionVariantEnabled(policy)).toBe(true)
    expect(isStrategyExecutionFamilyEnabled("normal", policy)).toBe(false)
    expect(isStrategyExecutionFamilyEnabled("trailing", policy)).toBe(false)
    expect(isStrategyExecutionFamilyEnabled("axis", policy)).toBe(false)
    expect(isStrategyExecutionFamilyEnabled("dca", policy)).toBe(false)
    expect(isStrategyExecutionFamilyEnabled("block", policy)).toBe(true)
    expect(isStrategyExecutionFamilyEnabled("signal", policy)).toBe(true)
  })
})

describe("shared trailing switch resolver", () => {
  const { resolveTrailingSwitch } = jest.requireActual("@/lib/strategy-execution-policy")
  test("prefers variantTrailingEnabled over strategyBaseTrailingEnabled and honours string false/0", () => {
    const cases: Array<[Record<string, unknown>, boolean]> = [
      [{ variantTrailingEnabled: "false", strategyBaseTrailingEnabled: "true" }, false],
      [{ variantTrailingEnabled: "true", strategyBaseTrailingEnabled: "false" }, true],
      [{ strategyBaseTrailingEnabled: "0" }, false],
      [{ strategyBaseTrailingEnabled: "1", variant_trailing: "false" }, true],
      [{ variant_trailing: "false" }, false],
      [{}, true],
    ]
    for (const [settings, expected] of cases) {
      expect(resolveTrailingSwitch(settings, true)).toBe(expected)
      expect(normalizeStrategyExecutionPolicy(settings).trailingEnabled).toBe(expected)
    }
  })

  test("signalEnabled is the master switch for the independent Signal lane", () => {
    const signalRow = { variant: "default", indicationType: "signal", signalRisk: { sourceId: "bitfinex" } }
    const mainRow = { variant: "default", indicationType: "main" }
    const axisRow = { variant: "default", indicationType: "main", axisWindows: { direction: "long", last: 1 }, posCountsVolumeRatio: 1 }
    expect(normalizeStrategyExecutionPolicy({})).toMatchObject({ signalEnabled: true })
    expect(normalizeStrategyExecutionPolicy({ signalEnabled: false })).toMatchObject({ signalEnabled: false })
    expect(normalizeStrategyExecutionPolicy({ signal_enabled: "false" })).toMatchObject({ signalEnabled: false })

    const signalOff = normalizeStrategyExecutionPolicy({ signalEnabled: false, normalEnabled: false, trailingEnabled: false })
    expect(isStrategySetExecutionEnabled(signalRow, signalOff)).toBe(false)
    expect(isStrategySetExecutionEnabled(mainRow, signalOff)).toBe(false)
    expect(isStrategyExecutionFamilyEnabled("signal", signalOff)).toBe(false)
    expect(isStrategySetExecutionEnabled(axisRow, signalOff)).toBe(true)

    const signalOn = normalizeStrategyExecutionPolicy({ normalEnabled: false, trailingEnabled: false })
    expect(isStrategySetExecutionEnabled(signalRow, signalOn)).toBe(true)
  })
})
