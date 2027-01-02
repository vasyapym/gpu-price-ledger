# Technology notes

Practical notes for the websites this ledger reads and the pipeline around them — like platform notes. Append verified findings under the matching section; fix a wrong note in place. How-to and gotchas only; policy is in [sources/register.md](sources/register.md), contracts and URLs in `src/sources/KEY/source.ts`.

## Pipeline defaults (all sites)

- Live fetch is one direct HTTP 200 GET of the exact reviewed URL: no redirects, no retries, no proxy-env routing. User-Agent is `gpu-price-ledger/0.2 (public product watchlist; daily research collector)`; each market sends its reviewed `Accept-Language` (US `en-US`, TW `zh-TW`, KR `ko-KR`, JP `ja-JP`). Cookies come only from a source's reviewed request header (Citilink).
- Accepted `Content-Type` charsets: `utf-8`, `euc-kr`, `ks_c_5601-1987`, `cp949`, `windows-949`; anything else is `UNSUPPORTED_CHARSET`. Some Korean pages served as EUC-KR (or declare it in `<meta>`) are decoded and re-tagged for inert parsing by `src/sources/intl/adapter-support.ts`; raw evidence keeps the original bytes.
- A denial, login wall or CAPTCHA interstitial becomes `WRONG_PAGE_CLASS` or `HOST_CHALLENGE`. Stop; do not bypass.
- The page must show the exact identity (MPN, or Compuzone's approved GTIN + Korean-name regex) plus price and stock/condition in agreeing independent places. JSON-LD `Product`/`Offer` is authority for `productPage`; visible values must match it. `priceValidUntil` must not be expired or malformed. Seller must be the store itself; seller may be a string, an object with `name`, or an `@id` resolved from Organization nodes.
- Region evidence is part of the claim: online markets need a domestic address/store-name proof (US, TW, KR, JP), Moscow needs explicit `Москва` proof. Missing or uncertain proof is a quarantine (`REGION_EVIDENCE_UNVERIFIED`), never an assumption.

## Diagnosing a held or quarantined capture

- `daily inspect --interpretation-id ID` shows per-row decisions, `hardReasons` and capture hashes; `daily inspect-capture --capture-id ID` shows physical classification and script/issue counts. Both are read-only diagnostics.
- A held row can be a changed page layout, not a transport failure: decode the stored `.bin` from the market evidence root and compare it with the adapter's expected selectors. For example the Compuzone sold-out page omits `PrdStock` and the buy action and uses `ReturnOrderPop` / `재입고 알림 신청`.
- A selector or rule change is a new source `release` in `src/sources/KEY/source.ts`, followed by `npm run source:lock`. The next tick enrolls the new release prospectively (tomorrow when the old enrollment covers today); the old quarantined interpretation stays unapproved and is never edited or approved retroactively.
- `inspect-capture` and the adapter must use the same character decoding: a decoder fixed only in `intl/adapter-support.ts` left raw inspection reporting `UNSUPPORTED_CHARSET` until `live-operations.ts` shared `normalizeIntlBytes` for TW/KR/JP.

## United States

### Shared `productPage` (PCNation, SabrePC, Aztek Computers, Jar Hearts, WAN Technologies, Valence Connected)

- Needs one JSON-LD `Product` with one plain `Offer`; reject ambiguous/multiple authorities (`AMBIGUOUS_MAIN_AUTHORITY`, `NO_OFFER_JSONLD`) and mismatched offer URLs.
- Visible title, SKU, MPN, price, currency, stock and condition must agree with JSON-LD in at least two independent places; mismatches become row issues such as `PRICE_CONFLICT`, `STOCK_MISMATCH`, `PRODUCT_MISMATCH`.
- Seller object `{"@id": ...}` is resolved through nearby Organization/WebPage nodes; its name must equal the store name.
- PCNation: visible `MFG# <mpn>` header, `text-[34px]` price, `font-semibold` stock, `break-all` `New and Factory Fresh`; US evidence is the address line `500 Central Ave, Northfield, IL 60093`.
- Jar Hearts: Woo-style `entry-summary` `.price`/`.stock`/`.sku`, `Condition:` list item, Houston TX 77023 address; SKU plus visible MPN.
- Others follow the same shape with their own `read.ts`; check the source file before writing selectors.

### Staples

- Next.js page: `__NEXT_DATA__` `skuState.skuData.items[0]` plus JSON-LD Product/Offer. Approved MPN spellings are both `VCG50608DFXPB1-O` (hyphenated, visible) and `VCG50608DFXPB1O` (structured compact); seller must be explicit direct Staples Organization. Title and spec table gate the exact variant and reject used/refurb/other brands.

### HSSL Technologies

- BigCommerce: DOM `productView` main content + microdata `Offer` + `BCData.product_attributes`; requires `html lang=en*` and US site-name meta. SKU is the complete `HS-MSI-G506T-16V2CBP`; price reads `data-product-price-without-tax` and visible price. Main-product matching excludes recommendations/related blocks.

### ASUS eShop USA

- Adobe Commerce/Magento: `product_addtocart_form`, `x-magento-init` `product/view/provider`, plus JSON-LD. Prices come from `price_info` final/regular/special and formatted visible prices; v1 live attempt (2026-12-20) failed `CONNECT` before HTTP, still unpriced.

### Beach Audio

- Custom adapter on BigCommerce-style JSON-LD + BCData attributes; keep the existing `runUsDecode`/`parseBcWithoutTaxPrice` checks — see `src/sources/beachaudio/adapter.ts`. A live 2027-01-02 stock-out page omits the price and hard-gates `PRICE_MISSING`; do not approve it.

## Moscow

### Regard

- Page carries `__NEXT_DATA__` and JSON-LD Product/Offer; title MPN usually sits in trailing parentheses.
- Moscow town rule: `__NEXT_DATA__` town id `44` / name `Москва` and schedule city `44`; missing/mismatched values stay `REGION_EVIDENCE_UNVERIFIED` quarantine.
- `/api/site/pricelist` returned 403 and is unused. Reviewed product URLs must include `/product/<productId>/`.
- 2027-01-02 direct Russian-ISP retry: HTTP 200 with a Москва title; `townsHits` listed 30 Rostov-region cities without id 44 `Москва`, while `cookieTownId` and `meta.schedule.cityId` stayed 44. Captures via the NL VPN path had 35 hits including Москва. `regard@3.0.0` (release 3) accepts both ids 44 when `townsHits` omits Moscow, while validating any id 44 entry and still failing on duplicates/mismatches.

### Citilink

- Requires reviewed header `Cookie: _space=msk_cl` (Moscow region); `__NEXT_DATA__` and JSON-LD-based adapter; URL path must end `-<productId>/`.
- Live HTTP 429 seen 2026-12-20: disable/stop and do not bypass; retry only a same-day eligible failed run under policy. On 2027-01-02 the tick reported `ORIGIN_BLOCKED` and a plain curl from the VPN laptop returned 429; keep the stop.

### KNS

- Listing-row adapter over exact DOM structure; requires Moscow address `Москва, ул. Шарикоподшипниковская, 38, стр. 1` and phone `+7 495 626-20-20`.
- Live page seen 2026-12-22 differed from the parser and showed `SoldOut`/«Ожидается»; the capture stayed quarantined — prove the live branch and stock semantics before approving any KNS result.
- 2027-01-02 live layout change: `h1` lost `itemprop=name` (exact title text remains), `itemCondition` meta moved inside `div.w-100`, contacts moved from `<header>` to `.menu-info`, and specs became Bootstrap rows with `.field-ex-name` + `span.text-nounderline` and popover tooltips. Release 2 (`kns@2`) accepts both old and new layouts; the old release-1 quarantined capture stays unapproved.

## Taiwan

### Sinya

- JSON-LD Product plus `h1`; price from `#prod_price` text, its `data-prod_price` attribute and JSON-LD. Stock comes from JSON-LD and the `加入購物車` button. MPN must appear in the title/h1.
- Region regex proves the Kaohsiung store address (`臺灣 ... 高雄市三民區建國二路 ... 號`); currency TWD, tax unknown.

## Korea

### Compuzone

- EUC-KR pages appear; content normalization is in `intl/adapter-support.ts`. No global MPN on the page: approved identity is GTIN + Korean-name regex per item (`4711387994306` for DUAL RTX 5060 Ti OC 16GB, `4711636046213` for DUAL RTX 5070 OC 12GB).
- Data sources: JSON-LD `Product` (`gtin13`, `sku`, `name`), price `.price_real` and `#change_price_1`, stock `#PrdStock` numeric `value` or buy button `basket_insert_direct` with `구매하기`. Region evidence is the Seoul address `서울특별시 금천구 벚꽃로 278`; KRW, tax unknown.
- 2027-01-02 tick (release 2): both product pages returned HTTP 200. The bodies are CP949/EUC-KR; the adapter decoded them, but `inspect-capture` classified them `UNSUPPORTED_CHARSET` because raw inspection was strict UTF-8. Fixed (inspection now uses the same EUC-KR normalization for TW/KR/JP). The 1272554 page was sold out: it omits `PrdStock` and the buy button and shows `ReturnOrderPop` / `재입고 알림 신청`; release 3 recognizes that explicit out-of-stock branch. The old quarantined release-2 interpretation still must not be approved.

## Japan

### PC Koubou

- JSON-LD Product/name plus raw embedded script keys `product_code`, `price02`, `stock_find`; visible price is `#price02` with `円`; shipping/stock comes from the `出荷予定` definition list and stock labels (`在庫切れ`/`売り切れ`/`販売終了` = out; `お取り寄せ`/`入荷待ち`/`お問い合わせ` = preorder; `出荷` = in stock).
- Region evidence is the store name `パソコン工房`; tax included when `税込`; product code must contain the MPN. 2027-01-02 tick hit HTTP 403 on the release-2 capture (no captures, `MISSING_REQUEST`); a plain curl returned 429 — treat as an origin block and do not retry.

### Dospara

- JSON-LD plus microdata `itemprop="price"` `content` and parent visible text; stock from embedded `stkname`; region evidence is the Tokyo address (`東京都千代田区 ...`); tax included when `税込`; MPN must appear in title/h1.

## Not admitted or observed refusals

- DNS and OnlineTrade: anti-bot challenges (`Qrator`, `Servicepipe`); rate 0, no bypass. Quill is not independent of Staples.
- Regard `/api/site/pricelist` 403, unused.
- US probe 2026-12-29: GoToDirect rejected `PRICE_EXPIRED` (`priceValidUntil` 2025/01/01); Impact rejected `PRICE_CONFLICT` (JSON-LD $797.99 vs visible sale $599.99).

## Host and transport gotchas

- Tick needs `github.com` and Neon hosts reachable. With VPN/DNS off on the primary Mac, scheduled `ops/tick.sh` exited 75 at the clone fetch; the log start/exit line shows it before any source attempt.
- On 2027-01-02 the primary Mac's fresh Neon connection answered about five `select 1` queries then failed `ETIMEDOUT`/`SESSION_LOST`; the same probe from the `vasyapym` laptop (VPN on, 10/10 queries) was fine. If collection dies in `checking_ledger`, test the network path before blaming writer code.
- `daily validate` on 2027-01-02 failed `CONFIG_DRIFT` (`enrollment 25` US, `1` RU/KR, `5` JP) because it compares every historical `daily_enrollment` row, including ended release-1 rows, with the current release boundary; TW passed because it has no release bump. `daily tick` still collected and published normally; check active enrollments/releases before treating that validate message as live drift.
- With the Netherlands VPN exit used on 2027-01-02, `www.regard.ru` and `www.kns.ru` timed out from the `vasyapym` laptop (tick reported `DNS` for both); `www.citilink.ru` returned 429. Test connectivity before retrying RU sources, and never clear an origin block without review.
