# ADR 0008 — Step 5 daily ledger (durable scheduling, attempts, review spine)

- **Status:** Accepted (implemented; amended by ADR 0009 for the live watchlist worker and safety-v2/review boundary; statements below about `NOT_IMPLEMENTED`, `daily-safety-v1`, rolling 24h quota and the simulation-only verdict are historical to this earlier head)
- **Date:** 2026-12-19
- **Related:** `0001-architecture.md`, `0005-step2-walking-vertical-slice.md`, `0006-step3-regard-real-adapter.md`, `0007-step4-second-source-common-scope.md`


> **Later amendment (ADR 0009):** The implementation now includes the live watchlist worker (strict daily decoders, safety v2 per-Moscow-date durable quota, verified evidence-root binding, bounded native fetch transport, shared 30% drift gate, digest-bound approve/reject inspect/review and explicit `collect --live`/`retry --live` CLI). The `NOT_IMPLEMENTED`/`daily-safety-v1`/simulation-verdict/exit-code statements kept below describe the historical head-2 baseline and remain identifiable for history; use ADR 0009 and README for current commands and commissioning blockers. No live store/Neon traffic or calendar study has been run.

## What was built

- **Forward migration `db/migrations/0002_daily_ledger.sql`** (0001 untouched):
  - singleton `ledger_identity` (profiles `unclassified|fixture|simulation|live`, immutable `ledger_id`, provision digest, atomic classification trigger);
  - effective-dated `daily_enrollment` with pinned boundary/digest/versions, prospective shortening only, overlap/validation triggers;
  - daily attempt metadata on `run` (`acquisition_origin`, `enrollment_id`, `local_date`, `acquisition_completed_at`, `reason_code`, `retryable`), origin/profile match and terminal-transition guards;
  - append-only `dispatch_event` reservations/outcomes, `origin_safety`, append-only `ledger_decision`, immutable daily captures/interpretations/publications, cross-run stage-evidence guard, deferred terminal consistency, `review_required` interpretation state, and enabled/accepted/scheduled filtering in `current_snapshot`;
  - existing `0001` legacy rows stay `acquisition_origin='legacy'`; a populated legacy ledger cannot be promoted/classified.
- **Fixture vs operational separation:** generic `migrateToLatest` never classifies. `migrateFixtureDatabase` explicitly classifies fresh disposable databases as `fixture`; fixture seed/ingest/replay writes require `assertFixtureLedger` and `acquisition_origin='fixture'`. Live `serve` uses `createInitialDatabaseProfileGuard`, which rejects unclassified/fixture/simulation/legacy databases and verifies reviewed source/market/policy/scope and absence of non-live runs/publications/cross-run evidence. Live startup is read-only; a merely migrated empty DB no longer passes live serve.
- **Pinned reviewed configuration:** `fixtures/watchlist-v1.json` and `fixtures/catalog/watchlist-v1.json` are loaded through a strict importer separate from capture loaders, with checked-in digest pins for catalog, semantic watchlist config, request contexts and source boundaries (`src/domain/reviewed-config.ts`). Mutations to URL/board/headers/region/policy are rejected before provisioning.
- **Provisioning:** `daily provision` atomically classifies an empty migrated database as `live`, seeds catalog + reviewed market/sources/policies/scopes (reviewed policy date = provisioning audit instant), appends a `provision` decision, and validates read-back. Re-provisioning only compares expected state: disabled sources are legitimate (`CONFIG_DRIFT` otherwise, never overwrites enabled/catalog/enrollments). No enrollment/attempt/binding/observation is seeded.
- **Calendar and enrollment:** `daily enroll`, `end-enrollment`, `plan`, `status` use Moscow-local dates via PostgreSQL timezone conversion (`slot_key`/`opens_at`/`closes_at`), opening inclusive/closing exclusive, bounded intervals, today-only enrollment (same-day start allowed), end-before strictly future and exclusive, exact duplicate no-op, overlap rejection across the source/market/locale/channel lineage. `status` derives gaps, suspensions from disable/enable transitions, original acquisition outcome, initial interpretation/publication timestamps, effective publication and approved/corrected facets separately; it never rewrites reliability on later approval/correction.
- **Writer session and locking:** `src/domain/writer-session.ts` connects exactly one direct `pg.Client`, adapts it structurally to Kysely without reconnect/new-client capability, sets `application_name='gpu-price-ledger-daily'` and `search_path=public,pg_catalog`, acquires the nonblocking two-int advisory lock `pg_try_advisory_lock(1196444748, 5)` once for the invocation, verifies its `pg_locks` row and PID, checks DB/host clock skew (5 s tolerance, RTT ≤ 2 s), and classifies `owner_lost` / `commit_unknown` differently from known rollbacks. Busy returns before reconciliation or attempts. Transaction-pooler (`-pooler`) endpoints are refused; an explicitly supplied external direct-session `DATABASE_URL` is required.
- **Review/publication:** one `publishTx` service locks scope then source, enforces idempotent same-interpretation publication, active-pointer CAS (`expected_publication_id`), correction supersession (only `superseded_at` changes), eligibility, observations and enabled source. `daily approve` is offline, verifies original archive bytes/hash, re-decodes with unchanged reviewed versions, compares candidate fingerprints, and refuses hard gates (`REVIEW_INPUT_CHANGED`/`HARD_GATE`). `daily replay` uses original run/captures (no new attempt), supports explicit expected-publication correction and action-boundary idempotence; run terminal facts are never updated.
- **Internal simulation runtime:** `src/domain/daily-collect.ts` + `daily-simulation.ts` implement deterministic clock/scripted transport, durable reservations, rolling 24h quotas, cooldown/Retry-After, internal bounded per-key transient retry, explicit same-day full-pass retry, first-candidate hold (`BASELINE_REQUIRED`), baseline isolation per source and semantic comparison digest, automatic publication only under an explicit simulation verdict after an approved compatible baseline, hard-gate quarantine, disabled-source refusal, stale attempt recovery (unmatched reservations become `unknown`, block origin `UNKNOWN_DISPATCH_OUTCOME`, no auto-retry) and origin clearance. This runtime is not wired into the production CLI dependency graph.
- **Production collection boundary:** real live HTTP acquisition is not implemented in this head. `daily collect` and `daily retry` validate invocation/profile under the writer session and return `NOT_IMPLEMENTED` (exit 4) without opening attempts or recovering/rewriting runs.
- **CLI:** `npm run daily -- <command> ...` with strict option parsing and stable JSON.

## Commands

```sh
npm run daily -- provision --actor NAME --reason TEXT
npm run daily -- validate
npm run daily -- plan --from YYYY-MM-DD --to YYYY-MM-DD [--proposed-start YYYY-MM-DD] [--source regard|citilink]
npm run daily -- enroll --start YYYY-MM-DD [--end-before YYYY-MM-DD] [--source regard|citilink] --actor NAME --reason TEXT
npm run daily -- end-enrollment --id ID --end-before YYYY-MM-DD --actor NAME --reason TEXT
npm run daily -- status [--from YYYY-MM-DD --to YYYY-MM-DD] [--source regard|citilink]
npm run daily -- disable --source KEY --actor NAME --reason TEXT
npm run daily -- enable --source KEY --expected-disable-id ID --actor NAME --reason TEXT
npm run daily -- clear-origin --source KEY --expected-blocked-at UTC_INSTANT --actor NAME --reason TEXT
npm run daily -- collect   # NOT_IMPLEMENTED until live acquisition head; opens no attempts
npm run daily -- retry --run-id ID  # NOT_IMPLEMENTED until live acquisition head; opens no attempts
npm run daily -- approve --interpretation-id ID --actor NAME --reason TEXT [--expected-publication-id ID]
npm run daily -- replay --interpretation-id ID --actor NAME --reason TEXT [--expected-publication-id ID]
```

- Operational commands require explicit external `DATABASE_URL`; review commands require explicit private `GPU_LEDGER_EVIDENCE_DIR`. No ambient fixture/target fallback. `npm run migrate` is an operational writer-locked migration that rejects unknown migration filenames/applied entries/future schema contract and refuses adopting an unrecognized populated public schema. `npm run ingest` remains disposable-embedded-only synthetic fixture ingest.
- Exit codes: `0` success/normal no-op/already published/pre-open; `2` invalid usage; `3` writer busy; `4` refused profile/config/skew/unsafe/not implemented; `5` held/quarantined/failed/partial or denied review outcome; `6` session loss/indeterminate commit/infrastructure. Status/plan report gaps with exit 0. Output never prints connection strings, cookies, bodies, raw evidence paths or unrestricted exception objects.
- Disable is an independent short standalone transaction (source-row lock only, no writer lock), idempotent, and immediately hides offers/provenance/fresh/published-source figures in read paths while keeping durable publications/history for the operator ledger. Enable requires the writer lock and latest disable decision id CAS. Origin clear requires the writer lock and exact `blocked_at` token.

## Deliberate trimming (owner guidance against over-defensive machinery)

- No auxiliary jobs table/persisted calendar/scheduler, no generalized review UI, no background heartbeat timers (session loss relies on the direct client error/end events and abortable transport signal), no retry of read-only preflight, no full seven-day study commissioning, no policy-version CLI command, no automatic milestone report, and no per-request forward scan of all evidence in the live read guard (guard uses identity/lineage/count checks; exhaustive integrity belongs to validate/restore/evidence checks).
- Origin `clear-origin` and `enable` exist as required safety commands, but no speculative automatic re-enable/unblock flow; after `origin_clear` an explicit same-day retry still requires the operator to name the failed run id.
- Review actions are implemented in the shared service offline; no separate review catalog/UI. Baseline compatibility is intentionally conservative: same reviewed semantic `comparisonDigest` plus an explicit approve/correct decision/publication strictly earlier in slot order, with source isolation; no automatic anomaly thresholds yet (`DRIFT_GATE_NOT_READY` unless the simulation supplies an explicit verdict).

## Open commissioning gaps / risks

- **Live HTTP transport not implemented:** `collect`/`retry` return `NOT_IMPLEMENTED`; real store requests, TLS/redirect/challenge classification, headers, response-size streaming limits and remote cancellation need the acquisition head. A green simulation run is implementation evidence, never a calendar reliability verdict.
- **Production safety policy values** (`daily-safety-v1`: 1.5 s spacing, 120 reservations/24h, 2 dispatches/key, 15 s timeout, 2 MB response cap, 15 s end margin) are conservative checked-in defaults; the owner must still approve/commission them and set the operational connection, evidence root, operator identity, enrollment/calendar start, first manual approvals and backup schedule.
- **Direct-session/pooler behavior** is enforced for `-pooler` hostnames and proven locally; arbitrary proxies, connection-pooler affinity, Neon capabilities and logical restore behavior need deployment proof. Logical restore should load schema/data before application triggers (live-time guards intentionally reject reinserting old live runs through ordinary live DML); restore rehearsal against the operational backup head remains commissioning work.
- **No live store/Neon traffic** was generated by tests/gates. Evidence archive durability (fsync behavior) is local-filesystem best effort; private path/retention/backup verification remains operational.
- **Simulation-specific time/verdict seams** (`reviewAdapters`, `automaticVerdict`) live only in the internal simulation service/context and are not exposed by the production CLI (`scripts/daily.ts` has no profile/transport/now flags).

## Tests

- `npm test` covers baseline fixture/synthetic/read-context suites plus deterministic embedded-PostgreSQL daily-ledger tests: migration/legacy preservation, configured pins, provisioning idempotence/disabled preservation, Moscow calendar boundaries/DST SQL conversion/enrollment retirement, first hold → offline approval → publication → idempotence → original-run replay → reliability status, baseline day-two isolation, failure/retry/quota edges, hard quarantine isolation, independent disable visibility + enable CAS + approval refusal, lost-ack/session-termination recovery + origin clear/retry, and direct SQL invariant rejections.
