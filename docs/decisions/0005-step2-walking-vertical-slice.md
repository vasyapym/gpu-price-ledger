# ADR 0005 — Step 2 walking vertical slice

- **Status:** Accepted (implemented)
- **Date:** 2026-12-19
- **Related:** `docs/decisions/0001-architecture.md`, `docs/decisions/0004-source-onboarding-step-1b.md`

## What was built

A deterministic vertical slice over synthetic data, following the adopted snapshot-ledger shape:

`synthetic feed (one config, two merchants) -> catalog identity match -> PostgreSQL 18 (embedded locally) -> current snapshot views -> API + SSR shopping page`

- **Stack:** TypeScript strict (ESM), Node.js 24, NestJS 12 HTTP/module composition, SQL-first PostgreSQL migrations, Kysely typed queries, Zod runtime validation, `pg`, local embedded PostgreSQL 18.7 for zero-setup dev/tests.
- **Entry points:**
  - `apps` are intentionally not split into separate packages yet; `scripts/demo.ts` runs the deterministic fixture pipeline and writes `.local/demo-page.html`.
  - `scripts/serve.ts` starts a local HTTP server (`GET /`, `/v1/markets`, `/v1/configs`, `/v1/configs/:slug/offers`, `/v1/coverage`).
  - `src/domain/*` contains plain TypeScript domain functions; `src/http.ts` composes NestJS at the entry point.
- **Synthetic fixture:** `fixtures/synthetic/step2/feed.json` — one `demo-mall` source, one market `ru-moscow`, one configuration `rtx-5060-ti-16gb-gddr7-desktop`, one exact board `asus-dual-rtx5060ti-o16g` (MPN `DUAL-RTX5060TI-O16G`), two synthetic merchant offers (Demo Store A 119,990 RUB; Demo Store B 125,500 RUB). It is marked `synthetic: true`; the shopping page and API warnings state that data is synthetic, never live.
- **Catalog:** `fixtures/synthetic/step2/catalog.json` seeds `gpu_family` / `gpu_config` / `board` / `identifier(mpn)`.
- **Database schema:** `db/migrations/0001_init.sql` follows the architecture's core: market/source/source_policy/scope/seller/source_seller, family/config/board/identifier/binding, run/blob/capture/interpretation/stage/stage_evidence/listing/observation/publication, and views `current_snapshot` / `current_observation`. There is **no mutable `current_offer` table**; current offers are a query over the latest accepted publication. Publication is a short transaction that locks the scope row and inserts the publication pointer; observations are written under a non-public interpretation and sealed before publication. Repeated ingestion of the same feed/slot is idempotent (`already_published`).
- **Money/identity:** exact decimal-to-minor-units conversion (no floating point); positive purchase prices; MPN normalization (`NFKC`, trim, uppercase) and title extraction helpers; catalog MPN resolution and guarded active binding; immutable observation rows.
- **Query/UI:** shared DTO serves JSON API and the SSR HTML page. The page shows configuration/market, coverage, seller/store, board, formatted RUB price, condition/terms/tax/shipping unknown, verification time, and external purchase link (`rel="nofollow noopener"`). Offers are grouped by currency/tax/condition/terms and sorted by exact minor-unit price then seller name.
- **Tests:** `npm test` runs money, identity and an embedded-PostgreSQL integration test verifying 2 offers, sellers/prices/links, request DTO, SSR content, snapshot-ledger shape (no `current_offer`), and idempotent re-ingest. `npm run typecheck` passes strict TypeScript.

## Local commands

```sh
npm install
npm test
npm run typecheck
npm run demo       # fresh embedded PostgreSQL, synthetic fixture, writes .local/demo-page.html
npm run serve      # local server at http://127.0.0.1:3000 (or DATABASE_URL if set)
```

`DATABASE_URL` can target an external PostgreSQL 16+ instead of the embedded dev server. `LOAD_SYNTHETIC=0 npm run serve` skips fixture loading. The embedded server is a dev/test convenience only; production/live operation uses normal PostgreSQL.

## Explicitly deferred (next steps, not missing promises)

- Real Regard/Citilink adapters and watchlist capture from ADR 0004 (the current synthetic adapter is deliberately fixture-only and never mixes with live data).
- Region alignment between sources (observed Citilink SPb vs Regard Moscow) and conditional price lanes (member/credit/old/list) beyond the regular/new/in-stock lane.
- Freshness budget (architecture's 36h default), coverage page UI, correction/replay workflows, quarantine thresholds, source policy kill-switch UI, backup/restore and retention cleanup.
- Full-category pagination/load-more ingestion (v1 remains curated watchlist; no reverse-engineering store load-more APIs).
- Multi-country, demand signals, and materialized summaries — deferred until measured need.
- The API warns/labels synthetic fixture data; do not treat the demo page as live market coverage.
