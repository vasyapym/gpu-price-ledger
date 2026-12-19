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

## Quick start

```sh
npm install
npm test
npm run typecheck
npm run demo       # deterministic synthetic fixture; writes .local/demo-page.html
npm run regard     # Regard-only real-adapter fixture snapshot + provenance + .local/regard-*.html
npm run watchlist  # Regard + Citilink common Moscow comparison + .local/watchlist-*.html
npm run serve      # http://127.0.0.1:3000 watchlist comparison (disposable embedded PostgreSQL; ignores DATABASE_URL)
npm run serve:live # read-only live mode on explicit external DATABASE_URL (no seeding/migrations)
```

`npm run demo`, `regard`, `watchlist`, default `serve`, and `npm test` always use disposable embedded local PostgreSQL 18+; no external network is needed after dependencies are installed. Fixture entry points ignore `DATABASE_URL`, explicitly classify fresh disposable databases as `fixture`, and cannot seed an external ledger. `serve --live` (`npm run serve:live`) requires an explicitly supplied external direct-session `DATABASE_URL`, refuses unclassified/fixture/simulation/legacy or drifted databases, seeds nothing and evaluates offers with the real UTC clock. `npm run migrate` targets the explicitly supplied `DATABASE_URL` (writer-coordinated, never classifies); `npm run ingest` runs synthetic fixture ingest only against a disposable embedded database. Demo/saved-source output labels its data mode and evaluation time, and is not live market coverage.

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

### Read routes

`GET /` (shopping SSR), `GET /v1/configs/:slug/offers`, `GET /v1/coverage`, `GET /v1/markets`, `GET /v1/configs`, `GET /coverage` (operator SSR), `GET /v1/operation/coverage` (operator JSON `schemaVersion: 1`) and `GET /health` (readiness JSON). There are no HTTP write routes. Dynamic shopping/coverage/readiness responses and controlled errors set `Cache-Control: no-store`; query parsing is strict (allowlisted scalar keys only, no repeats/brackets/overrides; only `market`, optional strict `from`/`to` pair capped at 30 dates with exclusive end on coverage routes). Fixture serve uses the frozen saved/synthetic context and reports `ledgerMode: fixture` with `scheduleMode: fixture-no-schedule` (no live schedule/reliability grid); `serve --live` uses the operational guard, real UTC clock and trusted `live` read profile. Controlled errors are constant-message HTML for `/` and `/coverage`, typed JSON otherwise, and never include SQL/driver/credential/path details.

Exit codes for collection commands: `0` completed/already published/genuine no-work; `2` attention (hold/quarantine/failure/active stop/operational skip or replay hold); `3` writer busy; `4` invalid usage/refusal/profile/config/clock/evidence-root identity/stale review/CAS; `1` unexpected shared infrastructure/session loss. `plan`/`status`/inspection report gaps/blockers with exit `0` and never recover or write state. Output never prints connection strings, cookies, bodies, raw evidence paths or unrestricted exception objects.

Writer lock key: two-int advisory key `(1196444748, 5)`; the writer uses exactly one direct PostgreSQL session for the whole invocation (transaction-pooler hostnames such as `-pooler` are refused). `disable` deliberately bypasses the writer lock and locks only its source row in a short standalone transaction. Enrollment defaults to no enrollment, provisioning to no attempts, review to no automatic approval.

## Repository layout

- `src/` — contract/schema validation, PostgreSQL/Kysely layer, domain modules (`money`, `identity`, `catalog`, `ingest`, `evidence`, `query`, `render`, `profile-guard`, `reviewed-config`, `writer-session`, `daily-*`, `publication`, `interpretation`), NestJS HTTP composition.
- `db/migrations/` — SQL-first PostgreSQL schema (`0001_init.sql`, `0002_daily_ledger.sql`).
- `scripts/` — `demo.ts`, `regard.ts`, `watchlist.ts`, `serve.ts`, `cli.ts`, `daily.ts`, fixture-time and database profile/fixture factories.
- `tests/` — node:test unit + embedded-PostgreSQL integration tests (baseline fixture/adapters/read clocks + daily ledger acceptance matrix).
- `fixtures/synthetic/step2/` — deterministic synthetic catalog and feed for the vertical slice.
- `fixtures/sources/` — compact capture-spike fixtures from Regard/Citilink and the draft v1 watchlist.
- `docs/decisions/` — ADRs 0001–0010 (0010 includes the operator field dictionary and Step 6 static-export contract).
- `docs/sources/` — source register, probe evidence, capture-spike evidence.

## Next gate

Operator commissioning only (not implementation acceptance): explicit live connection and private evidence root, backup/restore rehearsal, operator-selected start/calendar enrollment, retained Citilink first-live inspection + manual approval only if semantics hold, and independent reviewed Regard price-region evidence before Regard can publish. Do not start a two-source reliability sign-off while Regard region evidence is unresolved. The operations head records the fixed first seven scheduled Moscow dates `[studyStart, studyStart+7)` with both intended scopes enrolled; a later clean seven-date window and the plan's manual/failure/restore gates are separate. Step 6 public-static export/deployment is not implemented and public delivery remains outside the reliability study. See ADR 0009 and ADR 0010 for handoff and open blockers.
