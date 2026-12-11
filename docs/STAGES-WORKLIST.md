# Staged lanes worklist (PR #613)

Open items from the stage work, in order. Checked items are done and verified.

- [x] Lanes judged on their stage's Set within their own policy (a lane judged on its own closes froze for good).
- [x] Sim: one Base Set per configuration, every timeframe and strategy, paged OHLC bars.
- [x] Stress test: a persistent edge raises PF at every stage until Live, with many orders.
- [x] Join disabled: a lane takes a position at entry while the lane is valid, whatever its mark (engine and sim).
- [x] Overall PF of 1 on the pooled positive ranges (Long, positive Short and Last), independent of the stage
      minimum; only with Long or Short set and at least `lastNOverallMinSamples` (default 4) samples. In settings.
- [x] Jest lane/stage suites against main, manifests, commit, push.
- [ ] Full sim rerun (all timeframes, strategies, configs) with entry joins; record results.
- [ ] Lane fan-out load: measure expansion time and memory at many qualifying lanes; fix hot spots.
- [ ] Pauses after a win and after a loss, long and short independent, per indication config: engine, settings, UI.
- [ ] Optimal pause defaults from a longer sim with more symbols (select on one period, validate on the next).
- [ ] Trailing: verify behaviour, tune defaults for lower drawdown with good PF (select and validate separately).
- [ ] Max hold times per configuration: verify and tune the same way.
- [ ] Audit UI, stats, tracking and partials for the stage changes.
- [ ] Not possible here: server CPU and memory are set in the hosting settings, not in the repository.
