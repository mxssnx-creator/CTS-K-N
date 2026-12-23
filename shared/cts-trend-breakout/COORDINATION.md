# Stage and sizing experiments

Run with Node 18 or newer from the project root using the 72-hour closed-minute format described in ADAPTIVE.md.

```sh
node --test shared/cts-trend-breakout/*.test.mjs
node shared/cts-trend-breakout/coordination.mjs ./candles books.json
```

Each transfer record, symbol, direction and cost has its own study. The CLI writes raw results per record to preserve attribution. Each gate alternative reruns the signed Base, Main, Real and final 12/24 grid. The incremental StageBook remains available. The offline batch implementation groups identical admitted entry sequences and carries their multiplicity into the next evaluation. Each eligible source entry is selected once. Both implementations count only earlier settlements. Unit PF and size-weighted book PF are separate.

- Normal uses the specified grids only.
- Edge uses the lifetime parent-set PF gate from CTS-K-N lib/trade-simulation/last-n-stage-score.ts. The research preset needs 12 earlier closes at PF 1.10 or higher at each stage. The batch API accepts other minimums and stage depths.
- Consistency adapts CTS-A-O src/core/pipeline/base-windows.ts. Base requires both elapsed-time halves before entry to clear the floor with at least three closes each. Combined requires both gate types.
- Fixed and DCA are evaluated on separate tapes. DCA retains the original exit and adds at most two 2.5-unit legs, one per bar, after a confirmed adverse close and next open at least one or two thirds of the stop distance away, capped at 2%. No addition through the stop. Each leg pays costs. Stage scores use return per unit deployed. The book includes actual leg notionals.
- Axis qualifies raw opportunities with its own Base Long 20 and Short 12. The 12 newest closed outcomes form Short, then the 20 preceding outcomes form Long. Both must pass independently. Main and Real each need 12 closes from their own parent. General Last and Pause permutations do not apply. Axis starts with a 10% partial and evaluates 5%, 10%, 15% and 20% independently for each admitted stage. Each stage replaces the previous fraction of the source budget. Fractions do not compound. The sizing signal is the net sign of the preceding four local settlements.
- Block follows the ordinary Base and Main grids. Each Real path forks into counts 1 through 6. Each count tests two consecutive complete groups of its own width for positive net sums. It starts at unit size and scores 25%, 50%, 75% and 100% partials. No smaller count contributes its level to a larger one. Use the byCount results to compare a separate count with the combined run.
- Both use the last 12 through 24 local unit outcomes and the signals captured at entry. Equal chronological halves must each improve gain share by more than 0.005 with positive net and no greater gross loss than the default. Otherwise the next entry uses the default. Pending orders retain their original size. Final evaluates 12 and 24 actual sized Real closes independently. Final approvals share a single source allocation. Each qualifying path receives equal weight.
- Relate and drawdown experiments use prior selected unit outcomes. The standalone coordinate function and stacked comparison retain the historical post-Final control for reproducibility. Use study, batch or ExecutionPipeline for the staged strategies.

Use separate pipeline instances per strategy and distinct set and lane IDs per source. Examples for completed shadow events follow.

```sh
node shared/cts-trend-breakout/pipeline.mjs reference axis set < cycles.jsonl
node shared/cts-trend-breakout/pipeline.mjs reference block set < cycles.jsonl
node shared/cts-trend-breakout/pipeline.mjs reference block3 set < cycles.jsonl
```

The axis4, axis8, axis12 and axisReserve pipeline aliases now use the same Axis grid. blockAuto and block run all six counts. block1 through block6 and their blockReserve equivalents run the requested count only. Direct ExecutionMirror and Relations calls cannot evaluate raw stages. Their historical factors remain available for control experiments.

Compare total notional alongside PF and drawdown. Sizing can reduce losses by lowering exposure. DD is peak-to-trough within one scored book, in additive notional units. Never sum per-book drawdowns into a portfolio drawdown. A book contains overlapping alternatives across transfer records. Do not treat them as independent trades. Partial fills, funding and account limits require separate exchange verification. The modules do not submit orders or alter live settings.
