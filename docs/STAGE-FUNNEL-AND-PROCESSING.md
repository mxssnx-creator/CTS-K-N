# Stage funnel and "processing" Sets

Binding definition (operator decision, 2026-10-07): **only Sets that passed
the stage gate are "processing".** The validated, measured, higher-PF Sets
after Base are the ones Main, Real and Live process. Every count shown as
processing, progressing or running comes from them, never from the emitted
pool.

The contract is code: `lib/stage-funnel-contract.cjs` (implementation) and
`lib/stage-funnel-contract.ts` (typed re-export).

## Populations per stage

| Name | Meaning (Base) |
|---|---|
| emitted | Every Base Set produced this pass: one per indication type × direction × config. |
| awaiting history | Emitted, but fewer than `prevPosMinCount` (default 5) measured, cost-relative closes. |
| rejected | Measured, but failed the Base contract: PF below the stage PF (1.10) or DDT above its maximum. |
| valid | Passed the Base gate (`status = valid_base`). Main receives exactly these. |
| processing / progressing | Valid Sets with entries this cycle. |
| running | Valid Sets that hold an open pseudo or live position. |

Invariants, checked at runtime and in every verification run:
- running ≤ valid;
- processing ≤ valid;
- valid ≤ emitted;
- awaiting history + rejected + valid = emitted;
- Main input = Base valid;
- a stage's passed ≤ its evaluated;
- no negative counts.

Main, Real and Live count their own Sets, all of which descend from Base-valid parents.

## How Base judges a Set

1. **History window** (`selectBaseHistoryWindow`, `lib/strategy-coordinator.ts`). The Set's own result ring is used once it holds `prevPosMinCount` canonical closes. Until then the Set uses its symbol × type × direction bucket `pos_ring:{conn}:{symbol}:{type}:{direction}`.
2. **PF.** With enough measured closes, the Set's PF is min(raw indication PF, mean PositionCost ratio of the window). Ratio = 1 + net % / PositionCost × 0.1, net after the real round trip (`simulatedCloseCostPercent`, 0.15 % systemwide). Both operands are on that one basis: the raw indication PF (forward outcomes of the indication set, TS and Lua) pays the real round trip once like the measured closes, and PositionCost is only the unit. Until 2026-12-03 the raw indication PF, the paper Signal outcome, the legacy position flow, the backtest and the preset ranking deducted PositionCost (0.10 %) alone, 0.05 percentage points more favourable than the Set outcome of the same close (`__tests__/unit/cost-basis-single-source.test.ts`).
3. **Gate** (`createMainSets`):
   - too little history → awaiting;
   - PF < 1.10 or DDT too high → rejected;
   - otherwise valid.

## Prehistoric seeding: Base has data from the first realtime cycle

- **Measurement.** The prehistoric run replays every direct indication type on the venue's real 1-minute bars (`advanceTypeMeasurement`) and books each close into its type × direction bucket. The engine heartbeat continues the same measurement in realtime.
- **Backfill** (`backfillTypeMeasurement`). A measured type whose bucket ends the range with fewer than `prevPosMinCount` closes is extended backwards over older real bars:
  - one day at a time, up to 7 days;
  - causal: only bars before the range;
  - older closes are appended behind the newer ones, so the window still reads the latest closes.
- **Status.** The prehistoric hash records `type_measurement_status` and the backfill summary; the stats API exposes them as `historic.typeMeasurement.{status,backfill}`:
  - `measured`;
  - `no_closes`;
  - `skipped:forced_simulation`;
  - `skipped:context_error:…`.
- **Signal forward measurement** (`lib/trade-engine/signal-forward-measurement.ts`). Signal's sources are other venues' realtime candles, so it has no historic replay. Without its own measurement, Signal Sets deadlocked: they needed measured closes to pass Base, and only Base-valid Sets produce closes. In the 2026-10-07 verification run, 162 of 165 Base Sets per symbol were Signal Sets awaiting history.
  - Realtime Signal entries are now graded forward on the venue's real 1-minute bars, without trading, under the same rules as the type measurement:
    - Signal protection for the row's own risk;
    - stop first;
    - 4 h maximum hold;
    - net of the real round trip.
  - At most one open measurement per symbol × direction × source.
  - One provider snapshot (`metadata.signal.generatedAt`) opens at most one measurement. The snapshot is recorded per row in `signal_forward_observed:{conn}:{symbol}`, so a stopped-out entry is not re-opened by the same evaluation on the next tick.
  - A row's cursor trails the newest bar by 120 min. A minute missing from one batch is therefore graded when a later batch returns it.
  - A pass whose bars do not reach back to the row's first minute is not graded: the row waits. A row whose cap and lag have both passed with no such bar is expired and is not booked.
  - Closes go into `pos_ring:{conn}:{symbol}:signal:{direction}`, and into the realtime rolling counters (`prehistoric:type_measurement_rolling:{conn}`, `n:`, `w:`, `l:`, `net:`, `ratio:` for `signal:{direction}`), the same counters the other realtime closes write.
  - Booking is at most once. The row is deleted before its close is booked, so a booking that fails after the delete is logged and lost, never booked twice.
  - Special is not produced by the direct indications and is not measured.

## Where the counts live

| Count | Redis | API / UI |
|---|---|---|
| Base processing | `strategy_detail:{conn}:base` `sets_progressing`, `s:{sym}:progressing`, written by Main from the valid funnel | `strategyDetail.base.setsProgressing`; tracking route `base.setsProgressing`; pipeline card "Validated Sets Processing" |
| Base running | `sets_running_now`, `s:{sym}:running`, `strategies_active:{conn}` `{sym}:base` | `activeProgressing.strategies.base.sets`; "Validated Sets Running Now" |
| Base awaiting / rejected | `awaiting_history`, `rejected_sets`, `s:{sym}:awaiting_history`, `s:{sym}:rejected` | tracking route `setsAwaitingHistory` / `setsRejected`; pipeline card "Base gate" line |
| Emitted | `created_sets`, `row_total`, `s:{sym}:created` | "Sets emitted (current)" |
| Flat stage keys | `strategies:{conn}:{base,main,real}:{count,evaluated,passed}` | written only by the coordinator; `statistics-tracker` no longer increments them |

## Guards

### Live counts and settled windows (2026-11-01)

Live `runningSets` counts distinct executed Set keys, with combined rows contributing their actual member
keys instead of their parent. `positionsOpen` counts current filled exposure; pending entry intents have a
separate count. A venue's symbol/direction positions can aggregate multiple Sets and are not interchangeable
with either count. Pending orders cannot be inferred by subtracting venue positions from local rows.
An explicit zero remaining quantity excludes a row from open exposure even when it retains historic fills.

Cached overview responses refresh the created-indication counters using the same authoritative counter
priority as engine statistics. Successful empty ledger reads replace stale cached exposure counts.
Order placement/fill totals and fill rate are labelled as orders, never used as stage Set counts.

Last-N performance windows first resolve settled net PnL and exclude incomplete accounting, then take the
last N closes. Missing PnL is not a flat trade. Signal statistics also exclude future and provably foreign
closes, normalize ISO/epoch timestamps and expose their effective configured lookback to the UI.

- **Runtime.** `StrategyCoordinator.guardStageFunnel` checks every pass, prehistoric and realtime. A violation logs one `stage_funnel_invariant_violation` progression event per connection × symbol × message per 10 minutes. It never changes trading.
- **Verification.** `scripts/verify-runtime-coverage.mjs` reports a funnel violation in the stats payload as an error. The observation harness and QuickStart soaks therefore fail on it.
- **Tests.** `__tests__/unit/stage-funnel-contract.test.ts` pins the contract, the verifier rule, and the writers and readers. A static scan fails if any processing/running field is computed from the emitted pool. `__tests__/unit/prehistoric-base-history-backfill.test.ts` pins the history choice, the append order and the backfill.

## Rule for future changes

Any new counter labelled processing, progressing, running or active goes through the stage funnel contract and counts gate-validated Sets only. A new counter that needs the emitted pool is named for it ("emitted", "created", "total").

## Which profit factor is which

- **Effective (validated) PF** is the Base-validated Sets' PF: `strategyDetail.base.avg_profit_factor` with `avg_profit_factor_source: "validated_base"`, and the performance tiers' Base PF, which derive from the per-symbol validated fields `s:{sym}:vapf`, weighted by `s:{sym}:vcount`. A Set that did not pass Base contributes nothing to it.
- **Historic PF** (`historicAvgProfitFactor`, `resolveHistoricProfitFactor`) is the classic PF over every measured prehistoric close. It is the measurement that feeds Base, before the gate. It is labelled as a pre-gate measurement and is never shown as the validated result.
- **Realtime per-type totals** (`typeMeasurementRolling`) include the realtime closes, Signal closes among them. They are measurements of the indication types, not of the validated Sets.
