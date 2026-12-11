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
- [ ] Lane fan-out load: measure expansion time and memory at many qualifying lanes; fix hot spots.
- [ ] Pauses after a win and after a loss, long and short independent, per indication config: engine, settings, UI.
- [ ] Optimal pause defaults from a longer sim with more symbols (select on one period, validate on the next).
- [ ] Trailing: verify behaviour, tune defaults for lower drawdown with good PF (select and validate separately).
- [ ] Max hold times per configuration: verify and tune the same way.
- [x] Block tests: stale fixed-floor test updated; Real Block overlays now use the caller's Real minimum as the
      fallback floor (block-stage-floor, strategy-block-real-overlays and 41 Block/Axis/volume suites pass).
- [x] Sim: Block and Axis are lanes of each normal config with the engine's lifecycle and filters
      (`block-axis-variants.ts`), not a x1.2 overlay. 15m: Block raw PF 0.816, Axis 0.998, parent 0.929.
- [ ] Block and Axis: tracking, partials and stats in the UI; Block PF floor per Count in the sim; a select/validate
      split for Block steps (steps 1 beat 3 slightly on one period: PF 0.834 vs 0.816, lower drawdown).
- [ ] Audit UI, stats, tracking and partials for the stage changes.
- [ ] Not possible here: server CPU and memory are set in the hosting settings, not in the repository.
