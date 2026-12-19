# GPU Price Ledger

Long-term GPU price, seller/where-to-buy, and market-demand aggregator. The first market is Russia (RF); the design is intended to grow to multiple countries and heterogeneous sources with explicit provenance and trust.

## Current status

- **Architecture:** adopted option B — snapshot ledger. See `docs/decisions/0001-architecture.md`.
- **Delivery step 1 (source gate):** policy approved (ADR 0003) and capture spike complete (ADR 0004). Citilink and Regard are approved public-HTML sources for a **v1 curated watchlist of exact boards** (3 overlapping MPNs found). DNS and OnlineTrade remain technically blocked by anti-bot challenges (no bypass). Regard's `/api/site/pricelist` returned 403 and is not used.
- **Delivery step 2 (walking vertical slice):** implemented — synthetic feed → one configuration → two merchant offers → PostgreSQL → API + SSR shopping page. See `docs/decisions/0005-step2-walking-vertical-slice.md`.
- **Delivery step 3 (first real adapter):** implemented for Regard watchlist — Product JSON-LD decode, evidence archive, complete-snapshot publication, provenance CLI, idempotent rerun, partial/broken isolation, correction replay. See `docs/decisions/0006-step3-regard-real-adapter.md`.
- **Delivery step 4 (second source + common RF scope):** implemented Citilink `__NEXT_DATA__` adapter, Moscow region alignment (Regard Москва + Citilink `_space=msk_cl`), config-level and exact-board comparisons, config-only lane isolation, and 36h freshness expiry. See `docs/decisions/0007-step4-second-source-common-scope.md`.
- **Delivery step 5 (daily ledger):** implemented durable ledger identity/profiles, reviewed-config provisioning, Moscow-local enrollment/calendar, writer-session direct PostgreSQL advisory lock + clock skew checks, attempt/dispatch evidence spine, offline hold/approve/replay/correction with explicit publication CAS, independent disable kill switch, status/plan reporting, deterministic simulation runtime and PostgreSQL tests. Real live HTTP `collect`/`retry` is not implemented yet: those commands return `NOT_IMPLEMENTED` before opening attempts. See `docs/decisions/0008-step5-daily-ledger.md`.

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
npm run daily -- disable --source KEY --actor NAME --reason TEXT
npm run daily -- enable --source KEY --expected-disable-id ID --actor NAME --reason TEXT
npm run daily -- clear-origin --source KEY --expected-blocked-at UTC_INSTANT --actor NAME --reason TEXT
npm run daily -- collect                        # NOT_IMPLEMENTED until live HTTP acquisition head
npm run daily -- retry --run-id ID              # NOT_IMPLEMENTED until live HTTP acquisition head
# Review commands also require explicit private GPU_LEDGER_EVIDENCE_DIR
npm run daily -- approve --interpretation-id ID --actor NAME --reason TEXT [--expected-publication-id ID]
npm run daily -- replay --interpretation-id ID --actor NAME --reason TEXT [--expected-publication-id ID]
```

Exit codes: `0` success/normal no-op/already published/pre-open; `2` invalid usage; `3` writer busy; `4` refused profile/config/skew/unsafe/not implemented; `5` held/quarantined/failed/partial or denied review outcome; `6` session loss/indeterminate commit/infrastructure. Status/plan report gaps with exit 0. Output never prints connection strings, cookies, bodies, raw evidence paths or unrestricted exception objects.

Writer lock key: two-int advisory key `(1196444748, 5)`; the writer uses exactly one direct PostgreSQL session for the whole invocation (transaction-pooler hostnames such as `-pooler` are refused). `disable` deliberately bypasses the writer lock and locks only its source row in a short standalone transaction. Enrollment defaults to no enrollment, provisioning to no attempts, review to no automatic approval.

## Repository layout

- `src/` — contract/schema validation, PostgreSQL/Kysely layer, domain modules (`money`, `identity`, `catalog`, `ingest`, `evidence`, `query`, `render`, `profile-guard`, `reviewed-config`, `writer-session`, `daily-*`, `publication`, `interpretation`), NestJS HTTP composition.
- `db/migrations/` — SQL-first PostgreSQL schema (`0001_init.sql`, `0002_daily_ledger.sql`).
- `scripts/` — `demo.ts`, `regard.ts`, `watchlist.ts`, `serve.ts`, `cli.ts`, `daily.ts`, fixture-time and database profile/fixture factories.
- `tests/` — node:test unit + embedded-PostgreSQL integration tests (baseline fixture/adapters/read clocks + daily ledger acceptance matrix).
- `fixtures/synthetic/step2/` — deterministic synthetic catalog and feed for the vertical slice.
- `fixtures/sources/` — compact capture-spike fixtures from Regard/Citilink and the draft v1 watchlist.
- `docs/decisions/` — ADRs 0001–0008.
- `docs/sources/` — source register, probe evidence, capture-spike evidence.

## Next gate

Live HTTP acquisition head behind the writer session: actual reviewed transport limits/classification, commissioning crew (connection, evidence root, operator identity, calendar start, manual sample approvals, backup/restore rehearsal), then the seven-day study. See ADR 0008 for the handoff and open risks.
