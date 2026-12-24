# Full audit — 24 Dec 2026

Base `5b0ccbd`, branch `claude/confident-hawking-15arbi`. No exchange key was used, no order was sent and nothing was deployed.

## Fixed: money and safety

- **Emergency stop** reported success without switching trading off. It now disables live, preset and signal switches, Direct-Trade and the engines, and answers 500 when any part fails.
- **`fix-testnet` and `fix-testnet-database`** removed: open routes that switched every connection from testnet to mainnet. Nothing called them. `auto-setup` and `demo-setup` no longer force mainnet.
- **Settings import** never switches trading or a connection on.
- **OKX** sent testnet orders to real trading (missing demo header). **OKX and Binance** closed a one-way position by buying without reduce-only, which doubled a long, and closed the first row instead of the requested side.
- **Binance** read successful cancel, leverage, margin, position-mode and withdrawal replies as failures. A failed position request on either venue now reports a failed snapshot instead of an empty account.
- **Stop-loss fallback** sent a plain limit at the stop price, which fills at once. It is refused now. Binance and OKX have no stop-loss order implemented, so new entries there are refused before anything is sent. They always failed at the margin step before.
- **Cross-site requests** that change state are refused in `middleware.ts`. `restart-service` needs the admin token and deletes no keys.

## Fixed: features that did nothing or reported false results

- `lib/db.ts`: UPDATE and DELETE were swallowed by the SELECT branches. Statements are parsed in `lib/db-statement.ts`; engine-owned tables refuse them.
- Presets, preset sets, backtests, backups, logs, capabilities and exchange list read and write the stores the app uses. Backtest status is real.
- `install/backup/restore`, `install/backup/delete` and `presets/[id]/add-to-connections` answer 501. They claimed success before; the last one stored invented credentials.
- A Historic-Test-only change in the connection dialog saved the old values. A statistics load that finished after a filter change showed the old filter.
- The "Engine Cycle Pause" slider fed only unreachable code and is gone. The engine uses the realtime cycle pause of its timings.

## Speed

| Work | Before | After |
| --- | --- | --- |
| Preset test, 60 configurations, 400 candles | 15.2 s | 4.4 s |
| Preset test, all 51,600 configurations | about 3.6 h (extrapolated) | 22.4 s |
| Heap during the test | 113–142 MB | 112 MB |

Indicator signals were compared old against new on every fourth of the 43 indicators: no differences. Trade results differ on purpose, because trailing is simulated now and a trade that runs out of candles closes at the last price.

## Checks added

ESLint had no rules; it now has rules for real defects and runs in CI. `pnpm run test:node` runs 153 node tests that no script or workflow started before.

## Open

- About 125 API routes that change state need no login, and login has no rate limit. Requiring a login everywhere can lock the operator out, so this is an owner decision.
- Native stop-loss orders for Binance and OKX.
- 216 modules (about 52,000 lines) are never imported. Kept, not deleted.
- `timeframe` in the preset tester is a label only. `preset-types/[id]/statistics` and `presets/[id]/symbol-performance` have no data source.
- The per-symbol veto of the preset Set evaluator is unchanged; a config-wide window still has to be measured.
