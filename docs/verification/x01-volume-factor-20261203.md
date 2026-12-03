# X01 live: the volume factor sets the order size (3 December 2026)

Operator instruction (3 December 2026): "update x01 live to affect vol factor.. it still set minimal". This note says why
every X01 order was the venue minimum whatever the factor was, what changed, what did not, and what to check before the
change is deployed. No order was placed from the session that made the change: it has no managed channel to the server.

## 1. Why every order was the minimum

Two layers, both in `lib/volume-calculator.ts`.

1. **The lock.** Settings → Minimum Volume Enforcement (`min_volume_enforcement`) is on by default. While it is on, every
   live order is sized at the venue's smallest executable quantity and the factor is ignored
   (`minimumVolumeTarget`). The pinned test even used `live_volume_factor: 10` and expected the minimum.
2. **The budget.** Without the lock the order is `balance × PositionCost % × factor / positionsAverage`. PositionCost is
   limited to 0.02–1 %, the factor to 0.1–10. A 32 USDT wallet gives at most `32 × 1 % × 10 / 1 = 3.2 USD`, below the
   5 USD floor, for every setting. The floor then wins, so switching the lock off changed nothing on a small wallet
   (checked by running the previous code against the new tests: the lock-off X01 case fails there).

## 2. What changed

The venue minimum is now the **base order** of a live order, and the operator's factor scales it.

| Case | Order |
| --- | --- |
| Lock on, factor 0.1 (default) up to 1 | exactly the venue minimum, as authorised |
| Lock on, factor f > 1 | minimum × f, at most 10 × the minimum (15 × with a Block/DCA variant, as before) |
| Lock off, large wallet (budget above the minimum) | unchanged: budget × factors × variant |
| Lock off, small wallet (budget below the minimum) | `max(budget, minimum)` × factors × variant, so the factor reaches the venue |
| Block/DCA variant | still multiplies the same base (variant × factor, inside the ceiling) |
| Signal orders | channel factor × Signal factor |
| Strategy ratios (relational) | not part of the minimum base; only the lock-off budget path uses them, as before |
| Strategy / pseudo sizing (no trade mode) | unchanged, no operator factor |

Example, ETH at 2,000 USD, venue minimum 0.05 ETH (100 USD), lock on:

| Factor | 0.1 | 0.5 | 1 | 2 | 5 | 10 |
| --- | --- | --- | --- | --- | --- | --- |
| Order (ETH) | 0.05 | 0.05 | 0.05 | 0.10 | 0.25 | 0.50 |

The execution ceiling follows the same scale, `minimum × min(10, variant × factor)`, so the order is never above what the
ordinary ceiling allows. `intendedNotionalUsd` still reports what the PositionCost budget alone asked for, next to the
executed size, so the gap stays visible in the live row and the statistics.

## 3. What did not change

- The default factor is 0.1, so a deployment where nobody raised the factor keeps the minimum order.
- Entry is still blocked when the wallet cannot post the margin of one minimum order (the 0.1 USD wallet case is a test).
- Prod-VST (X02) keeps its balance × PositionCost allowance: a small virtual account is blocked, not given a minimum.
- The account-wide stop-loss risk budget (`portfolioRiskBudgetPercent`, 30 % of the balance by default,
  `lib/portfolio-risk-budget.ts`) still reduces or refuses a new entry in the live stage after sizing. It is the limit
  that bounds a high factor: on a 32 USDT wallet it is 9.6 USD of possible stop loss in total, so with a 50 USD order and a
  1.5 % stop (0.75 USD) at most 12 such positions fit. The live exposure caps (per symbol, direction, indication and
  configuration) and the symbol allow-list are unchanged.
- The factor is only changed by the operator's volume control (`lib/connection-volume-guard.ts` drops implicit resets to 0.1).

## 4. Before the change is deployed

The factor stored on the server is not known from here. If X01 still holds 10 from the earlier setting, X01 places orders
of up to ten times the minimum as soon as this version runs. Read the stored factor first and set the one that is wanted
(0.1 keeps the minimum), then deploy the merged, green `main` through the managed channel. After the first cycles look
for `minimum volume enforcement: smallest executable order x… volume factor` in the live rows and for
`[risk-budget: …]` notes when the budget cut an entry.

## 5. Tests

`__tests__/unit/minimum-volume-enforcement.test.ts` (24 tests): lock on at six factors, monotonic in the factor, variant
and Signal composition, the 10× ceiling, the default staying the minimum, relational ratio excluded, pseudo path, X01
mainnet 32 USDT with the lock on and off, blocked when the margin of one minimum order is missing, Prod-VST blocked.
Eight of them fail on the previous sizing code.
