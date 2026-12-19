# GPU Price Ledger

Long-term GPU price, seller/where-to-buy, and market-demand aggregator. The first market is Russia (RF); the design is intended to grow to multiple countries and heterogeneous sources with explicit provenance and trust.

## Current status

- **Architecture:** adopted option B — snapshot ledger. See `docs/decisions/0001-architecture.md`.
- **Delivery step 1 (source gate):** policy approved (ADR 0003) and capture spike complete (ADR 0004). Citilink and Regard are approved public-HTML sources for a **v1 curated watchlist of exact boards** (3 overlapping MPNs found). DNS and OnlineTrade remain technically blocked by anti-bot challenges (no bypass). Regard's `/api/site/pricelist` returned 403 and is not used.
- **Delivery step 2 (walking vertical slice):** implemented — synthetic feed → one configuration → two merchant offers → PostgreSQL → API + SSR shopping page. See `docs/decisions/0005-step2-walking-vertical-slice.md`.
- **Delivery step 3 (first real adapter):** implemented for Regard watchlist — Product JSON-LD decode, evidence archive, complete-snapshot publication, provenance CLI, idempotent rerun, partial/broken isolation, correction replay. See `docs/decisions/0006-step3-regard-real-adapter.md`.
- **Delivery step 4 (second source + common RF scope):** implemented Citilink `__NEXT_DATA__` adapter, Moscow region alignment (Regard Москва + Citilink `_space=msk_cl`), config-level and exact-board comparisons, config-only lane isolation, and 36h freshness expiry. See `docs/decisions/0007-step4-second-source-common-scope.md`.
- **Delivery step 5 (daily ledger + live watchlist worker):** implemented durable ledger identity/profiles, reviewed-config provisioning, Moscow-local enrollment/calendar, writer-session direct PostgreSQL advisory lock + clock skew checks, attempt/dispatch evidence spine, offline review with digest-bound approve/reject/replay/correction and explicit publication CAS, independent disable kill switch, status/plan reporting, deterministic tests, and the live watchlist worker: safety-v2 durable quotas, pinned `parse5` strict daily decoders, evidence-root binding/storeId, bounded native fetch transport, shared baseline/30% drift gates, `evidence-init`/`storage`/`inspect-capture`/`inspect`, and explicit `collect --live`/`retry --live` CLI. **No live store/Neon traffic or calendar study has been run; Regard live publication remains blocked by unverified price-region evidence, and Citilink remains a shadow candidate until manual validation/approval.** See `docs/decisions/0008-step5-daily-ledger.md` and `docs/decisions/0009-step5-live-watchlist.md`.
- **Delivery step 5 head 4 (coverage read model and reliability):** implemented read-only repeatable-read snapshots, shared shopping projection/eligibility classifier, batched calendar facts, independent operator `Slot`/`Period` reduction (N/A/B/C, rolling 30 closed dates, `targetState`), market-wide/per-source freshness summaries, policy-disabled and origin-stop facts, actionable review queue across all dates, `GET /coverage` SSR, `GET /v1/operation/coverage` JSON, `GET /health` readiness, strict raw query/error handling/no-store responses, `daily status --brief`, and the Step 6 public-static contract document. Fixture/saved/synthetic reports are schedule-free; simulation reports require isolated simulation composition. **No live collector/calendar study, public exporter or deployment was added or run.** See `docs/decisions/0010-step5-coverage-and-reliability.md`.
- **Delivery step 5 head 5 (recovery and commissioning implementation):** fixed the operational migrate CLI allowlist to include `0003_live_watchlist.sql` with real child-process migration regression tests; added the operational logical checkpoint (`npm run backup`, private manifest format 1, shared repeatable-read snapshot, stale-attempt reconciliation, evidence/policy/retention inventory, credential-safe `pg_dump`), explicit disposable restore proof (`npm run restore:rehearse`, genuine `pg_dump`/`pg_restore` gate with honest blocked fallback), bounded live collect/retry cold-start connection retries and startup query timeouts, operator runbooks (`docs/operations.md`, `docs/recovery.md`) and ADR 0011. **Restore subgate OPEN locally: no `pg_dump`/`pg_restore` were installed, so `npm run restore:rehearse` reports `restore not rehearsed` (exit 4); source-scenario/component tests pass but are not restore proof. No live store/Neon traffic, calendar study, public exporter or deployment was run.** See `docs/decisions/0011-step5-recovery-and-commissioning.md`.

## Quick start

```sh
npm ci             # use when package-lock.json is present; typecheck/tests use the installed local runtime
npm test
npm run typecheck
npm run demo       # deterministic synthetic fixture; writes .local/demo-page.html
npm run regard     # Regard-only real-adapter fixture snapshot + provenance + .local/regard-*.html
npm run watchlist  # Regard + Citilink common Moscow comparison + .local/watchlist-*.html
npm run serve      # http://127.0.0.1:3000 saved/synthetic fixture comparison (disposable embedded PostgreSQL; ignores DATABASE_URL)
npm run serve:live # read-only live mode on explicit external DATABASE_URL (no seeding/migrations)
```

`npm run demo`, `regard`, `watchlist`, default `serve`, and `npm test` always use disposable embedded local PostgreSQL 18+; no external network is needed after dependencies are installed. Fixture entry points ignore `DATABASE_URL`, explicitly classify fresh disposable databases as `fixture`, and cannot seed an external ledger. `serve --live` (`npm run serve:live`) requires an explicitly supplied external direct-session `DATABASE_URL`, refuses unclassified/fixture/simulation/legacy or drifted databases, seeds nothing and evaluates offers with the real UTC clock. `npm run migrate` targets the explicitly supplied `DATABASE_URL` (writer-coordinated, never classifies); `npm run ingest` runs synthetic fixture ingest only against a disposable embedded database. Demo/saved-source/synthetic output labels its data mode and evaluation time, and is not live market coverage; saved comparison labels are historical fixtures, not current prices.

### Daily ledger operations (explicit external targets)

```sh
# Requires explicit direct-session DATABASE_URL (no embedded fallback)
npm run daily -- provision --actor NAME --reason TEXT
npm run daily -- validate
npm run daily -- plan --from YYYY-MM-DD --to YYYY-MM-DD [--proposed-start YYYY-MM-DD] [--source regard|citilink]
npm run daily -- enroll --start YYYY-MM-DD [--end-before YYYY-MM-DD] [--source regard|citilink] --actor NAME --reason TEXT
npm run daily -- end-enrollment --id ID --end-before YYYY-MM-DD --actor NAME --reason TEXT
npm run daily -- status [--from YYYY-MM-DD --to YYYY-MM-DD] [--source regard|citilink]
npm run daily -- status --brief [--from YYYY-MM-DD --to YYYY-MM-DD]  # max 30 dates, live profile, concise text
npm run daily -- disable --source KEY --actor NAME --reason TEXT
npm run daily -- enable --source KEY --expected-disable-id ID --actor NAME --reason TEXT
npm run daily -- origin-clear --source KEY [--expected-blocked-at UTC_INSTANT] --actor NAME --reason TEXT
# Live collection/review/evidence commands also require explicit private GPU_LEDGER_EVIDENCE_DIR
npm run daily -- evidence-init --actor NAME --reason TEXT
npm run daily -- storage
npm run daily -- inspect-capture --capture-id ID
npm run daily -- inspect --interpretation-id ID
npm run daily -- collect --live
npm run daily -- retry --live --run-id ID
npm run daily -- approve --interpretation-id ID --digest HEX --actor NAME --reason TEXT [--expected-publication-id ID]
npm run daily -- reject --interpretation-id ID --digest HEX --actor NAME --reason TEXT
npm run daily -- replay --interpretation-id ID --actor NAME --reason TEXT [--expected-publication-id ID]
```

`collect --live` and `retry --live` are explicit one-shot foreground commands only; no other command constructs a production HTTP client. `evidence-init` binds a fresh live ledger to a new private evidence root via `.ledger-evidence.json` and an append-only `evidence_init` decision; back up that dotfile with all `.bin` bodies. Regard live acquisition is intentionally fail-closed with `REGION_EVIDENCE_UNVERIFIED` (quarantine) until a reviewed product-price-region rule exists; Citilink first hold requires manual evidence approval. `inspect` prints the literal `reviewDigest` used by `approve`/`reject`. `status --brief` uses the same read model as `/v1/operation/coverage`, defaults to seven closed Moscow dates plus fixed trailing 30-date rolling sample, accepts an explicit pair capped at 30 dates, rejects `--source`, exits `0` on a successful read even with gaps/holds (invalid usage `4`), and adds no writer/network/evidence action.

### Backup, restore rehearsal and operator docs

```sh
# Requires explicit DATABASE_URL (direct session), GPU_LEDGER_EVIDENCE_DIR and GPU_LEDGER_BACKUP_DIR
# (absolute private dirs outside repo and distinct); optional absolute GPU_LEDGER_PG_BIN with pg_dump.
npm run backup

# Explicit isolated client gate; takes no URL/target arguments and ignores ambient operator env.
# Needs executable compatible major-18 pg_dump and pg_restore on PATH or in GPU_LEDGER_PG_BIN.
npm run restore:rehearse
```

`npm run backup` is operational live only (no embedded fallback). It reconciles stale attempts under the writer lock, exports one repeatable-read snapshot shared with genuine `pg_dump --format=custom --snapshot=...` (no URL/password argument), copies only currently permitted referenced bodies plus the live dotfile into a private `.partial-*` checkpoint, verifies hashes/sizes, writes manifest format 1 and publishes by rename. Exit meanings: `0` policy-compliant complete or explicitly policy-limited; `2` evidence incident/reconciliation attention; `3` writer busy; `4` invalid/refused inputs, tools/config/identity/permissions; `1` failed I/O, dump, session or unexpected failure. There is no automatic retention/prune command; initial ceilings are 30 days ordinary and 7 days failed-only diagnostic raw bodies, with an earlier `retain_until` as a ceiling, and manual review/retirement is required (see `docs/operations.md` and `docs/recovery.md`). `npm run restore:rehearse` accepts no flags, creates its own disposable loopback embedded source/target clusters and private roots, and returns exit `0` only after a genuine `pg_dump`/`pg_restore` + populated semantic/evidence/negative/replay/new-slot/live-binding proof; unavailable/incompatible clients produce exit `4` with `restore not rehearsed` (`PG_CLIENTS_UNAVAILABLE`) and leave the restore subgate OPEN; actual failures exit `1`. The full operator command card, exit vocabulary, scheduling/log examples, Neon checklist, retention and manual recovery procedures live in [`docs/operations.md`](./docs/operations.md) and [`docs/recovery.md`](./docs/recovery.md).

### Read routes

`GET /` (shopping SSR), `GET /v1/configs/:slug/offers`, `GET /v1/coverage`, `GET /v1/markets`, `GET /v1/configs`, `GET /coverage` (operator SSR), `GET /v1/operation/coverage` (operator JSON `schemaVersion: 1`) and `GET /health` (readiness JSON). There are no HTTP write routes. Dynamic shopping/coverage/readiness responses and controlled errors set `Cache-Control: no-store`; query parsing is strict (allowlisted scalar keys only, no repeats/brackets/overrides; only `market`, optional strict `from`/`to` pair capped at 30 dates with exclusive end on coverage routes). Fixture serve uses the frozen saved/synthetic context and reports `ledgerMode: fixture` with `scheduleMode: fixture-no-schedule` (no live schedule/reliability grid); `serve --live` uses the operational guard, real UTC clock and trusted `live` read profile. Controlled errors are constant-message HTML for `/` and `/coverage`, typed JSON otherwise, and never include SQL/driver/credential/path details.

Exit codes for collection commands: `0` completed/already published/genuine no-work; `2` attention (hold/quarantine/failure/active stop/operational skip or replay hold); `3` writer busy; `4` invalid usage/refusal/profile/config/clock/evidence-root identity/stale review/CAS; `1` unexpected shared infrastructure/session loss. `plan`/`status`/inspection report gaps/blockers with exit `0` and never recover or write state. Output never prints connection strings, cookies, bodies, raw evidence paths or unrestricted exception objects.

Writer lock key: two-int advisory key `(1196444748, 5)`; the writer uses exactly one direct PostgreSQL session for the whole invocation (transaction-pooler hostnames such as `-pooler` are refused). `disable` deliberately bypasses the writer lock and locks only its source row in a short standalone transaction. Enrollment defaults to no enrollment, provisioning to no attempts, review to no automatic approval.

## Repository layout

- `src/` — contract/schema validation, PostgreSQL/Kysely layer, domain modules (`money`, `identity`, `catalog`, `ingest`, `evidence`, `query`, `render`, `profile-guard`, `reviewed-config`, `writer-session`, `daily-*`, `publication`, `interpretation`), NestJS HTTP composition.
- `db/migrations/` — SQL-first PostgreSQL schema (`0001_init.sql`, `0002_daily_ledger.sql`, `0003_live_watchlist.sql`).
- `scripts/` — `demo.ts`, `regard.ts`, `watchlist.ts`, `serve.ts`, `cli.ts`, `daily.ts`, `backup.ts`, `restore-rehearsal.ts`, `lib/pg-tools.ts`, `lib/logical-backup.ts`, fixture-time and database profile/fixture factories.
- `tests/` — node:test unit + embedded-PostgreSQL integration tests (baseline fixture/adapters/read clocks + daily ledger acceptance matrix + operational migration CLI and recovery component tests; `tests/helpers/recovery.ts` holds populated source-scenario/composition helpers and never invokes backup clients).
- `fixtures/synthetic/step2/` — deterministic synthetic catalog and feed for the vertical slice.
- `fixtures/sources/` — compact capture-spike fixtures from Regard/Citilink and the draft v1 watchlist.
- `docs/decisions/` — ADRs 0001–0011 (0010 includes the operator field dictionary and Step 6 static-export contract; 0011 records recovery/commissioning implementation, actual gates and unresolved blockers).
- `docs/operations.md` — operator front door/command card/scheduling/commissioning checklist; `docs/recovery.md` — logical backup/restore/retention procedure.
- `docs/sources/` — source register, probe evidence, capture-spike evidence.

## Next gate

The first unresolved prerequisite is **matching executable PostgreSQL 18 `pg_dump` and `pg_restore` client tools plus a real restore rehearsal** (`npm run restore:rehearse`). The local implementation gate observed neither client: `restore not rehearsed`, exit `4`, restore subgate **OPEN**. Supply compatible clients (on `PATH` or in an absolute private `GPU_LEDGER_PG_BIN`) and rerun the rehearsal. Component/source-scenario tests and a logical checkpoint do not replace restore proof.

After that, operational commissioning remains owner work (not implementation acceptance): explicit live persistent direct-session connection and verified zero-cost plan/region/TLS/quotas/recovery terms, private evidence root and backup destination (prefer independent existing medium), accepted recovery point, operator-selected prospective start/calendar enrollment, retained Citilink first-live inspection + manual approval only if semantics hold, and independent reviewed Regard price-region evidence before Regard can publish. Do not start a two-source reliability sign-off while Regard region evidence is unresolved. The fixed first seven scheduled Moscow dates `[studyStart, studyStart+7)` with both intended scopes enrolled, a later clean seven-date window and the rolling 30 closed-date target are separate measures; no live collector/calendar study has run. Step 6 public-static export/deployment is not implemented and public delivery remains outside the reliability study. See ADRs 0009–0011 and `docs/operations.md` / `docs/recovery.md` for handoff and open blockers.
