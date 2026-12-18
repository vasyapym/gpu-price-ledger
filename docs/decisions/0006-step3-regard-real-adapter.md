# ADR 0006 — Step 3 Regard real adapter, evidence archive, publication, replay

- **Status:** Accepted (implemented)
- **Date:** 2026-12-19
- **Related:** `0001-architecture.md`, `0004-source-onboarding-step-1b.md`, `0005-step2-walking-vertical-slice.md`

## What was built

First real source adapter for the v1 watchlist:

- **Adapter:** `src/sources/regard/adapter.ts` (`regard@1.0.0`). Decodes saved HTML bytes only (no network inside decode), finds `Product` JSON-LD, maps:
  - stable product identity: `sku` (e.g. `795365`) -> `itemKey`, `product:<sku>` -> `listingKey`;
  - seller `Regard` from JSON-LD `seller.name` (fallback `Regard`);
  - title, URL, MPN derived from title parentheses (`extractMpnFromTitle`), SKU/availability/condition raw attrs;
  - `price` raw decimal string + `priceCurrency`;
  - condition (`NewCondition` -> `new`; Used/Refurbished/unknown mappings); regular price lane (`terms=regular`; no member/credit fields observed in Product JSON-LD); stock (`InStock` -> `in_stock`, OutOfStock -> `out`, preorder/backorder -> `preorder`, otherwise `unknown`);
  - tax `unknown`, shipping `null` (not present in observed JSON-LD; not inferred);
  - region evidence from page `<title>` containing configured scope region (`Москва`); mismatch is a scope issue (`REGION_MISMATCH`);
  - malformed/challenge/empty page returns scope issue (`NO_PRODUCT_JSONLD` / `JSONLD_PARSE_ERROR`) and no rows.
- **Watchlist/catalog fixtures:**
  - `fixtures/watchlist-v1.json` — Regard watchlist items (3 products, URLs, MPNs, region Москва, policy metadata).
  - `fixtures/catalog/watchlist-v1.json` — 3 families/configs/boards (RTX 3060 12GB, RTX 5060 Ti 16GB, RTX 5070 Ti 16GB) with MPN identifiers.
  - `fixtures/sources/regard/pages/2026-12-19/product-*.html` — compact fixtures preserving observed Product JSON-LD shape (not raw full pages).
  - `fixtures/sources/regard/2026-12-19/product-*.json` — compact captured product metadata/facts for all 3 watchlist products (493607 existed from Step 1; 795365 and 730436 captured 2026-12-18T23:31:37Z/23:31:39Z at ≤1 request per ~1.2 s, plain curl, no bypass; raw pages not committed).
- **Generic source snapshot pipeline:** `src/domain/source-ingest.ts` — `ingestSourceSnapshot` and `replaySourceInterpretation`.
  - Captures raw bytes into the local content-addressed evidence store (`saveEvidence`, SHA-256), records `blob` + `capture` + `run` + `interpretation` + `stage` + `stage_evidence`, resolves catalog identity via MPN/bindings, writes observations only after a complete snapshot is sealed.
  - **Complete snapshot policy for v1 watchlist:** all expected watchlist requests must be present with HTTP 200, decode without scope/row issues, yield exactly one accepted offer per request, and identity must resolve; otherwise the interpretation is `quarantined`, no observations/publication are created, and the prior publication remains current. A broken parser/missing capture/partial run cannot clear the published market.
  - **Publication:** short transaction locks the scope row, checks sealed accepted interpretation, inserts publication pointer; current offers remain views over the latest accepted publication.
  - **Idempotent rerun:** same scope/slot/capture digest + adapter/rules/catalog returns `already_published` without creating another publication.
  - **Correction replay:** `replaySourceInterpretation` reads original captures/blobs from evidence store, creates a new interpretation with `supersedes_id` and same original `verified_at` timestamps, and atomically supersedes the active publication for that scope/slot in a transaction. Replay of an old slot keeps historical verification times; it does not make old evidence fresh.
- **CLI:** `npm run regard` runs migrations, seeds catalog, ingests the 3 fixture captures, prints current offers + provenance (adapter build/version, rules/catalog versions, run/interpretation/publication/observation ids, capture request key/url/verifiedAt/body SHA-256, evidence locator), and writes `.local/regard-<config>.html` pages. `query.ts` adds `getOffersWithProvenance`.
- **Tests:** adapter unit tests (3 fixtures + malformed/region mismatch) and embedded-PostgreSQL integration test proving: published 3 offers with correct prices/URLs/seller/board, provenance fields/hashes, idempotent rerun, partial-run isolation, broken-parser isolation, correction replay (new active publication, old superseded, corrected price visible, original verification timestamp preserved, old observation lineage retained, evidence hash unchanged).

## Local commands

```sh
npm test
npm run typecheck
npm run regard   # Regard fixture-backed complete snapshot + provenance + HTML pages
```

## Explicitly deferred (Step 4+)

- Citilink adapter (`__NEXT_DATA__` `productBase`) and common RF market scope/region alignment (Citilink default observed SPb vs Regard Москва); do not present cross-region prices as the same market comparison.
- Freshness budget/expiry, missing-listing/unconfirmed lifecycle, soft/hard quarantine thresholds beyond strict watchlist completeness, full-category pagination.
- Conditional price lanes (member/credit/old/list) as separate comparison lanes; current Regard adapter assumes observed JSON-LD single price is the regular lane.
- Live HTTP fetch/capture command and rate-limiter/kill switch operation; current adapter runs over saved bytes/fixtures and the evidence archive is local.
- Demand signals, second country, materialized summaries.
