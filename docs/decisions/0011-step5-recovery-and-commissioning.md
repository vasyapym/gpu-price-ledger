# ADR 0011 — Step 5 head 5: logical recovery, operational runbook and commissioning boundary

- **Status:** Accepted implementation (engineering head complete to the extent actually executed;
  **restore subgate OPEN** — `restore not rehearsed`; no live store/Neon traffic, calendar study,
  public exporter or deployment claimed; implementation acceptance is not Step 5 sign-off)
- **Date:** 2026-12-19 (observed gates from the implementation tree on base `7d7b6e1`)
- **Related:** `0001-architecture.md`, `0003-public-source-policy.md`,
  `0007-step4-second-source-common-scope.md`, `0008-step5-daily-ledger.md`,
  `0009-step5-live-watchlist.md`, `0010-step5-coverage-and-reliability.md`
- **Historical ADRs:** 0001–0010 are unchanged; this ADR records the delta rather than rewriting
  earlier heads.

## Scope and architecture delta

Step 5 head 5 adds the operator recovery path and commissioning front door without changing the
snapshot-ledger architecture, daily acquisition/review gates, direct-session writer protocol,
evidence format, reviewed configuration pins, PostgreSQL schema boundary or zero-ruble deployment
model.

- **No new SQL migration, dependency, package-lock change, registry, scheduler service, exporter,
  cloud integration or portfolio edit.**
- **Operational migration repair (`scripts/cli.ts`):** the explicit allowlist now contains all
  three published migrations `0001_init.sql`, `0002_daily_ledger.sql`,
  `0003_live_watchlist.sql`. The pre-existing refusals remain: unknown migration filename, unknown
  applied filename, populated unrecognized public schema, unsupported schema contract; no automatic
  classification; no arbitrary on-disk SQL adoption. The migrate CLI now uses `process.exitCode`
  (avoiding a loader termination notice after JSON output) and does not print raw unexpected
  exception text. Migration CLI vocabulary remains `0` success/none pending, `2` usage/missing URL,
  `3` BUSY, `4` known drift/refusal/clock, `6` session/other unexpected.
- **Logical checkpoint (`scripts/lib/pg-tools.ts`, `scripts/lib/logical-backup.ts`,
  `scripts/backup.ts`):** `npm run backup` is operational live only, takes no arguments and requires
  explicit `DATABASE_URL`, `GPU_LEDGER_EVIDENCE_DIR`, `GPU_LEDGER_BACKUP_DIR` (optional absolute
  `GPU_LEDGER_PG_BIN`). It uses `createOperationalDatabase`, `expectedProfile:'live'`, a direct
  session writer lock, existing reviewed-config pin/provision/enrollment/manifest validation,
  existing live evidence-root verification, and `recoverStaleDailyAttempts` before opening a
  `REPEATABLE READ` read-only transaction. The exported PostgreSQL snapshot is shared with genuine
  `pg_dump --format=custom --no-owner --no-privileges --no-password --lock-wait-timeout=10s
  --snapshot=... --file=...`; the exporter transaction stays open until the dump finishes. An
  independent disable commits outside the writer lock and is consistently absent from both cut
  representations. No table lock blocks the kill switch. Staged bodies use a complete-write
  primitive with short-write/zero-progress refusal and propagated destination close errors;
  destination I/O is classified as checkpoint I/O rather than source-evidence failure, and the
  completed `.partial-*` directory is validated by `verifyCheckpoint` before the final ownership
  check and rename. A failed dump/session never promotes the directory; committed reconciliation
  counts/new origin stops are captured immediately and preserved across later preparation,
  checkpoint-I/O and CLI error branches (unknown reconciliation never fabricates zero).
- **Connection/credential safety:** a deliberately narrow URL parser accepts one direct
  PostgreSQL target with explicit host/user/password/database, port/default 5432 and explicit
  `sslmode=disable` (loopback only) or `sslmode=verify-full` (remote; an explicit absolute
  `sslrootcert` is required and passed to both Node and `PGSSLROOTCERT` for libpq; missing remote
  root is refused as `TLS_ROOT_CERT_REQUIRED`, never downgraded). Child libpq environment sets
  `PGGSSENCMODE=disable` under `verify-full` so GSS encryption cannot replace verified TLS. Pooler
  hosts, duplicate/unknown options, host/port/database/user overrides, `require`/`verify-ca`
  shortcuts and ambient connection overrides are refused. Child libpq environment is built from a
  whitelist, never spreads `process.env`, never receives a URI/password argument, and uses a `0600`
  transient `PGPASSFILE` in a fresh canonical `0700` temp directory verified outside the repository;
  cleanup failure is surfaced sanitized without secrets/paths or masking the body error. Fields
  escape `\`/`:` and reject raw CR/LF/NUL and wildcard match fields. Remote TLS requires genuine
  server identity verification for both Node and libpq; loopback disposable targets may disable TLS.
  The writer connection is normalized with explicit SSL settings and checked with the shared
  `current_database()`/`session_user` helper against the parsed mapping.
- **Evidence inventory and retention:** inventory starts from logical references (`capture`
  non-null `body_hash` and every non-null `dispatch_event.body_hash`), joins blob metadata, then
  groups distinct physical hashes. The daily ingestion schema trigger requires `body_hash` and
  rejects `prior_capture_id` for `live_http`/`simulation` captures and all insertion paths write
  null, so linked prior-capture chains are not a supported acquisition contract; the inventory no
  longer generalizes recursive resolving and treats genuinely null-body captures as bodyless.
  Dispatch fingerprints that were never captured are explicit `diagnostic_fingerprint` exclusions,
  not missing required bodies; captured dispatch rows link to the capture without extending its
  grant. Failed runs that never produced an interpretation contribute failed-only diagnostic bodies
  with a **7-day** ceiling; ordinary bodies have a **30-day** ceiling; an earlier `blob.retain_until`
  is a ceiling, never a grant. Permission requires matching reviewed source/policy; mixed-reference
  hashes copy once while preserving expired reference-level states. Live checkpoint copy and
  finalization recheck current deadlines/earlier `retain_until`/policy restrictions and drop a body
  that is no longer permitted; live restore gates body copying at restoration time (simulation keeps
  its explicit scenario clock) and reports withheld bodies distinctly from recorded missing/corrupt
  entries. Aggregate summary fields are literal: `permittedEvidenceComplete` drives exit decisions,
  `allReferencedBodiesBackedUp` excludes diagnostic-only references, and reference-level
  restrictions surface as `policy_limited` even on a shared physically backed-up hash. Orphan scan
  failure propagates as a classified inventory I/O failure instead of a measured zero. **Enforcement
  limitation:** the
  existing evidence reader/replay service does not consult the checkpoint manifest or retention
  metadata at runtime; the manifest reports per-reference permissions honestly, and an operator must
  not invoke replay for an expired/withdrawn reference merely because identical bytes were archived
  for a newer permitted reference. If a chosen policy requires runtime access control rather than
  documented procedure, repair that shared evidence boundary narrowly before commissioning. Missing/
  corrupt/invalid-key authorized bodies are recorded without fixture substitution; unauthorized/
  unreferenced physical files and unreferenced DB blobs are counted separately and never copied.
  Live `.ledger-evidence`
  dotfile bytes are copied and checked against the prepared storeId/ledger identity. Checkpoints
  record aggregate statuses/completeness flags and full private inventory; output JSON contains no
  paths, URLs, credentials, body contents or exception text.
- **Private layout and manifest format 1:** `ledger.dump`, `manifest.json`,
  `reviewed/watchlist-v1.json`, `reviewed/catalog/watchlist-v1.json`, live
  `evidence/.ledger-evidence.json`, and `evidence/<HASH>.bin`. Directories `0700`, files `0600`,
  umask `077`. Manifest records checkpoint/profile/ledger/schemaContract/storeId, actual wall
  start/finish plus snapshot cut (statement timestamp) and semantic evaluation clock
  (`simulation` vs `database`), independent server and `pg_dump` versions, Node/app/git versions
  when available, sorted `schema_migrations`, archive bytes/SHA-256, reviewed file hashes, checked-in
  config digests/pins/boundary digests/adapter builds/rules/catalog/safety policy, policy/schedule
  projection from the snapshot, public table row counts at the cut, reconciliation summaries/counts
  and evidence inventory. Format-1 verification requires the evidence section/array, unique hashes,
  supported statuses, status-consistent size/hash/ref fields, recomputed counts/statuses/summary,
  regular non-symlink archive/reviewed/body/dotfile files and real expected internal directories,
  while accepting honestly declared partial/policy-limited checkpoints. No signing/key-management
  scheme was added; same-directory SHA-256 detects accidental loss/mismatch, not a malicious party
  who can replace both.
- **Audit payload retention inspection:** actual `stage.payload` uses normalized
  `safeCandidateProjection` (candidate attrs/locator/price etc.), `run.manifest` holds reviewed
  request/policy metadata, `quality_report` holds normalized issues/comparisons/digests, and
  `dispatch.detail` holds status/retry metadata; none embeds raw HTML bodies that would bypass
  filesystem retention. No speculative redaction or retention schema was added.
- **Restore rehearsal (`scripts/restore-rehearsal.ts`, `tests/helpers/recovery.ts`):**
  `npm run restore:rehearse` takes no URL/target arguments and ignores ambient operator variables.
  It resolves `pg_dump`/`pg_restore` only (optionally from one explicit absolute
  `GPU_LEDGER_PG_BIN`), requires compatible major 18 version checks and honest startup errors,
  and reports `blocked`/`PG_CLIENTS_UNAVAILABLE`/`restore not rehearsed`/exit `4` if missing or
  incompatible. The implemented full path creates fresh disjoint loopback embedded clusters/private
  roots, builds the populated four-date simulation scenario via existing services (`D0` baselines +
  approved changed-price correction, `D1` good scope + isolated quarantined scope retaining bodies,
  `D2` genuine gap, `D3` fresh publications at `2031-03-06T05:30:00Z`), captures immutable semantic
  projections, performs the genuine checkpoint/dump, removes the original source evidence root, and
  restores into a verified-empty fresh target with genuine `pg_restore` (never over an operator
  target, no drop/clean/truncate/repair). It compares migrations/identity, all public table counts
  and integrity joins, historical publication/correction chain with original verification times and
  decision links, current two-source shopping projections and exact-board/historical projections,
  operator coverage/calendar DTO, evidence reference closure with independent body hashes, and
  actual identity-sequence state/safety; then verifies `migrateToLatest` is a no-op. With the
  archive evidence subdirectory hidden and only the restored root configured, missing/corrupt body
  negative cases must refuse without changing publication/acquisition facts before a valid restored
  replay (database-verified expected D3 capture links, predecessor supersession and sole active slot
  publication), an ordinary new D4 slot append (exact one result and one active publication per
  expected source, new physical file/hash), preserved frozen-time historical closed-slot accounting
  and a no-work same-slot rerun (both expected sources `already_published`, zero acquisition calls,
  entire append-count object unchanged). Restore destination preflight happens before `pg_restore`;
  target distinctness ignores username; terminal cleanup finishes before emitting the result with
  sanitized cleanup warnings. A separate live leg provisions a genuine live ledger with `evidence_init`,
  invokes the real `scripts/backup.ts` child through an isolated embedded URL/private roots, restores
  into another fresh target/root, verifies matching `ledgerId`/`storeId`/`evidence_init` via
  `verifyLiveEvidenceRoot`, and requires wrong/missing dotfile refusal; it proves live binding round
  trip with no live store bytes, not live decoding or Neon recovery.
- **Existing gate/source-scenario proofs:** `tests/helpers/recovery.ts` factors non-provisioning
  simulation service composition and semantic snapshot comparison. Ordinary tests prove the
  populated scenario (N=8, A=6, B=5, C=5, gaps=2, quarantined=1, three two-source fresh
  configurations), copied-root composition with missing/corrupt replay refusal, evidence
  inventory/copy retention semantics, exported-snapshot independent-disable consistency, migration
  CLI allowlist/refusal/busy cases, pg-tools connection/pgpass/TLS/env/outcome mapping, restore
  target refusal predicates and bounded cold-start retries. These are
  source-scenario/component proofs, not a restore rehearsal.
- **Cold-start reliability (`src/domain/writer-session.ts`, `scripts/daily.ts`):** live
  `collect --live`/`retry --live` use at most three fresh direct `pg.Client` connection attempts
  (each up to 10 s, waits 1 s then 3 s) only for affirmative transient pre-session failures
  (`ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `EAI_AGAIN`, `ENETUNREACH`, `EHOSTUNREACH`,
  `SQLSTATE 57P03`, and pg's exact connect-timeout `timeout expired`). Authentication, TLS,
  malformed config, `ENOTFOUND`, pooler refusal, BUSY and source errors never retry; a failed client
  is discarded. No startup-packet `statement_timeout` override is sent; the session captures the
  operator's effective timeout, applies the tighter of that finite baseline and the 10 s startup
  bound only during startup lock/clock/identity checks, then restores the captured baseline before
  command bodies. The retry boundary
  ends when connect succeeds; session loss after admission is never retried and no second store
  request is made. Existing daily mixed-result logic was factored into pure
  `attemptNeedsAttention`/`collectExitCode` (0 ordinary/no-work, 2 attention including partial,
  3 busy, 4 refusal, 1 shared/session loss); read-only status/plan contracts are unchanged.
- **Operational docs:** `docs/operations.md` (command card, exit vocabulary, private environment,
  launchd/log sample, Neon checklist, first-day decision table, seven-date/clean/rolling reporting
  boundaries, storage/transfer worksheet, Step 6 handoff outline), `docs/recovery.md` (checkpoint
  layout/retention, rehearsal contract, manual new-target recovery, offline verification example
  reusing `verifyCheckpoint`, measured RPO/RTO and post-cut reconciliation, manual retirement) and
  updated `README.md` / `docs/sources/register.md`.

## Tool decision and actual restore outcome

The accepted approach is genuine PostgreSQL 18 `pg_dump` custom archives and `pg_restore` against
the existing embedded PostgreSQL 18.7 disposable server. The implemented rehearsal and backup
commands require real executable clients; there are no fake PostgreSQL executables or simulated
successful subprocesses. No Homebrew, Docker, package-manager installation, security override or
project dependency was added. PostgreSQL.app was not present/inspected as an installed bundle on
this machine.

**Observed on 2026-12-19 (macOS arm64, Node v24.22.3, npm 11.19.1):** `command -v pg_dump`,
`command -v pg_restore` and `command -v psql` returned nothing; no system PostgreSQL/PostgreSQL.app
bundle was found. `npm run restore:rehearse` exited `4` with:

```json
{"status":"blocked","code":"PG_CLIENTS_UNAVAILABLE","result":"restore not rehearsed","requiredMajor":18,"unavailable":[{"name":"pg_dump","reason":"missing","errorCode":"ENOENT"},{"name":"pg_restore","reason":"missing","errorCode":"ENOENT"}],"observed":{"dumpMajor":null,"restoreMajor":null},"command":"npm run restore:rehearse"}
```

Therefore the outcome is exactly **`restore not rehearsed`**, missing prerequisites are executable
compatible PostgreSQL 18 `pg_dump` and `pg_restore` on `PATH` or in an absolute private
`GPU_LEDGER_PG_BIN`, and the restore subgate remains **OPEN**. The next owner action is to supply
those tools (matching the chosen operational server major; `psql` is useful for manual recovery
checks but not required by the Node rehearsal) and run `npm run restore:rehearse`. A green component
test, migration, manifest check or version probe is not promoted to restore evidence.

## Actual observed gates on the implementation working tree

- `npm run typecheck` — passed (exit 0).
- `npm test` — passed **58/58** at the original implementation gate, 0 failed, including the
  prior 46-test baseline plus the original head-5 migration CLI/recovery tests. After the review
  repair batch on working tree base `3ab9fda`, the suite passed **66/66** (targeted regressions for destination
  short/zero writes, verifier contract/symlink, retention deadline/recheck/summary, path and
  canonical temp containment, reconciliation failure propagation, writer timeout baseline,
  replay/D4/slot accounting helpers and sanitized pgpass cleanup). No ordinary test depends on
  installed backup clients, external stores or Neon; embedded/loopback/temp roots only.
- `npm run watchlist` — passed against disposable embedded PostgreSQL; applied all three migrations;
  `saved-source-example` frozen at `2026-12-18T22:30:00.000Z`; exact lanes confirmed: RTX 3060 12GB
  Regard 51,990 ₽ vs Citilink 52,160 ₽; RTX 5060 Ti 16GB Regard 119,990 ₽ vs Citilink 122,820 ₽;
  RTX 5070 Ti 16GB Citilink 215,000 ₽ vs Regard 219,990 ₽; config-level and exact-board lanes match.
- `npm run demo` — passed against disposable embedded PostgreSQL; synthetic fixture
  `synthetic-example` at `2026-12-18T22:00:00.000Z`; Demo Store A 119,990 ₽ / Demo Store B 125,500 ₽.
- `npm run regard` — passed against disposable embedded PostgreSQL; saved-source Regard provenance
  at `2026-12-18T22:30:00.000Z` for all three boards; 3 saved-source pages generated.
- `PORT=3128 npm run serve` loopback fixture smoke — `/`, `/coverage?market=ru-moscow`,
  `/v1/operation/coverage?market=ru-moscow`, `/v1/configs/rtx-5060-ti-16gb-gddr7-desktop/offers?...`
  and `/health` all returned 200 with `Cache-Control: no-store`; fixture label present on data
  routes; duplicate query rejected 400 `INVALID_QUERY`; server terminated cleanly.
- `npm run restore:rehearse` — blocked as recorded above (exit 4, `restore not rehearsed`).
- `npm run backup` was **not** run against any operator ledger; missing-env/invalid-args checks
  return safe refused JSON/exit 4 without touching a database.

## Unresolved commissioning blockers (implementation acceptance is not Step 5 sign-off)

- Matching PostgreSQL 18 client tools and a real restore rehearsal (`npm run restore:rehearse`);
  restore subgate OPEN and no actual chosen endpoint export/import.
- Chosen persistent direct-session database (Neon free-plan eligibility/access/region/TLS/session/
  quota/wake/recovery terms verified, or local PG16+ fallback), dedicated database and separated
  credentials, measured cold/wake/connection/snapshot/`pg_dump` support.
- Private evidence root and backup destination; whether independent existing media is available
  (same-disk checkpoints are logical recovery only); chosen recovery point/RPO if daily dumps do not
  fit; measured dump/evidence/transfer/backup costs.
- Source semantics: Regard price-region authority remains unresolved (`REGION_EVIDENCE_UNVERIFIED`
  quarantine; title/default is not proof; pricelist 403 unused); Citilink first-live selected-city/
  `Retent`/regular-price/RUB/counterparty/availability validation is pending; category stock
  discrepancy/unpriced out-of-stock remain open; DNS/OnlineTrade stay blocked.
- Owner-elected prospective study start, both reviewed enrollment boundaries, reviewer schedule,
  scheduling host/login/privacy access/runtime readiness and log permissions; no live acquisition,
  calendar study, seven-date report, clean-window sign-off instruction, or public static export/
  deployment (Step 6) is established. Regard cannot publish pending reviewed evidence; Citilink
  remains shadow-first. The fixed `[studyStart, studyStart+7)` study, later clean window and rolling
  30 closed-date target remain separate acceptance measures.
