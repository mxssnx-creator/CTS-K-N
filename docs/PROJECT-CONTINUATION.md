## 2026-12-24 — Pauses survive a restart; take-profit steps in Statistics

**Pauses.** `lib/indication-pause-store.ts` keeps each indication lane's pause in Redis (`indication_pause:{connection}:{symbol}`,
field = lane, 7 days): last validation, price, result, learned pause for won and lost, and the samples behind it. Before,
a restart cleared all of it. Memory stays the working copy; only changed lanes are written, at most every 15 s per symbol, so
a crash loses up to 15 s. 1,000 lanes with full history: 1.3 MB, 23 ms to save, 38 ms to load. Pause values are unchanged:
longer waits after a close (15 to 120 min) and price-distance waits gave no gain that held in every period.

**Statistics > Strategies > Take-profit steps** (`/api/statistics/tp-steps`): for steps 1-18, and wider ones with closes: the
proof-gate state, PF and closes of Long and Short, stage floors, hold and starting pauses. It uses the engine's own settings,
floors and close records. The connection-wide guard is separate and can still hold orders back.

## 2026-12-24 — Hold by target for Main and Signal positions (available, off by default)

**Why off:** it improves the pool of entries in every test, but not the orders the stages let through. Range-signal entries,
all stages at the default settings, TP steps 1-18, distinct orders @ PF (without the best day) and drawdown, tuning /
validation / final week:

| Stage | 4 h | By target |
|---|---|---|
| Entries | 237,792 @ 0.73 (0.72) dd 41,157 / 183,306 @ 0.76 (0.71) dd 27,048 / 133,993 @ 0.73 (0.69) dd 21,429 | 217,227 @ 0.77 (0.76) dd 37,766 / 161,980 @ 0.83 (0.79) dd 21,025 / 116,692 @ 0.80 (0.76) dd 19,020 |
| Base | 20,464 @ 0.80 (0.63) dd 4,823 / 7,389 @ 0.67 (0.60) dd 1,686 / 9,512 @ 0.66 (0.61) dd 2,183 | 22,437 @ 0.77 (0.61) dd 7,158 / 11,439 @ 0.83 (0.73) dd 2,172 / 12,321 @ 0.69 (0.62) dd 3,679 |
| Main | 7,778 @ 0.75 (0.57) dd 2,625 / 2,365 @ 0.60 (0.53) dd 702 / 3,521 @ 0.62 (0.55) dd 980 | 8,687 @ 0.70 (0.57) dd 3,735 / 4,721 @ 0.77 (0.65) dd 1,365 / 5,121 @ 0.66 (0.56) dd 1,721 |
| Real | 2,738 @ 0.72 (0.56) dd 1,182 / 702 @ 0.54 (0.50) dd 259 / 1,210 @ 0.59 (0.50) dd 419 | 2,877 @ 0.62 (0.52) dd 1,582 / 1,794 @ 0.65 (0.57) dd 797 / 1,794 @ 0.61 (0.52) dd 725 |
| Live | 888 @ 0.67 (0.54) dd 496 / 189 @ 0.41 (0.41) dd 97 / 340 @ 0.67 (0.57) dd 117 | 841 @ 0.59 (0.52) dd 587 / 600 @ 0.61 (0.55) dd 297 / 564 @ 0.51 (0.42) dd 296 |

With one position per step, symbol and side the picture is the same: Live 0.74 / 0.37 / 0.61 becomes 0.63 / 0.65 / 0.57 with
more drawdown in every period. Tuning alone fails the rule (PF up, drawdown not up), so the final week did not decide it.

Switched on, the maximum hold is 4 h for targets up to 0.7 % (TP step 7), 12 h up to 1.2 % (step 12), 24 h above. It replaces the shared 4 h
for the Main and Signal ranges, as long as the system maximum is at its default (240 min) and the range has no saved value.
Range bands, Low-Range, presets and Direct Trade keep their limits. Setting: System > Position holding time > "Hold by
target" (`hold_by_target`). Open positions keep the limit they were opened with.

20 symbols, 0.15 % cost, orders @ PF (without the best day) and drawdown in summed percent. Tuning 2026-11-30 to 12-10 /
validation 12-10 to 12-18 / final 12-18 to 12-24. The final week was opened once, after the rule itself was fixed. The entries on their own. Signal rows:
entries of the engine's eight distinct sources with the brackets it trades, one position per symbol and side. Direct rows:
one position per type, symbol and side.

| | 4 h | By target |
|---|---|---|
| Signal TP 1 %, stop 1 % | 8,296 @ 0.79 (0.78) dd 1,184 / 3,481 @ 0.73 (0.73) dd 583 / 2,620 @ 0.72 (0.72) dd 452 | 7,689 @ 0.80 (0.80) dd 1,083 / 2,746 @ 0.76 (0.75) dd 488 / 1,982 @ 0.75 (0.75) dd 356 |
| Signal TP 3 %, stop 1 % | 3,012 @ 0.87 (0.83) dd 397 / 1,914 @ 0.75 (0.73) dd 314 / 1,476 @ 0.77 (0.75) dd 246 | 1,457 @ 0.93 (0.89) dd 184 / 480 @ 0.85 (0.84) dd 105 / 401 @ 0.87 (0.84) dd 87 |
| TP step 18 | 4,181 @ 0.82 (0.82) dd 668 / 2,181 @ 0.76 (0.74) dd 356 / 1,711 @ 0.76 (0.75) dd 304 | 2,921 @ 0.86 (0.86) dd 474 / 936 @ 0.84 (0.81) dd 182 / 770 @ 0.85 (0.82) dd 168 |
| Direct direction | 5,325 @ 0.87 (0.83) dd 535 / 2,727 @ 0.76 (0.74) dd 415 / 2,139 @ 0.77 (0.76) dd 321 | 3,989 @ 0.91 (0.87) dd 350 / 1,322 @ 0.82 (0.81) dd 233 / 1,074 @ 0.80 (0.80) dd 199 |
| Direct active | 3,940 @ 0.83 (0.80) dd 512 / 1,672 @ 0.72 (0.68) dd 330 / 1,272 @ 0.73 (0.64) dd 269 | 3,235 @ 0.86 (0.83) dd 402 / 1,101 @ 0.80 (0.73) dd 231 / 848 @ 0.77 (0.69) dd 193 |

All eight tested brackets, TP steps 8, 12 and 18, all eight sources and all six direct types (direction, move, active,
optimal, trend, auto) gain in all three periods as entries, with and without the best day, with less drawdown. Direct types overlap
strongly: direction and move are almost the same orders. Trailing lanes gain 0.00 to 0.03 in tuning and validation. Common
indicators share the Main range and were not measured on their own.

The price is fewer orders, because a position keeps its slot longer, and more positions open at once. **PF stays under 1
everywhere**: most of the gain is the fixed cost becoming small against a larger move, not a better entry. Steps 1-7 keep 4 h.

**Learned hold per Set stays off.** `selectOptimalHoldMs` on each Set's own closes, from the same baselines, tuning /
validation: step 8 0.65 / 0.76 becomes 0.57 / 0.65, step 12 0.71 / 0.79 becomes 0.61 / 0.68, step 18 0.73 / 0.86 becomes
0.64 / 0.69. The switch remains; its choices now include 720 minutes.

**Tested on the same entries and not adopted:**
- *Trading only in Bitcoin's 24 h direction.* Step 18: 0.86 / 0.84 becomes 0.93 / 0.96, but without the best day 0.86 / 0.81
  becomes 0.82 / 0.84. In the final week 0.85 becomes 0.88, without the best day 0.82 becomes 0.79. The gain is one strong day.
- *Waiting 15, 60 or 120 minutes after a close.* Drawdown falls with the order count, but PF moves both ways in tuning and
  validation. 60 minutes helped in the final week; that is not used, because that week was only for the fixed choice.

**Simulation:** `replaySignalMatrix` booked the target in the configuration's name, while the engine trades a wider one
("TP 1 %, stop 1 %" trades 1.56 %). `sim-25x3d-lastn.mts` now passes the engine's bracket.

## 2026-12-24 — Take-profit steps 1-18 as their own Signal lanes (off by default)

One step is 0.1 % of price. Settings > Indications > Signal has a picker for Micro (1), Minimal (2), Short (3-5), General
(6-12) and Long (13-18). A selected step runs as its own lane per source, stop and side, next to the 1-5 % matrix.

- **Exact target.** `deriveProtectionFromSignalRisk` raises the target of the matrix to at least 1.1 x the stop plus the cost
  buffer, so "TP 1 %, stop 1.5 %" trades about 1.85 %. A step lane trades exactly its target; otherwise steps would mix.
  The matrix is unchanged.
- **Lowest distances.** A stop may be at most 1.5 x the target. Below step 4 the normal 0.6 % minimum stop does not fit,
  so steps 1-3 run in the `low-range` range (minimum stop 0.1 %). A step whose minimum stop does not fit gets no lane.
- **Below cost.** A target that does not cover the round trip (0.15 %: step 1) always stays on paper, also with the proof
  gate off. Every other step needs its own proof (see below).
- `rangeClass` put 0.3 % and 0.6 % one class too low (0.3 / 0.1 is 2.9999...); fixed.
- **Off by default:** no step held PF 1 on 20 symbols in Nov 30 - Dec 10 and Dec 10 - 18; steps 1 and 2 got PF 0.00 and 0.15.
- **Cost:** all 18 steps grow Signal Base Sets from 1,296 to 2,848 at 8 sources and both sides, and Base time per symbol
  from 49 to 97 ms.

Measured and not adopted (orders @ PF, distinct, tuning / validation, engine stop limit 1.5 x):

- **Floors from the target after cost:** Real 2,888 @ 0.61 / 1,765 @ 0.65 becomes 4,313 @ 0.65 / 2,762 @ 0.70, Live
  843 @ 0.59 / 588 @ 0.61 becomes 1,396 @ 0.56 / 1,026 @ 0.62. Drawdown grows at every stage, so it is not a default. The
  "Base TP PF factor" already gives this lever.
- **Same config, step and side on other symbols when there are too few own closes:** a passing record there does not predict
  the next order (step 12: 0.66 / 0.80 when it passes, 0.81 / 0.90 when it fails). Too few own closes stay invalid.

## 2026-12-24 — Lane evaluation speed, identical results

A lane evaluation rebuilt each policy's identity key as JSON, parsed every result record twice and once more per policy,
and built window details for lanes that fail. Records are now parsed once per tape, lane policies are frozen so their key
is built once, policies with the same span share the held auto-PF floor, and `blockState` decides without the details.

| Measured | Before | After |
|---|---|---|
| Engine lane evaluation, 1,500 tapes, Base (360 policies) | 3,679 ms | 470 ms |
| the same, Main / Real / Live (18-24 policies) | 131-160 ms | 65-71 ms |
| Stage simulation, 4 symbols (50,903 trades) | 23 s | 4 s |
| Stage simulation, book C (311,984 trades) | 276 s (busy machine) | 19 s |

Checked on 10.2 million random lane decisions (436,945 qualified, broken and legacy records included) and on the full
output of the B, C and 4-symbol books: no difference. Peak memory of the new code: 2.9 GB on B, 1.0 GB on C; the old code's
was not recorded. Switching `laneScoreFromJoin` now also drops the held floors and reused lane results of the other ring.

## 2026-12-24 — Auto PF ratio is a real dial; settings reach the engine in simulations

**Dial.** The ratio now raises the floor of Sets whose older closes missed the stage minimum, by up to 0.05 × ratio
(`docs/auto-pf-calibration.md`). Default stays 4. Engine stages on TP steps 1-18, 20 symbols, 0.15 % cost, distinct orders
@ PF, 2026-11-30 to 12-10 / 12-10 to 12-18:

| Stage | Before (ratio 4) | Ratio 1 | Ratio 4 (default) | Ratio 10 |
|---|---|---|---|---|
| Base | 36,063 @ 0.74 / 26,646 @ 0.84 | 32,518 @ 0.75 / 22,584 @ 0.85 | 26,936 @ 0.76 / 16,402 @ 0.90 | 24,790 @ 0.78 / 13,952 @ 0.93 |
| Main | 16,894 @ 0.66 / 15,192 @ 0.81 | 14,890 @ 0.67 / 12,336 @ 0.82 | 12,078 @ 0.68 / 8,268 @ 0.87 | 11,066 @ 0.68 / 6,465 @ 0.90 |
| Real | 6,785 @ 0.63 / 7,961 @ 0.71 | 5,940 @ 0.63 / 6,315 @ 0.71 | 4,754 @ 0.63 / 3,863 @ 0.71 | 4,280 @ 0.64 / 2,726 @ 0.72 |
| Live | 2,560 @ 0.58 / 3,808 @ 0.62 | 2,265 @ 0.58 / 2,883 @ 0.61 | 1,744 @ 0.58 / 1,614 @ 0.60 | 1,527 @ 0.58 / 1,015 @ 0.64 |

It helps Base and Main. Real and Live only get fewer orders and less drawdown, at the same PF. Nothing reaches PF 1.
On generated trades where half of the configs have a lasting edge (6 seeds), the new floor raises PF at Base, Main and Real
in every seed and Live in five (mean Live 1.57 to 1.63). Live then holds Real's level instead of adding to it, so the
stress test now asks for a rise into Main and Real and a Live above Main, on four pooled seeds instead of one.
Only widening the old 0.2 cap was tested as well and changed nothing.

**Settings in simulations.** Code loaded from an `.mts` script got a second copy of modules that hold settings, so
`setOverallPfMinSamples` and `setAutoPfRecalcSamples` called there never reached the engine code. Rerun on the engine's copy:

- Recalculation after 1, 12, 25 or 50 closes: PF within 0.02 at every stage. Drawdown grows slightly with a longer pause.
  Default stays 12.
- Overall minimum samples 2, 4 or 12: identical. That is by construction: ranges that each hold a floor above 1 also pool
  above 1.
- Extra Real lanes with a negative Short 4/8 beside a Long 10/20, or a negative Last 6-8: no additional orders. Without a
  Long, a negative Short cannot pass Real at all, because the whole window must still clear the stage minimum. That is why
  the earlier R3 run changed nothing. R4 had stopped on the limit of 5 Last positions.

## 2026-12-24 — Proof gate per TP step and side (on by default)

Real strategy orders now need two open checks: the connection's Live regime guard and the proof gate of their own TP step
and side (`liveProofLane`, `lib/live-regime-guard.ts`; 1 step = 0.1 %). The gate reads closed orders of that step and side,
exchange and simulated, after cost, with the guard's window, minimum PF and samples. While it is closed the order is
simulated with the same protection, so the record keeps moving and the gate can open again.

- Block, DCA and combined orders skipped the guard before. The gate covers them, and their closes count for their lane only.
- Open exchange positions keep stops, exits and reductions. Only new quantity stops.
- Each lane needs 20 closes (default) first, so a fresh install or an upgrade starts on paper.
- Direct Trade is a separate engine with its own readiness checks and is not gated here.
- Setting `liveProofGateEnabled` (Strategy tab), independent of `liveRegimeGuardEnabled`.

Saved Live-stage orders, 20 symbols, 0.15 % cost, 2026-11-30 to 12-10 / 12-10 to 12-18, window 200, 20 samples:

| Real orders allowed by | Orders @ PF | Max drawdown (sum of %) |
|---|---|---|
| No gate | 2,560 @ 0.58 / 3,808 @ 0.62 | 1,645 / 1,502 |
| Connection guard only | 854 @ 0.73 / 1,602 @ 0.61 | 627 / 765 |
| Step and side only | 1,036 @ 0.57 / 124 @ 0.17 | 853 / 154 |
| Both (default) | 698 @ 0.61 / 77 @ 0.09 | 610 / 130 |

No variant lifts PF above 1. The gate limits losses; it does not select winners.

## 2026-12-24 — Lanes join on the real mark, optional join-price scoring; leak-free simulation

**Engine defects fixed.**
- *Join check.* An open position joined a lane Set on its stored `profit_factor`, the Set's score when it was opened,
  which never follows the market. Losing positions passed. It now uses the mark of the current price net of the round
  trip (`openPositionMark`).
- *Bands.* Micro / Minimum / Short need 8-12 closed 15m bars; the 90-minute stage tape has 6. They now read the cycle's
  Common history. The once-per-bar memory was lost with the per-cycle processor; it now lives outside it and is
  committed only after the signals are stored.
- *PF factor.* The indication Base floor ignored the saved `baseTpPfFactor` and always used 20 %.

**Join-price scoring (`laneScoreFromJoin`, off by default).** A close books the whole move since the Base entry to every
lane Set, so a lane is credited with profit made before the position joined. With the setting on, the lane is judged on
its own move from the join price (`strategy_position_join_marks:*`), cost once, in a second ring (`join:`). The plain ring
is always booked, so switching back loses nothing. It is off because it did not raise PF. Real stage, distinct orders @
PF, off / on: Dec 1-6 5,705 @ 1.44 / 3,672 @ 1.42, Dec 6-11 6,069 @ 0.51 / 2,840 @ 0.47, Dec 10-13 180 @ 0.49 /
36 @ 0.68.

**Simulation corrected; older simulated PF figures are not comparable.** Marks, joins and exits follow 1-minute closes,
positions end at the 240-minute limit, and a result counts only after that order has closed. Before, guards and the
planned gate read a fresh order's result while it was still open. An independent replay of 19,725 band trades in A, B
and C matched on entry result, confirm time, fresh order and lane result.

**Cost.** The figures in this entry and older ones charge 0.08 % per round trip for families, bands and signal ranges and
0.15 % for the direct types. The engine charges 0.15 % for all, and the simulation now does too (`SIM_COST` overrides
it), so the PF values here are too high.

**Fresh orders at the 5-minute join, 25 symbols, distinct orders @ PF (drawdown in summed % points).** A = Dec 1-6,
B = Dec 6-11, C = Dec 10-13. The gate rows select per family x timeframe x side.

| | A | B | C |
|---|---|---|---|
| all | 58,981 @ 0.93 (5,554) | 53,632 @ 0.81 (5,200) | 17,711 @ 0.71 (2,155) |
| Last-25 PF > 1, scored from entry | 37,388 @ 0.97 (4,909) | 34,113 @ 0.74 (5,255) | 10,633 @ 0.49 (2,415) |
| Last-25 PF > 1, scored from join | 24,145 @ 1.02 (3,530) | 21,932 @ 0.69 (4,354) | 6,106 @ 0.41 (1,838) |
| with BTC's 24h move | 33,634 @ 1.22 (3,583) | 27,182 @ 0.65 (5,256) | 9,653 @ 0.63 (1,850) |
| against BTC's 24h move | 25,347 @ 0.62 (7,453) | 26,450 @ 1.02 (1,602) | 8,058 @ 0.83 (783) |

- The Last-25 execution gate raises PF only in A and lowers it in B and C. Not adopted. The policy in
  `CTS-WIDE-POST-BASE-EVALUATION-POLICY.md` asks for such a gate; the engine does not have one.
- The market side decides: BTC fell 26 % in A and only Shorts earned. Neither following nor fading the trend holds in
  all three windows. Not adopted.

**1-minute bars.** 168 breakout / fade / momentum settings with volatility-sized targets, 8 symbols, chosen on
Nov 25 - Dec 9, checked on Dec 9-18. Median PF at 0 / 0.04 / 0.08 % round-trip cost: 1.01 / 0.91 / 0.82, then
1.02 / 0.88 / 0.76. One setting is above 1 in both at the current cost: 60-minute breakout against the 10-hour trend,
958 orders, 1.03 / 1.00. A cost-cover filter, the trend filter and Last-10 to Last-100 gates do not change that. Nothing
switched on: the signals have almost no edge before cost.

## 2026-12-18 — Micro / minimum bands end to end, #617 on the lane path, per-direction guard measured

**#617 on the lane path, negative ranges on sign only.** #617 made a valid window's classic PF reach the floor in
`derivePosWindowStats`, but the engine's lane expansion and the sim use `prepareStageLastNTape`
(lib/stage-last-n-lineage.ts), which still checked only the PositionCost ratio. Both now apply it, through one helper,
`positiveRangeClassicPf` (lib/pos-history.ts). The classic PF covers the positive ranges only: a negative range
(negative Last or Short polarity) is judged on its sign only, so its losing closes do not fail the window.

**Micro / minimum bands.**
- Hold key: range Sets carry `strategyRange` "minimum", the hold settings are keyed "minimal". `positionHoldCapMs`
  now maps it (`holdTimeRangeKey`), so the minimum-band hold setting applies.
- Band hold: the profile's `holdBars` reaches the position. Range Set entries carry `rangeHoldMs`
  (`rangeHoldLimitMs`, holdBars x band bar), and both dispatch paths set it as `holdLimitMs`
  (pseudo `createPosition` has a new `holdLimitMs`; Live reads `RealPosition.holdLimitMs`). The shorter of it and
  the range cap applies.
- Band bar: the engine's family pass reads the 1s/1m tape, but the band profiles count bars of a tuned interval.
  Bands are now evaluated on completed `RANGE_BAND_BAR_MINUTES` bars resampled from the tape (`closedBars`), the
  forming bar left out, and each band signal opens once per closed bar. The other families keep the raw tape.
  Walk-forward entry PF by bar (micro / minimum): 5m A 0.99/0.99, B 1.10/1.10, C 0.89/0.87; 15m A 1.40/1.30,
  B 1.18/1.21, C 0.87/0.82. The band bar is 15m. Hold 18 bars = 270 min, clipped by the 240 min default cap.
- The sim runs bands on the band bar only, matching the engine.

**Per-direction Live regime guard (window B).** One ring per direction instead of the pooled ring, measured in
`scripts/sim-tactics.mts` (columns dir50 / dir200), Live, PF from join, orders @ PF net:

| window | pooled 200 (default) | direction 200 | pooled 50 | direction 50 |
|---|---|---|---|---|
| A | 1654 @ 2.07 +623 | 1574 @ 2.18 +647 | 1509 @ 1.65 +378 | 1369 @ 1.65 +350 |
| B | 221 @ 0.33 -42 | 402 @ 0.45 -81 | 568 @ 0.37 -136 | 499 @ 0.44 -104 |
| C | 232 @ 1.13 +8 | 217 @ 0.99 -0.5 | 120 @ 2.83 +41 | 131 @ 1.74 +25 |

Not adopted: it loses more in B and turns C negative. The pooled 200-close guard stays the default. Window B stays
negative; its edge flips direction day by day, faster than any trailing window can follow.

**20-day sim, 8 symbols, 1-minute cycle.** BTC ETH SOL BNB XRP DOGE ADA AVAX, Nov 28 - Dec 18 (2 warm-up days),
1m cycle plus 5m / 15m / 1h, normal strategy, cost 0.08, 405,598 raw trades (PF 0.75).
- Range bands on 15m are the best family: 5,105 trades, PF 1.23, net +408, drawdown 42. Every band config is
  positive: micro thin 1.32 / intense 1.20, minimum thin 1.28 / intense 1.21, short thin 1.14 / intense 1.12.
- **Corrected 2026-12-24:** these figures applied a simulated guard to every stage; the engine guards only Live.
  Base 11,654 @ 1.24 +1,149, Main 8,019 @ 1.30 +975, Real 5,435 @ 1.22 +494, Live 2,350 @ 0.98 -17. Without it the
  stages were 0.98 / 1.00 / 0.98 / 0.92. Both sets, and every "PF from join" and guard figure in this entry and older
  ones, also used order results before they were known. See the 2026-12-24 entry.
- Last-N x0.5 after Base lifts the 20 days (Live 5,113 @ 1.20 +447) and A (4,070 @ 1.95 +1,429), but loses B
  (2,031 @ 0.50 -389) and the held-out C (300 @ 0.39 -81). Not adopted. Last-N x2: Live 1,154 @ 0.77 -128.

**Sim.** `SIM_DAYS` up to 30; `SIM_HISTORY_BARS` (default 600) bounds the closes each cycle evaluates, so a 1-minute
cycle over 20 days stays linear.

## 2026-12-17 — Range bands work, direct-type geometry, confirmed join on, Block off by default

**Walk-forward data.** 25 symbols, 5m/15m/1h, normal / trailing-fixed / trailing-dynamic, 2 warm-up days, cost 0.08.
A = Dec 1-6, B = Dec 6-11, C = Dec 10 17:00-Dec 13 (held out, tuned on nothing). PF from join = a fresh order at the
moment the position joins the lane Set, what Live earns.

**Range bands (micro / minimum / short).**
- The sim counted every band twice and exited them without the profile; the engine placed PF-derived TP/SL (0.40/0.60)
  on range Set positions instead of the band's own. Both fixed: `rangeStopLossPct` / `rangeTakeProfitPct` ride on the
  Set entry and win over the PF geometry on Live and pseudo dispatch.
- Exits from a high/low grid on both windows: micro and minimum TP 2 / SL 0.55 / 18 bars, short TP 1.2 / SL 0.55 /
  18 bars, real position cost in the PnL. "intense" density now also needs RSI past the band level (it was a duplicate).
- Range "normal" in A: PF 0.82 -> 1.14 (from join 0.94 -> 1.20). No band clears PF 1 in all three windows.

**Direct indication types (direction, move, optimal, active, auto, trend).** The PF-derived geometry TP 0.40 / SL 0.60
needs a ~68 % win rate at cost 0.08. Replay grid (4 symbols, both windows, worse window):

| TP / SL | 0.4/0.6 | 0.8/0.6 | 1.2/0.6 | 2/0.6 | 2/1 | 3/1 | 4/1 | 6/2 |
|---|---|---|---|---|---|---|---|---|
| all direct types, A / B | 0.48/0.48 | 0.64/0.64 | 0.71/0.69 | 0.76/0.72 | 0.84/0.76 | 0.89/0.77 | 0.90/0.77 | 0.96/0.74 |

`DIRECT_TYPE_PROTECTION` (TP 3 / SL 1, `deriveDirectTypeProtection`) is used on both dispatch paths and in the type
measurement replays. Still below PF 1 on its own; stage selection does the rest.

**Stage tactics, Live, PF from join (orders @ PF; guard = Live regime guard over the last 200 closes, on by default).**

| Window | raw | T0 first valid mark | T3 confirmed join | T3 + guard | T3 + Block best count + guard |
|---|---|---|---|---|---|
| A | 0.94 | 6,358 @ 1.30 | 2,795 @ 1.65 | 1,654 @ 2.07 (+623) | 9,928 @ 2.41 (+3,718) |
| B | 0.81 | 3,468 @ 0.58 | 2,148 @ 0.56 | 221 @ 0.33 (-42) | 2,028 @ 0.30 (-520) |
| C held out | 0.71 | 312 @ 0.99 | 265 @ 1.19 | 232 @ 1.13 (+8) | 322 @ 1.07 (+7) |

- No indication family / strategy is above PF 1 in all three windows; B is a regime where nothing in the book has an
  edge (config edge persistence 0.26-0.34). "Every window positive" is not reachable with these indications; the guard
  limits the B loss to 221 orders.
- **Confirmed join on by default:** `laneJoinConfirmSeconds` 300 (one 5m bar). Over five measured windows it raised
  Live join PF in three (1.38->1.98, 1.30->1.65, 0.99->1.19) and lowered it slightly in the two B-type ones
  (0.55->0.48, 0.58->0.56).
- **Block off by default** (`variantBlockEnabled` false). Every count 1..6 as its own Set multiplied Real orders ~30x
  (Dec 1-6: 18k -> 4.9M) and lowered Live join PF (1.53 -> 1.34; C 0.99 -> 0.60). Tightened to one Block Set per Real
  Set (`blockBestCountOnly`, default on: the passing count with the highest own PF; sim also at the stage floor) it
  cuts Real orders 7x, but with the guard still lowers Live PF in B (0.33 -> 0.30, net -42 -> -520) and C (1.13 -> 1.07)
  while raising A (2.07 -> 2.41, net +623 -> +3,718): its Live orders arrive in clusters faster than the guard's
  200-close window reacts. Stored settings keep their value; turning it on uses the best-count rule.
- **Axis:** Axis Sets made at Main never pass their own Last-N at Real in these windows, so they add Main orders only
  and leave Live unchanged (Axis min PF 1.2 / 1.5 / 2 alike). Kept as is.
- **Edge gates** (lifetime Set PF >= 1 with 8 samples at Main+, or Real+Live) starve Real/Live in every window; rejected.
- **Relate** (volume step-up after k losses): for configs with last-60 PF > 1.1, the trade after >= 4 losses earned
  PF 1.39-1.54 vs 1.16 after a win in A, but the same pool was PF 0.63 in B. It multiplies whatever edge a config has;
  stays off by default, and if enabled use `activeStep` 4.

Also: 5 stale jest suites updated (stage floor 1.1 defaults, indication counts, gate source); the Redis list-batch and
outcome-ceiling suites need a running Redis and pass with one. x02 (BingX VST, 50 symbols) still needs the exchange
keys and the server.

## 2026-12-17 — Simulator Axis family follows the live Axis definition

- `liveAxisAdmission` / `deriveLiveAxisTrades` (lib/historic-test-family-derivations.ts) apply `expandAxisSets` to one parent Set (symbol, type, direction): an entry is admitted when the mean PositionCost ratio of the last `prev` (4, 6, 8, 10, 12) closed results reaches 1.1; optionally only the pos or neg `last` tag. Only trades closed at the entry's open count. `deriveAxisTrades` (pause-based) stays for the historic replay.
- `scripts/simulate-trade-window.ts` uses it per bucket. 3-day, 30-symbol, RR 2, selection window: Normal PF 0.852 over 4140 trades, Axis PF 0.847 over 2159. Axis admits about half the entries and does not improve PF, which matches the causal study (no positive Axis setting).
- On clean main five suites already fail (`direct-trade-schema-v100`, `historic-profit-factor`, `indication-configuration-counts`, `redis-migration-080`, `validate-only-measured-sets`) and `last-n-grouped-own-close-reads` fails in this checkout; none touch this change.

## 2026-12-12 — Live PF measured as a fresh order, halved stage Shorts, Live regime guard, Live lanes form again

**Why stage PF looked high and Live earned less.** A position joins a Main/Real/Live lane Set once its mark is above 1
(`isActiveValidOpen`). On close the engine books the position's whole PnL, counted from its Base entry, into every Set it
belongs to, so each Set is judged on trades that were already winning when they joined. A Live order is a fresh exchange
order placed at that moment, with TP/SL from the fill price. The earlier "PF ~1.5 rising to Live" was this from-entry
number (or the old window copy). The sim now also replays every trade as a fresh order at its first valid bar
(`joinNetPct`: same strategy exit from the join price, cost once), and `scripts/sim-tactics.mts` reports that "join PF"
per stage next to the from-entry PF. The join PF is what Live earns.

**Engine fix: Live lanes never formed.** Since the empty-Set change, a Live template (`<Real Set>#row_live`) read its
own unsigned key for history. That key never receives outcomes (only signed `#lastn-*` ancestors do), so no Live lane
could qualify. `expandLastNLanes` now reads the parent's signed lane key (`stageLastNAncestors(...).at(-1)`), so a Live
lane is judged on its Real Set's own closed orders, like Real on Main.

**Walk-forward grid.** 25 symbols, 5m/15m/1h, normal / trailing-fixed / trailing-dynamic, 2 warm-up days.
A = Nov 30 - Dec 5 (604,083 trades), B = Dec 5 - 10 (609,308). Live stage, join PF:

| Tactic | A orders | A PF | A net % | B orders | B PF | B net % |
|---|---:|---:|---:|---:|---:|---:|
| T0 current | 2,799 | 1.377 | +249 | 888 | 0.548 | -93 |
| T1 records from join | 376 | 1.213 | | 92 | 0.992 | |
| T3 confirmed join (2 valid bars) | 1,189 | 1.977 | +461 | 463 | 0.477 | -88 |
| Last-N x0.5 (Short 2/4/6, +5) | 7,726 | 1.526 | +916 | 4,669 | 0.609 | -485 |
| Last-N x0.5 + regime guard 200 | 2,250 | 1.787 | +779 | 552 | 0.353 | -128 |
| Last-N x2 | 375 | 1.828 | | 28 | | |

Edge persistence, P(second-half PF > 1 | first-half PF > 1) per config: 0.55-0.77 in A, 0.28-0.38 in B (the regime
flipped). No tactic is profitable in window B. Over both windows, Last-N x0.5 with the regime guard has the best net
(Main +2,177, Real +637, Live +651 against +156 for T0) and in A Live PF (1.787) is above Real (1.496).
Overall-min samples 8 or 2 and an extra Live floor changed nothing measurable. The edge gate (T4) helped A and hurt B.

**Adopted defaults.**
- Main/Real/Live Short options halved: Real 2/4/6, Main 2/4/6 and 5, Exec/Live 2/4/6 and 5 with two wins
  (`lib/disjoint-last-n.ts`). Empty ranges still get Short 10.
- Live regime guard (`lib/live-regime-guard.ts`, on by default): while the last 200 closed Live orders (exchange and
  simulated) have PF below 1, or there are fewer than 20, new Live entries are simulated instead of sent to the
  exchange. Simulated orders keep the ring current, so trading resumes when the shadow book recovers. Settings
  `liveRegimeGuardEnabled`, `liveRegimeGuardWindow`, `liveRegimeGuardMinPf`, `liveRegimeGuardMinSamples` (Strategy tab).
- Confirmed join (`laneJoinConfirmSeconds`, default 0 = off): a position joins a lane Set only after it has stayed valid
  that long. Available, not default (it won A and lost B).
- Base lean/legacy grids use Short 6/9/12/15 (the #610 range); stale tests for stage floors and exposure caps updated.

x02 (BingX VST, 50 symbols) still needs the exchange keys and the server; it cannot be started from the sandbox.

## 2026-12-11 — Mark join restored, performing Axis, Signal trailing pruned

The join-at-entry change (f8ed7e1) is reverted. A parent position joins a lane's Set once it is open and its mark is above 1, as before, in the engine (`fillEmptyLaneSet`, `isActiveValidOpen`) and the sim (`SIM_JOIN=entry` keeps the other model as an opt-in). Sim, 25 symbols, 5m/15m/1h, 10 days to Dec 10 17:00, PF from entry: Base 1.714 (164,845 orders), Main 1.61 (80,199), Real 1.667 (31,316), Live 1.639 (11,224). With entry joins the same window was 0.878 / 0.785 / 0.807 / 0.685. Counted from the moment a position joins (mark above 1), the same orders are 0.892 / 0.839 / 0.859 / 0.859: most of the profit is made before the join.

Performing Axis (`lib/axis-performing.ts`): by default only the Axis lane prev 4 / last 1 after a losing close runs, and its prev window must reach the Axis min PF (default 1.2, at least the stage floor). Real study: 1.65 then 1.28. Settings `axisPerformingOnly` and `axisMinProfitFactor` are in the settings API and the Strategy tab.

Signal matrix study (8 sources x 162 configs x 2 directions, select Nov 30 - Dec 5, validate Dec 5 - 10): 1,284 of 2,592 lanes had PF above 1 in the first half and none in the second. Trailing distances 1.6-2.4% lost more per order than both the standard exit and the 0.8/1.2% trails on both halves, so the matrix stops at 1.2% (81 configs). Sources and take-profit values ranked differently in each half, so they are unchanged; the per-config gate (12 bootstrap, min PF 1.25, 16-result disable) stays the protection.

## 2026-12-11 — Complete sim by default, engine Signal, Block/Axis study, regime check

The Last-N sim now runs every timeframe (1m, 3m, 5m, 15m, 30m, 1h, 4h) over 10 days by default, the engine's direct indication types through the engine's own replay on 1-minute bars (`SIM_DIRECT=0` turns it off), and the engine Signal (`lib/trade-simulation/signal-replay.ts`: `evaluateSignalCandles`, its stop/target/strength/confidence gates and the dynamic trailing tick). On one venue tape every established source reads the same 1-minute candles, so the consensus is that one evaluation; venue disagreement is not simulated. The old dominated-direction stand-in is `signal_range` and now uses each config's own exit and take-profit ladder. `SIM_SIGNAL_GRID=full` adds the 162-config Signal grid; `SIM_STUDY=signal` runs only the grid with a select/validate split. `SIM_SYMBOLS` limits the symbols.

Signal study (25 symbols, 10 days): no config clears PF 1 on both halves; the default is 0.889 then 0.748 (about 1,700 orders a day).

Block/Axis study on the stage Sets (`scripts/block-axis-study.mts`, select Nov 30 - Dec 7, validate after): at Real the Axis lane p4_l1_oneg (prev 4 PositionCost ratio >= 1.2, last close negative) gives PF 1.65 then 1.28 (1,485 / 866 orders). Block with pause ratio 4 beats the stage Set on both halves at Main (0.98 / 0.76 against 0.86 / 0.69) and Real (1.07 / 0.78 against 0.85 / 0.70). Defaults are unchanged: one period chose them.

Regime check (15m, same code): Nov 25 - Dec 5 gives Base 1.652, Main 2.451, Real 2.584, Live 1.605 (99 Live orders); Nov 30 - Dec 10 gives 0.947, 0.696, 0.668, 0.463. Per-policy books show the same: a period where a config's results persist lifts PF at every stage, the next one reverses it. There is no causal leak: the strong days stay strong whether they open or close the window.

## 2026-12-11 — Full sim with entry joins; Block floors and Real Block fallback

Full rerun with joins at entry (the default now): 10 days, 25 symbols, 5m+15m+1h, every configuration (1,048,735 raw trades, PF 0.888, 30,685 Base Sets). Base 313,753 orders PF 0.878, Main 150,123 PF 0.785, Real 45,641 PF 0.807, Live 9,992 PF 0.685. With entry joins PF from entry and from join are the same, and it is below 1 at every stage: these indications have no persistent edge on this period, so the stages cannot lift PF (the CTS-H reference states this). The planted-edge stress test shows the engine does lift PF when an edge exists.

`block-stage-floor` expected the fixed 1.25/1.15 window floors that c631c6b removed on purpose (the stage minimum is the window floor); the test now checks the stage minimum. The Real Block overlays called `stageFloor(source, "real")` without the caller's metrics, so a set without its own take-profit used the connection default instead of the passed Real minimum; all twelve calls now pass `metrics.minProfitFactor` as the fallback, as Base and Main do.

The sim's `block` strategy was a PnL x1.2 overlay. Block and Axis are now lanes of each normal configuration (`lib/trade-simulation/block-axis-variants.ts`): Block Count C at 1 + C x ratio x step with the engine lifecycle (win pauses C x pauseRatio entries and resets the step; C non-positive closes raise it), Axis lanes (prev, last, outcome) filtered on the parent's earlier closes. Each lane is its own Set. `SIM_VARIANTS=none` turns them off.

15m, 10 days, 25 symbols: parent (normal) raw PF 0.929, Block 0.816 (127,773 trades), Axis 0.998 (300,040). Stage PF stays below 1 for all three (Block Real 1.062 on 161 orders, Axis Live 1.095 on 7, too few to read). The Block step-up after losses enlarges losing streaks on data without an edge: steps 1 gives raw PF 0.834 and 14% lower drawdown than the default 3. That is one period without validation, so the engine defaults are unchanged. `SIM_BLOCK_STEPS`, `SIM_BLOCK_RATIO` and `SIM_BLOCK_PAUSE` set the sim's Block lifecycle.

## 2026-12-11 — A lane is judged on its stage's Set, and the sim runs every configuration

A lane is evaluated on its stage's Set (the parent's closed orders), within that lane's own policy. It is no longer judged on its own closes first: a lane judged on its own closes froze for good once they failed, because a failed lane takes no entry, so its closes never change. Its own closes are the tape of the next stage, where it is the Set. The expansion reads no lane key at all now.

The Last-N trade sim keeps one Base Set per configuration (symbol, timeframe, indication config, strategy, direction), as live does, over every timeframe in `SIM_INTERVALS` (paged bars with OHLC) and every strategy (normal, trailing-fixed, trailing-dynamic, block, dca). `SIM_COORD=family` restores the earlier per-family grouping; `SIM_JOIN=entry` makes a lane take positions at entry instead of once their mark is above 1.

10 days, 25 symbols, 5m+15m+1h, 5 strategies (1,048,735 raw trades, PF 0.888, 30,685 Base Sets), PF from entry: Base 1.686, Main 1.535, Real 1.662, Live 1.645 (14,925 Live orders). PF from the join point (where a new stage's order would open) is below 1 at every stage (0.927, 0.845, 0.895, 0.910). As the CTS-H stage reference states, PF holds through the stages only when Base has a persistent edge; these indications do not show one out of sample.

## 2026-12-11 — Independent stage listings, sequential Last-N ranges, change-only evaluation

Each new stage Set starts empty and is filled only with the related parent's active open positions above 1, on its own lane. A filled position joins the lane Set's ledger, so its close is booked to that Set's own listing. A lane Set never borrows a closed window: too few own closes is insufficient, so it is not valid. Ranges are decided in sequence (Last, then Short, then Long). A negative range validates when its positions are negative on average. The whole window must also hold a profit factor of at least 1 on top of the stage or take-profit floor. An empty Short is Short 12, positive. A parent's lanes are evaluated again only when its closed counts change, with a full evaluation at least every 5 minutes. No child cap is applied.

10-day sim (25 symbols, 15m, causal, raw 19,021 trades at PF 0.893): Base 31,128 lanes, 7,023 closed orders, PF 1.843. Main 67,472 / 4,554 / 1.747. Real 34,896 / 2,171 / 1.503. Live 10,146 / 842 / 0.875. Compared with the previous run (different raw trades after main added indications): Real PF rose from 1.181 and Live from 0.562, and orders rose at every stage. Live is still below 1 out of sample.

## 2026-12-10 — Lane Sets fill from the parent's active entries, at the moment they are valid

A later-stage lane Set (under a Main or Real lane) now fills only from its parent lane Set's current active entries. Positions keep their Base key when they open, so the old key match never found them and Real/Live Sets stayed empty. A lane under a Base Set still fills from that Base Set's open positions. Every pass starts empty and takes the open positions above 1 at that moment. In the sim, a position joins a new Set when its mark first goes above 1 and only if the lane is valid then; a position never above 1 while open joins nothing. 25 symbols, 10 days, 15m (raw 14,501 orders, PF 0.858): closed PF counted from entry, as the ledger books it, Base 1.919 (3,333), Main 2.051 (1,790), Real 1.181 (606), Live 0.562 (125). Counted from the join price, what a new order opened at the join would earn, Base 0.938, Main 1.068, Real 0.616, Live 0.321. The difference is the gain each position already had when it joined.

## 2026-12-10 — New stage Sets start empty and evaluate their own closed orders

At every stage a validated lane becomes a new Set that starts empty. It is never filled with the parent Set's entries or a copy of the window that cleared. It takes the active valid open positions (open on the lane or its parent, mark above 1) on every pass, and each one is registered as a member of the new Set, so its close is booked to that Set's own ring. The next stage evaluates the Set only on those closed orders; too few is not evaluated. The paper score and `progressLastNLanes` follow the same rule causally: an entry belongs to a lane's new Set only if the lane was valid at that entry, and an open position is never read as a close. Retest, 25 symbols, 3 days, same cached bars: the old window copy booked Base 400 orders at PF 1.505 (Main 1.578, Real 1.602, Live 1.604), but those were the closes that validated the lanes. The empty Sets book Base 111 closed orders at PF 0.57 plus 98 open orders above 1 (90 dropped at or under 1), Main 7 closed at PF 0.093; Real and Live do not yet have enough own closes in 3 days.

## 2026-12-10 — After PF rises with the stage again

The open fill had become the scoring tape, so the stage profit factor was either infinite or stuck. A new Set is still created empty and filled only with opens above 1. The profit factor is the validating window, each order once. On the 25-symbol, 3-day book that is Base 1.505, Main 1.540, Real 1.555, Live 1.556. The lowest window ratio rises with the floor: 1.102, 1.113, 1.126, 1.138. The raw book is still a loss, profit factor 0.646.

## 2026-12-10 — Before and after the empty Set

The sim was writing every open mark into the new Set, including marks at or under 1, and a later stage read that whole coordinate book again. A new Set is created empty. Only an open position whose profit factor is already above 1 is filled in. 90 Base opens were dropped for that. The closed window is the before column, not the Set.

25 symbols, 3 days. Raw book 3,753 orders, profit factor 0.646. Before means the closed window copied into the Set. After means the empty Set filled with opens above 1.

| Stage | Before orders | Before PF | Before entries | Created empty | Still empty | Dropped ≤1 | After orders | After min ratio |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Base | 395 | 1.537 | 1,305 | 70 | 57 | 90 | 114 | 1.019 |
| Main | 310 | 1.452 | 5,378 | 30 | 0 | 0 | 70 | 1.153 |
| Real | 288 | 1.428 | 18,875 | 86 | 0 | 0 | 70 | 1.153 |
| Live | 287 | 1.397 | 101,521 | 338 | 0 | 0 | 70 | 1.153 |

After profit factor is infinite because every filled open is marked positive. BTC-USDT signal long was created empty, dropped 14 opens under 1, and stayed empty instead of keeping its 19 closed rows. DOGE-USDT signal short was created empty and filled with 21 opens at 1.238.

## 2026-12-10 — Trade sim orders and profit factor

Same 25-symbol, 3-day run. Raw book: 3,759 closed orders, profit factor 0.647, net −624%. The old copied windows stay above 1 (Base 399 orders, PF 1.531; Main 313, PF 1.457; Real 288, PF 1.435; Live 287, PF 1.408). The new Sets are filled from open orders: Base 197 open, mark PF 0.935; the ones that still clear the next floor are 105 open orders, all marked positive. Window ratios stay above the floors (1.102, 1.147, 1.147, 1.147). The open mark at Base is not a profit.

## 2026-12-10 — Trade sim diff: new Sets start empty

The 25-symbol, 3-day sim now runs both ways. The old lane Set copied its closed window in. The new one is created empty and is filled only with positions still open on that coordinate. 764 positions were open at the end. Base created 77 Sets empty: 41 stayed empty, 36 were filled, 447 open entries against 1,477 closed rows copied before. Main 52 filled Sets and 812 open entries against 5,966 copied closes. Real 284 against 20,692. Live 2,872 against 109,650. One open position is written into every lane of its coordinate, so the live fill count is not 41,048 distinct positions. The raw book is still a loss, profit factor 0.646.

## 2026-12-10 — A new lane Set is created empty, then filled from open positions

A lane Set on a new stage is created with no entries. It is then filled from the connection's open book, and only with positions that are actually open, above 1, and on that lane or its parent. A closed fill, a catalog "new" slot, a position at or under 1, and another lane's open position stay out. The measured window remains the bootstrap used to judge the next stage. It is not copied into the entries. Retest of one Main lane: created `[]`, kept `open-valid` and `open-on-lane`, dropped the closed 1.9, the 0.8 open, the catalog slot, the sibling, and the other symbol.

## 2026-12-10 — Continued Sets stay above 1

Base minimum is above 1, so a Set that continues has to stay above 1. The new stage Set is a fresh copy of the window that just cleared, not the fills that came after it and not the earlier tape. The next stage starts on that new Set. A window that is not above 1 is not processed. On the 25-symbol, 3-day resim the raw book is still a loss (3,820 trades, profit factor 0.629, net -687%). The windows that cleared are not: unique profit factor Base 1.487, Main 1.456, Real 1.647, Live 1.649. The lowest window ratio rises with the floor: 1.103, 1.113, 1.126, 1.133. Floors were not lowered.

## 2026-12-10 — A new stage Set no longer reads the Base tape

The 25-symbol, 3-day resim showed the bug. Base kept 171 lanes. Main then built 3,649 Sets, Real 59,875 and Live 1,313,825, because a short window borrowed every earlier Base close. A new Set now keeps only the trades that lane admitted, and the next stage reads that Set. The same window then gives Base 171 lanes, Main 8 and Real 0. Evaluation ratios still clear the rising floors (Base 1.1003, Main 1.1209). The trades those lanes actually took do not: Base booked profit factor 0.532, Main 0.839. The raw book is 3,839 trades, profit factor 0.633, net -687%. Floors were not lowered. No book here is profitable.

## 2026-12-10 — Validated lanes continue, and Main adds Short 10

A lane that clears its minimum profit factor continues. The new Set at the next stage keeps that lane's positions (the same entry array, not a clone and not an empty Set). Empty Sets were the bug: Main built nothing from them, and Real/Live rows dropped the positions after the window passed. Main's Last-N Short range is now 4, 8, 12 and 10, all on positive results, with no extra win rule. Real stays 4, 8 and 12. Exec still adds the two-win rule. No new trade book was run, and none is claimed profitable.

## 2026-12-10 — Each stage Set carries only its lane

Base still calculates every config Set and keeps a Set only when its profit factor and drawdown time pass. Each Last-N config is its own lane and its own new Set on the next stage. That Set does not copy the Base catalog. It carries the previous Set's active positions, and when none are open it carries the window that just validated. The next Last-N reads that window, then the lane's own closes. A window under its floor still does not continue. No new trade book was run, and none is claimed profitable.

## 2026-12-10 — Stage windows use the rising take-profit floor

A Last-N window was still forced to classic 1.25 on Long and 1.15 on Short, so the take-profit ladder (default Base 1.10, then 1.11, 1.121, 1.1331) never decided a stage. Every window now uses that stage's own minimum, and a later stage is stricter. Prehistoric backfill and the Base parent tape now keep enough closes for the Base lanes (113 on the full grid, not the 5-close gate). A window under its own floor still does not continue. Connection x02 was not started: this sandbox has no Redis, no X02 credentials, and no managed tunnel.

## 2026-12-10 — Stage minimum uses the take-profit price distance

The stage floor was using the take-profit step count. One step is 0.1% of market price, so 5 steps is a 0.5% target, not 5. Base is neutral 1 plus 20% of that distance. Each later stage adds 10% of the premium. The default target is 0.5%: Base 1.10, Main 1.11, Real 1.121, Live 1.1331. A 5% distance is still Base 2, Main 2.1, Real 2.21, Live 2.331. An explicit market percent is used as that percent. A step-only config is converted at 0.1% per step. A window under its own floor still does not continue. The 12-symbol book was not rerun.

## 2026-12-10 — Stage minimum comes from each set's take-profit

Each config Set is judged on a floor calculated from its own take-profit PositionCost multiple, and each later stage raises that premium on its own. Base is neutral 1 plus 20% of the multiple (factor 2). Each later stage adds 10% of the premium above 1 (factor 1). Take-profit 5 stays Base 2, Main 2.1, Real 2.21, Live 2.331. Take-profit 1 is Base 1.2, Main 1.22, Real 1.242, Live 1.2662. A set with no take-profit keeps the connection fallback. A window under its own floor does not continue. The published stage figure is that evaluated PositionCost ratio, and it is omitted when nothing clears. The earlier 12-symbol book was not rerun: that report used Base 2 for every set.

## 2026-12-10 — Stage profit factor is the evaluated window

A stage no longer publishes the profit factor of the trades opened after a window. That forward book was under the raw book and under the floor, which is not an evaluation. The figure a stage keeps is the PositionCost ratio of the window it judged. A window under that stage's minimum does not continue. A negative Last is still a loss window and is not folded into a second classic profit factor. On 12 symbols, one prehistoric day and one trade day (2026-12-08 through 2026-12-10, 1-minute BingX), direction, move, active, optimal, trend and Auto (129 Common indicators) all ran. The base gate admitted 93 trades. No Last-N window cleared Base 2.00, so no stage profit factor is printed. The raw normal book was profit factor 0.27.

## 2026-12-10 — Validated Last-N lanes continue

A block the policy already validated is no longer failed because a negative Last pulls the blended classic profit factor under the stage floor. That second check was dropping sets `evaluateBlocks` had passed, so the next stage never saw them. Each validated policy is now its own Set. The Set's entries are the trades that policy admitted. The next stage reads those entries, and uses the ancestor tape only while its own window is short. A mature failure still does not fall through.

The 25-symbol, 3-day BingX 15-minute book (all 25 loaded, 7–10 Dec 2026, 0.08% round trip) is not a profitable book. After collapsing configs that took the same bar the same way: 3,744 trades, profit factor 0.695, net −532%, drawdown 535. Trend-break was the only raw family above 1 (profit factor 1.601, net +30.5%, drawdown 6.2, 140 trades) and it did not clear a Last-N window at the stage floor, so it opened no lane. Floors were Base 2, Main 2.1, Real 2.21, Live 2.331, with 360 / 18 / 18 / 24 policies. Continued unique trades: Base 172 sets 188, PF 0.60; Main 547 sets 2,708, PF 0.67; Real 553 sets 40,244, PF 0.67; Live 550 sets 839,347, PF 0.66. Pattern, range and signal are what continued, and each stayed under 1. The lane count is the grid on those parents, not 839,347 different prices.

## 2026-12-10 — Trend-break situation

A trend break is now its own indication. It fires only when the close breaks the prior window, the last third agrees, that third is at least as active as the earlier part, and the earlier part (the prehistoric window) was already going the same way but not faster. Price drawdown during the window has to stay inside the last-part move. On 24 mixed tapes the kept breaks stayed above a 1.25 profit factor, with chop trades under a third of the book. The existing family book still clears.

## 2026-12-10 — Signal short, medium and long

Public market-data sources stay the inputs. The signal itself is still calculated locally. Short, medium and long are separate strategy coordination ranges (`signal-short`, `signal-medium`, `signal-long`), chosen from the stop distance. A config fires only when two lookbacks agree. The 5-day, 24-symbol book kept every short, medium and long exit that averaged at least one signal a day with profit factor above 1.25: bracket, fixed trailing, and dynamic trailing at 20% and 40% of the favorable peak. Fixed trailing does not change the stop distance from entry. Auto PF uses 24 closes and then waits 12. A losing sample is rejected by the same gate.

## 2026-12-10 — Process every config; hold time pauses between calcs

Every thin and intense range config is processed. Last-N minimum profit factor and maximum drawdown time decide which of them validate forward. The Last-N child ceiling is 4,096 (0 is still no limit). A live exposure cap may be set up to 32; 0 is still no limit.

Automatic max hold is calculated per strategy Set, including Axis and Block. Twelve closes can decide; twenty-four replace that when they have an answer. The choice has to beat the default cap, and it has to beat a measured no-stop path when that path was recorded. A result of 0 turns the time stop off. The same Set is not recalculated until 12 newer closes exist.

## 2026-12-10 — One strategy config per range

A 30-symbol, 900-bar book kept thin Micro, Minimum and Short (drift profit factor above 2, chop trades under a fifth, drawdown under 3). Intense used the same gate and the same trades, so it is no longer a second processed config. Each family config is stamped with its range (lookback 6 and under is micro, 12 and under minimum, 20 and under short). The strategy Set key now keeps that range, including the existing low-range suffix, instead of folding it into main. The prior-bar family check no longer copies the whole close series. Volume baseline for a family order is the last 60 bars.

## 2026-12-10 — Micro and Short range settings

Stable-13's 14-day short-range scan had no configuration positive after costs. The walk-forward that finished positive used Block count 2 at volume ratio 0.2, a small target and a wide stop (net PF about 1.07, drawdown about 2.5%). Extreme RSI fades are not that result. Thin and intense profiles for Micro, Minimum and Short keep a three-close continuation only when the span clears several round trips, veto when RSI is on the wrong side of 50, and add the 0.2 Block ratio only on the clearer span. On the synthetic books, thin Micro and Short clear their drift with drawdown under 3 and chop trades stay under a fifth of the drift count. RSI reversion and the RSI turn now step through the shorter periods and the level-5 grid. Last-N is labeled as stage progress for every Set, not a strategy type. Pause is no longer listed as one.

## 2026-12-09 — Micro continuations

Large minute-bar scans do not keep naked engulfing, pin, or inside-bar fades after costs. The one short-horizon result that still shows up is a continuation with a larger trend. Added three opt-in Common types: engulfing with the 4× trend and a range above the recent average, an inside-bar break only with that trend, and a two- or three-close impulse of at least a fraction of ATR. The close-only pattern family also has `micro_impulse` on lookbacks 4 and 6, held for 3 bars at the micro size. On a 0.10% drift it fires and the matched chop tape fires less. The mixed-family book still clears PF 2.

## 2026-12-09 — Statistics show the evaluation floors

The settings overview, the statistics Overview and Strategies tabs, the system threshold dialog, and the connection stage dialog were still showing the old 1.20 / 1.30 sliders, and the PositionCost multiple was `value / 0.1` (2.00 looked like 20× instead of 10×). They now use `effectiveStageFloors`, the same helper the engine loads. A saved slider below the take-profit formula is labeled as below the evaluation minimum. A saved 7 is ignored. Each stage card also shows its independent lane count. Default display: Base 2, Main 2.1, Real 2.21, Live 2.331.

## 2026-12-09 — Exec lane lineage

A lane that requires short-window wins ends its key in `:w2`. The ancestor matcher required the old ending, so that Set was not recognized as a parent and the next stage dropped it. The matcher now accepts the win suffix. A win-rule lane and the same lengths without the rule stay different keys, and both remain on their own ancestor path.

## 2026-12-09 — Stage floors keep rising, lanes stay distinct

- The take-profit formula is no longer cut off at the old 2.30 slider cap, which had pinned Live to 2.30 and, for a larger take-profit, pinned every later stage to the same number. Default floors are Base 2.00, Main 2.10, Real 2.21, Live 2.331. A take-profit of 8 continues 2.60, 2.76, 2.936, 3.1296. The manual slider still cannot be saved above 2.30.
- A lane key includes the short-window win requirement, so an Exec lane and a weaker lane with the same lengths do not share a Set. The settings module imported a stage constant it never declared; loading it threw.
- A post-stage lane is still admitted only when its measured PositionCost ratio is at least that stage's floor. On a 40-seed tape built to be able to clear those floors, 333 lanes were admitted and none were under the floor.

## 2026-12-09 — Family gates after a one-position sim

- A signal that was already true on the previous bar is not emitted again. Each config holds one position, then waits.
- The move has to clear that window's own noise, not just the fee. On 36 synthetic tapes (chop, then drift, reversal, or more chop; 700 bars; cost 0.05%, one position per config) the book was 382 trades, mean about +0.54%, profit factor about 80. Trend, drift forecast, channel break and the stricter patterns carried it. Chop and reversal barely traded. Fibonacci still fires on a real swing whose last part has turned, and it did not qualify often enough on that tape to be part of the profit.
- The drift in that tape is built in. This is not a live market result.

## 2026-12-09 — Extra indication families

- Pattern, Fibonacci pullback, forecast, geometric channel and trend-plus-last-part each run as their own config, including the short lookbacks. They do not share state.
- On a 24-symbol synthetic tape (drift and short-horizon reversal) a hold of the longer trend, the drift forecast and the channel break cleared a 0.05% cost. The one-bar reversal forecast lost about 0.10% per trade, which matches the published result that the 15-minute reversal is about 1.3 bp against a 5 bp round trip. Fibonacci did not clear the cost on that tape. Micro reversal and Fibonacci therefore keep a smaller default order weight. A volume spike never increases size; it only shrinks the order toward the tape's own baseline.
- This was not a live multi-week market replay.

## 2026-12-09 — Volatility-adjusted pause for small targets

- The re-validation distance is no longer only a fixed percent. When a lane knows its volatility and its take-profit, the required move is a multiple of that symbol's volatility, raised by the interference setting (default 1.5), and capped under that config's own take-profit. A 0.08% target asks for about 0.022% after a win and 0.045% after a loss, not the fixed 0.10% / 0.40%.
- A take-profit under 0.50% also shortens the timer, so a small target is not stuck behind 30s or 120s.
- The gate is still one lane: symbol, indication type, config and direction. A controlled replay of 384 such lanes kept a positive sum after cost and blocked the noisy re-entries. That replay is not a live market result.

## 2026-12-09 — Optimal pause per indication lane

- A re-validation of the same indication, type, config and direction waits until both its time and its minimum price move have cleared. Long and short do not share that wait.
- A win and a loss on the same direction use different gates (default 30s and 0.10% after a win, 120s and 0.40% after a loss). Once a lane has enough of its own results, it picks the time and distance pair on the settings grid that would have kept the winning re-entries and skipped the losing ones, separately for each outcome, and holds that choice for the configured sample count.
- The settings card is Optimal Pause on the indication page.

## 2026-12-09 — Stage min PF is a share of take-profit

- Base eval min is neutral 1 plus a share of the take-profit PositionCost multiple. The share is a setting from 1 to 10 in steps of 0.5; the default 2 is 20%. At the default multiple of 5 that is 2.00.
- Each later stage raises the premium above 1 by another setting, same range, default 1 (10%). 1.20 becomes 1.22. Defaults are Base 2.00, Main 2.10, Real 2.21, Live 2.30.
- A Set that carries its own take-profit multiple is judged against that multiple, not the default. Auto PF is still calibrated per Set and then held until the configured number of new closes.
- A passed Main, Real or Live row stores the minimum it was judged against. The settings page shows those evaluation minimums.

## 2026-12-09 — Base negative Shorts, rising stage PF, no lane cap

- Base Long stays 10–60 step 10. Base Short also runs 4, 8 and 12 on negative results, beside the positive Shorts already on main. That is 360 Base lanes per Set.
- Stage PF defaults now rise: Base 1.20, Main 1.30, Real 1.40, Live 1.50. A later stage that is not strictly above the one before it is lifted by one 0.02 step, up to the 2.30 ceiling. Equal stages no longer pass the same PF again.
- A configured per-parent child cap is not applied. Every lane that clears its stage is kept, and the next stage builds its own lanes from those. The ranking pass that used to sort and drop children is gone.

## 2026-12-09 — Performing Short configs from the Stable grids run on main

- Empty Last-N settings on main now process the positive Short counts that the Stable-15 catalog and the named lane config actually evaluated: Base 6, 9, 12, 15, 16, 20 and 24. Main and Real re-check Short 4, 8 and 12 on positive results (the Stable-15 ongoing performing shorts) instead of a Last-only loss window. Exec keeps those three plus Short 10, and every Exec Short needs two wins.
- A positive Last now has to clear the Short floor (1.15, or the stage minimum when that is higher). A net gain alone is no longer enough, so a qualified Last window stays above 1.
- This is the admission rule. It does not make the next trade's outcome PF stay above 1. The Axis lookahead result on the older Stable snapshots is not restored.

## 2026-12-09 — 3-day sims on the Exec-aware defaults (RR 2, 30 symbols)

- Selection window (12-02 to 12-05): Base 811 passed, PF 0.846; Main 549, PF 0.988; Real 538, PF 0.992; Exec 538 trades, net -0.19 USD, PF 0.992. The previous grid had Exec at 879 trades, PF 0.907. Fewer trades and a higher PF, still below 1.
- Later window (12-06 to 12-09, not the earlier out-of-sample window): Exec 174 trades, net -4.73 USD, PF 0.506. Not positive.
- Conclusion: the stricter floors lift the selection-window PF but do not produce PF above 1 out of sample. No claim of high PF is supported.

## 2026-12-08 — End stage removed; Exec carries the last Last-N evaluation

- Stages are Base, Main, Real, Exec (`live`). `end`, `endProfitFactor`, the End PF default and `endStageBlockPolicy` are gone; a saved `end` entry is ignored on load.
- Window floors (`shared/cts-lastn/blocks.ts`): Long clears 1.25, Short and Last clear 1.15, or the stage minimum when that is higher. A negative Last now needs losses divided by gains to clear its floor (it only needed a net loss before).
- Full default lanes: Base Long 10–60 step 10 × Short 6/9/12 (positive) × Last 0 or 1–5 negative = 108. Main and Real: no Long, no Short, Last 0–5 (5 lanes). Exec: no Long, Short 10 positive with at least two wins (`shortMinWins`), Last 0–5 (6 lanes). Compact keeps Long 10/30 and Short 9/12.
- The Strategy tab offers Short 6, 9 and 10 and a "Short minimum wins" field per stage.
- Not shown: higher realized PF. The 3-day simulations had a negative end stage at every exit RR; these floors tighten what is admitted and do not by themselves make results positive.

## 2026-12-08 — Live Axis definition tested causally: no positive setting

The live Axis (`expandAxisSets`) works per parent Set: `prev` gates on the mean PositionCost ratio of the Set's last `prev` closed results (fixed gate `PREVIOUS_POSITION_MIN_PF_RATIO`, 1.1), and `last` tags the Set positive or negative from the mean of its last `last` closed results. `deriveAxisTrades`, which the historic backtests and the simulator use, models something else (positives counted in a window, with a consecutive-loss pause). Neither the simulator's Axis family nor its figures describe the live Axis.

`scripts/analyze-axis-conditions.ts` applies the live definition to the booked trades of two simulator runs, per parent Set (symbol, type, direction), counting only results whose trade had closed at the entry. It covers `prev` 4/6/8/10/12, `last` 1/2/3/4, both outcomes and gates 1.0/1.1/1.2/1.3 (160 conditions). Tuned on the selection window (12-02 to 12-05) and read once on the out-of-sample window (12-05 to 12-08), 3 days, 30 symbols:

| RR | Baseline PF, selection / out of sample | Eligible conditions | PF above 1: selection / out of sample / both |
|---|---|---|---|
| 0 | 0.796 / 0.692 | 26 | 0 / 0 / 0 |
| 2 | 0.881 / 0.789 | 102 | 6 / 0 / 0 |
| 3 | 0.990 / 0.798 | 137 | 82 / 12 / 7 |

At the live gate (1.1) the conditions that look best on selection lose out of sample: RR 2 `8|4|neg` PF 1.40 to 0.80, RR 3 `6|4|neg` PF 1.60 to 0.77. The one RR 3 condition that stayed above 1 out of sample, `8|2|neg|1.3`, has PF 1.046 on 255 trades, a mean of +0.023% per trade with a 95% bootstrap interval of −0.110% to +0.160%, so it is not distinguishable from zero. Axis only selects which entries to take. It cannot create an edge when the entries it selects from have a negative expectancy after costs, and none of the tested Axis settings changed that. No default is changed.

## 2026-12-08 — Axis admission uses only closed results; 3-day sims re-run

Canonical `/workspace/CTS-K-N`, main `06cb1e4c` ([PR 606](https://github.com/mxssnx-creator/CTS-K-N/pull/606)).

`deriveAxisTrades` judged each entry on the results of earlier trades whether or not those trades had closed. A result now counts once its trade has closed at or before the entry being judged. A replay of the trade-window simulator's Axis family reproduced its reported figures exactly, so the cause is confirmed. With the default `prev 12, last 4, cont 1, pause 4` and the fix, the 3-day, 30-symbol windows at RR 2 give:

| Window | Before: trades / PF / net USD | After: trades / PF / net USD |
|---|---|---|
| Selection 12-02 to 12-05 | 1240 / 15.77 / +114.13 | 2442 / 0.852 / −17.05 |
| Out of sample 12-05 to 12-08 | 855 / 11.72 / +74.73 | 1895 / 0.791 / −19.04 |

The historic Axis backtests call the same function, so their Axis figures change too. The live Axis admission path is not traced; it still needs a check against closed positions only.

Sims on current main, selection and out of sample, RR 0, 2 and 3 (`scripts/simulate-trade-window.ts`, public klines, no orders): end-stage net is negative at every RR on both windows (out of sample: RR 0 PF 0.609, RR 2 PF 0.715, RR 3 PF 0.812). RR 2 had the best end-stage PF on the selection window (0.907) and fell to 0.715 out of sample, so the exit setting is unchanged. The stage floor fix does not change sim results: the simulator's scorer applies its own floor. Held per-Set floors in the scorer gave identical results; net-only negative polarity moved the end stage by one to two trades.

Checked against Stable-14: its block floor is also 1.000001, and PF is held at the stage gate (`positionCostRatio >= minProfitFactor`). Main keeps that gate, adds `realizedProfitFactor > 1`, raises the block floor to the stage minimum, and loads the stage minimums non-decreasing. `__tests__/unit/stage-row-pf-floor.test.ts` checks over random windows that no Real or Live row that may open entries is below its stage minimum, and that a qualified block window is at least its reported floor.

## 2026-12-08 — Per-Set auto PF calibration and stage floor

Canonical `/workspace/CTS-K-N`, branch `claude/post-stage-pf-floor` (PR 602). Block evaluation now starts its floor at the stage's own PF minimum on every window reader, not only on the lineage tape. Blocks at a classic PF just above 1.0 no longer qualify under Base 1.2 or the downstream 1.3.

Auto PF is calibrated independently for each Set and policy. It is calculated once the ring holds `required + 24` closes, then held for `autoPfRecalcSamples` further closes (default 12, range 1–500, Strategy tab). Block decisions still use the live ring on every close. The design and the checklist for the other CTS projects are in [auto-pf-calibration.md](auto-pf-calibration.md).

End stage: its metrics, `endProfitFactor` setting and route acceptance are wired. Named lane configurations give End its fixed Short-20 policy. `blockPrefix` keeps every supplied value by default, so auto calibration is no longer silently disabled above 95 closes.

Open: negative-polarity blocks still require the loss side to reach the floor (since #587). Stable-13/14 required only a negative net. Left for an explicit decision.

## 2026-12-01 — Last-N short 12–24 and every Last sign

Canonical `/workspace/CTS-K-N` is main `3a43e22` ([PR 595](https://github.com/mxssnx-creator/CTS-K-N/pull/595)), from `3cb5595`. The verified pre-edit checkpoint is `/workspace/backups/CTS-K-N/20261201T131925Z-before-lastn-short-12-24`. Empty or scalar Last-N settings now process base, main, real and live. Short counts are 12, 16, 20 and 24. Last is each count 1–5 crossed with both signs. Long stays 10, 20, 30, 40 and 50. An explicit grid is not rewritten. The catalog is 1,040 signed policies (13 × 4 × 5 × 2 × 2). The default stage grid is 400 choices.

The paper trade window is 50 trading hours and 48 prehistory hours, 25 BingX symbols, end `2026-11-30T09:52:00Z`. It is public klines only. No keys and no orders. Normal net was −18.49 USD (PF 0.399). The Last-N paper filter admitted 9 of 781 Normal entries, all losses, net −0.675 USD, PF 0. Main, real and live matched that result by ancestor bootstrap because their own windows stayed shorter than 23 closes. One of 192 Base-gate buckets reached the 79-close maximum. Long 50 never qualified. This is not a profitability result and not production readiness. x02 parity and deployment were not run.

## 2026-11-27 — holding time and exact final qualification

Canonical `/workspace/CTS-K-N` uses branch `codex/max-auto-hold-time-20261127` from merged main `d38febc3c21f0ca628e8b5a2f2ad424db5632592`. The containing pull request records the published revision and hosted checks. The verified pre-edit checkpoint is `/workspace/backups/CTS-K-N/20261127T102746Z-before-max-and-auto-hold-time`.

The system timer and range caps now govern paper, replay and exchange positions. Confirmed exchange fills anchor the timer. Auto Hold requires matching fixed-protection paper evidence and remains opt-in. Mature Real, Live, Block and DCA outcomes enforce actual net PF before admitting more exposure. The [verification](verification/max-auto-hold-time-20261127.md) gives the 14-day, 32-symbol results, exact configuration coverage and reproduction. The study kept the profitability gate open. x02 access and deployment remain pending.

## 2026-11-27 — Auto PF and exact performance evidence

Canonical `/workspace/CTS-K-N`, branch `codex/auto-pf-quality-20261127` from the merged independent-stage release `822c0959860b08f176945af83f322f2d69e0112e`. The verified pre-edit checkpoint is `/workspace/backups/CTS-K-N/20261127T084558Z-before-auto-pf-replay-and-qualification`. The containing pull request records the published revision and GitHub verification runs.

Complete winning calibration groups contribute to Auto PF. Exact Last-N paths share the same settlement validation and reuse calibration across sibling windows. The Live loss gate tracks the dispatched intent. Signal ranking separates individually attributed venue outcomes, paper positions and public replays. Ordinary, Axis, Block and Trailing replays use single-entry positions.

The [verification](verification/auto-pf-quality-20261127.md) gives the two 48-hour trading periods and two 48-hour warm-ups, 32-symbol stage comparison, catalogue coverage and runner commands. No stage profile met the repeatability gate. The 82 focused native Redis tests and five shared Last-N tests passed. The simulated SSH fixture now supplies its own free-volume measurement, independent of the workspace disk. Provider removal requires actual settlement evidence. Current x02 exchange parity and deployment remain open.

## 2026-11-27 — independent Last-N descendants from Base through Live

The canonical branch `codex/exact-lastn-stage-lineage-20261127` was rebuilt from GitHub main `df70eb9dc97100fb96e8fa3eb7b82e092cb33059`. Each qualifying Set now owns a new identity per configured Long, Short and Last alternative at every stage. Exact paper and exchange ledgers validate each child, with bounded source reads and independent attribution. Existing held positions remain on the owned protection path. See [verification](verification/exact-last-n-stage-lineage-20261127.md) for the compared branches and replay results.

The 32-symbol, 14-day BingX replay and separate BTC/ETH confirmations left the profitability release gate open. Cold-start evidence for an unmeasured exact Base configuration and x02 parity remain open. The pre-edit verified checkpoint is `/workspace/backups/CTS-K-N/20261127T050958Z-before-exact-lastn-stage-lineage`.

## 2026-11-27 — exact stage entry eligibility

The forward-stage branch combines the current main Trend-Reversal work at `36a0a399` with the signed Auto PF branch at `aa13b48a`. Rows retained for owned-position handling carry current entry eligibility separately. A failed Short or Last window still reaches held-position management. New ordinary and Block exposure still require a qualified current row.

The coordinator, signed-stage, settlement and owned-outcome suites passed 86 tests. TypeScript and the recreation manifest verifier completed. The canonical checkout remains at its existing local revision. The pre-commit checkpoint is `/workspace/backups/CTS-K-N/20261127T005420Z-forward-set-lineage-pre-commit-20261127`. Market and x02 settlement PF for this revision remain unmeasured.

## Current continuation — 2026-11-27 — Trend-Reversal

Seven opt-in Common profiles use completed candles, independent parameter/side identities and standard stage admission. The Signal settings list separately validated candidates using the existing BingX market-data provider. They reuse the provider request and stay off until selected. Provider consensus still accounts for the common venue.

Canonical main was recovered from the verified source bundle for `794ddcd5dda377deba2590d9e9d73a92b1beaa8e`. The 12-symbol, 48-hour cross-project study did not justify a profitable default. Type checking and focused Common and Signal tests completed. Full CTS-K-N native funded forward PF and venue execution remain unmeasured. No deployment or account mutation occurred.

## 2026-11-26 — Auto PF for signed position windows

Strategy Settings expose a whole-number Auto PF ratio from 1 to 10, with default 4. Configured signed stage windows use their own 24 older closes for calibration after excluding the decision window. A negative Short window needs loss-to-gain evidence at the applicable floor. A negative Last remains a signed trigger. Closed-position and venue readers retain their separate evidence scopes.

Source branch `codex/stage-auto-pf-20261126` starts at local revision `cb4b39d8`. The pre-edit verified checkpoint is `/workspace/backups/CTS-K-N/20261126T160718Z-signed-short-last-auto-pf`. Type checking and the focused PF and owned-outcome suites completed. CTS-K-N market and x02 evidence for this revision remain pending. No service or deployment changes were made.

## 2026-11-26 — Independent Last-N stage validation

Configured signed blocks now use the complete settled window for the stage's PF and drawdown. Long can be omitted when another block is configured. Short counts up to 30 are available in Settings. Each signed condition still uses its own nonoverlapping block. A Set that has reached the venue sample threshold keeps an unavailable exchange window if its rows cannot be read, so paper evidence cannot substitute for an eligible venue ledger.

The focused stage, settlement, and coordinator reuse suites passed 57 checks before publication. This is source and offline verification. No exchange execution PF or live deployment was measured. The pre-edit checkpoint is `/workspace/backups/CTS-K-N/20261126T152836Z-last-n-progression-before`. Continue on draft PR #585.

## 2026-11-26 Relate recovery qualification

Relate evaluates the exact Set and each enabled Overall relation separately. It records the proposed loss step and volume at entry. Each relation needs its own earlier and later groups of closed, after-cost trials at that step. Each group must clear the configured unit-return PF, size-weighted PF and drawdown limits. Missing evidence holds the increase at base size. The twelve-step default, independent volume factors and tighter-stop eligibility are retained.

Paper and venue outcomes stay in separate bounded Redis windows. Older rows contribute their verified returns and cannot supply entry-time recovery trials. The targeted settlement and sizing suite passed 21 tests, including same-clock exclusion, duplicate close handling, exact Set proof and independent shares. No exchange results were collected for this revision. Positive venue Exec PF remains unverified. Source continuation is on `codex/relate-relations-20261126` in draft PR #585.

## 2026-11-26 — Relate loss progression

The Relate branch continues PR #584. Settings expose the 12-step default, Active skip count, Exact Set or Overall scope and relation volume factors. Extra exposure requires the existing exact Set PF, sample and stop gates. Overall records earlier verified closes by relation and separates paper outcomes from venue settlements. The Settings switch continues to govern the sizing adjustment on existing qualifying Normal and Trailing Sets.

Thirty-one focused cases passed, including same-clock exclusion, close deduplication and the separation of paper, venue and mixed-Set outcomes. No CTS-K-N Relate market or venue PF is available for this revision. The checkpoint and test scope are recorded in the memory bank.

## 2026-11-26 — bounded strategy-stage reads and reuse

Continued draft PR #584 on `codex/trailing-replay-20261122` from `f267df097ea7eb4afd2095db245b1aa5bf61e188`. Strategy passes skip the active-indication read when admission is already blocked. Exact Set counts use bounded Redis HMGETs and closed-position context reads a six-field projection. Concurrent symbols share a pending context refresh. A stage snapshot is reusable only when compact Live inputs were retained, and changes to settings, relevant indication fields or the exact strategy ledger invalidate reuse.

The native Redis benchmark preserved all checked outputs and reduced median latency for Set counts, candidate history and position context. The 32-symbol trailing and three-symbol DCA replays replicated the previous configuration results. No candidate met its promotion gates. The 70-symbol paper fixture reconciled all 140 positions. See [strategy stage verification](verification/strategy-stage-performance-20261126.md) for benchmarks, production-build paper soak results and remaining gates.

The x02 venue connection timed out before authenticated preflight. The earlier eight-cycle virtual-funds run belongs to the preceding revision. The containing PR records the published revision and checks. The pre-edit source checkpoint was `/workspace/backups/CTS-K-N/20261126T120458Z-before-strategy-stage-performance`.

## 2026-11-26 — exact trailing update isolation and 32-symbol replay

Continued PR #584 at `3ce65113cd93f55dbf3ad85df036ddad973a7d3d`. Exact trailing sync rejects missing, stale and unowned updates under the same lock used for applying venue protection. The x02 harness checks for account changes before authenticated writes and retains read-only owned settlement evidence when the strict final account gate fails.

The 32-symbol replay found no trailing configuration that met its after-cost qualification requirements. A separate 15,552-configuration BCH, XRP and SOL DCA matrix found no setting that cleared both the PF and drawdown gates. See `docs/verification/trailing-continuation-20261126.md` for the dates, prior-settings comparison, full regression counts and reproduction commands.

Eight x02 virtual-funds cycles restored the account's position and open-order baseline. The final read-only audit reconciled all 24 fills and all 64 terminal order records after correcting the lookup-pressure failure. Raw account evidence stays out of the repository.

## 2026-11-22 — exact trailing recovery and verification

Recovered canonical source from GitHub `main` at `794ddcd5d` using the verified source checkpoint recorded in the memory bank. The exact initial stop now survives Base propagation and passes through Live preflight independently from the trailing gap. The tested native ratchet cannot replace a tighter initial stop. The longer replay and X02 results are in `docs/verification/trailing-walkforward-20261122.md`. The replay did not qualify a default change. After retrying preflight, four X02 cycles finished flat with complete ratchet proof and exact settlement matches for all 12 market fills. The shared account baseline gate did not pass.

## Current continuation — 2026-11-18 — Low-Range, Relate and trailing

GitHub PR #578 connects the Common Low-Range indications to an independent strategy range, adds opt-in Relate sizing from the exact Set's prior signed settlements, and adds a fixed entry-distance option to the general trailing matrix. The existing dynamic peak option remains the default. Settings changes reload the progression graph and preserve the trailing distance recorded on existing positions. The canonical source was restored from published main `dbfe9ac2beb4d3d72b361adb05ca5e11502b9677`, with recovery and test details in `.kilocode/rules/memory-bank/context.md`.

TypeScript and 67 isolated cases passed for stop parity, range and Set identity, replay and related stage behavior. Production service state and realized exchange PF remain unverified. No deployment or exchange order was submitted for this change.

## Current continuation — 2026-11-17 (later) — parallel test suites and real-Redis test fixes

Merged PR576 (`d1ff7e2`): migration 106 no longer aborts on legacy plain-string settings keys (WRONGTYPE on real Redis); five suites that only passed on the in-memory adapter now hold on real Redis. Follow-up branch makes the suites parallel: each Jest worker uses its own Redis logical database 1-15 (`__tests__/support/per-worker-redis.cjs`) and each test file starts from an empty one (`per-file-redis-reset.ts`, loopback-only, never database 0). ts-jest transpiles per file (`isolatedModules`); types stay enforced by `pnpm typecheck`. `test:unit`, `test:integration`, `test:all` and `test:all:isolated` are parallel; `*:serial` variants keep `--runInBand --detectOpenHandles`. Measured with a disposable loopback Redis and the cloud environment's BingX/FORCE_LIVE variables removed: `test:all:isolated` 567/567 suites, 3,798/3,798 tests in 127 s; `test:unit` 560/560 in 123 s (was 323-355 s in band with 2-9 failing suites). `redis-list-append-large-batch` needs a real Redis by design.

## Current continuation — 2026-11-17 — UI/QuickStart coherence and Low-Range extra indications

Claude cloud session; canonical `/workspace/CTS-K-N` is absent in this container, so a fresh clone of GitHub main `1b9c754` on branch `claude/great-maxwell-bi8gdd` was used. Verified pre-edit checkpoint `/home/user/backups/CTS-K-N/20261117T104413Z-before-ui-audit-20261117` (container-local, not durable). Ported CTS-A-O `low-range-extra` as three opt-in Common types with a bar-for-bar upstream parity test (registered 140 types / 2,509 tuples; enabled default unchanged 129 / 2,325). Fixed QuickStart reporting/persisting a basket the engine never ran (mandatory BTC/SOL/BCH/XRP rule unchanged), dead Overview/Settings dialog launchers, Strategies filters, selector, Statistics/Bots headers, Logistics funnel/contract labels and phone layouts. Build 356 traces; 37-route browser audit at 1440/820/390 px clean; forced-paper X02 run shows no stage-funnel violations. Details and the container environment hazard (injected BingX credentials and FORCE_LIVE) are in `docs/verification/ui-quickstart-indications-20261117.md`. No deployment, remote Redis, account or order change; remote state unknown. Publication/CI status is recorded in the containing PR.

## Current continuation — 2026-11-14 — complete DCA lifecycle verification

Canonical `/workspace/CTS-K-N`; branch `codex/complete-dca-lifecycle-verification-20261114`; main source base `f62db0d89a8bca549c003ca5a9d6effd91f1b9f9`. Production code is unchanged. The DCA fill/terminal integration fixtures explicitly opt their connection into DCA, instead of relying on a disabled factory policy. The registered inventory is 137 types / 2,437 tuples; the enabled 129 types / 2,325 tuples are unchanged. Full isolated Jest passes 566 suites / 3,796 tests, with disposable loopback Redis and no external network transport. TypeScript, focused lint, features, Last-N blocks, syntax, secret scan and a production build with 356 complete traces pass. A prior concurrent build exited 137; the successful repeat uses a 2,048 MiB build heap and pnpm 10.28.1. Required manifests and hosted CI are recorded with the containing PR.

Official recovery/pre-edit/handoff checkpoints are listed in `.kilocode/rules/memory-bank/context.md`. No production state, service, deployment or exchange write changed. Managed remote activation is unavailable; remote state remains unknown. Fresh read-only x02 inventory is 3 positions / 6 orders, without proven ownership/writer status. Preserve those objects and the original losses. New complete 12-symbol native lifecycle and after-cost forward PF remain unverified. See `docs/verification/complete-dca-fixtures-20261114.md`.

## Current continuation — 2026-11-12 — independent Micro protection and strategy dispatch

Canonical checkout `/workspace/CTS-K-N`, branch `codex/micro-distances-x02-20261112`. Preserves the independent signed Last-N and relational-volume work. Added separately persisted Micro/Low-Range absolute price floors: stop 0.10%, trailing gap 0.05%; other ranges retain their global policy. Newly opened Live positions capture their Micro distances so later setting changes do not alter held contracts.

Corrected family admission before dispatch: disabling ordinary Normal or main Trailing does not suppress enabled Axis/Block/DCA descendants. Disabled trailing profiles are stripped from those descendants. The independent Signal engine keeps its master behavior and honors explicit Signal-range controls. Expanded the switch matrix across exact ranges and trailing descendants.

Verification: 8 focused suites / 104 tests pass after the policy correction. Full production build completed with 356 validated trace files before the small policy follow-up; final TypeScript check also passes. No claim of positive x02 execution PF. Authenticated owned 12-symbol x02 lifecycle and forward market acceptance remain to be measured. Earlier access/authorization limitations in historical notes are superseded by the current user's explicit x02 authorization and supplied dedicated credentials; no production service or mainnet changes are part of this checkpoint.

Verified source checkpoints: `/workspace/backups/CTS-K-N/20261111T231414Z-micro-distance-x02-20261112` and the current pre-publication checkpoint recorded in the session log. Current GitHub publication and CI evidence belong to the containing PR. Recreation manifests are regenerated after all source/document changes.

## Current continuation — 2026-11-11 — independent signed blocks

Canonical checkout `/workspace/CTS-K-N`; recovery parent `76a6aa2`, upstream `47a57d2662eff26720d7067287641fc952353b47`, branch `codex/independent-lastn-volume-20261111`. The containing commit and PR identify the final release revision. Latest verified pre-review checkpoint `/workspace/backups/CTS-K-N/20261111T221211Z-before-final-disjoint-review`; another verified checkpoint precedes commit/publication. See `docs/verification/disjoint-lastn-volume-20261111.md` for exact changes and validation. Current remote state is unknown; no service, Redis, credentials or account changes. Managed activation is absent. Remaining: exhaustive native policy fan-out/forward after-cost validation and owned x02 acceptance. No positive execution-PF claim. Publication/CI status is recorded in the PR, not inferred from local tests.

# CTS v3.7 – Projektinformation und Fortsetzung

## Current continuation — 2026-11-11 — minimum steps, statistics and X02 acceptance

- Canonical source: `/workspace/CTS-K-N`, branch `codex/x02-stats-minimum-steps-20261111`, based on GitHub main `47a57d2662eff26720d7067287641fc952353b47` (PR565). Recovered from the verified complete-history July bundle, then fetched current main. No open PR existed at the start. Recovered refs are preserved; the report inventories their superseding implementations. Do not merge the old Stable-02 branch wholesale.
- Operator defaults are now Base minStep **2**, trailingMinStep **3**. One normalizer handles flat/nested camel/snake settings, UI, persistence and runtime; trailing remains at least the configured Base minimum. Explicit saved choices remain configurable. Nested connection edits override stale flat/global mirrors. Block volume ratio 0.2 now survives GET/reopen instead of being raised to 0.25.
- Live overview separates filled logical positions, aggregate exchange positions, pending intents and open exchange orders. It uses reported account equity/available balance; an empty confirmed ledger no longer inherits stale exposure. Missing snapshots/history display unavailable. Failed position reads return HTTP503. Summary-only polling avoids repeated simulated lists, with independent cache variants for summary/full and simulated inclusion.
- Simulated activity is visible separately. Suppressed legacy valuation is explicitly unavailable rather than displayed as zero. Independent pending-entry/control-reference counts survive aggregation, unreadable books remain unavailable, and polling retains a labelled stale snapshot without overlapping requests. No unvalidated legacy paper PnL or profitability defaults were enabled.
- Actual X02 acceptance exposed mixed-case protection client IDs versus BingX's lowercase echoes. New IDs are canonical lowercase; legacy recovery normalizes BingX only and retains strict matching elsewhere. Timed-out responses are recovered without POST replay. The verifier waits for slot coordination, recovers exact pending control client IDs and retains unresolved ownership evidence. BingX JSON bodies now have a complete-body deadline with stream cancellation and exact large-ID/UTF-8 parsing.
- Validation: **553 unit suites / 3,655 tests pass**, with native isolated Redis and external networking blocked. Control/Overall/rendering/dispatch subset:141 tests pass. BingX body/SDK/routing/recovery subset:27 pass. TypeScript, full lint, all6 integration suites/86 tests and secret scan (2,191 files,0 findings) pass. Initial production build passed356 traces before the final acknowledgement/body changes; the final build and browser/API checks are pending. The dispatch benchmark retains300ms entry/1000ms protection limits; it suppresses Jest console stack formatting, which also broke the unchanged-main baseline.
- Authorized X02 Prod-VST only, minimum virtual sizes, 30 target symbols selected from40 eligible catalog candidates, owned position notional capped at25 USDT including accumulation. The complete pass is running locally against the exchange; first six lifecycles passed and returned flat. Earlier failed acceptance runs were reconciled; authenticated recovery confirmed0 positions/0 orders before the current pass. Raw account reports, keys and inline state stay private and must not enter Git. Final evidence will be in `docs/reports/20261111-defaults-stats-x02/`.
- Latest verified pre-publication checkpoint: `/workspace/backups/CTS-K-N/20261111T141314Z-before-final-build-and-publication` (use `scripts/create-checkpoint.sh --list` for the exact retained set). Earlier verified checkpoints include `20261111T133221Z-before-bingx-response-body-deadline` and `20261111T131858Z-before-x02-canonical-client-id-retest`; retention keeps five.
- Remote deployment is not performed: the managed activation helper is absent. No X01/Bybit/mainnet order was submitted. Do not use another remote-access route. Finish the current owned X02 run and baseline reconciliation, final local build/UI checks, publish the reviewed branch, verify CI and merge. Do not claim a globally optimal PF/drawdown configuration or production acceptance from technical lifecycle fixtures.

Follow-up 14:31 UTC: strict lifecycle, attribution and lifetime readers now propagate database outages; pending paper intents and skipped non-result rows remain in their independent book. Connector wallet balance remains distinct from equity/free margin, which are preserved through the cache and explicitly unavailable when absent. Follow-up12 suites/366 tests, TypeScript and50-file lint pass. The first30-symbol run completed7 lifecycles and stopped during the eighth after a fresh read timed out at20s; cleanup succeeded and a new authenticated read confirmed0 positions/0 orders. The verifier now retries idempotent fresh reads within60s without replaying writes. A complete rerun and final build/UI/API acceptance remain pending.

Follow-up15:00 UTC: draftPR566 published at5b4a3fb31109a9db778d720ac56993626c98855f; GitHub Dev Preview Smoke passed. Vercel cts-k-n is BLOCKED before build on this branch and unchanged main47a57d2, with no build events. The second demo attempt exposed redundant pending-control lookups and a fictitious string undefined in verifier tracking; its exact persisted controls/owned BTC quantity were reconciled and authenticated0 positions/0 orders confirmed. Pending controls now recover from the already successful tick snapshot with exact client/symbol identity; six protection/Overall suites151 tests and TypeScript pass. The semantic minimum-2 fresh/resumed/continuous replay passes all3 assertions with a120s test allowance (69.94s equivalence); the previous full555-suite run had only that30s deadline and one now-corrected source pin failing. Full rerun, final build/browser and complete30-symbol acceptance remain pending. Fresh14-day BCH/XRP/SOL public research (13,824 gap-free5m bars plus derived15m/30m, two-day warmup) yielded0 validated frozen candidates; no profitability default is promoted. Raw account state stays private.

## Current continuation — 2026-11-01 — staged trade replay and X02 access

- Canonical checkout `/workspace/CTS-K-N`; base revision `446cdfb8891c45ea9bff4d30e707178cea8fab39`; current working branch `codex/real-stage-trade-replay-20261102`. Work is local pending commit/PR; no release or deploy yet.
- Corrected the local train/test replay in `scripts/baseline/simulate-12h-hourly.ts`: entries at next-bar open; stop/target checks include that entry bar and resolve dual touches stop-first; exact minute-level open-capacity and marked-equity tracking; disjoint half-open train/test windows; execute only the final Block/Real descendants; select Block count on training data only; deduplicate same-symbol/same-time lanes for one-way execution using training lane score; report conventional net PF separately from the PositionCost-derived mean-R index.
- Exposed exact Block `volumeMultiplier` from `deriveBlockTrades` and added a regression test so sizing, mark-to-market and round-trip costs scale with the applied multiplier.
- Eight-symbol public BingX candle replay on 14 complete UTC days, 20,160 one-minute bars/symbol; input SHA-256 `48b5580fc1946fbe8a753f64b8b9dedfb55b6bedc31d525b69011e88e9681549`. 168 h training / 168 h test. Candidate matrix: ranges5–48, fixed drawdown1/last-part0.5/factor1, Base ≥50 completed training trades and mean-R index ≥1.1, Axis prev6/last2/cont1/pause8, Block ratio0.2/count2 selected on training only, TP0.50%/SL2.00%, 0.15% round-trip cost, four concurrent and one per symbol.
- Replay: 520,327 raw candidates →53,897 unique symbol/time slots; 434 opened and 434 closed positions, 1,302 simulated order intents; 52,953 rejected at global capacity and 510 at symbol limit. $10.00→$10.1118 (+1.12%), classic net PF1.0663, max marked drawdown2.47%, gross $1.1166 / cost $1.0049, 77 of130 close-active hours positive (38 hours without closes). Bars were previously viewed, so this is exploratory and not independent validation.
- Simulated order notional $1.3836–$3.0767 (mean $1.5436); venue minimums/precision not checked. Partial fills, funding and order-book execution are not modeled. Report with all 168 hourly rows and trade rows: `docs/reports/20261101-walkforward-bingx-replay/RESULTS.html`, `summary.json`.
- Verification: 5 Jest suites /69 tests passed, including paper lifecycle and recording venue; TypeScript and ESLint pass; secret scan passed across 2,182 files with 0 findings; recreation manifests verify across 2,174 project files. No production build was run for this narrow replay change.
- Actual `bingx-x02` Prod-VST test is blocked because `/workspace/.network-clients/activate-cts.sh` is absent. No managed tunnel or authenticated account baseline; no live/VST orders or cleanup occurred. Preserve all external account state and do not use alternate remote access.
- Verified pre-edit checkpoint: `/workspace/backups/CTS-K-N/20261101T234415Z-before-corrected-14d-sim`. No deployment occurred.

## Current continuation — audit started 2026-11-01

- Canonical checkout: `/workspace/CTS-K-N`, branch `codex/lifecycle-statistics-audit-20261101`. Original main `1a4d2b23a89586bb798f2ee0b563704ac53913b5`; integrated PR561 `888a65f37d445782cd04dca7af9ea0744025dfe6` and PR562 `c1f4cda8eca06de2641339882a9ebc84f9ecf4ae`. The release commit is the commit containing this entry; the exact tree and publication ancestry are recorded by the release PR. Older entries below are historical and can describe superseded rules.
- Corrected live Set/position/pending counts, zero-current exposure, settled last-N PnL, Signal timestamp/ownership filtering and Block per-leg recovery after partials. Cached created-indication counters now share the engine's authoritative reader. Preserve 0.15% round-trip costs and all stage/protection gates.
- Imported six additional CTS-A-O types, opt-in: RVI and five Low-Range methods. Total135 types/2427 available tuples; existing129 types/2325 tuples remain enabled. Seven-day history cap accommodates132h maximum default warm-up; default30h unchanged.
- Validation:547 unit suites/3592 assertions and6 integration suites/86 assertions pass after documented reruns; TypeScript, ESLint and production build pass (356 complete traces). HTTP200/numeric checks on6 UI routes. Browser visual QA unavailable. See `docs/reports/20261101-lifecycle-statistics-audit/RESULTS.md` and adjacent evidence.
- Public15-symbol/14-day research:36720 configs,41 training selections,0 independent cost-stress validations. No profitable default promoted. Source Signal providers and real venue lifecycle remain unverified.
- User authorized exact `bingx-x01`,15symbols,minimum supported volume factor0.1. Explicit env opt-in, saved toggles, durable coordination, ownership/accounting/protection remain required. Bybit/other mainnet stay read-only. No remote deployment or mainnet order occurred: managed `/workspace/.network-clients/activate-cts.sh` is absent. No ad-hoc remote route is permitted. Remote service revision/account baseline unknown; preserve .env, Redis, credentials and systemd on eventual deployment.
- Recoverable source checkpoint `/workspace/backups/CTS-K-N/20261101T230258Z-before-final-docs` (VERIFIED); another checkpoint precedes publication. The first15-symbol offline soak failed lifecycle coverage (zero opens) and exposed the cached-counter issue; the rebuilt rerun has0 counter mismatches/ledger errors,0 opens,1 failed liveness probe and3627ms median progression. It still fails lifecycle coverage; no production readiness claim.
-558 published refs inventoried,484 ancestors of integrated head;74 historic/experimental refs retained individually in `branch-inventory.csv`. No earlier local work was discarded. Merge only green reviewed GitHub flow; deploy only merged green main, through managed channel, then inspect15-symbol/minimum sizing and reconcile owned orders/positions.

## Update — 2026-10-21 (latest): cost 0.15 %, Direct cost correction, boot and stats fixes

- **Round trip 0.15 % systemwide** (operator decision): `lib/trading-round-trip-cost.cjs` taker 0.05 % per side (BingX `takerFeeRate`) + slippage 0.05 %; it was 0.10 % + 0.06 % (0.26 %). Tests and `docs/baseline/STABLE-BASELINE-2026-09-19.md` updated.
- **Baseline re-measured** on the committed candles: at 0.26 % the code reproduces the recorded $158.7330 exactly; at 0.15 % it gives $249.6166, PF 1.1837 (R-normalised), max DD 10.84 %. One 24 h window, simplified venue replay; not a validated edge.
- **Direct engine cost fix:** simulated Direct closes were charged only PositionCost (0.1 %); they now pay the real round trip once (`simulatedCloseCostPercent`), PositionCost staying the PF unit. Verified single deduction: for 118,272 BTC configurations the PnL difference between 0.1 % and 0.2 % cost equals `0.1 × trades` exactly. Two-symbol replay pooled Block PF: 0.455 (old 0.1 % charge), 0.399 (0.15 %), 0.258 (0.26 %).
- **Direct Trade module** is already disabled by default (`enabled: false`, `liveMode: false` in the route default); pinned by `round-trip-cost-and-direct-default.test.ts`. No migration or seeder enables it.
- **Boot guard fix:** a saved operator basket (X01, 30 symbols) is no longer sliced to the default 4 on boot; an explicit `V0_DEV_SYMBOL_COUNT` still caps it.
- **Stats fix:** the progression stats show the Base PF from the settings mirror, not a stale flat connection field (1.1 vs saved 1.15).
- Open: the dashboard-enabled flag resets to off on boot (appears to be deliberate safety normalization); the stale flat `trailingMinStep` (8) on the connection hash; `trailingMinStep` cannot be below `minStep`.

## Update — 2026-10-21 (later): X01 read-only enforced in code (same branch)

- **Gate:** `lib/real-trade-gates.ts` `isMainnetReadOnlyConnection` + block code `mainnet_read_only`. BingX mainnet and every Bybit connection are blocked for Main, Preset and Signal regardless of `ALLOW_LIVE_ORDER_PLACEMENT`, `LIVE_ORDER_CONNECTION_IDS` or stored flags. Only BingX Prod-VST can place orders.
- **Migration 111** clears `is_live_trade`, `live_trade_requested` and `live_trade_enabled` on existing `bingx-x01` and `bybit-x03` hashes (never creates one). Schema constant 110 → 111; version pins in tests and `scripts/kilo-deploy-preflight.mjs` updated. Rollback never re-enables live.
- **Tests:** new `__tests__/unit/mainnet-read-only-migration.test.ts`; two readiness tests and the block-clearance fixture updated to the policy. Typecheck clean.
- **Declined on request:** loosening min PF / max DDT to open more live orders, forcing X01 live, and raising PF by reverting the simulation fixes. The replay shows relaxed thresholds admit configurations that lose out of sample, and the policy allows default changes only after positive, independently validated results. Orders open only on X02 Prod-VST, whose settings are on the server (unreachable here).
- **Stable-12 comparison:** Stable-12 is an ancestor of main (main +50). The Direct engine differs only in RSI; on NEAR+BTC both give pooled Block PF 0.44–0.45.
- **Deploy note:** schema 111 deploys with the next merged green `main`; X01 stays read-only after it.

## Continuation — 2026-10-21 (Claude cloud session, branch `claude/exciting-lamport-euhxu4`, base = main `85afc16`)

**Request:** run X01 live with 20 symbols, volume factor 0.5, DCA off, Block on, fix all issues, monitor, and show positive configs with diffs from system results.

**Not done, by binding rule:** no live X01 run and no mainnet order. X01 is BingX mainnet and `AGENTS.md` makes it read-only. This container has no `/workspace` checkout, no Chisel tunnel and no server, so no remote monitoring was possible.

**Done (read-only replay, public BingX candles, no credentials, no orders):**
- 20 symbols = top 20 USDT perpetuals by 24 h quote volume (ranking, not hand-picked). DCA excluded, Block on, volume factor 0.5 recorded.
- Dev window 2026-10-07 to 2026-10-20 (14 complete days): 4,730,880 rows; 2,365,440 configurations; 1,730 in-sample survivors positive at both costs with the trade and DDT rules (0.07 %). Pooled PF 0.485 (Base) / 0.476 (Block).
- Holdout 2026-09-08 to 2026-09-21 (reserved in the 2026-10-07 notes; not verified as never viewed): 1,430 rule-passing configurations (control base rate 0.060 %). Pooled PF 0.473 / 0.467.
- Frozen check: the 1,730 dev survivors in the holdout: **0 pass both costs with the rules**; median PnL −7.09 (base) / −10.81 (stress); summed PnL +12,934 → −21,116 (stress). **No positive configuration is validated.** The requested settings are not positive after costs.
- Results and system diffs: `docs/reports/20261021-x01-readonly-replay/RESULTS.md` (interactive HTML reports for dev and holdout next to it).

**Fixed in this change:**
- `scripts/validate-direct-trade-history.cjs`: any symbol with complete candles, `DIRECT_TRADE_REPLAY_DCA=0`, recorded volume factor, system drawdown limit 240 min (was 300).
- New: `scripts/fetch-public-candles-validator.mjs` (public, rate-limit retry for BingX code 100410), `scripts/build-direct-trade-replay-report.mjs` (two-pass streaming report), `scripts/verify-frozen-replay-candidates.mjs` (frozen out-of-sample check, no re-selection).

**Safety findings (open, need a decision; not changed here):**
1. `lib/redis-migrations.ts` migrations 052 and 054 set `bingx-x01` `is_live_trade=1` / `live_trade_enabled=1`. They run for a schema below 52 or 54, so a fresh or restored old Redis would re-enable X01 live at boot. The current schema is 110, so they do not re-run on the 2026-09-16 production state.
2. No code-level mainnet read-only rule. The live gate (`lib/real-trade-gates.ts`) depends only on `ALLOW_LIVE_ORDER_PLACEMENT` and the optional `LIVE_ORDER_CONNECTION_IDS`.
3. This container exports `BINGX_API_KEY`, `BINGX_API_SECRET`, `FORCE_LIVE=1`, `ALLOW_LIVE_ORDER_PLACEMENT=1` and `ALLOW_INLINE_REDIS_LIVE_TRADING=1`. All commands here unset them. Recommend removing them from the environment settings.

**Gates:** engine unit tests (`direct-trade-coordination`, `direct-trade-cost-basis`, `block-count-state`, `block-defaults-and-ceiling`, `direct-trade-live-readiness`, `main-live-trade-readiness`, `exchange-force-simulated`, `connection-volume-guard`): 8 suites, 75 tests pass. ESLint clean on the changed scripts. No TypeScript changed; typecheck not run.

**Checkpoints:** `/var/backups/cts-kn/20261021T190200Z-before-x01-readonly-replay` (verified, before edits). A second one before the commit is listed in the memory bank.

**Remote state:** not reached. No Chisel, no `/workspace`, no production server, no deployment.

**Next, in order:**
1. Decide on the X01 policy (AGENTS says read-only): a code-level deny for BingX prod-live plus a migration forcing `bingx-x01` live flags off, or both.
2. Remove the live-order credentials and flags from this container's environment.
3. If a wider result is wanted: the system take-profit grid (ratio 2–22) and a second independent window. Both are replays only; no default changes without positive, independently validated results.

No production-readiness claim.

## Continuation — 2026-10-14 (Claude cloud session, branch `claude/funny-carson-jk9atm`, stacked on #559)

**Where:** cloud container checkout `/home/user/CTS-K-N`. There is no `/workspace` canonical checkout, no Chisel tunnel and no exchange credentials here.
- The branch starts at #559's head and integrates that work unchanged.
- Checkpoint before the edits: `/var/backups/cts-kn/20261014T122651Z-pre-common-expansion` (verified).
- The container exports `BINGX_API_KEY`/`BINGX_API_SECRET` and `FORCE_LIVE=1`. Every test and run here unset them and blocked outbound network.

**Done (details and the full catalogue in `docs/common-indicators.md`):**
- **Shared rules:** every Common type is one causal rule shared by live Common Sets, Auto, the Preset optimizer and the preset runtime.
  - The 17 original types are bit-identical; this is pinned by an equivalence test.
  - ATR's baseline now uses the configured period (intended).
- **112 ported types:** from CTS-A-O (classic families, research 1–3, single-symbol Micro), enabled by default (operator decision).
  - 129 types and 2,325 default tuples per timeframe.
  - Stable-02 is excluded (it belongs to CTS-G).
  - The Micro market relations are excluded (they need the symbol universe).
- **Auto votes per category** (six categories).
- **Fixes:**
  - Common cooldown read by storage key;
  - 1 s timeout fallback;
  - preset type inference by Set-key segment;
  - the optimizer and runtime semantics now match live;
  - aligned optimizer aggregation.
- **Settings → Common** is grouped by category.

**Next, in order:**
1. A 1m Common history of about 30 h for the 15m/30m warm-up (drafted, not yet wired).
2. The performance items with a before/after benchmark.
3. A Common Set → Live lifecycle integration test.
4. A paper run on public BingX data.
5. A 14-day historic measurement of every Common type (base and stress cost), as an HTML report.
6. After the merge: reinstall merged `main` remotely and verify HTTP, UI and stats. Then run the X02 Prod-VST lifecycle with minimum virtual volume. X01 and Bybit stay read-only.

No production-readiness claim.

## Handoff — 2026-10-19 (current state; supersedes the 2026-10-07 entries below)

- **Canonical checkout.** `/workspace/CTS-K-N` does not exist in this container (AGENTS.md names it as the canonical checkout). The working checkout is `/home/user/CTS-K-N` (branch `claude/zen-fermat-gswxt7`, pushed to GitHub). No replacement was created at `/workspace`; recovery from the verified bundles under `/var/backups/cts-kn` (last one 2026-10-07 23:20) is an operator decision, because those bundles predate this work.
- **Revision.** `main` is `85afc16` (PR #559 merged 2026-10-14; PR #560 Common indicators merged on top). The changes of this session sit on `claude/zen-fermat-gswxt7` above `36dccb1`. No PR was open for them: the GitHub connector failed to connect (`plugin:github:github`, 400 bad authorization header), so the draft PR and its merge are pending.
- **Changed in this session (each with tests):**
  - **Round-trip cost 0.15 % systemwide** (`lib/trading-round-trip-cost.*`: 2 × 0.05 % taker + 0.05 % slippage; backtest `BOT_FEES` 0.05 taker + 0.025 slippage per leg). Live labels in scripts and the stage-funnel doc updated; dated report strings kept as they were.
  - **Base PF is the validated Sets' PF.** `createMainSets` writes `avg_profit_factor` over Base-valid Sets only (`avg_profit_factor_source: validated_base`), with per-symbol `s:{sym}:vcount/vapf/vaddt`. The stats route's Base stage (`strategyDetail.base.avgProfitFactor`, `avgDrawdownTime`) and `performanceTiers.base` are weighted by `vcount`. Before this, a 1.76 PF showed on 843 emitted Sets with 0 passed.
  - **Signal forward measurement hardened** (`lib/trade-engine/signal-forward-measurement.ts`):
    - a bar must reach back to the row's first minute, else the row waits (`covered`);
    - the 4 h cap settles at the cap, not on the first bar after it;
    - the cursor trails by 120 min, so a minute missing from one batch is graded by a later one;
    - a per-symbol lock and exactly-once booking (`hdel` = 1);
    - a failed read never overwrites an open row;
    - one provider snapshot (`generatedAt`) opens at most one measurement (`signal_forward_observed:*`);
    - Signal closes also go into the realtime rolling counters (`lib/trade-engine/type-measurement-rolling.ts`, shared with the type measurement);
    - a symbol without measurement state is still graded, throttled to the refresh interval.
  - **Known residual:** booking is at most once. The row is deleted before its close is booked, so a booking that fails after the delete loses that close (logged). Changing this to at-least-once would double-count on a crash, so it is documented rather than changed.
- **Gates on the working tree.** Full Jest 535 suites / 3,595 tests passed, 0 failed (needs the local Redis on 127.0.0.1:6399 for the integration suites; no secrets used). `tsc` clean. ESLint clean on the changed files. Recreation manifests regenerated and verified (2,105 files). Production build `.next-prod`: see the build log in the session scratchpad (status recorded below).
- **Verification run stopped, not complete.** `obs-verify3` (24 h prehistoric × 12 symbols on `bingx-x01`, paper, public BingX data, no orders) finished the prehistoric phase (12/12 symbols, 1,036,738 candles, 0 failed tasks) and then received SIGTERM at 00:34 UTC, 10 minutes into its 4 h realtime phase. Its last snapshot, taken before the Base PF fix above, showed Base 843 emitted / 0 passed with stage PF 1.76; that is the unfiltered PF the fix replaces. Its output is kept in the session scratchpad (`obs-verify3`). A new run is needed to show the validated numbers.
- **X02 Prod-VST lifecycle test: blocked, not run.** The container has only the generic `BINGX_API_KEY`/`BINGX_API_SECRET`. `scripts/bingx-x02-vst-baseline.ts` requires `BINGX_X02_API_KEY`/`BINGX_X02_API_SECRET` and refuses any non-VST host. The generic key's owner is not established, and AGENTS.md keeps mainnet read-only, so it was not mapped onto X02. The orchestrated verifier also needs the exact operator confirmation `I authorize X02 BingX Prod-VST virtual minimum-volume lifecycle orders` and the app in maintenance with trading services inactive. Neither was given in the session, so no order was placed.
- **Review.** The three-lens review of the Signal measurement (`wf_029990cb-f05`) reported the defects listed above; the verdicts are recorded in the session journal. Its final verification step did not finish before the session was compacted. The audit workflow (`wf_3af7a93b-a18`) was cut off before reporting, so its PF-surface audit is not complete; the Base PF surfaces above are the ones it targeted.
- **Safety unchanged.** X01 and Bybit read-only; no mainnet orders; no production deployment; no production-readiness claim. The measured edge is still not positive after the 0.15 % round trip in the development data (gross PF about 0.93–1.01 per type and direction). Deployment of the merged `main` remains a separate explicitly authorised step.

## Continuation — 2026-10-07 ~23:00 UTC (Claude cloud session, branch `claude/zen-fermat-gswxt7`, draft PR #559)

**Where:** cloud container checkout `/home/user/CTS-K-N`. The published state is the GitHub branch `claude/zen-fermat-gswxt7`; it is not merged and not deployed. No exchange writes happened (paper on public BingX data). Checkpoints were created with `scripts/create-checkpoint.sh` (container-local `/var/backups/cts-kn`).

**Fixed, each with regression tests (see `.kilocode/rules/memory-bank/context.md` for the full list):**
- **Live path:** minimum volume and the allowed SL range.
- **Simulation vs. live:** coin-flip closes, pnl units, trend TP unit, Common look-ahead.
- **Costs:** real round trip in simulated closes.
- **RSI:** one Wilder implementation; live 1-minute aggregation.
- **Stage audit:** measured PF through Main/Real/Live, the Main window, row-window minimum samples, no classic-PF fallback, the Axis previous window, Block per-leg booking, DDT averaging.
- **Runtime:** unsupported-exchange QuickStart, no-market-data runs, the coverage error, and the Redis append Lua that lost ADL indication groups.
- **New:** the Backtest section in the main connection settings dialog (default Base-gated).

- **Stage processing (2026-10-07 ~22:45):**
  - the Base funnel reports gate admissions instead of every emitted Set;
  - Axis TP/SL use the same entries measured and executed;
  - no second Block stop buffer.

**Stage funnel (2026-10-07 ~23:30, binding):** processing / progressing / running count only gate-validated Sets (`docs/STAGE-FUNNEL-AND-PROCESSING.md`, `lib/stage-funnel-contract.*`), with a runtime guard, a verifier rule and tests. The prehistoric run leaves the Base gate with measured history:
- a Set's own ring decides only once complete;
- thin type buckets are backfilled up to 7 days;
- the measurement status is visible in the stats API.

The Micro/Minimum/Short/General/Long range classes are removed (operator decision). Operator direction: real edge first; no synthetic or gate-off runs.

**Why the earlier PF 1.2–1.4 is gone (`scripts/pf-attribution.ts`):** the same 112,439 real trades (14 days, 15 symbols), with each fixed defect switched back on one at a time:

| Variant | PF all | PF after Base gate |
|---|---|---|
| Corrected | 0.42 | 0.42 |
| Old 0.10 % cost | 0.71 | 0.64 |
| No cost at all | 0.97 | 0.86 |
| Old "both touched = win" | 0.71 | 0.64 |
| Old coin-flip closes | 1.91 | 3.04 |

The earlier positive PF came from fabricated closes, plus generated prices in those runs. A real PF of 1.2–1.4 needs entries with a measured edge; costs, grading and gates cannot supply it.

**Measured results (no positivity claim):**
- Short-range, maker, indication-lab (50 symbols) and after-Base-gate studies found no configuration that is positive after costs on development data. Nothing was promoted, so the Sep 8–21 holdout is still unviewed.
- **24 h × 12 symbols run:** stable. The same-window backtest gives PF 0.55 for all signals, 0.71 Base-gated market and 0.86 Base-gated maker.
- **Reports:**
  - `docs/reports/20261007-sim-vs-live/differences.md`
  - `docs/reports/20261007-short-range-14d/report.html`
  - `docs/reports/20261007-sim24h-12s/report.html`

**Open:**
1. The operator decides the strategy direction.
2. Remaining audit items, documented in `context.md`:
   - H4: needs a ratio source for signal performance.
   - M2: hedge netting never cancels; enabling it changes order flow, so it needs an operator decision.
   - M4: the Axis `cont` count is per symbol and direction, by the documented design; `last=0` is the baseline label.
   - L1 (Block shared-volume multiplier dropped) and S1 (Main variant cache reused stale history): fixed.
   - L5: the Real/Main thresholds are documented as minimum entry counts; unchanged.
   - S2: not a defect; combined rows' members share their Base parent's history.
   - L3: DCA is admitted through its Base-valid parent and the live loss gate; it has no measurement of its own.
3. The X02 VST lifecycle and 6 h monitoring run.
4. Migration 110 also moves X02's deliberate 1.3 at the next deploy.
5. Deploy only a merged, green `main`.


## Final remote handoff — 2026-09-13 00:46 UTC

This entry supersedes all earlier pending-release statements. Runtime release: merged PR348 `fd531f18badfcd3e9fee903571f38d56588ecf64`, exact checked application tree `d5413ac4cc96e93c96a13d5742ac61be37e6e9fd`. Canonical checkout `/workspace/CTS-K-N`; final handoff branch `codex/sol-remote-handoff-20260913` changes documentation/evidence only. Its later GitHub main commit does not require a second application reinstall: compare production files against fd531f18. Earlier local source commits68140439 and7f4978eb are preserved in their original branch; the connector-published tree matched exactly. PR348 and merged-main GitHub smoke passed; both corresponding CTS-K-N Vercel deployments reached READY. The unrelated CTS-V status is not claimed green.

The official explicitly authorized X02 live-enabled reinstall used the sole-writer unit `cts-kn-sol-fd531f18-20260913.service`. Remote304 suites/2127 tests passed; compile succeeded in88s,42 pages and350 traces. The final production-init gate exited1 specifically on the existing X02 `entry_protection_halt`, so this is not a full live-readiness pass. Canonical `scripts/service-control.sh restart` restored all three application units AND the Redis-governor timer, preserving the protection halt. The complete post-deploy contract then passed at00:35:40UTC: health/schema/persistence/identity and authenticated continuity ticks; unauthenticated cron traffic correctly failed closed. No second installer/manual build overlapped.

Three sanitized samples00:36:37→00:43:23 show all three units active/NRestarts0, maintenance cleared, fresh Main/Direct heartbeats, Direct ticks168→597→1353, progression cycles2627→2630→2634 with zero failed cycles, and zero Direct errors over5min. Direct's persisted calculation was still from23:34:56, so after a new checkpoint the supported calculation endpoint was called with unchanged saved X02 settings. New calculation00:42:12 covers360192 sets/8 symbols/90h with367 valid, confirmed loaded by the live status surface. Own Direct open/opening/closed rows remain0. Preset exchange mode remains explicitly operator-disabled; Main/Signal/Direct requested live stay blocked by the same guard in every readiness surface. Root free space27.07GiB in the last sample; governor state normal, fresh lastRunAt, forkAllowed=true, overBudget=false, aofGrowthPressure=false. Its authoritative state file is `/var/lib/cts/instances/cts-kn/data/redis-memory-governor.json`.

Latest fresh signed X02 read00:44:07:2 positions,3 external orders,1 duplicate-shape group, both snapshot statuses successful. External positions/orders were not adopted, canceled or reconstructed. Required remaining order/accounting work: protection reconciliation;6 integrity mismatches in8 historical rows (missing fill/adjustment proof and missing originating-Set lineage), plus incomplete lifetime statistics after historical contribution pruning. Do not invent fills or clear the halt; no new authenticated order lifecycle pass or full production readiness is claimed. Use authoritative venue evidence and a separate verified checkpoint before any supported reconciliation. Existing exact-slot maintenance guards remain intact.

SOL request is complete as a historical comparison: Aug29–Sep12, windows3/6/12/24/48,1187200 diagnostic evaluations and7096320 Block-lane evaluations. A separate Aug1–Aug15 training matrix repeated1187200 evaluations. Full-ledger hashes are invariant across windows; effective net PF uses the selected Block lane or Base/DCA and includes modeled costs. No training candidate met cost stress plus42 closes, hence no candidate was evaluated on the reserved chronological holdout and no defaults were changed (window12 retained). Full executed matrices and an interactive report were saved as `CTS-K-N-SOL-Fenstervergleich.html` and `CTS-K-N-SOL-Fenster-Nachweise.zip`; prior SOL/DCA artifacts also remain saved. Dynamic Block recovery stages and exchange partial fills are separately tested, not claimed as a two-week venue replay. Protocol/results including sanitized runtime samples are in `docs/reports/20260913-sol-windows/`.

Verified checkpoints: local `/workspace/backups/CTS-K-N/20260913T001700Z-premerge-sol-windows` and `/workspace/backups/CTS-K-N/20260913T004605Z-before-published-handoff`; server `/var/backups/cts-kn/20260913T002627Z-before-sol-reinstall`, `/var/backups/cts-kn/20260913T003536Z-before-sol-service-recovery`, `/var/backups/cts-kn/20260913T004014Z-before-corrected-calculation`; final server `/var/backups/cts-kn/20260913T004617Z-final-sol-release`; permanent official rollback `/var/backups/cts/cts-kn/20260913T002629Z`. Final server/local checkpoint paths are also recorded in the durable session record `/workspace/backups/CTS-K-N/release-fe0a7425-state.json`. Each source checkpoint includes full available Git bundle, binary patch, status/HEAD, classified untracked archive/list, SHA256 verification and bundle verification; credentials/account payloads/Redis snapshots are excluded. Native persistence and official rollback remain untouched.


## Current continuation — 2026-09-13: SOL last-position windows, ready for publication

Canonical `/workspace/CTS-K-N`, branch `codex/sol-causal-block-recovery-20260912`. Local application correction is committed at `6814043990975025f2a6788bb245c0b522d68d7f`; the additional window harness/test and this handoff are pending commit. GitHub main and remote remain PR347 `fe0a7425e5525268bcd5a432c03e2611d10d79c2`. All earlier local branches were inventoried: the Overall Controls feature commit is included by PR347; this branch preserves that merged tree and the causal-PnL/Redis recovery delta. No open PR was found. The normal Git push lacks credentials; use the connected GitHub blob/tree/commit/PR flow, compare exact tree hashes, merge green, then official live-enabled X02 reinstall. That deployment and push/merge remain explicitly user-authorized.

Latest requested SOL diagnostic: Aug29–Sep12, fourteen complete UTC days; windows3/6/12/24/48, each237440 evaluations, total1187200 and7096320 Block-lane evaluations. Base-cost valid sets by window:3072/2391/1010/358/18; stress-cost:580/240/14/0/0. Complete Base and all Block ledgers are byte-hash invariant across windows; recent selection may change. The report now explicitly measures the selected effective Block (or Base/DCA) net PF, not a copied Base PF or the PositionCost admission coordinate. Every row checks finite values, count windows, summed net ledger, PF denominator and quantity bounds. These overlapping configuration observations are not a portfolio or venue fills.

Separate Aug1–Aug15 SOL training repeated the same1187200 evaluations. No candidate met both cost-stress qualification and42 closed trades; therefore zero candidates reached the reserved Aug15–Aug29 chronological holdout. The holdout candles are complete but NO holdout performance pass is claimed. No strategy/default threshold or existing saved setting changed; recent default stays12. Exact protocol, aggregate rows and hashes are in `docs/reports/20260913-sol-windows/`. Larger sample and independent positive net results remain required before default promotion. The historical Block replay still uses recovery stage1; dynamic recovery/stage2/partial fills remain separate executable lifecycle tests.

Final additional gates:304 suites/2127 tests, TypeScript and focused lint pass. Production application code is identical to the already-green6814043 build (42 pages/350 traces); subsequent edits are the offline diagnostic harness, regression and documentation. Full lint, source syntax, security (1729 files/0 findings), Kilo preflight (37 checks/schema108) and recreation verification (1721 files) also pass. Latest checkpoint before these docs: see `/workspace/backups/CTS-K-N` timestamped `before-window-handoff`.

Remote read-only00:07UTC: all three CTS-K-N services active with0 restarts, governor timer waiting,31.3GiB free. Direct is healthy with fresh heartbeat/progress and0 errors in5min,360192 evaluated/233 valid sets. Main runtime evidence and all scoped overview/progression endpoints answer200. Direct has0 own open/opening/closed positions. The pre-existing X02 `entry_protection_halt` remains; latest signed exchange observations before this continuation were3 positions/3–5 external orders. No external cancellation/adoption, protection deletion or new exchange lifecycle run occurred. Prior empty-account observations below are stale. Required remaining work: publish/merge exact checked tree; fresh server backup; sole-writer official reinstall; canonical recovery if existing halt fails final init; post-deploy contract, governor/disk/progression and fresh signed account monitoring; final exact handoff/checkpoints.


## Current continuation — 2026-09-12: SOL replay, Block quantities and Redis recovery

This entry supersedes older workspace, revision and pending statements below. Canonical checkout: `/workspace/CTS-K-N`. GitHub main and the deployed source are `fe0a7425e5525268bcd5a432c03e2611d10d79c2`, tree `e3c1dbb3e2a41afd73a04e62784f37a918bc2ec0`, from merged PR347. The default-off Overall Control Orders only feature, shared partial-fill allocation and readiness fixes are included. PR and merged-main GitHub smoke passed; Vercel main deployment became READY. Its browser preview requires Vercel login, so no interactive app-browser pass is claimed.

The latest user scope remains CTS-K-N only: push/merge and official live-enabled X02 Prod-VST reinstall are explicitly authorized. The final fourteen-day simulation is SOL only, with emphasis on Block volume ratios, partial fills, coordination, trailing strategies and performance. Preserve other projects and external orders. Never clear an unproven entry-protection halt manually or turn historical qualification into a fabricated live entry signal.

The follow-up delta corrects two demonstrated historical defects: higher-timeframe final OHLC values were consumed before candle close; quantity-weighted Block/DCA PnL used changing leg-price denominators instead of one initial notional. Current live partial-candle signals retain their intended behavior. Added costs follow actual leg notionals; full and recent admission coordinates use matching cost exposure while quantity ratios remain independent. Long/short numerical regressions failed before the fix and pass afterward.

Operational incident after the earlier successful deployment check: root storage filled, Main/Direct heartbeats stopped advancing, and the app still answered health200. The Redis AOF had grown to about 36.1 GB for a 926 MB dataset. The failed official install had stopped `cts-kn-redis-governor.timer`; the old public service controller restarted the application but omitted that timer. After a verified checkpoint, only the reproducible current webpack cache (1075 MiB) was removed, then a successful background AOF rewrite reclaimed about 33 GiB without deleting logical Redis/account data. Canonical CTS-K-N restart plus starting the existing governor restored fresh Main/Direct heartbeats and zero reported Direct errors. Root free space was 33.15 GiB in the final recovery probe. The follow-up restores the governor/legacy timer on normal start/restart and admits oversized-AOF compaction after 15 minutes while preserving memory/fork/loading/busy guards and retry backoff; normal cadence stays six hours.

Remote official reinstall of PR347 passed all 304 suites/2121 tests and the production build (42 pages/350 traces), then failed its final init gate on the pre-existing `entry_protection_halt`. Canonical recovery subsequently passed the full post-deploy contract, including authenticated minute ticks. Fresh X02 signed audits later observed external activity (initially 6 positions/43 external orders; the latest ten-sample retry retained 3 positions and 3–5 external orders). Both signed snapshot statuses were successful. CTS-K-N had zero own open rows; its eight legacy executed/closed ledger rows remain accounting-pending and lifetime contributions are pruned. No external orders were canceled or adopted. No full live/shared-control acceptance pass or complete historical accounting is claimed.

SOL replay: 2026-08-29 inclusive to 2026-09-12 exclusive, public BingX 5/15/30-minute candles, no gaps; seven strategy types, four entry/four exit tactics, seven timeframe combinations, both directions, TP0.5/1.0%, several SL/trailing grids, Block counts1–6, ratios0.1/0.5, configured maximum stages1/2, costs0.1/0.2%. It evaluated 237440 configurations,1419264 Block lanes,5859600 overlapping trade observations in38.779s;1024 configurations and3226 Block lanes passed the configured production filter. Heap checkpoints were about12MiB. All quantity, ledger, range, identity and finite-value assertions passed. The replay uses initial effective recovery stage1; dynamic recovery/pause and stage2 quantities are tested separately by executable lifecycle tests. Do not claim those transitions were simulated for fourteen days. No default promotion: the inspected period is not an independent holdout and overlapping configuration PnL is not a portfolio return. Main/Preset/Signal indicator-specific grids are outside this Direct replay. Full HTML and compressed per-configuration evidence are separate user artifacts.

The pending replay follow-up makes the recent-position admission window an explicit validated input from 3–50 positions, persists base, selected-Block and recent profit/loss/PF ledgers separately, and compares 3/6/12/24/48-position windows without allowing the window to change the complete historical ledger. Candidate qualification and ranking use the selected Block lane when configured, not the base row. A separate chronological 14-day holdout can be supplied, freezes candidates before evaluation and never promotes defaults. This follow-up is source-only and offline; it performs no Redis, credential, service or exchange writes. Publication remains contingent on a fresh complete gate and updated recreation manifests.

Follow-up verification: isolated full Jest JSON proves304/304 suites,2126/2126 tests; TypeScript, full ESLint, source syntax, shell syntax, secret scan (1726 files,0 findings), Kilo preflight (37 checks,schema108), recreation (1718 files), and final production build (42 pages,350 complete traces) pass. Publication/deployment of this follow-up remain pending until subsequent recorded evidence. Earlier attempted full Jest used a relative preload path that broke child fixtures; it was rerun with the absolute network-isolation preload and a durable JSON completion record. No failed fixture run is treated as a pass.

Verified local checkpoints: `/workspace/backups/CTS-K-N/20260912T203128Z-before-final-handoff`, `/workspace/backups/CTS-K-N/20260912T232343Z-before-causal-history-fix`, `/workspace/backups/CTS-K-N/20260912T233405Z-before-block-ledger-fix`, and `/workspace/backups/CTS-K-N/20260913T000618Z-midgate-active-worktree`. Remote checkpoints: `/var/backups/cts-kn/20260912T200831Z-predeploy-overall-controls`, `/var/backups/cts-kn/20260912T202640Z-before-service-recovery`, `/var/backups/cts-kn/20260912T233128Z-before-disk-recovery`, `/var/backups/cts-kn/20260912T233827Z-before-governor-recovery`. Official persistent backup is `/var/backups/cts/cts-kn/20260912T201150Z`; preserve its sensitive content and rollback state. All source checkpoints include complete available Git bundles, patches, classified untracked handling and verified SHA256 manifests; sensitive runtime data is excluded.

Remaining: finish follow-up gates, push/review/merge, deploy only green merged main through the official path, verify runtime and governor continuity again, then publish final exact handoff. VST may remain enabled under its existing ownership and admission guards; external exposure currently prevents the two-authoritative-empty-book proof required to retire the old halt. X01/Mainnet and Bybit remain read-only for this task.


<!-- CTS_LATEST_START -->
## Maßgeblicher Fortsetzungsstand — 2026-09-09, QuickStart-Live-Anzeige und Remote-Monitoring

Dieser Block hat Vorrang vor älteren Pending-/Revisionsangaben darunter. Canonical /workspace/CTS-K-N bleibt mit den gesicherten 34 älteren Änderungen auf 2041787b erhalten. Die aktuelle Integration liegt im verknüpften Worktree /workspace/CTS-K-N-worktrees/vst25-live-results-20260908 auf Branch codex/fractional-close-grid-20260909; keine fremden Änderungen resetten. Jede ältere Datei ist in docs/LEGACY-INTEGRATION-20260909.md zugeordnet.

PR332–334 sind grün gemergt; der zuletzt offiziell installierte Serverstand ist ab1133226744e93864f4ad51f26152cd920a259e mit 350 Build-Traces. Der aktuelle lokale Stand ergänzt die begrenzten Connector-Logs und korrigiert die QuickStart-Live-Anzeige: der Schalter zeigt dauerhaft den angeforderten Operator-Intent, während die verbindungsspezifische engine-states-Admission separat executionMode, effective, blockCode und blockReason liest. Historische liveDispatchBlocked/liveDispatchFailed-Zähler können dadurch keinen gesunden aktuellen Zustand mehr als blockiert markieren. Ein sichtbarer Hinweis erklärt einen bestehenden Entry-Protection-Halt.

Der QuickStart-Testdialog enthält jetzt einen eigenen Schritt Live Entry Admission. Er liest genau dieselbe Connection-Readiness, zeigt requested/effective/mode/block als Zusammenfassung und markiert einen absichtlichen Schutzstopp als Warnung. Der allgemeine Infrastruktur-Health-Check kann diese Warnung nicht mehr als vollständigen Live-Erfolg verdecken; der Gesamtbericht wird bei Warnungen PARTIAL. Die bestehenden Wartungs-/Regressionserwartungen wurden auf diese Semantik aktualisiert.

Lokale isolierte Vollprüfung nach diesen Änderungen: 304 Suiten / 2124 Tests / Exit0 in 48,57 s; TypeScript, ESLint und git diff --check bestanden. Die letzte isolierte Serverkopie vor diesem UI-/Dialog-Patch bestand 303 Suiten / 2121 Tests / Exit0 in 80,734 s. Tests liefen mit leerer Umgebung und scripts/test-network-isolation.cjs; keine unisolierten Tests mit Exchange-/Redis-Zugangsdaten.

Das abgeschlossene lesende Remote-Monitoring für BingX X02 lief 11 Stichproben im 60-Sekunden-Abstand von 03:48:31 bis 03:58:41 UTC. Alle sechs APIs waren in jeder Stichprobe HTTP200; cts-kn, cts-kn-direct-trade und cts-kn-scheduler blieben active mit NRestarts0; Redis war erreichbar. Live blieb requested=true und enabled=true, aber executionMode=blocked mit blockCode=entry_protection_halt. Eigene offene Orders blieben 0. Die Exchange-Gesamtpositionssicht wechselte zwischen 0 und 1; ausgeschlossene/nicht zuordenbare Zähler wurden getrennt gemessen, daher ist dies kein Beleg für eine neue CTS-eigene Entry-Ausführung. Es wurde keine Schutzsperre gelöscht und kein neuer Orderlauf gestartet.

Der eigenständige Diagrammbericht liegt in docs/reports/20260909-memory-live-validation/report.html, data.json und remote-monitor-10m.json; generate.py regeneriert ihn offline. Er enthält die Speicher-/AOF-Diagramme, die native Trend-Coverage, die tatsächlichen VST-Abrechnungen und das 10-Minuten-Redis-/Positionsdiagramm. Drei VST25-Versuche bleiben nicht vollständig bestanden; die zwei vollständig abgerechneten letzten Zyklen ergeben netto -0,018365 virtuelle USDT. Es gibt keinen unabhängigen neuen 14-Tage-Holdout für die erweiterte native Trend-Matrix, keinen Browser-Abnahmepass (der Statistik-Endpunkt war vom Browser-Werkzeug blockiert) und keinen Nachweis dauerhafter positiver Profitabilität. Keine Produktionsreife oder garantierte Gewinne behaupten, solange diese Gates offen sind.

Die zuvor abgeschlossene Übergrößen-/AOF-/Redis-Bereinigung bleibt gültig: nur verifizierte ungenutzte historische Caches und nie ausgeführte X02-Fehlversuche wurden entfernt; aktive Daten, Zugangsdaten und Backups blieben erhalten. Die automatische Freigabeprüfung lehnte ein vollständiges Projektarchiv ab; dieses Archiv wird nicht erneut übertragen. Für Remote-Prüfungen wurden nur bereits geprüfte, eng begrenzte Dateien beziehungsweise der offizielle gemergte Installationsweg verwendet.

Vor dem nächsten Push/Merge/Reinstall einen neuen owner-only Checkpoint erstellen. Danach ausschließlich den grünen GitHub-main-Commit über den offiziellen Installer ausrollen, remote erneut API-/Service-/Redis-read-only prüfen und den exakten Merge-/Rollback-/Reinstall-Beleg hier ergänzen. X01/Mainnet/Bybit und fremde Positionen/Orders bleiben lesend beziehungsweise unangetastet.
<!-- CTS_LATEST_END -->


## Verbindliche Fortsetzung und Integration (Nutzeranweisung 2026-09-06)

- Bei jeder Fortsetzung alle älteren unveröffentlichten Änderungen, lokalen Branches, offenen PRs und neueren Änderungen inventarisieren und anhand des gemeinsamen Vorgängers vergleichen.
- Jede ältere Änderung entweder integrieren, als bereits enthalten belegen oder ihre Überarbeitung durch eine neuere Implementierung einzeln dokumentieren. Keine ältere Arbeit stillschweigend verwerfen oder neuere Korrekturen mit älterem Code überschreiben.
- Verifizierte Backups erstellen; danach integrieren/überarbeiten, vollständig testen, über GitHub pushen und grüne PRs mergen; erst anschließend gemergtes main remote reinstallieren und HTTP/UI, Statistiken, Koordination und Stabilität erneut prüfen.
- Canonical Workspace, verwalteten Chisel-Zugang, persistente Konfiguration und Daten über Reinstall und Chatwechsel erhalten.
- Historische Tests umfassen 14 vollständig abgeschlossene UTC-Tage. Konfigurationsdimensionen, vollständige ausgeführte Matrix, nicht abgedeckte Dimensionen, Datenlücken, Kosten, PF, Drawdown und Ergebnisse pro Konfiguration im HTML-Bericht ausweisen.
- Systemweite Defaults/Mindestwerte nur nach belastbaren positiven Ergebnissen nach Kosten und unabhängiger Validierung ändern. Mehrere hundert Orders sind ein Kapazitäts-/Koordinationsziel, kein Grund, Qualitäts-, Schutz- oder Eigentumsprüfungen zu umgehen. Exchange-Abnahmetests bleiben X02 Prod-VST mit virtuellem Mindestvolumen; fremde Orders unverändert lassen.
- Keine Produktionsreife behaupten, solange erforderliche Gates, Remote-Stabilität oder Order-/Statistikabgleich offen sind. Exakte Fortsetzung in `docs/PROJECT-CONTINUATION.md` und `.kilocode/rules/memory-bank/context.md` pflegen.

Aktive Integration: `/workspace/CTS-K-N-worktrees/continuation-20260906`, Branch `codex/continuation-20260906`, Basis `752d4e5a155094978ee647ed323173edca74bf98`. Canonical Altstand bleibt unter `/workspace/CTS-K-N` bis zum geprüften Abschluss gesichert.

Älterer Stand: `2041787b`, 31 geänderte und 3 damals unversionierte Dateien; sämtliche 34 Dateien einzeln per Dreiwegevergleich geprüft. 13 identisch, 4 bereits integriert, 17 Konfliktdateien vollständig durch neuere Implementierungen abgedeckt. Konflikte betreffen additive Block-Counts/Stufen, Margin- und Order-Schutz, Retention, Basket-Generation und Test-/UI-Verträge. Der neuere additive Block-Vertrag bleibt erhalten. Keine alte Funktion ist durch blindes Überschreiben entfernt worden.

Offener Dashboard-Stand aus PR315 wurde in den Integrationsbranch übernommen. Der bestätigte Vercel-Fehler ist eine fehlende `vercel-build`-Kompatibilitätsalias; Integration benutzt exakt denselben Build sowie identische Vor-/Nachbereitung wie `build`. Ein Statistikfehler markiert fehlerfreie Zyklen ohne Signale als fehlgeschlagen; Integration korrigiert diesen anhand der tatsächlichen Pipeline-Fehler. Bestehende historische Fehlerzähler bleiben als Altdaten erhalten.

Remote-Vorabprüfung 2026-09-06: verwalteter SSH-Banner bestätigt, Host `v2202607384858486523`, `/opt/cts-kn` auf `752d4e5a`, HTTP200, CTS-K-N-Dienste aktiv/NRestarts0; Redis PONG, NRestarts63, Speicher wieder ca.6,7GiB. Vollständige aktuelle Abnahme noch offen. X01-Zyklen sind nicht allein wegen fehlender Signale fehlgeschlagen.

Checkpoint: `/workspace/backups/CTS-K-N/20260906T102515Z-continuation`; Bundle und sämtliche SHA256-Prüfungen bestanden.

- Zusätzliche Nutzerpriorität: DCA zuerst für ein Symbol (aktuell BCH), danach XRP/SOL über jeweils 14 vollständige Tage rechnen. Alle ausführbaren Stufen 1–4 und mehrere letzte SL-Abstände/Mulitplikatoren vergleichen. Geringen Drawdown vor höherem Gewinn priorisieren, positive Ergebnisse nach Kosten und Kostenstress getrennt ausweisen. Bereits betrachtete Daten nicht erneut als unabhängigen Holdout bezeichnen. Vollständige Ergebnisse mit Diagrammen als interaktives HTML liefern.


## Verifizierte Fortsetzung 2026-09-06, PR320

- PR320 integriert ältere Arbeiten, PR315 und main/PR319 (`b3d4e9f5`). Canonical und parallele Worktrees bleiben erhalten; kein Reset fremder Änderungen.
- Historie: 2026-08-23T00:00Z bis 2026-09-06T00:00Z exklusiv, BCH zuerst, danach XRP/SOL, neun lückenfreie Reihen. Rohdaten-SHA256 `eb9fb582b1936fdceae2ac221c43a7361119a853a1d495e31de531e068b10916`.
- DCA: 217.728 Erstläufe + 1.037.610 deduplizierte SL/Stufen-Läufe = 1.255.338 Konfigurationen. 179 strenge Kandidaten vollständig unter doppelten Kosten geprüft; BCH 108/0, XRP 5/0, SOL 66/4 (Kandidaten/Stress bestanden). Priorität niedriger maximaler Drawdown, danach Exposition und Nettoergebnis. Wiederverwendetes Fenster ist retrospektiv, kein unabhängiger neuer Holdout. Kein universeller Default qualifiziert oder live übernommen.
- Direct-Trade: 90.048 vollständige Konfigurationen, 151 gültige, sieben Strategietypen. Matrixvalidität allein qualifiziert keinen Livebetrieb.
- Persistierte Ergebnisse: `CTS-v3.7-Diagramme-und-Kandidaten.html`, `CTS-v3.7-14-Tage-Ergebnisse.html` und `CTS-v3.7-14-Tage-Rohdaten.zip`. Vollständiges HTML enthält alle DCA-Konfigurationen und Direct-Trade-Blockauswertungen, Diagramme, Filter, Details und CSV. Alle 22 Archivdateien per SHA256 geprüft. Bericht zeigt Strategie-Notionalpunkte, keine Kontorendite; Funding nicht enthalten.
- Neue Redis-Korrektur: Staging-Chunks EX1800, Verlängerung nur beim Lease-Inhaber, Veröffentlichung prüft atomar Eigentümer und Vollständigkeit, persistiert aktuelle Chunks und setzt alte auf EX300 für laufende Leser. Fehler/Abbruch und verlorene Veröffentlichung-Antwort schützen die aktuelle Generation. Kompaktierung verwendet ebenfalls vollständigen atomaren Manifestwechsel. Fortschrittsanzeigen sind Lease-geschützt.
- `scripts/cleanup-direct-trade-orphans.ts --connection-id ID` ist standardmäßig lesend, begrenzte SCAN-Seiten mit fortsetzbarem Cursor. `--apply` entfernt nur persistente, eindeutig alte, nicht aktuelle Chunks bei fehlender Berechnungs-Lease; Lease/Manifest/TTL werden atomar erneut geprüft. Andere Connections und Orders sind nicht im Schlüsselbereich. Erst nach Backup und Installation der Korrektur gegen Produktionsdaten anwenden.
- Portable Installer-Tests verwenden den tatsächlich ausführenden Testbenutzer, eindeutige Instanznamen und isolierte temporäre State-/Backup-Pfade; Fake-SSH/Sudo/Systemctl bleiben reine Fixture-Befehle ohne Hostrechte.
- Vollständige Regression lokal und in separater Serverkopie: 290 Suiten / 2.002 Tests bestanden, Exit0; externe HTTP-Origin- und Proxy-Verbindungen gesperrt. Native isolierte Redis-Verifikation auf dem Server: 14/14 Sicherheits- und Lebenszyklusfälle bestanden, inklusive Lease-Rennen und verlorener Commit-Antwort. Produktionsdienste und Exchange-Zugangsdaten wurden dafür nicht benutzt.
- Verifiziertes Remote-Rollback vor PR320: `/var/backups/cts-kn/20260906T113109Z-pre-pr320-reinstall`, Quellbundle, Laufzeitarchiv, private Konfiguration, fork-frei validierte native AOF-Kette und SHA256-Prüfungen. Remote aktuell PR319, Reinstall von PR320 erst nach grünem Merge.
- Offen bleiben tatsächliche Abnahme nach Reinstall, Langzeitbegrenzung des Redis-Wachstums, geladener Overview-/Stage-Dialog und ein strenger koordinierter X02-Prod-VST-Order-Soak. Frühere fremde Baseline-Änderung bleibt ein fehlgeschlagener Soak. Keine vollständige Produktionsreife oder mehrere hundert erfolgreich abgeglichene Exchange-Orders behaupten.


### Ergänzung: 32-Symbol-VST-Abnahme und X01 (2026-09-06)

Nutzer verlangt Push/Merge/Reinstall, erneuten VST-Lauf mit 32 Symbolen und funktionierende X01. `BINGX_VST_SOAK_SYMBOL_COUNT=32`, `BINGX_VST_SOAK_CYCLES=32`, `BINGX_VST_SOAK_DURATION_MS=2400000`, `BINGX_VST_SOAK_ALLOW_SHORT=1` und `BINGX_VST_SOAK_ENGINE_TRAILING_UPDATE=1` planen 32 vollständige Abläufe mit 75 Sekunden Abstand und 256 Venue-Submissions. Dies ist ein Plan, kein Ausführungsnachweis. Kandidaten kommen ausschließlich aus dem aktuellen Prod-VST-Vertragskatalog, werden gegen vorhandene Exposition, Spread und das unveränderte virtuelle Mindestvolumen/25-USDT-Gesamtnotional-Limit geprüft. Wenn weniger als 32 ausführbar sind, wird die Abnahme blockiert; keine stille Reduktion.

Der VST-Runner verlangt weiterhin einen echten Wartungsmarker und inaktive CTS-K-N-Dienste. Ein rein lesender Vorversuch vor Wartung wurde erwartungsgemäß vor dem ersten Exchange-Request blockiert. Schutz nicht umgehen. Nach dem Reinstall geordnet in Wartung wechseln, VST durchführen, alle eigenen Orders/Positionen und die fremde Baseline abgleichen, anschließend Dienste wiederherstellen und prüfen.

BingX X01 im Dashboard ist `bingx-8581b0cb8581`, nicht der nicht vorhandene Alias `bingx-x01`; die ältere nicht zugeordnete Dublette `bingx-90fb3a5490fb` bleibt unverändert. X01-Verbindungstest über den bestehenden Connector bestand (HTTP200, SDK, prod-live), ausschließlich Kontolesen ohne Order. Verarbeitung meldet laufende Zyklen; historische/realtime-Indikationsabdeckung wird separat geprüft. Mainnet und alle Bybit-Verbindungen bleiben lesend, Live-Allowlist bleibt auf X02 begrenzt.

## 2026-09-06: Live/overview continuation (PR320, not yet deployed)

User additionally requests continuous cycles, only Base-added and Base-enabled connections in the server overview, regular bounded memory reclamation, more native Trend tuples, and X02 virtual exchange acceptance over 32 symbols. Preserve these requirements in subsequent chats.

Implemented: primary cycle metrics now expose every processing cycle; productive cycles remain separately named. Empty historical completion markers now require measured candles and intervals before reuse. Overview connections require both Base flags, and global cycle aggregation reads scoped progression before legacy fields. QuickStart separates latest qualified Real rows, current active sets, blocked entries and entry failures; observed zero positions remain zero. Direct-Trade owner sync performs at most 20 SCAN pages per connection every five minutes under a shared Redis cadence; old orphan deletion retains atomic generation/lease/TTL checks. New staging/current-generation TTL rules remain in PR320.

Remote evidence: installed main still b3d4e9f (PR319); X02 tick count advanced from the screenshot's 2 to 7. Memory pressure reached 238 MiB available / 14.1 GiB swap in use; other project processes are untouched. X02 dispatch records show budgets below executable minima, missing venue tickers, and DCA waiting for confirmed parents. A separate GET-only authenticated VST connector test subsequently obtained valid BTC/SOL/BCH/XRP tickers (4/4). No mainnet order is authorized. Do not increase risk limits or invent fills to make Live green. Current orders/positions remain unverified by the pending 32-symbol VST soak. Historical 14-day reports remain reproducible and persisted; do not call retrospective refinements an independent holdout.

Validation before final UI/memory additions: 292 suites / 2,013 isolated tests passed. Final checks, GitHub publication/merge, official reinstall and actual 32-symbol/32-cycle/40-minute virtual-minimum soak remain pending. Canonical dirty changes and the continuation worktree must never be reset to align API-generated commit history.

Final verification update: 293 suites / 2,016 tests passed with external networking blocked, including real-M1 hydration, matrix/count parity and bounded memory cadence. GET-only VST live-market audit obtained 1,441 real M1 candles for each BTC/SOL/BCH/XRP; the native Trend matrix emitted signals on SOL/BCH/XRP. These are observed indication signals, not forward-performance qualifications or executed orders. Runtime now hydrates a missing M1 day through the same connection's connector; failed venue history attempts back off five minutes independently from the 30-second Redis retry. Backup /var/backups/cts-kn/20260906T132410Z-pr320-final verified; CTS-K-N was placed in official maintenance at approximately 13:32 UTC because Redis reached its memory ceiling, before reinstall/soak. Other project services remain untouched. Do not leave maintenance unnoticed: complete merged-green reinstall and owned-order reconciliation, then restart with service-control.sh start, or record a precise recovery blocker.

## Abschlussstatus PR322/PR323 und Remote-Abnahme — 2026-09-06

- PR322 ist als `0862ed419a47d763eea43bd443101286e19292a7` und PR323 als `ef29134264048e71dc73d3cd98813c2acb70d3c7` in `main` gemergt. Die offizielle Remote-Installation liegt exakt auf `ef29134264048e71dc73d3cd98813c2acb70d3c7`; alle drei CTS-K-N-Dienste sind aktiv, der Wartungsmarker ist gelöscht, `/api/health` meldet `healthy` und Redis `connected`. Der verifizierte Reinstall-Backupstand ist `/var/backups/cts/cts-kn/20260906T154303Z`; der vorherige vollständige Release-Backup `/var/backups/cts-kn/20260906T132410Z-pr320-final/VERIFIED` bleibt gültig.
- Der Live/Overview-Fix projiziert die kanonische Readiness auch in die Legacy-Aliase: X02 meldet `running`, `execution_mode=live`, `live_execution_mode=live`, `live_trade_requested=1`, `live_trade_enabled=1`, `canPlaceRealOrders=true`, gültige Zugangsdaten und dauerhafte Koordination ohne Blockcode. Die Serverübersicht hat 1 aktive/aktivierte Verbindung von 13; X02 ist die einzige aktivierte Exchange-Verbindung. X01 (`bingx-8581b0cb8581`) wurde separat lesend getestet (`success=true`, `prod-live`, HTTP-Connector, keine Order); Mainnet/Bybit bleiben schreibgeschützt.
- Nach dem Reinstall bestätigte die echte Rotation `configuredSymbolCount=32`, `attemptedCurrentTick=32`, `succeededCurrentTick=32`, `coveredUnique=32`, `complete=true`, `failedSymbols=[]`, `stalledSymbols=[]`. Die Realtime-Zähler sind dadurch nicht mehr bei einem künstlichen `1` eingefroren: der erste neue Zyklus wurde beobachtet und der nächste lief weiter. Die aktuelle Overview-Quelle meldete dabei 32 aktive Symbole, 46.24 Mio. kumulative Indikationen, 5 Indikations-/Strategiezyklen, 15 kanonische Live-Positionen und 5.000 behaltene geschlossene Zeilen; die native Trend-Klasse wurde separat als reale Indikationsklasse gezählt (zum Messzeitpunkt 6.060).
- Die 293 Suites/2.016 Tests, TypeScript, ESLint, der optimierte Produktionsbuild (349 vollständige Traces), Dev-Preview-Smoke und die Vercel-Deployment-Prüfung waren grün. Der Build verwendet die installierte begrenzte Heap-Konfiguration; der 32-Symbol-VST-Loader lief mit `--max-old-space-size=1536` und blieb bei rund 194 MB Peak-RAM.
- Der authentifizierte X02-Prod-VST-Lauf verwendete virtuelle VST-Mittel und das echte Mindestvolumen. Plan: 32 Symbole, 32 Zyklen, 75 s Abstand, 256 geplante Venue-Submissions, native Trend-/Signal-/DCA-/Block-/Trailing-Abdeckung. Ausgeführt wurden 3 vollständige Zyklen (BTCUSDT direct, JSTUSDT main, COREUSDT preset) mit 25 Order-Submissions und 403 Requests; 0 Requests wurden geblockt. Entry, Akkumulation und Close füllten in den ersten beiden Zyklen, inklusive Trailing-Proof. Der Lauf wurde im dritten Zyklus geschlossen, weil während des gemeinsam genutzten Kontolaufs eine fremde COREUSDT-Position (`venue quantity 0.1`, eigene Menge `0`) erschien. Der Schutz verweigerte jede Mutation fremder Exposure; `success=false` ist deshalb ein sicherer Abnahmeabbruch, kein Live-Bypass. Cleanup ist vollständig (`cleanupComplete=true`, eigene Rest-Exposure `0`, eigene Control-Orders `0`), die fremde Baseline blieb erhalten. Ein erneuter Voll-Soak darf nur mit weiterhin leerer/ausgeschlossener geteilter Symbol-Baseline erfolgen; Limits oder Schutzprüfungen werden nicht erhöht.
  - Damit ist X02-Prod-VST guarded live dauerhaft aktiviert und nachweislich venue-authentifiziert; eine Freigabe für echtes Mainnet oder ein allgemeiner systemweiter Live-Default folgt daraus nicht.

## 2026-09-07: X02 Redis rejection-storm guard

- PR #326 was merged on 2026-09-07T18:51:33Z as merge commit `8d0f1f38ed0a21ab38faa01f0b6f23acb80e7a8e` on `main`, after all required checks passed (`smoke`, `Vercel – cts-k-n`, `Vercel – cts-v`, and preview comments). `/vercel/share/v0-project` and the recovered canonical `/workspace/CTS-K-N` now point to merged `main` with clean worktrees; the canonical remote was restored to GitHub. The feature branch remains locally retained for provenance, while its remote branch was deleted by the merge. No unrelated PR315 work was merged or reused.
- Root cause addressed: BingX position reads could turn a 109429/100410 account-snapshot failure into repeated empty reads while Live dispatch created a unique zero-fill rejected row for each retry. Position reads now share the BingX cooldown lane, use account-scoped short-lived cache/single-flight, preserve unhealthy status/retry hints, and fail closed during cooldown.
- Live persistence now suppresses pre-entry zero-fill `rejected`/`error` placeholders without an exchange handle, removes dedup-lock collision persistence, and uses a bounded connection-scoped entry-halt marker after an unauthoritative position snapshot. Filled, exchange-owned, pending-fill, and recovery rows remain durable; Direct-Trade control records are unchanged.
- Validation: 289 unit suites / 1,955 tests, 4 integration suites / 72 tests, and full Jest 294 suites / 2,028 tests passed; TypeScript, ESLint, source syntax, production build (349 traces), frozen pnpm install, release secret scan (1,686 files / 0 findings), and recreation-manifest verification (1,678 files) passed. The deployment-contract check is intentionally unresolved because this local VM has no deployment URL; no remote endpoint was assumed.
- Focused coverage now includes recovery after the 109429 cooldown expires, in addition to no replay during cooldown, REST fallback, account-cache isolation, transient-row cleanup, and entry-halt dispatch.
- Owner-only checkpoints verified with bundle/SHA-256 manifests: `/workspace/backups/CTS-K-N/20260907T180031Z-x02-rejection-storm-fix`, `/workspace/backups/CTS-K-N/20260907T181758Z-x02-rejection-storm-fix-implemented`, `/workspace/backups/CTS-K-N/20260907T182831Z-x02-rejection-storm-fix-docs`, `/workspace/backups/CTS-K-N/20260907T183514Z-x02-rejection-storm-fix-recovery-test`, `/workspace/backups/CTS-K-N/20260907T185240Z-post-pr326-merged-main-sync`, and `/workspace/backups/CTS-K-N/20260907T185416Z-merged-main-handoff-docs`; SHA-256 manifests and `git bundle verify` passed.
- Publication gate passed through PR #326. The merged-main runtime gate is blocked: required `/workspace/.network-clients/activate-cts.sh` is absent and no managed Chisel listener/SSH configuration is available in this VM. Per the repository safety rules, no ad-hoc tunnel was substituted. No remote reinstall, service, order, Redis, or exchange mutation was made; remote health, row growth, statistics, and owned-order reconciliation remain unverified. X01/Mainnet/Bybit remain read-only, and no production-readiness claim is made.

## 2026-09-08: remote update attempt

- PR #328 was merged on 2026-09-08T14:46:17Z as merge commit `ac1d7fb4a750a3cb0ad0789ccf8e8bc9eaed07cf`; smoke and both Vercel deployment checks passed, and the remote feature branch was deleted. PR #329 then merged on 2026-09-08T15:27:03Z as `7110bc07dbee78ab139f6e7e8de72de92b557feb`, also with all required checks green. The canonical `/workspace/CTS-K-N` checkout is clean on `main` at `7110bc07`; GitHub `main` matches exactly. `/vercel/share/v0-project` remains a clean local provenance branch at `09de81a`, whose content is contained in merged `main`; open PR #315 remains conflicting/dirty and unrelated, and was not merged or reused.
- Created owner-only verified source checkpoints `/workspace/backups/CTS-K-N/20260908T143100Z-pre-remote-update` (manifest SHA-256 `ffe84358c9d61355c96621a6d662336a371df964b8bc40f34a9c27f0507f8fac`), `/workspace/backups/CTS-K-N/20260908T144711Z-post-pr328-merged-main` (manifest SHA-256 `b3d82986430c38a5121353a127950f2c5b56e5f9e149847213b48dbcaa672eb8`), and `/workspace/backups/CTS-K-N/20260908T152734Z-post-pr329-merged-main` (manifest SHA-256 `9069629d0eb559325df3d65db2b8f3ef361271148317be81fbbf48b2775bbd8b`). Each includes bundles, binary worktree patches, untracked-file records/archives, HEAD/status/ref records, `git bundle verify`, and `sha256sum -c` results.
- Remote update remains blocked before mutation: `/workspace/.network-clients/activate-cts.sh`, `/workspace/.network-clients`, `/workspace/.ssh`, and the pinned localhost SSH forward are absent. The repository's managed-access rule forbids substituting the local helper or an ad-hoc tunnel. Source push/merge is complete through PR #329, but no remote reinstall, service, Redis, order, or exchange mutation was performed; remote runtime health, row growth, statistics, and owned-order reconciliation remain unverified.


## 2026-09-09: VST25, Live-Ergebnisse, Redis und begrenzte Logs

Aktive Nutzeranforderungen gelten über Chatwechsel: neuestes main plus ältere lokale Änderungen einzeln prüfen; getestete Korrekturen über PR pushen/mergen; nur grünes gemergtes main offiziell remote reinstallieren; UI/Stats/Redis/Speicher prüfen und gemessenen HTML-Bericht liefern. Aktuell X02 Prod-VST mit 25 Symbolen und Mindest-PF 1,3. Live bleibt als gewünschte Einstellung aktiviert; tatsächliche Ausführung bleibt von Schutz-, Eigentums-, Budget- und Kontosnapshot-Prüfungen abhängig. X01/Mainnet/Bybit bleiben lesend. 50–500 Orders sind ein Abnahmeziel, positive Ergebnisse keine Zusicherung.

- Kanonischer älterer Checkout `/workspace/CTS-K-N` ist tatsächlich auf `2041787b` mit älterem uncommitted Stand wiederhergestellt; ältere Notizen über einen dort sauberen main beschreiben eine frühere VM. Nichts dort resetten. Neue Arbeit im verknüpften Worktree `/workspace/CTS-K-N-worktrees/vst25-live-results-20260908`, Branch `codex/vst25-live-results-20260908`, Basis `1aaba49f`. Dateiweise Auflösung: `docs/LEGACY-INTEGRATION-20260909.md`.
- Neue Settings: `liveConfigAutoDeactivateEnabled=true`, `liveConfigLossWindow=12` (5–25, Schritt 1). Nur vollständig abgeschlossene, ausgeführte und durch Exchange-Settlement belegte Live-Positionen zählen, inklusive Gebühren. Exakte Symbol/Richtung/Intent/Set-Identität; atomare idempotente letzte 25 Ergebnisse, dauerhafte Deaktivierung bei negativem Netto-Summenfenster. Keine Rückdatierung historischer Trades ohne belegte Set-Zuordnung. Deaktivierte Konfigurationen erscheinen paginiert in Statistics. Bestehende Positionen behalten Schutz und Recovery.
- Native Trend: zusätzliche EMA-Paare und Bestätigungen. Standardmatrix über vier Timeframes: Trend 72 Auswertungen / 144 gerichtete Sets. Neue Kombinationen erhalten eindeutige IDs, Legacy-Basis bleibt erhalten. Kein als optimal oder profitabel zertifizierter neuer Default.
- Live-Mindestvolumen korrigiert nur für eindeutig bestätigtes X02 Prod-VST: gerundetes Venue-Minimum innerhalb des unveränderten 0,1%-Kontobudgets. Ungenügende Budgets bleiben gesperrt. Historische leere Fehler-Intents zählen nicht länger als geöffnete/geschlossene ausgeführte Positionen. Live-Orderzähler verwenden jeweils einen vollständigen Connection-Ledger, inklusive verfügbarer expliziter Null; historische Zähler bleiben erhalten und sind als kumulativ bezeichnet.
- Live-Summary Fehler werden als HTTP503/unavailable geliefert. Client behält datierten letzten Erfolg, meldet Fehler, dedupliziert Anfragen und bricht bei Connection-Wechsel/20s ab. Übersicht berücksichtigt zusätzlich echte Runtime-Entry-Halts, ohne die persistierte Live-Anforderung auszuschalten.
- Redis: gezielte X02-Retirement-Regel nur für mindestens eine Stunde alte `rejected/error`-Records mit Null-Ausführung, ohne Exchange-IDs, Fills, Controls oder offene Mutationen. Hash und Spiegel werden atomar vollständig verglichen, dann auf 60s Ablauf gesetzt. Jede gleichzeitige Änderung verhindert Bereinigung. Andere Connections und ausgeführte Positionen bleiben außerhalb dieser Regel. `scripts/retire-unsubmitted-live-records.mjs` ist standardmäßig lesend; Apply benötigt verifizierten Server-Backup, Wartungsmarker und alle drei Dienste inaktiv. Native isolierte Redis-Verifikation: 14 Outcome- und 8 Retirement-Prüfungen erfolgreich; keine Produktionsschlüssel benutzt.
- Logs: maximal 1000 System-Archiv-IDs samt Entfernung ausgeschiedener Payloads, 1000 ausstehende kompakte Records; Metadaten werden vor dem Puffern auf begrenzte Tiefe/Elemente und gültiges JSON <=8192 Zeichen verkleinert. Progression hält maximal vier gleichzeitige Redis-Flushes, eine Schreiboperation je Connection, kein Timeout-Replay und keinen überlappenden globalen Flush. Log-API liest je Quelle höchstens 100 Records, bündelt gleiche Aufrufe für 5s und führt keine vollständigen Keyspace-Scans aus. Nicht gemessene Key-Zahlen sind unavailable; aus Redis-MB abgeleitete falsche Zykluszeiten entfernt. Disk-Logs bleiben durch vorhandenen 5-Minuten-Timer begrenzt; Journals ca.256 MB.
- Remote auf `/opt/cts-kn`, verwalteter Chisel aktiv, offiziellen Reinstall von `1aaba49f` durchgeführt. Alle drei CTS-K-N-Dienste aktiv, health healthy. X02 25er-Basket/PF1,3 und Live=true gespeichert und gelesen. Messung vor Legacy-Retirement: Redis 4.049.305.040 Bytes used / 4.209.061.888 RSS, 1.037.826 Keys. Stichprobe alter Live-Fehler: 160/160 ohne Ausführung oder Exchange-Handle. Aktuell belegter Schutzstopp `entry_protection_rollback_unconfirmed`; eigene Venue-Positionen 0, eigene Control-Orders 3, fremde Baseline 3 Positionen / 6 Orders. Keine Freigabe durch blindes Löschen dieses Stops.
- Übergrößenbereinigung ausgeführt: 30 Dateien aus fünf ungenutzten historischen Webpack-Caches unter `/var/tmp/cts-kn-*`, 5.330.003.422 Bytes freigegeben. Prozessbezug und Symlinks geprüft, vorher Dateigrößen/SHA256 in owner-only Bericht dokumentiert; Quellcode, laufender Build und Ergebnisse behalten.
- Backup lokal vor Logs: `/workspace/backups/CTS-K-N/20260909T001051Z-pre-log-overload-fix`. Server vollständig verifiziert: `/var/backups/cts-kn/20260909T0030-pre-redis-release/VERIFIED` (tatsächliche Verifikation 00:21:55 UTC), plus vorherige `20260908T2310-pre-vst25-main-reinstall` und `20260908T2326-pre-vst25-settings`. Nur diese verifizierten Pfade als Backup-Nachweis verwenden.
- UI: vorhandener HTTPS-Origin lädt die App. Overview-Dialog im Browser blieb wegen Fetch-/Zugriffssperre unvollständig. Browserumgebung hat direkten Zugriff auf einen API-Pfad ausdrücklich blockiert; keine Umgehung. Unabhängige Serverprüfung: Stats HTTP200/101263 Bytes/30ms, Logs HTTP200/162389 Bytes/2626ms, Health HTTP200/13ms. Das ist kein vollständiger Browser-Abnahmepass.
- Vor Veröffentlichung dieser Erweiterungen: finale 300 Suiten / 2101 Tests mit detectOpenHandles bestanden; TypeScript ohne Fehler. Veröffentlichung/Merge des neuen Branches, erneuter offizieller Reinstall, produktive Retirement-Bereinigung, Behebung des belegten Runtime-Schutzstopps und vollständiger koordinierter VST25-Soak stehen noch aus. Keine Produktionsreife behaupten. Historische 14-Tage-Reports aus vorheriger Fortsetzung bleiben retrospektiv; keine neue native Trend-14-Tage-Abnahme behaupten.

Neue parallel gemergte Dokumentation PR331 (`8262e4cc67b48c089c720058d071cbbdd570b181`) vor Veröffentlichung integriert. Sie ändert nur Kontext/Manifeste; getesteter Laufzeitcode ist identisch zur ursprünglichen Basis. Neuer Release-Parent ist PR331.


### Nachtrag zum Testabschluss (2026-09-09)

PR332 ist mit Commit `7c025d1d1c7fa355584e31ac1c8dcc4e2250c30c` gepusht, aber noch nicht gemergt. Smoke und beide Vercel-Deployments sind grün. Die vollständigen Tests hatten zunächst 300/2101 erfolgreiche Assertions, aber einen verspäteten Log-Timer aus einer bereits beendeten Test-VM und dadurch Exit1. Globale Fixture-Bereinigung in `__tests__/diagnostic-cleanup.ts` beendet jetzt den Progression-Timer, verwirft verbleibende Test-Puffer und wartet auf bereits laufende Test-Flushes. Produktions-Logging und dessen Fehlerstufe bleiben unverändert.

Die automatische Freigabeprüfung stoppte außerdem einen unisolierten lokalen Gesamttest wegen möglicher unerwarteter BingX-Zugriffe. Keine Umgehung: Die vorhandene `scripts/test-network-isolation.cjs` wurde geprüft und mit explizit abgewiesenen HTTP-/Socket-Verbindungen verifiziert; der anschließende Lauf erfolgte mit leerer Umgebung, ohne lokale .env-Zugangsdaten und mit diesem Schutz auch für Node-Kindprozesse. Ergebnis: lokal 300 Suiten / 2101 Tests / Exit0 (65,858s); isolierte Serverkopie mit bereinigter Umgebung ebenfalls 300 / 2101 / Exit0 (76,596s). TypeScript und ESLint der Testergänzung sind fehlerfrei. Der Produktionscode bleibt identisch zum mit 350 vollständigen Traces geprüften Build. Testergänzung und aktualisierte Manifeste werden als Folgecommit derselben PR veröffentlicht; erforderliche GitHub-Prüfungen anschließend erneut abwarten.

Remote-Leseprobe 00:32:17 UTC: frischer unbeschränkter X02-Prod-VST-Positionssnapshot `ok=true`, 0 Venue-Positionen und 0 offene Orders; keine Exchange-Mutation ausgeführt. Das frühere App-Summary mit 3/6 fremden Restzeilen ist damit kein aktueller Venue-Bestand. Der persistierte Entry-Protection-Halt bleibt gesetzt. Der aktive lokale Index enthält 8 IDs, davon ein Pending-BCH-Intent ohne Exchange-Handle/Ausführung; erst nach aktueller vollständiger Reconciliation und atomarer Prüfung einen Halt freigeben. Nicht allein wegen dieses früheren leeren Snapshots löschen.

### Remote release and memory recovery — 2026-09-09 01:40 UTC

PR #332 merged as `fdd33ed14b135a5c7808463e3ae5bb336af1ccb4`; smoke on merged main passed. The official bootstrap reinstall completed on `/opt/cts-kn` with 350 validated build traces; all three services were active with NRestarts=0. Installer rollback: `/var/backups/cts/cts-kn/20260909T011708Z`. Local pre-merge checkpoint: `/workspace/backups/CTS-K-N/20260909T011340Z-pre-pr332-final-merge`.

The guarded native Redis retirement completed with Exit0: 354954 representations scanned, 328885 eligible at read, 241870 retirement operations, 87015 preserved at write (including an already-shortened peer TTL). Before: 536432 keys / 3992661648 used bytes / 4057042944 RSS. After expiration and purge: 52624 keys / 773217360 used bytes / 1366818816 RSS. All three sampled executed lifecycle hashes remained byte-identical. The prior 30-file unused-build-cache cleanup reclaimed 5330003422 bytes. Native BGREWRITEAOF subsequently reduced AOF from 10892367760 to 467857440 bytes, reclaiming 10424510320 bytes; the logical key count stayed 51152 and write/rewrite status remained OK. Backups and active runtime binaries were retained.

Independent server health/status/logs/settings/live-summary requests returned HTTP200 after retirement. Status-all now correctly reports exactly the one enabled X02 engine, 25 symbols, requested Live=true and canPlaceRealOrders=false due to `entry_protection_halt`. Old lifetime counters (including 300691 failures) were not reset or represented as new errors. Full browser overview acceptance remains open because the browser tool explicitly blocked its stats URL; do not bypass that URL through another browser/transport. An unrelated pending command lost its network-approval response; it was not a passing API test. Later checks excluded the blocked stats route.

The remote settings GET exposed stale flattened Live-OFF fields while the canonical versioned connection was Live-ON. A follow-up GET-only projection now uses the canonical Live switch/request while retaining a separate runtime admission check. It preserves explicit canonical OFF, even with a stale ON alias; three actual route tests prove ON/OFF/requested distinctions and no Redis writes. Checkpoint before this edit: `/workspace/backups/CTS-K-N/20260909T013515Z-pre-live-settings-projection-fix`. This follow-up is not deployed until its own green merge.

A strict X02 Prod-VST soak is running from an isolated archive of fdd33ed1: 25 requested symbols, 25 complete paced cycles, 2400000 ms, up to 25 USD virtual position notional and 200 planned cumulative venue submissions. Results are pending; this is not 200 simultaneous open orders or a profitability backtest. Runtime services are temporarily stopped by the existing maintenance wrapper and restored in its EXIT trap. No foreign order or mainnet mutation is authorised. The old halt may be recovered only after successful cleanup plus fresh empty-book audits with canonical admission checks and Redis WATCH/lease fencing. Operator scripts/reports: `/var/tmp/cts-kn-vst25-20260908`; run unit `cts-kn-pr332-vst25-soak`. Do not claim the soak, halt recovery or positive strategy results passed until the saved final evidence proves it.

### First VST25 attempt and causal fix — 2026-09-09 01:45 UTC

The first fdd33ed1 VST25 attempt stopped after the first BTC lifecycle: 8 actual venue order submissions, entry and accumulation filled, row/security controls and engine trailing replacements observed, and the reduce-only close fully filled 0.0002 BTC. The next quantity check reused the connector's pre-close one-second cache (last fresh positions request at 01:36:51.432, close submission at 01:36:51.934, settlement read at 01:36:52.532); it incorrectly treated the cached 0.0002 as excess exposure versus expected zero. Cleanup finished with zero owned exposure/control residuals and the initial empty account baseline restored; all three services restarted. This is a failed 25-symbol acceptance, not a completed cycle or a proven external position. The old protection halt was deliberately left intact.

Follow-up code adds a bounded fresh-position reader: cache/shared-inflight or pre-audit snapshots are not used for quantity/protection decisions; provider errors remain blocking, and the connector's normal cache expiry/request pacing is retained. The VST exact-quantity check and production connection-wide protection audit now use it. The strict excess-quantity/direction/ownership checks are unchanged. Tests cover cached pre-close exposure, cached zero hiding a new entry, unavailable provider snapshots and stale-read timeout. Checkpoint `/workspace/backups/CTS-K-N/20260909T014137Z-pre-fresh-position-audit-fix`. Publish/green merge and reinstall this fix before rerunning authenticated VST; do not edit the installed source or use an unmerged harness.


## Aktueller verifizierter Stand — 2026-09-09 02:24 UTC

Diese Ergänzung ersetzt die vorherigen Pending-Angaben zu PR332/333. PR332 wurde als `fdd33ed14b135a5c7808463e3ae5bb336af1ccb4` gemergt. PR333 mit der kanonischen Live-Settings-Projektion und frischen Positionssnapshots wurde nach grünem Smoke und beiden Vercel-Prüfungen als `f1bb1be97de3dd525db1afe156074937c8fa5bce` gemergt und offiziell remote reinstalliert. Build: 350 Traces; alle drei CTS-K-N-Dienste danach aktiv, keine Neustarts. Vollständige isolierte Tests lokal 302 Suiten / 2109 Tests / Exit0 (49,521s), Server 302 / 2109 / Exit0 (78,231s), TypeScript und ESLint bestanden. Keine weiteren Änderungen am kanonischen schmutzigen Checkout `2041787b`.

Backup vor Reinstall: `/var/backups/cts-kn/20260909T0155-pre-pr333-reinstall/VERIFIED`; offizielles Rollback `/var/backups/cts/cts-kn/20260909T020303Z`; lokaler Dokumentationscheckpoint `/workspace/backups/CTS-K-N/20260909T022151Z-pre-final-validation-report`. Gesamtfreigabe durch alte Caches und AOF-Komprimierung: 15.754.513.742 Dateibytes (Bruttosumme). Nach erneutem Reinstall Redis 790.459.568 Bytes used / 1.347.383.296 RSS / 51.609 Keys.

Der zweite VST25-Lauf läuft unter `cts-kn-pr333-vst25-soak-r2`, Berichtswurzel `/var/tmp/cts-kn-vst25-20260908/vst25-r2`, Quellstand exakt `f1bb1be9`. Zuletzt acht vollständige Zyklen bestätigt, jeweils flat=true. Dies ist noch kein abgeschlossener 25-Zyklus-Nachweis. Die drei normalen CTS-K-N-Dienste sind währenddessen absichtlich inaktiv; der EXIT-Wrapper stellt sie wieder her. Erfolgreicher vollständiger Soak und Cleanup sind Voraussetzung für den anschließenden streng lesenden VST-Empty-Book-Audit; nur bei zwei frischen leeren Venue-Snapshots und atomarer Ledger-/Lease-/Halt-Prüfung darf der bekannte alte Halt entfernt werden. Schutzprüfungen niemals umgehen.

Beide kanonisch priorisierten X02-Settings-Hashes enthalten Base/Main/Real/Live-PF 1,3. `getCanonicalConnectionSettingsOverlay` liest die Legacy-Settings und überlagert sie durch `settings:connection_settings:bingx-x02`; beide Stage-Koordinatoren verwenden diesen Overlay. Abweichende alte Root-/globale Defaults sind kein Beleg für wirksame PF 0,8/1,1. PF bezeichnet hier den projektinternen PositionCost-Ratio, nicht realisierte Gross-Profit/Loss. Verlustfenster 12 aktiviert, native Trend-Mehrfachmatrix aktiviert, positionCost 0,1 %, Volumenfaktoren 1.

Nach Ende des laufenden Tests: Abschlussbericht/Abrechnung/Cleanup und gegebenenfalls Halt-Audit auswerten, anschließend alle drei Dienste und erlaubte Health/Status/Logs/Settings/Live-Summary-Endpunkte prüfen. `acceptance-pr333-installed.json` ist wegen zeitgleichem Wartungsbeginn kein gültiger API-Abnahmenachweis. Den vom Browser ausdrücklich blockierten Statistik-Pfad nicht erneut oder über anderen Transport abrufen. HTML mit echten endgültigen Messwerten und diese Fortsetzung veröffentlichen; Produktionsreife und neue unabhängige 14-Tage-Profitabilität bleiben ohne die fehlenden Nachweise offen.


### VST25 r2 beendet; konkrete FIL-Rundungskorrektur — 2026-09-09 02:38 UTC

Der r2-Lauf endete 02:28:24 UTC nach 988,762s mit Exit1: neun vollständig bestandene Zyklen, zehnter FIL-Zyklus mit gefülltem Entry/Add/Close, insgesamt 81 Venue-POST-Orders inklusive eigener Fehlerbereinigung. Die frischen Snapshots funktionieren; der neue konkrete Fehler ist dezimale Mengenrundung: FIL Entry 2,4 + Add 2,4 = 4,8, aber der gemeinsame Mengenrechner reduzierte den Close durch `Math.floor((4.8 + Number.EPSILON) / 0.1)` auf 4,7. Die verbleibenden eigenen 0,1 wurden im Cleanup geschlossen. Finale eigene Restmenge/Restorders 0/0, gewählte Symbole ohne Restposition/-order. Vollständiger Cleanup-Gate trotzdem false, weil sich die fremde Baseline (anfänglich CP-Position und zwölf Orders) während des Tests geändert hatte. Das darf nicht als bestandener Gesamtlauf oder fremde Menge als eigene ausgegeben werden. Alle drei CTS-K-N-Dienste aktiv/NRestarts0; alter Entry-Halt unverändert, Empty-Book-Clear nicht ausgeführt.

Aktuelle Korrektur in `lib/order-quantity.ts`: Dezimalwerte auf Basis ihrer kanonischen Stringdarstellung ganzzahlig durch den Venue-Schritt teilen, anschließende Rückkonversion nur einmal. Kein fester absoluter EPSILON beim Close; echte Mengen unter dem Schritt werden strikt abgerundet. Entry behandelt höchstens eine relative Float-ULP über einem exakten Schritt als Rechenrest, damit DCA `0.01*1.1` nicht künstlich um einen Lot steigt. Schrittpräzision aus dezimalem Exponenten statt binärem `toFixed(18)`-Artefakt. Tests für FIL-Service-Submission, exakte Schritte von 1e-18 bis 10, echte Unterschreitung und DCA-Rechenrest. Checkpoint `/workspace/backups/CTS-K-N/20260909T023051Z-pre-fractional-close-grid-fix`. Drei gezielte Suiten/81 Tests bestanden. Finale Gesamttests, Veröffentlichung, Merge, offizieller Reinstall und erneuter Exchange-Nachweis noch offen; nur bereits gemergtes grünes main deployen.

### Order-dispatch counters and legacy-position reconciliation — 2026-09-09

Die aktuelle Prüfung bestätigte zwei getrennte Ursachen für die irreführende Fehleranzeige: Lifetime-Ledgerwerte enthalten historische Exchange-Fehler, während der aktuelle Live-Dispatch erwartete Dedup-/Parent-Fill-/Kapazitäts-/Cooldown-Entscheidungen als `rejected` zurückgab. `lib/live-dispatch-outcome.ts` klassifiziert diese Ergebnisse jetzt als `deferred`; `failedToOpen` enthält nur terminale Rejects, Fehler, fehlende Entries, fehlende Ergebnisse und unbekannte Status. Das Stats-API liefert `dispatchOutcome.deferred`; QuickStart, Active-Connection- und Statistics-Overviews zeigen Lifetime-Fehler/Rejects getrennt von aktuellen Fehlern, Blocks und Deferrals.

Die Reconcile-Ausnahme `Cannot read properties of undefined (reading 'push')` wurde beseitigt: alte Live-Positionen ohne `progression` verwenden nun den begrenzten `pushStep`-Helper. Gezielte Klassifizierungs-/Regressionstests und TypeScript sind grün. Checkpoint für diesen Arbeitsstand: `/workspace/backups/CTS-K-N/20260909T052609Z-pre-live-dispatch-fix`. Veröffentlichung über neuen grünen GitHub-PR, offizieller Reinstall und anschließende X02-Read-only-/VST-Verifikation stehen für diesen Fix noch aus; der bestehende `entry_protection_halt` bleibt bis zu einem frischen, atomaren Audit aktiv.

### Order-counter integrity correction — 2026-09-09

Die nächste Diagnose zeigte zwei Datenqualitäten: Das globale Live-Ledger hatte einen einzelnen `attempted`/`placed+failed`-Versatz durch getrennte epoch-validierte HINCRBY-Aufrufe; die alten per-symbolischen Fehlerwerte lagen höher, weil sie aus ungeschützten/stale Live-Stage-Callbacks stammen konnten. Terminale `placed`/`failed`-Buchungen verwenden nun `hincrbyProgressionBatch` mit gemeinsamer Epoch-Prüfung für Ergebnis und Attempt. Live-Stage per-symbolische Buchungen prüfen dieselbe aktuelle Engine-Epoch; veraltete Worker schreiben nicht mehr in `live_orders_by_symbol_v2`.

Stats und Server-Overview behalten das vollständige historische Ledger forensisch bei, kennzeichnen es aber ausdrücklich als Lifetime. Zusätzlich liefern sie `currentDispatch`/`orders*Current` aus frischen `strategy_detail:{connection}:live`-Zeilen, `counterIntegrity` und `orderCounterIntegrity` mit globalem/per-symbolischem Delta. Ein historischer Fehlerbestand wird dadurch nicht mehr als aktueller Fehlerburst angezeigt. Neue Regressionstests decken Batch-Paarung, stale Epoch und Overview-Felder ab; die betroffenen Tests (253 Assertions) und TypeScript waren erfolgreich. Vor dem nächsten Remote-Reinstall sind vollständige Tests, Build, GitHub-Checks und ein verifiziertes Backup erneut erforderlich. Der bestehende `entry_protection_halt` bleibt unverändert; keine Venue-Orders oder fremde Positionen werden für die Diagnose mutiert.

## 2026-09-09 — Order-Counter-Reparatur und Remote-Abnahme

PR #337 (`fix: keep live order failure counters coherent`) wurde nach grünem Dev-Preview-Smoke als Merge-Commit `49d0f0fe6e6ce2f5f701ae086f8e8fb66ce0b275` in `main` übernommen. Der offizielle Installer hat genau diesen `main`-Stand auf `/opt/cts-kn` reinstalliert; Schema 108, gemeinsames Netzwerk-Redis, 350 vollständige Traces, 305 Suites / 2.131 Tests, drei active systemd-Dienste und `NRestarts=0` wurden bestätigt. Das verifizierte Server-Rollback liegt unter `/var/backups/cts/cts-kn/20260909T064332Z`.

Die Read-only-Rekonstruktion des dauerhaften X02-Live-Positionsledgers (149 Zeilen, 135 reale, 0 simulierte) ergab vor der Reparatur `attempted=349649`, `placed=5`, `filled=6`, `failed=349645`. Mit Wartungsmarker und allen drei Handelsdiensten inaktiv wurde `scripts/rebuild-live-order-counters.mjs --connection-id bingx-x02 --apply` ausgeführt; der Redis-Sicherungsschlüssel lautet `progression:counter_rebuild_backup:bingx-x02:2026-09-09T06-58-20-279Z`. Danach sind die belegten Lifetime-Werte `attempted=4`, `placed=4`, `filled=4`, `failed=0`, `live_positions_created=5`, `live_positions_closed=5`, `live_volume_usd_total=42.17197`; `attempted = placed + failed` ist konsistent.

Das anschließende Read-only-Monitoring lief mit 11 Samples im Abstand von durchschnittlich 61,2 Sekunden (07:00:29–07:10:41 UTC). Alle Health-/Status-/Stats-/Live-Endpunkte waren HTTP 200, alle drei Dienste active ohne Neustart, Lifetime-Zähler blieben unverändert, `failedToOpen` und aktuelle `errored` blieben 0, eigene offene Orders/Positionen blieben 0. Redis stieg kontrolliert von 0,826 auf 0,948 GiB bei 3,937 GiB MaxMemory (historischer Peak 19,97 GiB); die vollständige Messreihe und Diagramme stehen in `docs/reports/20260909-order-counter-fix/report.html` und `summary.json`.

Live ist für X02 weiterhin angefordert/eingeschaltet und die Credentials-/Koordinationsprüfung ist gültig. Neue Venue-Eintritte bleiben absichtlich durch `entry_protection_halt` gesperrt, bis eine frische eigentumsgebundene Schutzprüfung einen sicheren Slot beweist; es wurden keine fremden Venue-Orders/Positionen mutiert. Die alten per-symbolischen Fehlerfelder bleiben als getrennte Forensik markiert und werden nicht als aktuelle Orderfehler gezählt.


## 2026-09-13 Direct-Trade recalculation race correction

Continuation of main `fb51ea03` on `codex/recalc-invalidation-20260913`. GitHub main unchanged and no open PRs at inspection. Existing earlier branches remain preserved; this delta changes only processor invalidation and regression coverage.

Five reproduced failures: repeated persisted acknowledgements revived invalidated settings/mode calculations, and symbol count, symbol order, and Block range changes did not invalidate the grid. Invalidation now remains pending until an exact successful replacement; input identity is checked again after asynchronous hydration and includes execution mode. Status-only updates retain the current grid. Eight new regression cases exercise actual processor functions without network/exchange access.

Validation: 304 suites / 2,135 tests passed; focused post-review rerun passed. TypeScript, targeted ESLint, source syntax, security (1,729 files / zero findings), and preflight (37 checks, schema 108) passed. Build/publication/deployment are pending at this source checkpoint.

Remote read-only sample 01:04:59 UTC: installed fd531f18; all three units active, zero restarts, governor timer active; root free 26.9 GiB; 2,667 progression cycles / zero failures; Direct 360,192 evaluations / 367 valid configs and fresh progress. Signed X02 read at 01:07:58 UTC: 3 positions, 3 external orders, both reads successful. Entry-protection halt, six historical relationship mismatches across eight rows and incomplete lifetime accounting remain unresolved. No external orders were cancelled, no fill/lineage history was fabricated, and no new authenticated lifecycle pass is claimed. Default settings remain unchanged.

Pre-edit verified source checkpoint: `/workspace/backups/CTS-K-N/20260913T010538Z-before-recalc-invalidation-fix`. Latest remote source backup from previous release remains `/var/backups/cts-kn/20260913T004617Z-final-sol-release`; fresh checkpoint required before deployment.


## 2026-09-13 Recalculation fix — verified remote handoff

PR #350 merged as `99be53d9de4e30bdf0acaefb4914ac3dc4dd5953`, tree `3a318af50e05fc0d3f203e00290df4f233927946`, identical to local tested commit `0851529a`. Both GitHub Dev Preview Smoke runs passed (PR 34730108249; main 34730208027). Final local and remote suites: 304/304, 2,135/2,135 tests. Full lint, typecheck, syntax, security, preflight and recreation verification passed. Local build passed on its stable second attempt after documentation changed during the first; remote build passed with 42 pages, 350 traces, 87-second compile. Vercel status contexts were still pending when inspected; no browser/UI acceptance pass is claimed.

Official live-enabled reinstall deployed `99be53d9` through unit `cts-kn-recalc-20260913.service`. Its final init exited 1 specifically on the existing X02 `entry_protection_halt`; all artifacts and tests passed. After a verified checkpoint, canonical service-control recovery restored app, scheduler, Direct-Trade and the Redis governor timer without changing the protection gate. The complete post-deploy contract passed at 01:28:12 UTC. Private installer/recovery logs remain under `/var/tmp/cts-kn-recalc-20260913/`.

The processor automatically retained its pending recalculation across the abandoned 330-second publisher lease from the installer's first start (TTL observed 5 seconds at 01:32:43). No lease was deleted and no manual Calculate/settings request was sent. After expiry it completed 8/8 symbols and 360,192 evaluations, publishing 250 valid configurations at 01:34:59.539 UTC. At 01:36:03 it remained ready, with 1,391 ticks, zero five-minute processor errors, and healthy progress. All three services remained active with zero restarts, governor active, maintenance cleared. Progression advanced to 2,698 successful cycles / zero failed cycles; overview covered 25 symbols with Base/Main/Real/Live stage presence.

Outstanding: X02 live admission consistently remains blocked by `entry_protection_halt`; Preset exchange mode remains operator-disabled. The eight-row historical ledger still has six relationship mismatches and incomplete lifetime accounting. Current lineage construction already preserves the exact originating Set key, but old metadata/fill gaps require a proof-backed repair; the legacy repair script cannot supply missing venue fill evidence. Signed reads at 01:29:11 UTC succeeded with 5 positions and 13 orders, all 13 classified external. This differs from the earlier 3/3 observation: no baseline-restoration or authenticated lifecycle pass is claimed. No external cancellation/adoption, fabricated fill/lineage, safety-gate deletion or defaults change occurred.

Operational read-model caution: engine-states intentionally serves an expired snapshot while refreshing in the background. Its embedded heartbeat age belongs to snapshot creation; a first sparse GET must not be treated as proof of a current heartbeat. Direct-Trade status reads and repeated progression samples independently confirmed current processing.

Verified backups: local pre-edit `/workspace/backups/CTS-K-N/20260913T010538Z-before-recalc-invalidation-fix`; precommit `20260913T011526Z-before-recalc-commit`; merged predeploy `20260913T011903Z-merged-recalc-before-deploy`; server preinstall `/var/backups/cts-kn/20260913T012107Z-before-recalc-reinstall`; permanent full rollback `/var/backups/cts/cts-kn/20260913T012109Z`; prerecovery `/var/backups/cts-kn/20260913T012809Z-before-recalc-service-recovery`; final server `/var/backups/cts-kn/20260913T013648Z-final-recalc-release` (27.47 GiB free). Bundles and SHA-256 manifests verify; sensitive runtime data stays excluded from source archives.

This final handoff changes documentation/manifests only. Running remote production code remains exactly the verified `99be53d9`; do not reinstall again solely for these handoff files. Durable continuation state: `/workspace/backups/CTS-K-N/recalc-invalidation-state.json`.


## 2026-11-11 — strategy controls / Tactic / Inverse / volume review

Canonical checkout remains `/workspace/CTS-K-N`, at `1545959c` on `codex/x02-stats-minimum-steps-20261111` when inventoried. Its active source edits are preserved and were not reset, staged or copied into this feature. That branch's two commits beyond shared ancestor `47a57d2662eff26720d7067287641fc952353b47` are `5b4a3fb3` (minimum-step/statistics/acknowledgement recovery) and `1545959c` (pending control snapshots / frozen DCA research). These are parallel active work, not superseded by this change; their pending PR integration remains with that workstream.

This feature uses a linked worktree `/workspace/CTS-K-N-strategy-controls`, branch `codex/strategy-progress-controls-20261111`, based on GitHub main `47a57d2662eff26720d7067287641fc952353b47`. Last remote head was checked read-only on 2026-11-11 and unchanged. Verified checkpoints: `20261111T160851Z-resume-before-volume-ratios` and `/workspace/backups/CTS-K-N/20261111T171350Z-strategy-features-before-review`; source-only backup retention is five checkpoints. Create a fresh checkpoint before publication/merge.

Normal/Trailing controls now use the exact coordination scope; trailing off freezes held trailing protection without deleting confirmed stops. Additional Axis/Block/DCA can keep calculating/executing under their own switches when Normal is off. Added exact CTS-A-O Tactic/Inverse calculations (2,918 source identities including 2,304 independent DCA-Tactic variants), source manifests/parity checks, and neutral relational volume sliders in the Indication / Strategy settings tabs. The volume policy persists through connection settings and is captured for new Live entry sizing; recovery keeps held sizing. No exchange setting or runtime database was mutated.

Scoped gates: 4 Jest suites / 28 tests passed, static slider render/save-value contract passed; portable source/volume contracts cover 2,918 golden states and causal/gap/reference behavior. Production build passed (356 complete traces). Full historic repository-wide Jest suite is not claimed: two earlier timing-sensitive checks under load require separate isolated confirmation. A final typecheck and portable rerun are recorded in the feature verification notes.

Research: 14 complete UTC days, BCH first then XRP/SOL, 1m and 5m, 87,540 cells, cost/stress assumptions and complete per-config CSV plus frozen public inputs are linked from `docs/verification/strategy-features-20261111/report.html`. Training-only selections do not reach modeled Live (zero closes); no positive execution PF or live-profitability acceptance is claimed. New source selection stays opt-in; neutral weights 1.0 preserve defaults.

Publication follows a reviewed PR; merge only when its required checks are green. This task does not reinstall production. Existing production revision, credentials, managed Chisel, systemd and Redis were not read or altered by this feature. An exact local publication receipt is maintained at `/workspace/backups/CTS-K-N/strategy-features-publication-20261111.json`; it records actual commit/PR/merge/check results after they become known.

Release checkpoint `/workspace/backups/CTS-K-N/20261111T223944Z-before-disjoint-release-commit` verified. Final production build passed at 3 GiB heap; 27 trailing/sync/ownership tests pass. PR publication pending; no deployment or funded acceptance.


## 2026-11-12 — integration of pending branches and Micro protection floors

The canonical checkout remains `/workspace/CTS-K-N`; its tracked Micro-floor edits were preserved unchanged. Integration uses the linked worktree `/workspace/CTS-K-N-merge-20261112`, branch `codex/merge-pending-cts-20261112`, from canonical revision `93eb207`. It retains the original histories of pending strategy controls `a27feff97a523f9192b6a040e132e654a64bfe45` (#567) and stats/recovery `1545959c0be43a71e867266880d536d8b5df2e03` (#566). The existing canonical edits were captured as a binary patch and applied to this worktree with Git three-way verification; no canonical source, runtime settings, credentials, Redis or remote service was replaced.

Micro/Low-Range now have independent minimum SL and trailing price-distance settings, shared between calculation and native admission; other ranges retain their global floor. Complete hosted source/strategy/ownership/type/build checks are pending on the combined source. No combined-head post-Base or exchange PF measurement is available, no profitable-default claim is made, and no production deployment is included.

Verified source checkpoints were created by the repository script: `/workspace/backups/CTS-K-N/20261111T233231Z-pre-cross-project-merge-20261112` and the subsequent `pre-micro-integration-20261112` checkpoint. Publication receipt and final CI results are recorded separately after the actual push/merge. The canonical checkout's active edits remain available to its original workstream.


## 2026-11-12 — merged Micro policy and fresh VST accumulation quantities

PR #569 merged to main at cec9ce163976411d2a9558e8e7131f3569e1ac4b after both hosted verification workflows passed. The canonical checkout retains all integrated strategy controls and the current-main fixes. No production deployment or mainnet mutation was performed.

The bounded x02 lifecycle study completed separate owned GTC and JST cycles, including entry, accumulation, native protection and confirmed close; the GTC cycle also verified native trailing replacements. A subsequent ONE accumulation was rejected because it reused the older entry quote and quantity after the executable venue minimum changed. The partial owned entry was closed and both attempts ended with zero recorded owned quantity/control residuals. Other account systems changed their inventory during the study, so strict baseline restoration and full twelve-symbol acceptance remain unproven. No strategy profitability result is inferred from these diagnostic lifecycle probes.

The follow-up harness derives each accumulation from a fresh ticker, applies a 10% minimum-notional buffer to each independent virtual-fund leg, and rechecks the hard position cap before entry and accumulation. The report now records cleanupOwnedComplete independently while preserving the strict complete-baseline check and its failures. Instrument-rule/soak-plan regressions: 10 passed; TypeScript check passed.


## 2026-11-12 — interrupted x02 study and durable recovery checkpoints

Canonical checkout `/workspace/CTS-K-N`, source base `d16f74359d08f05cf7c8ec836e17187d7f25cc83`; published main before this follow-up is `99ae41a9876e62565ab43bdb64aef9344544fa06` (PR #570, both required workflows green). Verified pre-edit/recovery checkpoint: `/workspace/backups/CTS-K-N/20261112T052912Z-before-owned-recovery-20261112`.

The new twelve-symbol run did not finish: ten complete flat cycles, then the executor disappeared after a 243-unit COTI entry. No native final report exists. Independent exact-ID/quantity recovery closed only that owned quantity. All 62 acknowledged run/recovery IDs were subsequently terminal, all per-side own opening/closing quantities netted to zero and no own open orders remained. Eleven distinct symbols executed; twelve-symbol acceptance and strict complete-account baseline restoration remain unproven. Termination cause is unknown. This diagnostic lifecycle study is not an alpha-PF result.

The follow-up writes private fsynced atomic recovery snapshots before venue dispatch and after responses/errors, retaining pending exact write identities, acknowledged exposure and the isolated Redis path. Running snapshots stay incomplete. Forty-two focused tests and TypeScript passed. See `docs/verification/x02-twelve-symbol-interrupted-recovery-20261112.md`. Publication must use the reviewed green PR flow. Production revision/health, managed Chisel, systemd, settings and persistence were not changed; reinstall, remote stability and full twelve-symbol/native-strategy acceptance remain pending.

## 2026-11-18 exact-grid replay continuation

CTS-K-N PR #583 advances the validation gate added after PR #582. A test-first hosted run reproduced the missing native replay entrypoint. The implemented paper workflow uses 12 symbols from the immutable 24-hour fixture, freezes the first 12 hours for configuration selection, and evaluates the chosen fixed and dynamic settings only on the following 12 hours with the recorded 0.15% round-trip cost. Run 44357998897 produced artifact 14453252524 with HTML, full 1,050-row selection JSON, summary JSON and a compressed evidence archive.

The later validation rejected both selected settings: fixed PF 0.896805 / DD 83.13% and dynamic PF 0.892609 / DD 84.06%. Combined PF was 0.894706 across 8,862 lane settlements (4,431 distinct symbol/side/entry-time keys). Therefore `strategyPriceDistanceGrid` stays false by default. No live engine, server or exchange state changed. Remaining work must not tune defaults on this validation period; use a separately frozen market sample for any new selection and validation cycle.

## 2026-12-24 — Full audit and fixes

Checkout `/home/user/CTS-K-N`, branch `claude/confident-hawking-15arbi` from main `5b0ccbd`; the containing pull request gives the exact revision. The canonical checkout `/workspace/CTS-K-N` was not present. No exchange key, no order, no deploy; X01/X02 untouched.

Main fixes: emergency stop really stops trading; two open testnet-to-mainnet routes removed; settings import never switches trading on; OKX demo header, one-way closes and side selection on OKX/Binance, Binance success replies; stop-loss is never sent as a plain limit; new entries on Binance/OKX are refused because no stop-loss order is implemented there; UPDATE/DELETE in the `lib/db.ts` shim; presets, preset sets, backtests, backups and logs use the real stores; preset test 60 configurations 15.2 s -> 4.4 s. Full list, measurements and open points: `docs/verification/full-audit-20261224.md`.

Gates: tsc 0, ESLint 0 errors (rules are new, runs in CI), Jest 604 suites / 4,136 tests, 153 node tests (`pnpm run test:node`, new in CI), production build, isolated dev preview smoke, secret scan 0 findings, recreation manifests verified. Verified checkpoints: `/var/backups/cts-kn/20261224T141044Z-audit-20261224` (before the edits) and `/var/backups/cts-kn/20261224T145013Z-audit-20261224-before-commit`; both live in a temporary cloud container, so the pushed branch is the durable copy.

Owner decisions pending: login on the state-changing API routes and a login rate limit; native stop-loss orders for Binance/OKX; 216 never-imported modules. The profitability gate is unchanged and open. Open pull requests by other sessions (631, 599, 597, 591, 589, 588, 585, 584, 573) were not touched.
