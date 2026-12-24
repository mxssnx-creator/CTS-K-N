import {
  buildSettingsBackup,
  importedConnectionPatch,
  parseSettingsBackup,
} from "@/lib/settings-backup"

describe("settings backup", () => {
  it("round-trips one canonical JSON format without exporting credentials", () => {
    const backup = buildSettingsBackup(
      { theme: "blackwhiteblue", nested: { apiSecret: "never-export" } },
      [{
        id: "bingx-x02",
        exchange: "bingx",
        name: "Prod-VST",
        api_key: "key-value",
        api_secret: "secret-value",
        connection_settings: { max_concurrent_trades: 7, passphrase: "hidden" },
        last_test_status: "success",
      }],
      "2026-08-11T10:00:00.000Z",
    )

    expect(JSON.stringify(backup)).not.toContain("never-export")
    expect(JSON.stringify(backup)).not.toContain("key-value")
    expect(JSON.stringify(backup)).not.toContain("secret-value")
    expect(JSON.stringify(backup)).not.toContain("hidden")
    expect(backup.connections[0].last_test_status).toBeUndefined()
    expect(parseSettingsBackup(backup)).toEqual(backup)
  })

  it("preserves connection identity and rejects secret/runtime writes on import", () => {
    expect(importedConnectionPatch({
      id: "immutable",
      exchange: "bingx",
      name: "Updated",
      api_key: "blocked",
      last_test_balance: 12,
      margin_type: "isolated",
    })).toEqual({ name: "Updated", margin_type: "isolated" })
  })

  it("never switches trading on through an import", () => {
    const backup = buildSettingsBackup({}, [{
      id: "c1",
      name: "Main",
      is_live_trade: "1",
      live_trade_requested: "1",
      live_trade_enabled: true,
      is_preset_trade: true,
      signal_trade_requested: true,
      is_enabled: "1",
      is_enabled_dashboard: "1",
      is_active_inserted: "1",
      paused_by_global: "1",
      state_switch_version: "9",
      live_volume_factor: 2,
      signal_trade_volume_factor: 1.5,
      active_symbols: ["BTC-USDT"],
    }])
    expect(importedConnectionPatch(backup.connections[0])).toEqual({
      name: "Main", live_volume_factor: 2, signal_trade_volume_factor: 1.5, active_symbols: ["BTC-USDT"],
    })
  })

  it("rejects arbitrary JSON", () => {
    expect(() => parseSettingsBackup({ settings: {} })).toThrow("Unsupported")
  })
})
