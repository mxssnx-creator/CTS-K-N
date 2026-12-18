# CTS-K-N — standing notes

- Owner rules (2026-12-18, set for every CTS project: CTS-G, CTS-A-O, CTS-K-N, CTS-C):
  - **"Always enable working indications and configs by default."** An indication, signal source, strategy or config
    shown to work (executed PF after the strategy pipeline better than the current setting on two independent windows,
    with the order count beside it) is switched on in the shipped defaults (code defaults, presets, desk) in the same
    change. What does not pass stays opt-in and its record says so.
  - **"Always fix performance issues and make it work as fast as possible, but ensure complete functionality and
    correctness."** A slow path found in any session is fixed in that session, never by dropping work: a speed change
    gives identical results (existing tests plus an equality check of old against new on real data, recorded in the
    change), nothing is skipped, sampled or cut unless the owner asks, and time and peak memory are measured before and
    after.
- Config-wide last-N windows (from CTS-A-O, 17 Nov 2026): judging each configuration on its own closes across symbols and
  sides instead of per symbol × side lifted the executed PF 0.56 -> 1.33 there (General / Long executing again). CTS-K-N's
  preset Set evaluator (`lib/preset-set-evaluator.ts`) judges each symbol's last N and disables the whole Set when one
  symbol underperforms: measure a config-wide window (no single-symbol veto) causally before relying on it; real-money
  promotion stays per lane. Details: `docs/config-wide-windows.md`.
