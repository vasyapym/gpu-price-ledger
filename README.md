# GPU Price Ledger

Long-term GPU price, seller/where-to-buy, and market-demand aggregator. The first market is Russia (RF); the design is intended to grow to multiple countries and heterogeneous sources with explicit provenance and trust.

## Current status

- **Architecture:** adopted option B — snapshot ledger. See `docs/decisions/0001-architecture.md`.
- **Delivery step 1 (source gate):** policy approved (ADR 0003) and capture spike complete (ADR 0004). Citilink and Regard are approved public-HTML sources for a **v1 curated watchlist of exact boards** (3 overlapping MPNs found). DNS and OnlineTrade remain technically blocked by anti-bot challenges (no bypass). Regard's `/api/site/pricelist` returned 403 and is not used.
- **Coverage:** 3 exact-board watchlist overlaps captured across Citilink and Regard; regions currently differ (Citilink SPb default, Regard Moscow default) and must be aligned before public comparison. Synthetic fixtures and expected normalized rows are in `fixtures/sources/`.
- **Delivery step 2 (walking vertical slice):** implemented — synthetic feed → one configuration → two merchant offers → PostgreSQL → API + SSR shopping page. See `docs/decisions/0005-step2-walking-vertical-slice.md`.
- **Delivery step 3 (first real adapter):** implemented for Regard watchlist — Product JSON-LD decode, evidence archive, complete-snapshot publication, provenance CLI, idempotent rerun, partial/broken isolation, correction replay. See `docs/decisions/0006-step3-regard-real-adapter.md`.
- **Delivery step 4 (second source + common RF scope):** implemented Citilink `__NEXT_DATA__` adapter, Moscow region alignment (Regard Москва + Citilink `_space=msk_cl`), config-level and exact-board comparisons, config-only lane isolation, and 36h freshness expiry. See `docs/decisions/0007-step4-second-source-common-scope.md`.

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

`npm run demo`, `regard`, `watchlist`, default `serve`, and `npm test` always use a disposable embedded local PostgreSQL 18.7 process; no external network is needed after dependencies are installed. Fixture entry points ignore `DATABASE_URL`, so fixture data cannot seed an external ledger. `serve --live` (`npm run serve:live`) requires an explicitly supplied external `DATABASE_URL`, refuses uninitialized or synthetic-fixture databases, seeds nothing and evaluates offers with the real UTC clock. `npm run migrate` targets the explicitly supplied `DATABASE_URL`; `npm run ingest` runs synthetic fixture ingest only against a disposable embedded database. Demo/saved-source output labels its data mode and evaluation time, and is not live market coverage.

## Repository layout

- `src/` — contract/schema validation, PostgreSQL/Kysely layer, domain modules (`money`, `identity`, `catalog`, `ingest`, `evidence`, `query`, `render`), NestJS HTTP composition.
- `db/migrations/` — SQL-first PostgreSQL schema (`0001_init.sql`).
- `scripts/` — `demo.ts`, `regard.ts`, `watchlist.ts`, `serve.ts`, `cli.ts`, fixture-time and database profile factories (fixture vs operational).
- `tests/` — node:test unit + embedded-PostgreSQL integration tests.
- `fixtures/synthetic/step2/` — deterministic synthetic catalog and feed for the vertical slice.
- `fixtures/sources/` — compact capture-spike fixtures from Regard/Citilink and the draft v1 watchlist.
- `docs/decisions/` — ADRs 0001–0005.
- `docs/sources/` — source register, probe evidence, capture-spike evidence.

## Next gate

Real adapter work on the v1 watchlist: Regard product-page JSON-LD first, then Citilink product-page state; align region scope per source; keep synthetic fixtures separate from any live statistics.
