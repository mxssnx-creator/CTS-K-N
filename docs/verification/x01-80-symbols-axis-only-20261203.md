# X01 live on 80 symbols, Axis only, effective volume factor: deploy and monitor checklist (3 December 2026)

Request: "Make live x01 run with 80 symbols, Axis only and effective vol factor, not stuck at minimum, stackings correct,
positions open, latency, cycle times."

**Status: not run live.** An agent session without the managed channel places no mainnet order and cannot write the live
connection or settings (AGENTS.md, operator exceptions of 2026-11-01 and 2026-12-03). What this session did is make sure
the code does what the settings below ask, measure the offline cycle and latency numbers at 80 symbols, and write down
what the operator or a managed-channel agent sets and watches. Nothing in this note was observed on the exchange, and no
account figures are recorded here (account readings stay out of the repository).

## 1. Settings to apply on the live system (operator / managed channel)

| Setting | Value | Why |
| --- | --- | --- |
| X01 symbols | the 80 chosen symbols (the operator's limit is 120) | nothing in code or the mainnet gate limits it below 120 |
| `BINGX_X01_MAINNET_LIVE`, placement flag, exact allow-list | as authorised on 2026-11-01 | gates unchanged |
| Axis only | `normalEnabled` false, `trailingEnabled` false, all four axes (`prev`, `last`, `cont`, `pause`) enabled | standalone Normal and Trailing entries off; Main position-count axis entries only (`lib/strategy-axis-settings.ts`, `lib/strategy-execution-policy.ts`). Switching Normal off keeps Normal evidence for axis strategies; it does not stop Normal processing. This reading of "Axis only" is an interpretation: confirm it before applying |
| Last-N | defaults (full grid, all qualified children) | measured at 80 symbols below |
| Live exposure caps | defaults (none); one position per exact symbol + direction + indication + type + configuration + Set | every qualified lane opens its own order |
| Volume factor | set by the operator through the volume endpoint (section 2) | an agent never raises it |
| Min Volume Enforcement | on (default) | the venue minimum is the base order the factor scales |

## 2. "Effective" volume factor

The factor is effective once it is above 1: up to 1 the order is exactly the venue minimum (0.1 is the default), above 1
it is factor x minimum, at most 10 x. Covered by `minimum-volume-enforcement`, `live-lane-volume-stacking` (factors 0.1,
0.5, 1, 2, 5, 10 give ETH 0.05, 0.05, 0.05, 0.10, 0.25, 0.50) and `x01-volume-factor-20261203.md`.

With every qualified lane opening its own order, 80 symbols can need dozens to hundreds of simultaneous orders, so the
account is the limit, not the code. For an account with equity E and a venue minimum notional m (about 5 USDT):

- order notional = m x factor; margin per order = m x factor / leverage;
- the account-wide stop-loss risk budget (30 % of the balance) still reduces or refuses entries after sizing;
- orders that fit in the risk budget at a 1 % adverse move = 0.30 x E / (0.01 x m x factor).

Suggested way up (the operator's call): factor 2 for one full session, watching used margin and the risk budget, then
decide; stop raising when used margin passes a third of equity. Read the stored X01 factor first: a stored 10 already
means 10 x minimum orders per lane.

## 3. Offline numbers at 80 symbols (paper, synthetic tape, 4 cores; not exchange latency)

Default build (full Last-N grid, all children): pass p50 11.9 s (p95 12.8 s), 47 cycles in 8 minutes, event-loop p99
48 ms (max 221 ms), liveness probe p95 18 ms (max 102 ms), RSS flat at 2.27 GB, Redis keys flat, 0 audit issues. This is the
strategy pass over all 80 symbols with strategy flows 1 and symbol concurrency 2. Exchange round trips, order
placement and fills are not in it, and the synthetic tape opens no paper positions.

## 4. What to watch on the live system, per cycle

1. Cycle: engine pass time (`/api/trading/engine-stats`), strategy evaluation (`/api/main/strategies-evaluation`),
   liveness and readiness (`/api/health/liveness`, `/api/health/readiness`). A pass that keeps growing, or an event-loop
   max above 1 s, means 80 symbols is too much for the host: lower symbol concurrency or the symbol count.
2. Size: every new live row's executed notional against `intendedNotionalUsd`; it must be factor x minimum, not the
   minimum, once the factor is above 1.
3. Stacking: open positions per Set key never above 1; open positions per symbol equal to the qualified lanes holding one.
4. Funnel: positions only from gate-validated Sets (Base-valid and descendants); entries blocked by the budget guard or the
   stop-loss risk budget show their reason in the live stage.
5. Protection and accounting: TP and SL on every open position, partial fills equal to the venue position size, ledger and
   exchange agree after closes (`close-accounting-backfill`).
6. Margin: used margin against available margin after every entry burst.

## 5. "Run only with succeeding Axis for now" (instruction of 3 December 2026)

Reading: X01 live opens positions only from Axis Sets (Main position-count axes `prev`, `last`, `cont`, `pause`) that have
qualified (passed the stage PF gates through Base, Main, Real). Standalone Normal and Trailing entries stay off
(`normalEnabled` false, `trailingEnabled` false). An Axis that does not qualify opens nothing; no lane or Set is
loosened to make an order happen. Every qualified Axis lane opens its own order (one active position per exact
symbol + direction + indication + type + configuration + Set). Last-N on the Axis lanes is none or 1-4 negative only.

What this session could not do: apply it. The live connection and settings are operator or managed-channel only. If no
Axis Set qualifies, X01 correctly sits flat; on the study tape no configuration reached PF 1.10 after costs, so a flat
account is a legitimate result and not a fault. Confirm the interpretation (Normal evidence kept, Normal entries off)
before applying.
