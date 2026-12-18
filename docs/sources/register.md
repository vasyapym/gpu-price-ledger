# Source register — RF GPU market (v1)

Reviewed: **2026-12-19** (feasibility + capture spike; ADR 0003 policy, ADR 0004 onboarding).

**Owner policy (ADR 0003):** collecting publicly accessible product/price pages is fine and approved for this project within polite limits (low rate, honest UA, no login/private endpoints, no DDoS, no CAPTCHA/anti-bot bypass, stop on 403/429). The owner accepts ToS/legal risk. `robots.txt` and legal notes are reference evidence, not blocking gates.

Status vocabulary: `policy_allowed_public_html` (approved; capture spike complete), `policy_allowed_but_technically_blocked`, `blocked_public_http`, `approved`, `rejected`.

## Candidate table

| Field | DNS | Citilink | Regard | OnlineTrade |
|---|---|---|---|---|
| Status | `policy_allowed_but_technically_blocked` (Qrator challenge; no bypass) | `policy_allowed_public_html` — v1 watchlist candidate | `policy_allowed_public_html` — v1 watchlist candidate | `policy_allowed_but_technically_blocked` (Servicepipe challenge; no bypass) |
| Enabled for public use | No (technical block) | Yes — watchlist scope only | Yes — watchlist scope only | No (technical block) |
| Source key | `dns` | `citilink` | `regard` | `onlinetrade` |
| Operator / store name | DNS (operator not verified) | Ситилинк / Citilink | Регард / Regard (ООО «Регард МСК» per JSON-LD Organization) | OnlineTrade |
| Homepage / allowed origin | `https://www.dns-shop.ru` | `https://www.citilink.ru` | `https://www.regard.ru` | `https://www.onlinetrade.ru` |
| Country / market | RU | RU | RU | RU |
| Assortment boundary v1 | — | Curated watchlist of exact boards; product pages + optional category discovery; no full-category crawl | Curated watchlist of exact boards; product pages; category page discovery; no full-category crawl | — |
| Region observed in capture | Unknown | Москва via explicit city cookie `_space=msk_cl` on 2026-12-19 product captures (`city {id:"msk_cl", name:"Москва", region:"Москва"}`); earlier default probe was `spb_cl` / Санкт-Петербург | Москва (title/default); scope records explicitly | Unknown |
| Acquisition method / structure | — | Public HTML; `__NEXT_DATA__.props.initialState.productPage.productHeader.payload.productBase` on product pages; category SSR `subcategory.productsFilter...products` only 8 items | Public HTML; JSON-LD `Product` on product page; JSON-LD `OfferCatalog` on category page | — |
| Contact channel | Public site help/contact | Webmaster `advcake.com/lp/citilink/`; corporate `/about/corporate/`; feedback `/feedback-new/` | Public site contacts/feedback; legal index `/about/legal` | Public site contact |
| Terms/robots review date | 2026-12-19: robots saved; legal not reviewed (challenge) | 2026-12-19: robots saved; agreement `/doc/agreement/` note retained; **owner risk accepted ADR 0003** | 2026-12-19: robots saved; agreement `/about/legal/user_agreement` note retained; **owner risk accepted ADR 0003** | 2026-12-19: robots saved; legal not reviewed (challenge) |
| robots evidence | `evidence/2026-12-19/robots/dns-shop.txt` | `evidence/2026-12-19/robots/citilink.txt` | `evidence/2026-12-19/robots/regard.txt` | `evidence/2026-12-19/robots/onlinetrade.txt` |
| Permitted collection | Not permitted until authorized route; technical block | Policy allowed; polite limits | Policy allowed; polite limits | Not permitted until authorized route; technical block |
| Retention / republication / attribution | — | Bounded fixtures/facts; factual price/seller/link; no copied photos/long descriptions; attribution to Citilink | Bounded fixtures/facts; factual price/seller/link; no copied photos/long descriptions; attribution to Regard | — |
| Rate limit / quota | 0 until route exists | Observed sequential ≥1.2 s spacing; 200 HTML; conservative target ≤1 req/s, stop on 403/429 | Observed sequential ≥1.2 s; category/product 200; **pricelist `/api/site/pricelist` 403 «Запрещено»**, no retry/bypass | 0 until route exists |
| Stable item identifiers | Unknown | Numeric product `id` (e.g. `2100619`); stable slug/URL; MPN derived from square brackets in title | Numeric product SKU/id from `/product/{id}/...` (e.g. `493607`); MPN derived from parentheses in title | Unknown |
| Price definitions observed | Unknown | `price` integer RUB in category; product page `price.current` (string RUB), `old` list, `club` separate lane (0 in sample), `clubPriceViewType`, `discount`; shipping/tax unknown; club/card conditions need modeling | JSON-LD `price` integer/decimal RUB, `priceCurrency=RUB`; no member/credit fields observed in JSON-LD; shipping/tax unknown | Unknown |
| Availability observed | Unknown | Category `isAvailable:true` but `stock.maxCountInStock:"0"`; product page `maxCountInStock:"2"`, `lastAvailable` placeholder `1970-01-01...`; stock semantics need rule | JSON-LD `availability=InStock`, page text «В наличии»; no quantity/shipping fields | Unknown |
| Pagination / completeness semantics | Unknown | Category SSR only 8 products; `foundProductsCount=162`; `available.all total=130`; JS «Показать ещё»; watchlist avoids load-more | Category 24 offers initial, `goods_count=305`, `?page=2`, `?page=3`; watchlist avoids full pagination | Unknown |
| Expected cadence | — | Daily watchlist snapshot; one complete product-page capture per watchlist board | Daily watchlist snapshot; one complete product-page capture per watchlist board | — |
| Sample evidence / fixtures | Homepage challenge only | `fixtures/sources/citilink/2026-12-19/`; raw 1,379,926 B category + 626,017 B product page (hashes in evidence doc) | `fixtures/sources/regard/2026-12-19/`; raw 1,334,313 B category + 840,710 B product page (hashes in evidence doc) | Homepage challenge only |
| Failure mode observed | Qrator `qauth` JS challenge | Untested rate limits/blocks; stock discrepancy; load-more incomplete without JS | `/api/site/pricelist` 403; category pagination not yet implemented | Servicepipe JS challenge / captcha loader |

## Capture spike outcome

- **Policy gate:** cleared by ADR 0003. **Technical overlap gate:** cleared for 3 exact-board MPNs between Citilink and Regard (see `docs/decisions/0004-source-onboarding-step-1b.md` and `fixtures/sources/v1-watchlist.json`).
- **v1 source gate:** passed for a **curated watchlist of exact boards** (3 boards initially): complete snapshot = all declared watchlist product pages successfully captured and decoded. Full-category collection is not part of v1 because category enumeration uses JS load-more/pagination; do not assume category traversal is complete.
- **Remaining blind spots:** explicit region alignment (Citilink observed SPb, Regard Moscow); stock semantics discrepancy on Citilink category vs product page; tax/shipping unknown; condition/seller structured fields incomplete; MPN is derived from title and must pass identity rules; Regard price-list endpoint 403; DNS/OnlineTrade still anti-bot blocked.
- **Kill switch:** disable source in register/policy and stop future captures; no collector exists yet. If a source returns 403/429/challenge, record failure and stop; do not retry aggressively or bypass.

## Next actions

1. Proceed to Step 2 walking vertical slice on synthetic fixtures (now shaped by real schemas from `fixtures/sources/`).
2. Align explicit region per source before any public cross-store price comparison (decide Moscow vs SPb or store separately per source; keep region evidence in offers).
3. Build first real adapter on the watchlist: Regard product-page JSON-LD first, then Citilink product-page `__NEXT_DATA__`; verify regular price lane, availability, condition; add own tests/fixtures.
4. Revisit full-category crawling only with a reviewed pagination/capture path and updated source descriptor; do not reverse-engineer private/undocumented load-more APIs unless reviewed.
5. DNS/OnlineTrade stay technically blocked unless an authorized route or plain-HTML endpoint appears.
