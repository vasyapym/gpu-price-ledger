# Capture spike evidence — 2026-12-19

Step 1b technical capture spike for ADR 0004. Client: plain `curl` + honest UA `gpu-price-ledger-feasibility/0.1`; sequential requests with ≥1.2 s spacing; no browser automation, JS execution, CAPTCHA/anti-bot bypass, login, or proxy. Raw pages inspected only in a temp folder; repo holds compact factual fixtures and hashes.

## Requests observed

| Time (UTC) | URL | Result | Bytes | sha256 |
|---|---|---|---:|---|
| 2026-12-18T23:12:30Z | `https://www.regard.ru/api/site/pricelist` | **403** JSON `{"message":"Запрещено"}`; not retried | 68 | `465e9e7f4aa4d058c8e4ab94336754114dfa6d9dd3a6a937a8af1c8728763074` |
| 2026-12-18T23:12:41Z | `https://www.regard.ru/catalog/1013/videokarty` | 200 HTML; JSON-LD OfferCatalog 24 offers; region Москва; pagination `?page=2...`, goods_count=305 | 1,334,313 | `e9c4bb1dcb8f1fb31373f9462ca999a137e685ed8c4fefe64a118a56bf13e10c` |
| 2026-12-18T23:13:05Z | `https://www.citilink.ru/catalog/videokarty/` | 200 HTML; `__NEXT_DATA__` SSR 8 products in productsFilter; foundProductsCount=162; available.all=130; region `spb_cl` (Санкт-Петербург); JS «Показать ещё» | 1,379,926 | `c8d76f9d72ecea0c38d4d72bf1e0a48638ee4c1fbc2195b66f08958823f9745c` |
| 2026-12-18T23:14:10Z | `https://www.regard.ru/product/493607/videokarta-nvidia-geforce-rtx-5060-ti-asus-oc-16gb-dual-rtx5060ti-o16g` | 200 HTML; Product JSON-LD: sku 493607; price 119990.00 RUB; InStock; NewCondition; seller Regard; «В наличии» | 840,710 | `b71488c4bf9c86a9fe2f05f18c1fefcfab7ebb298371aec9e89c6254515d10e3` |
| 2026-12-18T23:14:14Z | `https://www.citilink.ru/product/videokarta-asus-pci-e-4-0-dual-rtx5060ti-o16g-nv-rtx-5060-ti-16gb-128bi-2100619/` | 200 HTML (301 redirect resolved); `productBase`: id 2100619, price.current 125500, old 0, club 0, maxCountInStock "2", isAvailable true; region `spb_cl` | 626,017 | `cdf27b3bbf15ae6374a5513c779f74b01216c981d5510cc1a1101bcd7d24a358` |

## Structure notes

### Regard
- Category page embeds `<script type="application/ld+json">` with `OfferCatalog.itemListElement[]` of `Offer` objects: `name`, `url`, `price` (integer RUB), `priceCurrency`, `availability` (`https://schema.org/InStock`), `description`/`image` (not copied into fixtures).
- Product page embeds `Product` JSON-LD: `name`, `sku`, `offers` (`url`, `price` decimal string, `priceCurrency`, `availability`, `itemCondition`, `seller`), page text includes «В наличии».
- MPN is **not a separate JSON-LD field** on the observed product; it appears in the title in parentheses (`(DUAL-RTX5060TI-O16G)`) and must be extracted/validated by catalog rules, not treated as a primary key until verified.
- Category page shows 24 offers in the initial payload but reports `goods_count=305` and pagination links `?page=2`, `?page=3`; full-category traversal is not yet implemented. Watchlist boundary used for v1 (ADR 0004).

### Citilink
- Category page embeds `__NEXT_DATA__.props.initialState`:
  - `layoutMain.cityList.payload.city` = `{id:"spb_cl", name:"Санкт-Петербург", region:"Санкт-Петербург", spaceId:"spb_cl"}`.
  - `subcategory.productsFilter.payload.productsFilter.products` = 8 SSR products. Each has `id`, `name`, `shortName`, `slug`, `price {price, old, club, clubPriceViewType, discount}`, `stock {countInStores, maxCountInStock}`, `isAvailable`, `brand`, `category`, `propertiesList` (video chipset, memory, interface, connectors, power, cooling, features).
  - `subcategory.filters.filter.foundProductsCount=162`; `available.all total=130`; HTML contains «Показать ещё» load-more; `productList.payload.products` empty (client-loaded). No load-more/GraphQL API reverse engineering attempted.
- Product page `__NEXT_DATA__.props.initialState.productPage.productHeader.payload.productBase`:
  - `id:"2100619"`, `name`, `shortName`, `slug`, `isAvailable:true`, `multiplicity:1`,
  - `price:{current:"125500", old:"0", club:"0", clubPriceViewType:"SKIP", discount:{percent:0}}`,
  - `maxCountInStock:"2"`, `lastAvailable:"1970-01-01T00:00:00.000Z"` (placeholder), `withFairMark:false`, `isDiscount:false`, `brand:{id:"ASUS",...}`, `category:{id:"29",name:"Видеокарты",slug:"videokarty"}`, `properties[]` (7 attributes).
- Category payload for the same product shows `stock:{countInStores:"0", maxCountInStock:"0"}` with `isAvailable:true`; stock semantics differ between category SSR and product page — treat stock as needing source-specific rule and spot check; do not claim store-level stock count yet.
- Citilink name carries the MPN in square brackets (`[dual-rtx5060ti-o16g]`), not a separate structured field; derived, not primary key.

## Overlap found (exact board MPNs)

- `NE63060U19K9-PG190L`: Palit RTX 3060 Infinity 2 OC 12GB — Regard 51,990 RUB / Citilink 56,300 RUB.
- `DUAL-RTX5060TI-O16G`: ASUS RTX 5060 Ti Dual OC 16GB — Regard 119,990 RUB / Citilink 125,500 RUB.
- `GV-N507TGAMING OC-16GD`: Gigabyte RTX 5070 Ti Gaming OC 16GB — Regard 219,990 RUB / Citilink 216,000 RUB.

Regions observed differ (Regard Москва; Citilink `spb_cl`/Санкт-Петербург); the numbers are spike evidence, not a published comparison.

## Committed fixture files

- `fixtures/sources/regard/2026-12-19/category-videokarty.json` — 24 structured offers + capture metadata/hash.
- `fixtures/sources/regard/2026-12-19/product-493607.json` — selected JSON-LD Product fields.
- `fixtures/sources/citilink/2026-12-19/category-videokarty.json` — 8 SSR products + region/counts + capture metadata/hash.
- `fixtures/sources/citilink/2026-12-19/product-2100619.json` — selected productBase fields.
- `fixtures/sources/v1-watchlist.json` — draft expected normalized rows for the 3 overlapping boards.

No raw HTML, images, descriptions, or full category exports were committed.
