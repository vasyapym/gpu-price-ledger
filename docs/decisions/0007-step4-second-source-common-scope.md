# ADR 0007 — Step 4 Citilink adapter, common Moscow RF scope, freshness, comparison lanes

- **Status:** Accepted (implemented)
- **Date:** 2026-12-19
- **Related:** `0001-architecture.md`, `0004-source-onboarding-step-1b.md`, `0006-step3-regard-real-adapter.md`

## What was built

- **Citilink real adapter:** `src/sources/citilink/adapter.ts` (`citilink@1.0.0`).
  - Decodes saved HTML bytes only; reads `__NEXT_DATA__` -> `props.initialState.productPage.productHeader.payload.productBase`.
  - Identity: `id` (e.g. `2192810`) -> `itemKey`, `product:<id>` -> `listingKey`; title `name`; MPN derived from square brackets in title (`extractMpnFromTitle`); brand from `brand.name`; seller `Citilink` (retailer counterparty).
  - Price: only `price.current` (regular lane) is used; `price.old`, `price.club`, `price.clubPriceViewType`, `discount` stay raw in attrs and are never selected as the comparison price. Currency `RUB` for `RU` scope; tax `unknown`; shipping `null` (not inferred).
  - Condition: `new` only when title carries the observed retail/new marker `Ret` and no used/refurb/уцен markers; otherwise `unknown` row issue (`CONDITION_UNVERIFIED`).
  - Stock: `isPreorderVAD === true` -> `preorder`; `isAvailable === true` -> `in_stock`; `isAvailable === false` -> `out`; else `unknown` issue.
  - Region: `layoutMain.cityList.payload.city.name` must equal configured scope region (`Москва`) else scope issue `REGION_MISMATCH`; city id (`msk_cl`) recorded in attrs. No city guessing in decode.
  - Malformed/challenge/missing state returns scope issues (`NO_NEXT_DATA` / `NEXT_DATA_PARSE_ERROR` / `NO_PRODUCT_BASE`) and no rows.
- **Moscow region alignment for Citilink:** public product pages captured with plain HTTP + explicit city cookie `_space=msk_cl` (documented in `fixtures/watchlist-v1.json` as `requestHeaders.Cookie`), polite 1 request/~1.2 s, no bypass. Captures on 2026-12-18T23:40Z returned `city: { id: "msk_cl", name: "Москва", region: "Москва" }` and prices:
  - 2192810 Palit RTX 3060 Infinity 2 12GB — 52,160 RUB (productBase price.current; `club=0`, `clubPriceViewType=SKIP`);
  - 2100619 ASUS RTX 5060 Ti Dual 16GB — 122,820 RUB;
  - 2083401 Gigabyte RTX 5070 Ti Gaming 16GB — 215,000 RUB.
  - Compact fixtures: `fixtures/sources/citilink/2026-12-19/product-{2192810,2100619,2083401}.json` + `fixtures/sources/citilink/pages/2026-12-19/product-*.html` (observed `__NEXT_DATA__` shape). Raw HTML not committed; hashes/sizes in fixtures.
- **Common RF scope:** both Regard (region Москва) and Citilink (selected Москва via cookie) now publish into market `ru-moscow`; both watchlist scopes share the 3 exact-board MPNs. CLI `npm run watchlist` ingests both frozen captures and prints configuration-level and exact-board-level comparisons:
  - RTX 3060 12GB: Regard 51,990 RUB vs Citilink 52,160 RUB;
  - RTX 5060 Ti 16GB: Regard 119,990 RUB vs Citilink 122,820 RUB;
  - RTX 5070 Ti 16GB: Citilink 215,000 RUB vs Regard 219,990 RUB.
  - Coverage = 2 configured / 2 published / 2 fresh / 2 eligible sellers for each config.
- **Comparison lanes and query behavior:** `getOffers` supports `boardSlug`; `comparisonLevel` is `config` for configuration-level queries (substitutable cards, includes config-only matches with `board=null`/`match=config`) and `board` for exact-board queries (filters `match_kind=board` + board slug, so config-only matches never enter exact-board comparisons). API/SSR accept `?board=<slug>`. `src/sources/citilink/adapter.ts` and `src/sources/regard/adapter.ts` never mix old/club prices into the regular lane.
- **Configuration-only identity fallback:** `resolveConfigByIdentityEvidence` resolves a candidate with no MPN only when title yields a unique curated configuration (family model + VRAM + memory type + desktop/mobile form), producing `via=config`, `board=null`; observations get `match_kind=config`, binding board is null; unresolved/ambiguous stays review. Covered by a test fake adapter/config-only source.
- **Freshness expiry (query-side):** `getOffers` adds `freshUntil` (verifiedAt + `DEFAULT_FRESHNESS_HOURS=36`, configurable per call), excludes stale offers from ranking, marks coverage `freshSources` from fresh offers and emits a stale-exclusion warning. Tests cover before/after the 36h boundary. `asOf` can be supplied for deterministic tests/demos; default is current time.
- **Local serving:** `npm run serve` now seeds the watchlist catalog and ingests Regard + Citilink fixture captures into the common market; `npm run demo` remains the synthetic Step 2 slice; `npm run regard` remains the Regard-only Step 3 provenance demo.
- **Tests:** `npm test` — 13/13 pass: Citilink adapter fixtures/malformed/region mismatch/club-price non-contamination; watchlist integration covering both sources, ordering/prices/URLs, coverage, config vs exact-board, 36h freshness boundary, config-only lane isolation; existing Regard/synthetic suites updated for config-level `comparisonLevel`.

## Explicitly deferred / next (Step 5+)

- Live HTTP capture command with per-host rate limiter, quota accounting, challenge detection, and kill switch (current adapters consume saved bytes/fixtures and the local evidence archive; captures were obtained manually at polite rate).
- Missing-listing lifecycle (`not_observed`/`no_longer_observed`), soft/hard quarantine thresholds, manual review CLI, backup/restore rehearsal, seven-day daily observation gate (Step 5).
- Conditional price lanes as separately displayed comparison groups (current regular lane never uses old/club; member/credit lanes not yet modeled as offers).
- Full-category pagination/load-more; more sources/countries; public history/demand pages.
