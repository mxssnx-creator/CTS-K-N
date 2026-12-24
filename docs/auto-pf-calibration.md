# Auto PF calibration per Set

Scope: Last-N block decisions that carry `autoPfRatio` (whole number 1–10, default 4).

## Floor

- The floor starts at the stage's own PF minimum (Base 1.2, Main/Real/Live 1.3 by default), never below 1.000001. Each window also has its own floor: Long at least 1.25, Short and a negative Last at least 1.15; a higher stage minimum wins.
- Auto calibration adds `0.05 × ratio × share` (`calibratedBlockFloor`). `share` comes from the weaker of two 12-close windows beyond the block (`AUTO_PF_CALIBRATION = 24`): 0 when it held the stage minimum, 1 at PF 1 or below, proportional between them. Without both windows nothing is added.
- So the ratio is a dial: 1 = more orders at a lower PF, 10 = fewer orders at a higher PF. The largest raise is 0.05 at 1, 0.2 at 4 and 0.5 at 10. A higher ratio never lowers a floor.
- Until 2026-12-24 the raise was `min(0.2, surplus × ratio / 6)` and applied to Sets whose older closes were *above* the minimum. It asked the most from proven Sets, nothing from weak ones, and ratio 1, 4 and 10 gave the same orders.
- A block whose classic PF is below the floor cannot qualify, at any stage.

## Independence

Each Set calibrates its own floor. The key is the connection, the Set (or the live venue ring), the block policy's required count and ratio, and the stage minimum. No Set's floor reads another Set's ring.

Paper and venue (exchange) rings for the same Set key are calibrated separately, because they are separate evidence.

## Pause by closes

1. The floor is calculated once the Set's ring holds the minimal samples: `required + 24` closes.
2. It is then held until `autoPfRecalcSamples` further closes have settled (default 12, range 1–500).
3. A ring that shrank (reset or trimmed) recalculates at once.

Block decisions still evaluate every close against the live ring. Only the floor is held, so the cost of calibration follows the number of new results, not the number of evaluations.

## Setting

`autoPfRecalcSamples` is stored with the other coordination settings:

- The coordinator reads it from the global settings overlaid by the connection settings, and applies it to `lib/auto-pf-cache.ts`.
- `app/api/settings/route.ts` normalises it on save and supplies the default.
- The Strategy tab exposes it as a slider next to the exchange-results threshold.

Changing the value clears the held floors, so the new pause applies from the next evaluation.

## Code map

| Concern | Location |
|---|---|
| Held calibration, pause, normalisation | `lib/auto-pf-cache.ts` |
| Block floor with stage minimum and key | `lib/pos-history.ts` `derivePosWindowStats(records, window, blocks, stageMinimum, calibrationKey)` |
| Shared Set window reads | `lib/pos-history.ts` `getStrategySetWindowBatch` (key `connection:set`) |
| Exchange Set window reads | `lib/live-set-outcomes.ts` `getLiveSetWindowBatch` (key `live:connection:set`) |
| Lineage tape (Last-N lanes) | `lib/stage-last-n-lineage.ts` `prepareStageLastNTape(records, stageMinimum, calibrationKey)` |
| Coordinator tapes | `lib/strategy-coordinator.ts` (`paper:` and `venue:` keys) |
| Blocks default length | `shared/cts-lastn/blocks.ts` `blockPrefix` keeps every supplied value |

## Verification

- `__tests__/unit/auto-pf-recalc-pause.test.ts`: default and clamping; no hold below the minimum; calibrate once, hold, recalculate at the span; independent Sets; shrink recalculates; the held floor differs from a recalculated one, and each matches an uncached calibration.
- `shared/cts-lastn/blocks.test.ts`: the ratio never lowers a floor and never goes under the minimum; the closes a floor judges do not move it; the weaker older half decides.
- `__tests__/unit/block-stage-floor.test.ts`: a block at classic PF 1.05 fails under a 1.2 minimum; the floor never sits below the stage minimum; `blockPrefix` keeps all values.
- `__tests__/unit/post-base-pf-floor.test.ts`: every admitted lineage row meets its stage minimum on the ratio.

## Not changed here

- Negative-polarity blocks require the loss side to reach the floor (`gl >= gp × minPf`). Stable-13/14 required only `net < 0`. This came in with #587. A net-only variant was run on the selection and out-of-sample windows at RR 2: the end stage changed by one to two trades (PF 0.907 to 0.911 and 0.715 to 0.719), so the current rule is kept.
- There is no End stage. Exec (the `live` stage) carries the last Last-N evaluation before execution: Short 10 on positive results holding at least two wins, Last 0–5. Saved settings that still contain an `end` entry load with it dropped.

## Work-out for each CTS project

Apply the same change in every CTS repository that runs Last-N blocks. Each step has a test or a check.

1. Pass the stage minimum into every block window reader: the derivation, the shared Set window read, the exchange window read and the lineage tape. Check: a block at PF just above 1.0 fails under a stage minimum of 1.2.
2. Add `autoPfRecalcSamples` (default 12, clamp 1–500) to the coordinator settings, the settings route and the Strategy UI. Check: the route normalises the value and the slider round-trips.
3. Key each held calibration by connection, Set, policy count and stage minimum. Keep paper and venue rings apart. Check: two Sets calibrate independently.
4. Make `blockPrefix` keep every supplied value by default. Check: a 123-close prefix reports `n = 123`.
5. If the project has an End stage: remove it and run its evaluation inside Exec. Check: saved settings with an `end` key still load.
6. Run the four checks above, plus the post-Base lineage floor test.
7. Regenerate and verify the recreation manifests, typecheck, run the unit suite, then push, open a draft PR, and merge once CI is green.
