# Costs, calcs and Sets: CTS-K-N against CTS-C, 3 December 2026

CTS-C is the project the operator named as working. This note lists what was compared, what was wrong in CTS-K-N, what was
changed, what was left alone on purpose and what is still an operator decision. Nothing here claims a positive
trading result; the measured evidence is in
[last-n-ongoing-lanes-20261203.md](last-n-ongoing-lanes-20261203.md).

## 1. One cost basis

A simulated close pays the real round trip once. In CTS-K-N that is `simulatedCloseCostPercent(PositionCost)` =
`max(0.15 %, PositionCost)`; 0.15 % is two taker fees of 0.05 % plus 0.05 % slippage (operator decision of 19/21 October
2026, `lib/trading-round-trip-cost.cjs`). **PositionCost (0.10 % by default) is the unit** results are expressed in
(ratio 1.10 = net +1 PositionCost) and the per-trade risk budget. It is not the fee.

CTS-C has one number for both: `resolveTradingCostPct()` = (2 × taker 0.05 %) × (1 + 10 % slippage of fees) = 0.110 %,
used as the charge and as the R unit (`core/metrics.ts`). That is a different size (0.04 percentage points less) and a
different structure (one number against a unit plus a charge). CTS-K-N keeps its operator-chosen, more conservative cost
and its two-number contract; what had to be fixed is that several paths still charged the unit as if it were the fee.

| Path | Before | Now |
| --- | --- | --- |
| Pseudo close (`calculatePseudoClosePnl`), prehistoric type replay, Signal forward measurement, Direct simulation, live paper rows, connection backtest | real round trip | unchanged |
| Signal paper outcome (`recordSignalPerformanceOutcome`, not venue-net) | PositionCost 0.10 % | real round trip |
| Legacy position flow (`PositionFlowCoordinator` pseudo close) | PositionCost | real round trip |
| Preset backtest (`BacktestEngine.simulateTrade`) | PositionCost | real round trip; `close_cost` recorded, `position_cost` stays the unit |
| Preset optimizer ranking (`netPositionCostMultiple` in `metricsForCandidate`) | PositionCost | real round trip (optional third argument; the pure helper keeps its single-number meaning) |
| Preset tester (`lib/preset-tester.ts`) | PositionCost | real round trip |
| Raw indication PF (`outcomePerformanceFromStats`, and the atomic Lua close script) | PositionCost | real round trip, passed to Lua as `ARGV[6 + itemCount * 6]` |
| Legacy pseudo-row marks (`updatePseudoPositions`) | PositionCost | real round trip |
| A real venue close (`pnlPctIsNet`) | venue-net, no second deduction | unchanged |

Why it matters: the Set PF is `min(raw indication PF, mean PositionCost ratio of the window)`. The first operand was
0.05 percentage points (0.5 PositionCost, 0.05 on the ratio) more favourable than the second, and the paper Signal
outcome of a close was better than the Set outcome of the very same close. Both operands are now on one basis.
`__tests__/unit/cost-basis-single-source.test.ts` pins the arithmetic across the pseudo close, signed R, the optimizer value, the backtest trade and the
indication ratio for three PositionCosts, and checks by source that no listed path deducts PositionCost alone any more. It
fails against the previous backtest code (mutation check). The Lua script was also executed on a real Redis: a 0.25 %
gross outcome with PositionCost 0.10 and close cost 0.15 validates at ratio 1.10.

Left alone on purpose, and visible here so it is an explicit decision rather than a surprise:

- **Order targets.** `mainTradePfRatioToGrossMovePct` maps ratio 1.10 to a 0.20 % gross target
  (`deriveProtectionFromProfitFactor`, no venue buffer; operator cost-step contract). Booked at the real round trip, that
  target nets +0.05 %, ratio 1.05, not 1.10. Measurement is unaffected because the measured closes use the same
  protection and pay the same charge, and under a random walk the shift to a 0.25 % target has the same expectation
  (hit probability falls as the payoff per hit rises). Changing it would move every live target by 0.05 percentage
  points, so it is left to the operator.
- **Raw gross edge.** In the replay windows the unfiltered starter-plan tape has about −0.015 USD (window A) and −0.009 USD
  (window C) gross per 100 USD position before any cost. At CTS-C's 0.110 % the same tape would still lose about 0.125 and
  0.119 USD per order. The choice between 0.11 % and 0.15 % does not create or remove an edge here.

## 2. Calcs

| Topic | CTS-C | CTS-K-N | Verdict |
| --- | --- | --- | --- |
| PF with no losses | 999, plus an explicit `pfState` (`empty`, `finite`, `no-losses`, `flat`) | 999; empty or flat gives 0 | Both fail the 1.10 gate for empty/flat samples. Not changed. |
| Result unit | `(move − cost) / cost` | `(move − charged) / PositionCost` | Same shape; K-N keeps unit and charge separate (section 1). |
| Window sums | prefix sums with `directSum` recovery when subtracting large totals would erase a small window | prefix sums, windows of at most 95 values of magnitude 0.1–100 | Not ported: the rounding error is about 1e-13 of a window, far below any gate distance. |
| Last-N blocks | disjoint newest-first blocks (minimal, short, long); no overlap, borrowing or clipping; negative polarity is its own condition | the same, `shared/cts-lastn/blocks.ts`, plus K-N's calibrated and settled floors | Equivalent. |
| Stage ratio coordinate | 1 + 0.1 × net / cost | 1 + 0.1 × net / PositionCost | Same; floor 1.10 in both. |

## 3. Sets, lanes and lineage

| Topic | CTS-C | CTS-K-N | Verdict |
| --- | --- | --- | --- |
| Lane identity | connection, symbol, exact economic configuration, direction, coordination, stage, evaluation cohort | Set key plus `#lastn-<stage>:l..:s..p\|n:m..p\|n:a..` per stage, each result booked to its exact lane key and its ancestors (`stageLastNAncestors`) | Equivalent concept. |
| Stage evidence | each stage keeps its own ledger; no copying of sibling trades, no prefilled samples | own lane ring first; a lane without enough own closes reads its exact parent or predecessor ring (`selectStageLastNWindow`), never a sibling | Deliberate difference: K-N lets a new lane start on its own lineage instead of waiting. |
| Parent lineage | `processed-sets` captures an immutable valid parent lineage when a derived stage starts | the ancestor keys of a held position stay held (`getOpenLiveSetKeys` includes `stageLastNAncestors`) | Comparable. |
| Per-symbol, direction, indication, config ceilings on Live entries | not in this form | 2 / 2 / 2 / 1 by default; fresh entries only, held Sets never deferred (`lib/live-exposure-caps.ts`) | K-N specific, tested. |
| Fan-out | one prefix per exact configuration evaluates 1,560 policies | 400 Base lanes, then 50 per parent (150 across a stage); optional per-parent child cap | K-N lane work is the cost driver, see the soak. |
| Preset Set evaluator (`lib/preset-set-evaluator.ts`) | – | judges each symbol's last N and disables the whole Set on one weak symbol, but reads `preset_configuration_sets:active` and `preset_config_set:<id>`, which nothing writes (the preset Set routes write `preset_configuration_sets` and `preset_configuration_sets:<id>` through the `sql` shim), and it is started only by an API route | Not part of the stage pipeline, so its one-symbol veto is moot. The engine's real per-symbol and per-side windows are the stage lane rings; the config-wide scope was measured on those (replay report). |

## 4. Volumes: stacking, ratios and the live factor

What an order is, from the base up (`lib/volume-calculator.ts`, `lib/live-exposure-caps.ts`):

1. **Base order = the venue minimum.** With Minimum Volume Enforcement on (default) a live order is the smallest executable
   quantity of the pair.
2. **Operator factor.** A channel/Signal factor up to 1 (the default 0.1 included) leaves the order exactly the minimum.
   Above 1 it multiplies the minimum, inside the ordinary ceiling of 10 x. The PositionCost budget alone could not do
   this: on a small wallet it is below the venue floor for every factor in [0.1, 10], so the factor never reached the
   venue (this was the "X01 still set minimal" finding).
3. **Variant ratio.** Block/DCA legs keep their ratio to the base (variant multiplier). When the base is the venue
   minimum, the scaled floor (factor x variant) is capped at 10 x the minimum; a variant that asks for more may reach
   its own execution ceiling (`VARIANT_EXECUTION_NOTIONAL_CEILING`) but, being an adjustment of its parent, is not a
   second position.
4. **Stacking.** Operator rule of 3 December 2026 (twice refined): no ceilings; **one active position for each exact
   symbol + direction + indication + type + configuration + strategy Set**. Every Last-N lane is its own Set (its key
   carries the lane suffix), so every qualified lane opens its own order, and a Set that already holds a position is
   never entered again. `DEFAULT_LIVE_EXPOSURE_CAPS` = 0 / 0 / 0 / 0 (0 = no limit); the four counts stay available as
   opt-in ceilings (0..2), e.g. `perConfig` 1 makes the lanes of one base configuration share one position. Held Sets
   are never deferred; Block and DCA rows adjust their parent and are not positions of their own.

Exposure per symbol = (qualified lanes) x (one order), one order <= 10 x minimum, and one lane's order never depends on
how many lanes exist (lanes neither split nor inflate each other's volume). That is the most permissive setting: with
hundreds of qualified lanes per symbol the stack is hundreds of minimum orders, so the account (equity, margin, the
position-budget guard) is the only brake; on a small account (tens of USDT, about 5 USDT minimum notional per order) it is
reached after a few dozen orders at any leverage. Qualification itself still needs a measured window and PF >= 1.10 per
lane, which on the recorded weeks admits only a small share of lanes (`last-n-ongoing-lanes-20261203.md`).
`__tests__/unit/live-lane-volume-stacking.test.ts` runs 60 lane Sets of one symbol through the caps and the calculator
for factors 0.1 to 10: all 60 kept, each order exactly the minimum up to a factor of 1, factor x minimum above it,
never above 10 x, total = lanes x order; an opt-in `perConfig` 1 shares per configuration.

Default: the factor default is 0.1 (`MIN_VOLUME_FACTOR`), which is below 1, so no raise was needed and none was made. An
agent never raises the stored factor; the operator's own setting is the only way up, and a stored factor of 10 means
10 x minimum orders (per lane). Check the stored X01 value (volume endpoint) before any deploy.

## 5. Left to the operator

| Decision | Position now | Why it is open |
| --- | --- | --- |
| Cost 0.11 % (CTS-C) or 0.15 % (K-N) | 0.15 % kept | Operator choice of October 2026; the replay tape loses under either (section 1). |
| Order-target ratio (1.10 maps to a 0.20 % gross target, nets +0.05 % = ratio 1.05) | unchanged | Moves every live target by 0.05 percentage points. |
| Prehistoric depth: K-N cap 72 h, CTS-C 7 days | unchanged | Memory against evidence depth; needs a soak at 7 days. |
| `PREHISTORIC_CONFIG_LIMIT` 32 | unchanged | Same trade-off. |
| Live take-profit derivation ratio 1.05 | unchanged | Linked to the order-target ratio above. |
| Stored X01 volume factor | not touched | Operator setting; verify before deploy. |
| X02 demo preflight | waiting | Needs a new key through the secure form. |

## 6. X01 live: what was checked here, what is left for the managed channel

This session placed **no order** on any exchange and holds no managed access: X01/Mainnet and every Bybit connection are
read-only for an agent session, X02 was not tested (it still waits for a new key through the secure form), and a mainnet
deploy is only a merged, green `main` through the managed channel. Everything below is therefore code, test and
paper-soak evidence, not exchange evidence.

Checked here (all in the jest suite and the offline paper soaks):

- Size: the live order is the venue minimum for any factor up to 1 (default 0.1); above 1 it is factor x minimum, never
  more than 10 x (`minimum-volume-enforcement`, `live-lane-volume-stacking`, `live-volume-vst-floor`,
  `volume-calculator-variants`, `pos-count-volume-ratio`). Lanes never add volume: one position per base configuration.
- The stored factor cannot be reset to the minimum by an incidental write (`connection-volume-guard`); only the volume
  endpoint lowers it, and an agent never raises it.
- Stacking: no ceilings, one active position per exact symbol + direction + indication + type + configuration + Set, so
  every qualified lane opens its own order; held Sets never deferred (`live-exposure-caps`).
- Statistics and stages: the stats routes, ledger counts and lane lookups agree between stages (`lane-closed-counts` on a
  real Redis, `stats` and `live-position-*` suites, 0 audit issues and 0 consistency issues in every soak).

To do on the managed channel before and after a deploy (the operator, or an agent with the managed channel):

1. Read the stored X01 `live_volume_factor` first. A stored 10 means 10 x minimum orders per configuration.
2. Watch, per symbol, the number of open Sets against the number of qualified lanes (one position per Set, never two on the same Set key), the
   rejected-order reasons (minimum quantity 101400), TP/SL presence on every open position, partial fills against the
   venue position size, and the exchange-versus-ledger reconcile after closes.
3. With no ceilings, total exposure is (qualified lanes) x (symbols) x (minimum order x factor): size the
   account and the position-budget guard for that before enabling more symbols.
