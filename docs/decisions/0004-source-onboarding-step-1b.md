# ADR 0004 — Step 1b source onboarding and capture spike (Citilink + Regard)

- **Status:** Accepted (policy approved by ADR 0003; capture spike complete; v1 source gate **passed for a curated watchlist**, not for full-category crawls)
- **Date:** 2026-12-19
- **Related:** `docs/decisions/0001-architecture.md`, `0003-public-source-policy.md`, `docs/sources/register.md`, `docs/sources/evidence/2026-12-19-capture-spike.md`, `fixtures/sources/`

## Context

ADR 0003 approved polite public-page parsing. Step 1 needed a technical capture spike on the two plain-HTML leads (Citilink, Regard): confirm structure, identifiers, price semantics, region, pagination/coverage, and whether overlapping GPU configurations exist.

## Capture results

All requests used plain `curl`, honest UA `gpu-price-ledger-feasibility/0.1`, sequential with ≥1.2 s spacing, no login/browser/captcha/proxy. Raw pages were inspected in a temporary folder and not committed; only compact factual fixtures and hashes are in the repo.

- **Regard category** `https://www.regard.ru/catalog/1013/videokarty` — 200 HTML, 1,334,313 bytes, sha256 `e9c4bb1d…e10c`, 2026-12-18T23:12:41Z. Region observed in title/default: **Москва**. Structured data: JSON-LD `OfferCatalog` with **24 offers** on page 1 (`name`, `url`, `price` integer RUB, `priceCurrency`, `availability`), plus page props reporting `goods_count=305` and pagination links `?page=2`, `?page=3`.
- **Regard product** 493607 (ASUS RTX 5060 Ti Dual OC 16GB, MPN `DUAL-RTX5060TI-O16G`) — 200 HTML, 840,710 bytes, sha256 `b71488c4…10e3`, 2026-12-18T23:14:10Z. JSON-LD `Product`: name, `sku=493607`, offers `{price:"119990.00", priceCurrency:"RUB", availability:"https://schema.org/InStock", itemCondition:"NewCondition", seller:{name:"Regard"}, url}`, page text «В наличии».
- **Regard price list** `GET https://www.regard.ru/api/site/pricelist` — **HTTP 403**, JSON `{"message":"Запрещено"}` (68 bytes). Not retried/bypassed; remains blocked for now. The advertised public export is not usable via plain HTTP from our probe.
- **Citilink category** `https://www.citilink.ru/catalog/videokarty/` — 200 HTML, 1,379,926 bytes, sha256 `c8d76f9d…9745c`, 2026-12-18T23:13:05Z. Default region from payload: **Санкт-Петербург** (`id/spaceId=spb_cl`, cookie `_space=spb_cl`). SSR product data in `__NEXT_DATA__.props.initialState.subcategory.productsFilter.payload.productsFilter.products`: **8 products**, each with `id`, `name`, `shortName`, `slug`, `price` object (`price`, `old`, `club`, `clubPriceViewType`, `discount`), `stock` (`countInStores`, `maxCountInStock`), `isAvailable`, `brand`, `category`, `propertiesList`. Page reports `foundProductsCount=162`, `available.all total=130`; HTML has a JS «Показать ещё» load-more button; `productList.payload.products` is empty (client-loaded). Category pages have 15 unique product hrefs (8 products × review links); do not depend on reverse engineering load-more APIs.
- **Citilink product** 2100619 (ASUS RTX 5060 Ti Dual OC 16GB, MPN `dual-rtx5060ti-o16g`) — 200 HTML, 626,017 bytes, sha256 `cdf27b3b…4a358`, 2026-12-18T23:14:14Z. `productPage.productHeader.payload.productBase`: `price:{current:"125500", old:"0", club:"0", clubPriceViewType:"SKIP", discount:{percent:0}}`, `maxCountInStock:"2"`, `isAvailable:true`, `properties` (video chipset, 16 GB GDDR7, PCI-E 5.0, etc.). Note category payload `stock.maxCountInStock="0"` for the same product while `isAvailable=true` — stock semantics need a separate rule/spot check; `lastAvailable` was `1970-01-01T00:00:00.000Z` placeholder.

## Overlap and v1 assortment boundary

Three exact-board MPN overlaps were found on the captured pages:

| MPN | Board (draft identity) | Regard observed | Citilink observed |
|---|---|---|---|
| `NE63060U19K9-PG190L` | Palit RTX 3060 Infinity 2 OC 12GB | id 795365, 51 990 RUB | id 2192810, 56 300 RUB |
| `DUAL-RTX5060TI-O16G` | ASUS RTX 5060 Ti Dual OC 16GB | id 493607, 119 990 RUB | id 2100619, 125 500 RUB |
| `GV-N507TGAMING OC-16GD` | Gigabyte RTX 5070 Ti Gaming OC 16GB | id 730436, 219 990 RUB | id 2083401, 216 000 RUB |

Observations are from the captured default regions (Citilink SPb, Regard Moscow); **they are not yet a same-market comparison** and must not be published as a national/market price ranking until region scope is explicitly aligned.

**Decision:** v1 uses a **curated watchlist of exact boards** (starting with the three above) as the complete-snapshot boundary for each source. This is an explicit, low-maintenance boundary that avoids JS load-more/category pagination and makes "complete snapshot" well-defined (all watchlist product pages successfully fetched). Full-category crawling is postponed until a reviewed pagination/capture path exists. Expected normalized rows are in `fixtures/sources/v1-watchlist.json`.

## Source onboarding descriptors

- **Regard v1:** `sourceKey=regard`; public HTML; allowed origin `https://www.regard.ru`; capture unit = watchlist product pages + optional category page for discovery; parser reads JSON-LD `Product` / `OfferCatalog`; product key = stable numeric ID from `/product/{id}/...`; MPN extracted from title parentheses as a derived identifier; price = decimal string/integer RUB from JSON-LD, seller `Regard`, condition `NewCondition`, availability `InStock` from JSON-LD; no tax/shipping/stock-quantity field observed; region = Москва default, must be recorded as observed scope. Polite limits: sequential, ≥1 s between requests, stop on 403/429/challenge; kill switch = disable `regard` source and delete its fixtures/next captures (no collector built yet).
- **Citilink v1:** `sourceKey=citilink`; public HTML; allowed origin `https://www.citilink.ru`; capture unit = watchlist product pages (category page optional for discovery); parser reads `__NEXT_DATA__` -> `initialState.productPage.productHeader.payload.productBase` on product pages; product key = stable numeric `id`; MPN extracted from title square brackets as a derived identifier; price = `price.current` integer/RUB, `old` list price, `club` separate lane (0 in observed sample), `clubPriceViewType`; seller currently the store (no separate seller field observed); condition new-desktop assumption from title `Ret`/category but **not structured-verified**; availability `isAvailable` plus stock counter with noted category/product discrepancy; region = `spb_cl` default observed, record explicitly; polite limits sequential ≥1 s; kill switch same. Blocked paths from robots/legal reference remain avoided; collection only via public GET pages.

## Gate status and next step

- **Policy gate:** cleared (ADR 0003). **Technical overlap gate:** cleared for the 3 exact boards above. **v1 source gate for watchlist scope:** passed with the caveats recorded here (regions must be aligned before public comparison; stock/condition semantics need review; no full-category traversal).
- Next: Step 2 walking vertical slice on synthetic fixtures using these schemas; then first real adapter (prefer Regard product-page JSON-LD first; Citilink product-page state second), publication, freshness, and a second independent source. Keep watchlist small and explicit; expand only through reviewed scope versions.

## Decision-critical facts for implementation

- Do not assume category page contains every product; both stores have load-more/pagination and counts larger than SSR payload. Watchlist boundary is the v1 complete snapshot definition.
- Do not merge price lanes: Regard JSON-LD is one price; Citilink has `price`, `old`, `club`, `discount` and possibly club/card conditions on product pages; only regular lane is comparison-eligible unless separately modeled.
- Do not infer tax/shipping/delivery or seller identity beyond observed fields; keep unknown.
- Record `regionObserved` per offer; do not compare across differing regions as if same market.
- Raw HTML/fixtures contain no copied photos/descriptions beyond factual title/attributes needed for identity; no full HTML committed.
