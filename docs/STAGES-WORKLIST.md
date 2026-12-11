# Staged lanes worklist (PR #613)

Open items from the stage work, in order. Checked items are done and verified.

- [x] Lanes judged on their stage's Set within their own policy (a lane judged on its own closes froze for good).
- [x] Sim: one Base Set per configuration, every timeframe and strategy, paged OHLC bars.
- [x] Stress test: a persistent edge raises PF at every stage until Live, with many orders.
- [x] Join disabled: a lane takes a position at entry while the lane is valid, whatever its mark (engine and sim).
- [x] Overall PF of 1 on the pooled positive ranges (Long, positive Short and Last), independent of the stage
      minimum; only with Long or Short set and at least `lastNOverallMinSamples` (default 4) samples. In settings.
- [x] Jest lane/stage suites against main, manifests, commit, push.
- [x] Full sim rerun (all timeframes, strategies, configs) with entry joins: PF below 1 at every stage (Base 0.878,
      Live 0.685, 9,992 Live orders). No persistent edge on this period; see PROJECT-CONTINUATION.
- [x] Lane fan-out measured (10 days, 30,685 configs): lanes per parent Base 36 of 360, Main 1.6 of 24, Real 0.3
      of 18, Live 0.1 of 24. The multiplicative worst case does not occur: a child needs closes in its own Set.
- [ ] Lane fan-out: 16-27 % of Base and Main lane Sets take exactly the same entries as another lane of the same
      parent (15m run). Sharing one Set between identical lanes would remove that load without a cap.
- [x] Pauses after a win and after a loss: already in the engine (`lib/indication-optimal-pause.ts`, per lane =
      symbol x type x config x direction, win and loss gates independent, self-tuned after 8 results, recalculated
      every 24), in settings and in the Indication tab. An earlier note here that it was missing was wrong.
- [ ] Optimal pause defaults (win/loss seconds and distance) from a sim with entry prices, select and validate on
      separate periods. The gates are in seconds, so only 1-minute tapes (direct types, Signal) can measure them.
- [ ] Trailing: verify behaviour, tune defaults for lower drawdown with good PF (select and validate separately).
- [ ] Max hold times per configuration: verify and tune the same way.
- [x] Block tests: stale fixed-floor test updated; Real Block overlays now use the caller's Real minimum as the
      fallback floor (block-stage-floor, strategy-block-real-overlays and 41 Block/Axis/volume suites pass).
- [x] Sim: Block and Axis are lanes of each normal config with the engine's lifecycle and filters
      (`block-axis-variants.ts`), not a x1.2 overlay. 15m: Block raw PF 0.816, Axis 0.998, parent 0.929.
- [ ] Block and Axis: tracking, partials and stats in the UI; Block PF floor per Count in the sim; a select/validate
      split for Block steps (steps 1 beat 3 slightly on one period: PF 0.834 vs 0.816, lower drawdown).
- [x] Stats, tracking, partials, progress and dashboard suites: 80 files, 402 tests pass.
- [ ] Manual UI audit of the stage screens in a running app.
- [x] Sim covers every timeframe (1m-4h), 10 days, every family, range and signal-range config, the engine's direct
      types (direction, move, active, optimal, auto, trend) via the engine replay, and the engine Signal.
- [x] Signal: the engine Signal (`evaluateSignalCandles`, low-stop consensus, dynamic trailing) replayed on 1m bars
      (`signal-replay.ts`); 162-config study: no config has PF above 1 on both halves (default 0.889 / 0.748).
- [x] Block/Axis study on the Main and Real Sets (select days 1-5, validate 6-10): Real Axis p4_l1_oneg (prev 4 PF
      >= 1.2, last close negative) PF 1.65 / 1.28; Block pause ratio 4 beats the stage Set on both halves at Main
      and Real (still below 1). Engine defaults unchanged until a second period confirms them.
- [x] Regime check: the same code gives Base 1.65 -> Main 2.45 -> Real 2.58 -> Live 1.61 on Nov 25 - Dec 5 and
      0.95 -> 0.70 -> 0.67 -> 0.46 on Nov 30 - Dec 10 (15m). The stages lift PF when outcomes persist, not otherwise.
- [ ] Not possible here: server CPU and memory are set in the hosting settings, not in the repository.
