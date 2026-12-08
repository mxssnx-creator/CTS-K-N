# Last-N ongoing lanes, the lean grid, child caps and the cost of lane work — 3 December 2026

This note records what was asked about the Last-N ranges at the stages after Base, what was measured, what the engine does
with it, and what was changed. **Nothing here claims a positive trading result: none was found.** The unfiltered signal tape
itself loses after costs on every window, and no lane configuration turns that around.

Companion notes: [costs, calcs and Sets against CTS-C](costs-calcs-sets-vs-cts-c-20261203.md),
[X01 live volume factor](x01-volume-factor-20261203.md), [config-wide windows](../config-wide-windows.md).
Generated reports, window definitions and data digests are in [`last-n-ongoing-lanes-20261203/`](last-n-ongoing-lanes-20261203/).

## 1. Answer first

1. **The ongoing ranges as specified are what the `full` grid ships.** Long: only the lane's own count (or none). Short:
   4, 8, 12 on positive results and 4, 8 also on negative results. Last: none, or 1–4 on negative results only. The same
   ranges apply at Main, Real and Exec/Live (`ongoingGrid` in `lib/last-n-lane-configs.ts`; the engine builds them with
   `defaultStageLastNGrid`). The study named this configuration `ongoing`.
2. **No configuration is profitable after costs on these data.** Four recorded one-week windows, 49 BingX symbols, eight
   starter plans, 0.15 % round trip, validation days only: the unfiltered tape is PF 0.637 and −0.165 USD per 100 USD order.
   Every lane configuration admits orders that are *worse* than the tape on average (−0.208 to −0.325 USD per order). The
   lanes remove damage per order only against the scalar single-lane baseline (PF 0.435), not against taking every signal.
3. **No variant beats the incumbent by the rule fixed beforehand** (pooled PF at least 0.03 higher, plus seven more
   conditions). Skipping Last at Base, judging it like Main at Base, a compact Base grid and per-parent child caps all land
   within 0.02 of the incumbent's pooled PF (0.571–0.594 against 0.589). "Short 0 = none" at every stage is clearly worse:
   3.8 times the orders at a lower PF (0.577 against 0.613), 4.2 times the loss.
4. **More orders do not help here.** Every extra order is an order with negative expectancy: config-wide windows admit 12.7
   times the orders of per-symbol windows on window C and lose 10.6 times as much.
5. **What did improve is the cost of keeping all those lanes.** Base lane expansion built and sent about 300-character lane
   keys for every lane (50–400 per parent) and dominated the strategy pass. It now asks Redis once per parent with a short
   suffix list and receives only the lanes that have closes. Section 7 has the before/after soak numbers.
6. **Default decision:** the default stays `full` with every qualified child and no exposure limit; see section 8.

## 2. What was compared

All names are `lib/last-n-lane-configs.ts` configurations. Lanes per stage are Base / Main / Real / Exec as evaluated
per parent Set in the replay.

| Name | Lanes per stage | Rule |
| --- | --- | --- |
| `scalar` | 1 / 1 / 1 / 1 | one lane per stage: Long 10, Short 4, Last 1, positive results only (every earlier study's baseline) |
| `ongoing` (= engine `full`) | 400 / 150 / 150 / 150 | Base: Long 10 and 30, Short 12–24 step 4 and Last 1–5, each on positive and negative results. Main, Real, Exec: Long = the lane's own count or none, Short 4/8/12 positive and 4/8 negative, Last none or 1–4 negative only |
| `base-last-main` | 200 / 150 / 150 / 150 | as `ongoing`, but Base judges Last like Main (none, or 1–4 on negative results only) |
| `base-no-last` (= engine `lean`) | 40 / 150 / 150 / 150 | as `ongoing`, with no Last block at Base at all |
| `compact` | 32 / 75 / 75 / 75 | Long 10 and 30, Short 12 and 20, Last 1 and 3 at Base; a halved ongoing grid downstream |
| `short0` | 450 / 179 / 179 / 179 | `ongoing`, with "no Short block" allowed at every stage |
| `base-last-main-short0` | 225 / 179 / 179 / 179 | `base-last-main` and `short0` together |
| `…-cap2`, `…-cap4` | as the base name | at most 2 or 4 qualified children per parent are carried to the next stage (best average PF first, then key); production: `STRATEGY_LASTN_MAX_CHILDREN` |

A lane is judged on its **own** closes first. A new lane that has too few own closes reads its exact parent or predecessor
ring (`selectStageLastNWindow`), never a sibling's. Closes booked under a lane key are also booked under every ancestor
key, which is what lets a held position keep its whole lineage held (`stageLastNAncestors`).

## 3. Method

- **Data.** BingX public one-minute klines, 49 USDT-perpetual symbols, four windows (A 5–11 Nov, B 12–18 Nov, D 18–24 Nov,
  C 25 Nov–1 Dec 2026), each with one warm-up day, three development days (lane selection history) and three validation
  days. Development and validation days never overlap between windows (D's warm-up day is B's last validation day). Every
  figure in this note is validation-day, out-of-sample. Window boundaries and the SHA-256 of each symbol file are in
  `windows.json`; `scripts/regression/fetch-bingx-klines.mjs` re-fetches them.
- **Orders.** Eight starter plans (momentum 5 and 15, breakout 5 and 15, reversion 5 and 15, reversion with one DCA add,
  relative 5; fixed take-profit and stop-loss between 0.6 % and 1.4 %), 100 USD notional per position. Each plan is its
  own configuration. A lane is judged on the closes of its own plan, symbol and side, which is what the engine does today;
  section 6 pools symbols and sides. The replay
  (`scripts/regression/last-n-stage-market-replay.ts`) runs the Set → lane → entry logic of the engine with its own
  `selectStageLastNWindow`, `stageLastNChoices`, calibrated and settled floors and ancestor booking.
- **Costs.** 0.15 % round trip charged per closed order (`simulatedCloseCostPercent`); a stress column at 0.26 %.
- **Rules fixed before the windows were run.** A challenger replaces the incumbent only if all hold: (1) pooled PF at
  least 0.03 above the incumbent; (2) pooled net not below; (3) at least 80 % of its orders; (4) stress-cost PF not below;
  (5) higher PF in at least two thirds of the windows; (6) holdout windows (C, D) PF not below; (7) Base lanes at most
  1.25 times; (8) drawdown not above 1.5 times (or 0.5 points). A PF from fewer than 30 pooled orders is not evidence.
- **Efficiency rule, disclosed.** Window C had already been seen when a second, weaker rule was added to name a *cheaper*
  default that is not worse (E1–E7: PF not more than 0.03 below, net per order not more than 0.03 USD below, at least 80 % of
  the orders, stress PF within 0.03, PF within 0.05 in at least three quarters of the windows, lane evaluations at most 60 %
  of the incumbent's, net within 25 %). It never replaces the rules above; it exists only because a configuration that
  does the same for a fraction of the work is a different decision from a configuration that does it better.
- **Windows A and B** were also used in earlier studies of the same engine; C and D were fetched after the first
  configurations were built. None of the four is held out in the strict sense, which is one more reason not to read a
  difference of a few hundredths of PF as an edge.

## 4. Results

Pooled over windows A + B + C + D (validation days). Full per-window tables are in
[`pooled-A-B-C-D-grids.md`](last-n-ongoing-lanes-20261203/pooled-A-B-C-D-grids.md) and
[`pooled-A-B-C-D-child-cap.md`](last-n-ongoing-lanes-20261203/pooled-A-B-C-D-child-cap.md).

| Configuration | Orders | PF | Net USD | Net / order | Stress PF | PF per window A / B / C / D | Lanes evaluated per opportunity |
| --- | ---: | ---: | ---: | ---: | ---: | --- | ---: |
| unfiltered tape | 56,269 | 0.637 | −9,264.4 | −0.165 | | | |
| `scalar` | 1,139 | 0.435 | −370.1 | −0.325 | 0.269 | .460 / .418 / .413 / .441 | 1 |
| `ongoing` (full) | 2,566 | **0.589** | −541.5 | −0.211 | 0.481 | .614 / .545 / .552 / .657 | 1,591 |
| `base-last-main` | 2,656 | 0.571 | −591.4 | −0.223 | 0.488 | .575 / .546 / .518 / .650 | 1,294 |
| `base-no-last` (lean) | 2,389 | 0.574 | −529.4 | −0.222 | 0.460 | .590 / .528 / .517 / .685 | 415 |
| `compact` | 2,031 | 0.594 | −422.5 | −0.208 | 0.487 | .612 / .586 / .521 / .631 | 323 |
| `ongoing` + cap 2 | 2,524 | 0.581 | −545.9 | −0.216 | 0.485 | .610 / .532 / .550 / .646 | 421 |
| `ongoing` + cap 4 | 2,547 | 0.584 | −545.8 | −0.214 | 0.485 | .613 / .539 / .550 / .643 | 490 |
| `lean` + cap 2 | 2,388 | 0.574 | −529.1 | −0.222 | 0.462 | .590 / .529 / .517 / .683 | **57** |
| `lean` + cap 4 | 2,389 | 0.574 | −529.4 | −0.222 | 0.460 | .590 / .528 / .517 / .685 | 97 |

Reading it:

- Every configuration is below PF 1 in every window except a handful of single plans (4 of 32 plan-windows positive for
  `ongoing`). The best pooled PF is `compact` at 0.594, still −422.5 USD.
- All configurations are *worse per order* than the unfiltered tape (−0.165). The lanes admit trades that recently did well,
  and recent winners revert. This is the opposite of what a PF gate is meant to do and is the main finding.
- `lean` + cap 2 is not distinguishable from the incumbent on this evidence (PF −0.015, orders 93 %, net +12 USD,
  stress PF −0.019) while evaluating 3.6 % of the lanes. It is lower than `ongoing` in three of four windows and higher in
  one (D, +0.026). That is a statement about cost, not about edge.
- Child caps change almost nothing in PF or orders (cap 2: PF −0.008, orders 98 % of uncapped), and they remove
  more than 95 % of the Main/Real/Exec lane work (evaluated per opportunity at Real 90.5 → 5.9, at Exec 1,087.9 → 11.6).

### 4.1 PF through the stages

The PF of the orders each stage admits, pooled (`ongoing`): Base 0.584 (2,791 orders) → Main 0.589 → Real 0.589 → Exec 0.589
(2,566 orders each). PF does stay level after Base, but at a level below 1, and **in this replay Real and Exec admit exactly
the orders Main admits**: the replay models the stage lanes, not the venue-side checks Real and Exec add (protection,
sizing, exposure caps), so it cannot say whether those stages add or remove value.

### 4.2 Lane types that qualified at least once

Of the lanes evaluated, pooled over the four windows: `ongoing` Base 288 / 400 (72 %), Main–Exec 116 / 150; `lean` Base 34 / 40
(85 %), Main–Exec 116 / 150; `compact` Base 32 / 32, 65 / 75. About a quarter of the full Base grid never qualifies in
any window. Those lanes cost evaluation work and never changed a selection in these windows.

## 5. "Short 0 = none" at every stage

Windows A, C, D (window B's `short0` runs did not fit the heap; the memory flag and runs are listed in section 9),
[`pooled-A-C-D-short0.md`](last-n-ongoing-lanes-20261203/pooled-A-C-D-short0.md):

| Configuration | Orders | PF | Net USD | Net / order | Stress PF | Max drawdown | Lane work |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `ongoing` | 1,688 | 0.613 | −331.1 | −0.196 | 0.470 | 0.66 % | 100 % |
| `short0` | 6,483 | 0.577 | −1,377.7 | −0.213 | 0.406 | 1.46 % | 369 % |
| `base-last-main-short0` | 6,607 | 0.584 | −1,380.7 | −0.209 | 0.418 | 1.54 % | 279 % |

A lane without a Short block needs far less history to qualify, so it qualifies far more often: 3.8 times the orders.
Each of those orders has negative expectancy, so the loss is 4.2 times as large and the drawdown more than doubles. "Short 0"
is therefore a **volume** control, not a quality control. It is available (`short` option count 0 in the settings
editor and in `lane-configs`), and not the default.

## 6. Judged config-wide

[`window-C-symbol-vs-config-wide.md`](last-n-ongoing-lanes-20261203/window-C-symbol-vs-config-wide.md), window C only,
child cap 2 (CLAUDE.md: measure a config-wide window, no single-symbol veto, causally, before relying on it). The harness
judges every lane on closes that were already booked at the decision time; `--window-scope=config` lets a configuration's
closes across all symbols and both sides judge it.

| Scope | Config | Orders | PF | Net USD | Net / order |
| --- | --- | ---: | ---: | ---: | ---: |
| per symbol and side (engine today) | `ongoing` | 347 | 0.550 | −85.9 | −0.247 |
| config-wide | `ongoing` | 4,397 | 0.576 | −909.5 | −0.207 |
| config-wide | `base-last-main` | 4,013 | 0.587 | −806.2 | −0.201 |
| config-wide | `base-last-main-short0` | 4,377 | 0.577 | −914.6 | −0.209 |
| unfiltered tape | | 12,537 | 0.647 | −1,995.4 | −0.159 |

Config-wide windows raise PF by 0.026 and net per order by 0.040 USD, and admit 12.7 times as many orders. Because an
order still loses on average, the absolute result is 10.6 times worse. The result matches the earlier CTS-A-O finding in
direction (more orders, better per order) but not in sign: there the executed PF rose from 0.56 to 1.33; here nothing reaches
1. Real-money promotion stays per lane; this was measured, not relied on.

## 7. What it costs to keep all those lanes: soak before and after

Offline engine soak (`scripts/run-offline-engine-soak.mjs`): production build, synthetic candles, loopback Redis,
paper only, no exchange, no orders; 4 cores. All rows are the **median realtime pass over all symbols** on the same
fixture. The soak runs with strategy flows 1 and symbol concurrency 2 (the memory-conservative setting).

| Step | 12 symbols, full grid, all children | 12 symbols, lean + cap 2 | 60 symbols, lean + cap 2 | 100 symbols, full grid |
| --- | ---: | ---: | ---: | ---: |
| Start of the session (per-lane keys to Redis, 2.4 MB aggregate rewritten per symbol) | 24.8 s | 10.6 s (lean) | 29.4 s | – |
| Per-parent Lua lookup, aggregate write coalesced, stats routes stale-while-revalidate | 9.6 s | 2.6 s | 13.8 s | 30.8 s |
| **Sparse-ledger Lua (this build), full grid, no limits** | **1.7 s** | – | – | **12.8 s** |

Reference points on the same fixture: Stable-14 3.3 s and lanes off 2.5 s at 12 symbols. The full, uncapped grid
now passes **faster than Stable-14** at 12 symbols and 4.6 times as many cycles run in the same time (174 against 38).
RSS flat (1.9 GB at 12 symbols, 2.3 GB at 100), Redis keys flat (231 k / 236 k), 0 audit issues, 0 server alerts, 0 NaN,
liveness p95 20 ms / 31 ms, event-loop p99 38 ms / 54 ms (max 226 / 208 ms), no crash.

What the last two steps were:

- Where the time went: Redis, not Node. During a full-grid run the Lua lane lookup (`eval`) took 24.4 s of Redis CPU per
  30 s (about 15.8 ms per call), i.e. Redis was 81 % busy and every symbol waited for it; more strategy concurrency
  (flows 3, symbol concurrency 4) made no difference at 100 symbols (pass 30.8 s against 31.7 s) because the one Redis
  thread was the limit. The script probed every `parent x suffix` pair (about 1,000 lanes per parent) although almost
  none holds a close.
- The fix keeps the exact semantics. When the ledger holds far fewer fields than lanes asked about
  (`HLEN x 4 < parents x suffixes`), the script walks the *fields* once and splits each at its `#lastn-` markers instead
  of probing every pair; otherwise (or if a suffix does not start with `#lastn-`) it probes as before. Answers are
  identical and returned in (parent, lane) order. `lane-closed-counts.test.ts` checks sparse against dense on the same
  data, with duplicate parents and suffixes, nested lanes and decoys, on a real Redis. Redis CPU for the same 30 s fell
  from 25.8 s to 4.5 s (15 %) while four times as many cycles ran.
- Also in the build: the legacy 2.4 MB `indications:{connection}` aggregate is flushed once per two seconds instead of
  once per symbol per cycle (`indication-aggregate-coalescing.test.ts`, 7 tests), stats routes serve the previous result
  while one refresh runs (`ttl-single-flight.ts`), and small memoisations in the Base hot path. The memoisations are
  not measurable at the wall-clock level (strategy phase 4.5 s against 4.7 s); the two Redis-side changes are what moved
  the numbers.

What did **not** improve, stated plainly:

- Memory is higher in the fast configuration: RSS 1.9 GB (12 symbols) and 2.3 GB (100) against 1.2 GB when the pass was
  slow. The heap peaks at 1.4 / 1.6 GB between collections and ends at 1.1 / 0.8 GB, so this is garbage churn from four
  times as many cycles, not growth (RSS is flat over the run). It is the next lever (GC and semi-space tuning, fewer
  allocations per Base Set), not solved here.
- The 100-symbol pass is 12.8 s (p95 16.3 s): every sampled pass (47 recorded) is over the 5 s slow-pass line, so 100 symbols is stable
  but not yet at the 12-symbol rate. The remaining cost is Node CPU in `createBaseSets`, `expandLastNLanes` and
  Redis reply decoding (HGETALL of Set rows), plus garbage collection (12 % of busy time).
- One liveness probe of 340 took 1,056 ms in the 12-symbol run (0.3 %); none in the 100-symbol run.
- The soak opens no paper positions with the default measured-history gate, and not with the gate off either (no Base Set
  passes its profit-factor floor on the synthetic tape), so it measures lane work, memory and stability, not the Main /
  Real / Live funnel. The funnel is covered by the replay study above and by the unit tests.

## 8. Default decision

The study (sections 2–6) found no lane configuration with a better out-of-sample PF than the incumbent (`ongoing`,
`full`): every candidate is within noise of it (0.571–0.594 against 0.589 pooled) and every one loses after costs.
By the pre-registered rules nothing is adopted over `full`. The soak shows that the cost argument for a leaner default
is gone: the full grid with every qualified child is now faster than the previous lean one was. The operator also asked
for processing without limits, caps or ceilings. So:

- **Default stays `full` with all qualified children.** `lean`, `compact` and a per-parent child cap remain opt-in
  settings (`STRATEGY_LASTN_DEFAULT_GRID`, `STRATEGY_LASTN_MAX_CHILDREN`, the Strategy settings tab).
- **Live exposure caps default to no limit at all** (`DEFAULT_LIVE_EXPOSURE_CAPS` 0 / 0 / 0 / 0; previously 2 / 2 / 2 / 1).
  The one rule is the identity rule: one active position for each exact symbol + direction + indication + type +
  configuration + Set. Every Last-N lane is its own Set, so every qualified lane opens its own order; the caps remain
  opt-in ceilings (0..2).
- Short 0 = none at every stage stays rejected (3.8 times the orders, 4.2 times the loss).
- Nothing here claims an edge: PF stays below 1 after costs on the recorded weeks.


## 9. Honest limits

- Four windows, twelve validation days, one venue's public one-minute data, eight starter plans, one cost assumption. A
  difference of a few hundredths of PF between two configurations is inside what a different week would change.
- None of the four windows is strictly held out from design; C and D were run after the first configurations existed, and
  the efficiency rule was written after C had been seen.
- The replay has no venue: Real and Exec admit what Main admits, there are no partial fills, no funding, no latency. It
  measures selection, not execution.
- `short0` for window B (and `base-last-main-short0`) could not be run inside the heap used for the other windows. They are
  excluded rather than approximated, so the `short0` table is three windows against the three-window incumbent.
- The offline engine soak uses synthetic candles. Base evaluates every Set, but with the default measured-history gate no
  Set reaches Main in that fixture, so its numbers describe Base lane work, memory and stability, not trading.

## 10. Reproduction

```bash
# 1. fetch a window (writes SYMBOL.csv and manifest.json; compare the digests with windows.json)
node scripts/regression/fetch-bingx-klines.mjs data-C 2026-11-25T00:00:00Z 2026-12-02T00:00:00Z BTC-USDT ETH-USDT
# 2. run one comparison; --max-children=N caps children per parent, --window-scope=config judges config-wide
npx tsx scripts/regression/last-n-stage-market-replay.ts study-C.json out-C.json \
  --lane-configs=scalar,ongoing,base-last-main,base-no-last,compact
# 3. summarize windows into the tables above (several files of one window may be joined with +)
node scripts/regression/summarize-last-n-lane-configs.mjs --incumbent=ongoing --holdout=C,D \
  A=out-A.json B=out-B.json C=out-C.json D=out-D.json > report.md
```

The study file lists each window's `begin`, `warmupEnd`, `selectionEnd`, `end` (milliseconds) and one CSV per symbol; the
four used here are in `windows.json` (without the data).

### 8.1 80 symbols (default build, full grid, no limits)

Offline paper soak, 8 minutes: pass p50 11.9 s (p95 12.8 s), 47 cycles, RSS 2.27 GB flat (peak 2.28 GB), Redis keys flat
(235 k), event-loop p99 48 ms (max 221 ms), liveness p95 18 ms (max 102 ms, none over 1 s), 0 audit issues, 0 server
alerts, 0 sample failures. The verifier's exit 1 is the known paper-lifecycle line (the synthetic tape opens no
positions), not an instability. The symbol list of X01 is stored configuration on the live system; nothing in the code
or the mainnet gate limits it below the operator's 120.

## 9. Operator rule: Last none or 1–4, negative results only, at every stage (Base included)

Instruction of 3 December 2026: Last runs 0–4 step 1 with only negatives at all stages, every lane and configuration
processed, no limits, ceilings or caps. This is the `base-last-main` configuration of the study (Base judges its Last
window like Main: none, or 1–4 on negative results only; Long and Short unchanged). It is now the default Base grid:
5 Long x 8 Short x 5 Last = **200 Base lanes per Set** (was 400), then the 50-lane ongoing grid per parent at Main, Real
and Exec/Live, every qualified child passed on. `legacy` (400 lanes, Last 1–5 on both signs) and `lean`/`compact`
remain opt-in.

Measured (four recorded windows, 49 symbols, eight starter plans, 0.15 % round trip, validation days only, pooled):

| Configuration | Orders | PF | Net USD | Net/order | PF stress | PF per window A / B / C / D |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| unfiltered tape | 56,269 | 0.637 | −9,264 | −0.165 | – | – |
| `ongoing` (previous default) | 2,566 | 0.589 | −541 | −0.211 | 0.481 | 0.614 / 0.545 / 0.552 / 0.657 |
| **`base-last-main` (now)** | 2,656 | 0.571 | −591 | −0.223 | 0.488 | 0.575 / 0.546 / 0.518 / 0.650 |

PF of the trades each stage admits, pooled (does the PF hold after Base?):

| Configuration | Base | Main | Real | Exec | Lanes evaluated per opportunity (Base / Main / Real / Exec) |
| --- | ---: | ---: | ---: | ---: | --- |
| `ongoing` | 0.584 (2,791) | 0.589 (2,566) | 0.589 | 0.589 | 400 / 12.6 / 90.5 / 1,088 |
| `base-last-main` | 0.567 (2,842) | 0.571 (2,656) | 0.571 | 0.571 | 200 / 8.5 / 73.9 / 1,011 |

What this says, without softening it:

- **The PF holds after Base; it does not rise.** Base admits at 0.567, Main, Real and Exec at 0.571: the later stages keep
  the PF and do not filter further, because the same trades pass every stage (Real and Exec admit exactly what Main
  admitted). Lanes qualified at least once: 150 of 200 at Base, 117 of 150 at each later stage.
- **It is not better out of sample.** Pooled PF is 0.018 below the previous default (0.571 against 0.589), net per order
  0.012 USD lower; it wins in none of the four windows by the pre-registered rule (+0.03 PF). It is adopted because it is
  the operator's specification, not because it measured better. It is also not worse by more than the study's noise
  (E1–E5 pass, 4 of 4 windows within 0.05).
- **Every configuration still loses after costs.** PF 0.571 against an unfiltered tape of 0.637; net −591 USD over 2,656
  orders. The low PF after the stages is the tape's: no lane configuration in the study reaches PF 1.10 with a positive
  net in every window. Lanes remove damage per order against the single-lane baseline (0.435) but not against taking
  every signal.
- **Cost of keeping all lanes:** half the Base lane work of the previous default, so the Lua lane lookup and Base Set
  creation do less per cycle (soak numbers in section 7 and in the next table).

Diffs checked, and what was not:

- Cost, calcs and Sets against CTS-C: `costs-calcs-sets-vs-cts-c-20261203.md` (one real-round-trip cost basis, Set PF
  operands on one basis, lane identity and lineage, the config-wide window finding in section 6 of this note).
- Performance against Stable-14 and lanes off on the same offline fixture: section 7 (the full grid is now faster than
  Stable-14 at 12 symbols).
- Not done here: a PF-behaviour diff of the stage code against the older Stable-* branches. The replay harness runs this
  tree's stage code only; no Stable-* replay was run, so "successful older branches" are compared on speed and cost basis,
  not on PF.

### 9.1 Offline soak on the 200-lane Base grid (30 symbols, X01 Axis only, paper)

Same fixture and settings as the earlier 30-symbol Axis-only run (Normal and Trailing off, `bingx-x01`):

| Measure | 400-lane Base | 200-lane Base |
| --- | ---: | ---: |
| Pass p50 / p95 (ms) | 5,274 / 5,598 | 5,204 / 5,275 |
| Per-symbol p95 (ms) | 1,345 | 1,187 |
| Event-loop p99 / max (ms) | 44.6 / 1,662 | 45.0 / 214.6 |
| RSS end / peak (MB) | 1,985 / 2,001 | 1,987 / 1,998 |
| Redis keys end | 232,370 | 232,370 |
| Audit issues, alerts | 0, 0 | 0, 0 |

Halving the Base lanes did not move the pass time (−1.3 % p50): on the synthetic tape almost no lanes qualify, so the
cost is the per-symbol Set and indication work, not lane count. The expected gain from fewer Base lanes did not show;
the rule is adopted for the operator's specification, not for speed. No paper positions open on this tape (stage PF
floors have hard minimums), so the verifier's "lifecycle not exercised" exit 1 is unchanged.

## 10. Post-Base and post-stage PF: what holds, what a stage ramp measured

Code check: a lane is returned only when its window holds exactly the closes its policy needs, its PositionCost ratio is
at or above that stage's floor, its realised PF exceeds one and its DDT is within the stage limit
(`selectStageLastNWindow`; pinned by `stage-pf-floor-invariants.test.ts`, which also pins that a higher floor only removes
lanes). Base-valid, then Main, Real and Live process only these; rejected and awaiting-history Sets are neither counted as
processing nor passed on (`docs/STAGE-FUNNEL-AND-PROCESSING.md`). A realised-PF-at-the-stage-floor requirement was tried
and changed nothing on window C (identical results), so it was not added.

Why the PF after the stages looked flat: all stages default to the same floor (1.10) and judge the same tape, so Main,
Real and Exec admit exactly what Base-valid admitted. A rising ramp makes each stage select (pooled A–D, `ongoing`,
out-of-sample, 0.15 % cost, stage floors Base/Main/Real/Live):

| Floors | Base | Main | Real | Exec | Exec orders | Pooled PF | Net/order | PF per window A / B / C / D |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 1.10 all (default) | 0.584 | 0.589 | 0.589 | 0.589 | 2,566 | 0.589 | −0.211 | 0.614 / 0.545 / 0.552 / 0.657 |
| 1.10 / 1.15 / 1.20 / 1.25 | 0.584 | 0.598 | 0.624 | 0.605 | 1,544 | 0.605 | −0.208 | 0.609 / 0.548 / 0.578 / 0.713 |
| 1.10 / 1.20 / 1.30 / 1.40 | 0.584 | 0.626 | 0.610 | 0.631 | 690 | 0.631 | −0.207 | 0.644 / 0.572 / 0.431 / 0.869 |
| 1.30 all | 0.536 | 0.547 | 0.547 | 0.547 | 151 | 0.547 | −0.289 | 0.690 / 0.428 / 0.231 / 0.978 |

A ramp does raise PF stage by stage (0.584 to 0.631) at a fraction of the orders, but net per order stays about equal
and negative, one window (C) gets worse, and it fails the study's pre-registered order-count rule (690 against 2,566).
Every variant is below the unfiltered tape (0.637). The default stays at the operator's 1.10; the settings already
accept a ramp (stage thresholds are made non-decreasing), so a ramp is an operator choice, not a measured improvement.
