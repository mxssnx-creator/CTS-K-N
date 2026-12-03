## Binding Project Continuity and Safety

These rules apply to every agent/chat working in this repository and take
precedence over stale workspace paths in older notes.

- The canonical persistent checkout is `/workspace/CTS-K-N`. Scratch/task
  directories may be used only for disposable artifacts, never as the source
  of truth. If the canonical checkout is unavailable, stop and recover it from
  a verified bundle instead of silently creating a replacement elsewhere.
- Create a recoverable backup before each material edit series, commit/push,
  merge, deployment, migration, Redis mutation, or production service change.
  Local checkpoints belong under `/workspace/backups/CTS-K-N`; server
  checkpoints belong under `/var/backups/cts-kn`.
- Source checkpoints are created **only** with
  `scripts/create-checkpoint.sh --label <purpose>`. It produces the required
  verified layout (complete Git bundle + `git bundle verify`, binary worktree
  and index patches, untracked-file list and archive, HEAD/status records,
  SHA-256 manifest + `sha256sum -c`, `VERIFIED` marker, owner-only
  permissions) and never archives ignored or secret content (`node_modules`,
  `.next*`, caches, `.env*`, credentials, keys, Redis data). Hand-rolled
  checkpoints that copy dependencies, build output or Redis files are
  prohibited: they inflated `/var/backups/cts-kn` to 350 GiB and filled the
  production disk twice (2026-09-12, 2026-09-14).
- Checkpoint retention is automatic: after every run the checkpoint root
  keeps the newest 5 checkpoints and at most 40 GiB in total (`--keep`,
  `--max-total-gb`); `--prune-only` applies retention alone and
  `--list` shows sizes. A checkpoint that must survive retention (an official
  release rollback point) gets an empty file named `KEEP` inside it. The
  installer's own `/var/backups/cts` rollback backups are separate and keep
  their own retention. Never place credentials or Redis data in Git.
- After a material source change has passed its required validation, commit it
  and push it to GitHub through the reviewed branch/PR flow before it is
  treated as a deployable result. If GitHub is temporarily unreachable, retain
  the verified checkpoint, record the exact blocker, and do not describe the
  change as published.
- Deploy only a merged, green GitHub `main`. Preserve the remote `.env`, Redis
  persistence, exchange credentials, systemd configuration, and rollback
  binaries. Resolve exact services, revisions, and paths read-only before any
  replacement, then verify health and rollback readiness after it.
- X01/Mainnet and every Bybit connection are read-only. X02 BingX Prod-VST may
  be lifecycle-tested only with virtual minimum volume and must finish with its
  owned positions/orders reconciled and the pre-test account baseline restored.
  Never broaden this authorization to a mainnet order.
- Operator exception 2026-11-01: the current user explicitly authorized X01
  BingX mainnet with 120 symbols at the minimum supported volume. Canonical
  `bingx-x01` may opt in with `BINGX_X01_MAINNET_LIVE=1`, the placement flag and
  exact connection allow-list. All qualification, ownership, accounting and
  protection gates still apply. Other mainnet identities and Bybit stay
  read-only. This supersedes the preceding X01-only restriction, not the
  managed-access or merged-green-main deployment requirements.
- Operator instruction 2026-12-03: the current user instructed that X01 live
  order size follows the live volume factor ("update x01 live to affect vol
  factor.. it still set minimal"). This changes the volume LEVEL of the
  exception above and nothing else. The default factor stays 0.1 (the minimum
  supported volume); a factor above 1 scales the venue-minimum base order up to
  10x (`lib/volume-calculator.ts`,
  `docs/verification/x01-volume-factor-20261203.md`). The factor is the
  operator's setting (volume endpoint); an agent never raises it. The symbol
  limit, the exact connection allow-list, the account stop-loss risk budget
  (30 % of the balance), the exposure ceilings and every qualification,
  ownership, accounting and protection gate stay. An agent session without the
  managed channel still places no mainnet order.
- Never print, commit, bundle, or copy into chat: SSH/Chisel secrets, private
  keys, exchange credentials, `.env` contents, raw account reports, or Redis
  snapshots. Load existing owner-only credentials only at the execution edge.
- For remote work, use the managed Chisel activation at
  `/workspace/.network-clients/activate-cts.sh` and its pinned localhost SSH
  forward. Validate the existing tunnel before operating the server; never
  replace it with an ad-hoc proxy or reveal its credentials, keys, or server
  arguments in logs, commits, reports, or chat.
- Treat the managed Chisel listener as a production-access prerequisite:
  diagnose and restart only the managed client when the pinned forward is not
  healthy, verify the localhost SSH banner before remote work, and record a
  broker/network blocker instead of falling back to another route.
- Use the lockfile and the pinned package-manager version for dependencies.
  Do not upgrade runtimes or dependencies incidentally during maintenance.
- Before handoff, update `.kilocode/rules/memory-bank/context.md` with the exact
  canonical revision, backups, gate results, remote state, and any pending
  safety work so a new chat can continue without relying on session history.

- Stage funnel rule (operator decision 2026-10-07, binding): processing,
  progressing and running counts include only gate-validated Sets (Base-valid
  and their Main/Real/Live descendants), never the emitted pool. Every such
  counter goes through `lib/stage-funnel-contract.*`; see
  `docs/STAGE-FUNNEL-AND-PROCESSING.md`. The prehistoric run must leave the
  Base gate with measured history (type measurement plus backfill).

## Optional Feature Guides

When users request features beyond the base template, check for available recipes in `.kilocode/recipes/`.

### Available Recipes

| Recipe       | File                                | When to Use                                           |
| ------------ | ----------------------------------- | ----------------------------------------------------- |
| Add Database | `.kilocode/recipes/add-database.md` | When user needs data persistence (users, posts, etc.) |

### How to Use Recipes

1. Read the recipe file when the user requests the feature
2. Follow the step-by-step instructions
3. Update the memory bank after implementing the feature

## Memory Bank Maintenance

After completing the user's request, update the relevant memory bank files:

- `.kilocode/rules/memory-bank/context.md` - Current state and recent changes
- Other memory bank files as needed when architecture, tech stack, or project goals change

## Verbindliche Fortsetzung und Integration (Nutzeranweisung 2026-09-06)

- Bei jeder Fortsetzung alle älteren unveröffentlichten Änderungen, lokalen Branches, offenen PRs und neueren Änderungen inventarisieren und anhand des gemeinsamen Vorgängers vergleichen.
- Jede ältere Änderung entweder integrieren, als bereits enthalten belegen oder ihre Überarbeitung durch eine neuere Implementierung einzeln dokumentieren. Keine ältere Arbeit stillschweigend verwerfen oder neuere Korrekturen mit älterem Code überschreiben.
- Verifizierte Backups erstellen; danach integrieren/überarbeiten, vollständig testen, über GitHub pushen und grüne PRs mergen; erst anschließend gemergtes main remote reinstallieren und HTTP/UI, Statistiken, Koordination und Stabilität erneut prüfen.
- Canonical Workspace, verwalteten Chisel-Zugang, persistente Konfiguration und Daten über Reinstall und Chatwechsel erhalten.
- Historische Tests umfassen 14 vollständig abgeschlossene UTC-Tage. Konfigurationsdimensionen, vollständige ausgeführte Matrix, nicht abgedeckte Dimensionen, Datenlücken, Kosten, PF, Drawdown und Ergebnisse pro Konfiguration im HTML-Bericht ausweisen.
- Systemweite Defaults/Mindestwerte nur nach belastbaren positiven Ergebnissen nach Kosten und unabhängiger Validierung ändern. Mehrere hundert Orders sind ein Kapazitäts-/Koordinationsziel, kein Grund, Qualitäts-, Schutz- oder Eigentumsprüfungen zu umgehen. Exchange-Abnahmetests bleiben X02 Prod-VST mit virtuellem Mindestvolumen; fremde Orders unverändert lassen.
- Keine Produktionsreife behaupten, solange erforderliche Gates, Remote-Stabilität oder Order-/Statistikabgleich offen sind. Exakte Fortsetzung in `docs/PROJECT-CONTINUATION.md` und `.kilocode/rules/memory-bank/context.md` pflegen.

- Zusätzliche Nutzerpriorität: DCA zuerst für ein Symbol (aktuell BCH), danach XRP/SOL über jeweils 14 vollständige Tage rechnen. Alle ausführbaren Stufen 1–4 und mehrere letzte SL-Abstände/Mulitplikatoren vergleichen. Geringen Drawdown vor höherem Gewinn priorisieren, positive Ergebnisse nach Kosten und Kostenstress getrennt ausweisen. Bereits betrachtete Daten nicht erneut als unabhängigen Holdout bezeichnen. Vollständige Ergebnisse mit Diagrammen als interaktives HTML liefern.
