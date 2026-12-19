# Source register — RF GPU market (v1)

Historical review: **2026-12-19** (feasibility + capture spike; ADR 0003 policy, ADR 0004
onboarding). Current operational status: **uncommissioned** — the repository has implemented
collection, decoding, publication/review and coverage tooling (Steps 2–4 and Step 5 heads), but no
live store request or real calendar study has been run, and neither source has a validated live
baseline. Historical successful saved/synthetic samples and capture-spike evidence are distinguished
from current live status below; saved samples are not current prices.

**Owner policy (ADR 0003):** collecting publicly accessible product/price pages is fine and approved
for this project within polite limits (low rate, honest UA, no login/private endpoints, no DDoS, no
CAPTCHA/anti-bot bypass, stop on 403/429). The owner accepts ToS/legal risk. `robots.txt` and legal
notes are reference evidence, not blocking gates. Policy permission to collect is separate from
permission for public release and from validated current live behaviour: the Step 6 public static
export/deployment is not implemented/approved by this register, and live publication remains gated
by reviewed semantics below.

Status vocabulary: `policy_allowed_public_html` (approved; capture spike complete),
`policy_allowed_but_technically_blocked`, `blocked_public_http`, `approved`, `rejected`,
`implemented_not_commissioned`.

## Candidate table

| Field | DNS | Citilink | Regard | OnlineTrade |
|---|---|---|---|---|
| Status | `policy_allowed_but_technically_blocked` (Qrator challenge; no bypass) | `policy_allowed_public_html` — implemented watchlist source, **not live-commissioned** | `policy_allowed_public_html` — implemented watchlist source, **not live-commissioned** | `policy_allowed_but_technically_blocked` (Servicepipe challenge; no bypass) |
| Enabled for public use | No (technical block) | Policy-allowed collection only; live publication pending semantic/hold validation | Policy-allowed collection only; live publication blocked by unverified region evidence | No (technical block) |
| Source key | `dns` | `citilink` | `regard` | `onlinetrade` |
| Operator / store name | DNS (operator not verified) | Ситилинк / Citilink | Регард / Regard (ООО «Регард МСК» per JSON-LD Organization in historical sample) | OnlineTrade |
| Homepage / allowed origin | `https://www.dns-shop.ru` | `https://www.citilink.ru` | `https://www.regard.ru` | `https://www.onlinetrade.ru` |
| Country / market | RU | RU / `ru-moscow` (shared RF Moscow scope; historical capture also showed older SPb default before explicit selected city) | RU / `ru-moscow` (historical capture title/default Москва; scope records it explicitly) | RU |
| Assortment boundary v1 | — | Curated watchlist of three exact boards / product pages only; **no full-category production traversal** | Curated watchlist of three exact boards / product pages only; **no full-category production traversal** | — |
| Required daily completeness | — | **Three required exact-board product pages per source** in one window (`product:2192810`, `product:2100619`, `product:2083401`); regular new in-stock lane (`condition=new`, `terms=regular`, `stock=in_stock`), 36 h freshness budget | **Three required exact-board product pages per source** in one window (`product:795365`, `product:493607`, `product:730436`); regular new in-stock lane, 36 h freshness budget | — |
| Region evidence observed/history | Unknown | Historical 2026-12-19 product captures with explicit city cookie `_space=msk_cl` showed `city {id:"msk_cl", name:"Москва", region:"Москва"}`; earlier default probe was `spb_cl` / Санкт-Петербург. Saved watchlist uses the shared Moscow scope. **First live selected-city/condition/counterparty/availability validation still pending.** | Historical 2026-12-19 sample title/default Москва; **NOT proved as price-region authority by title/default**. Strict live decoder intentionally quarantines with `REGION_EVIDENCE_UNVERIFIED` until a reviewed product-price-region rule exists. | Unknown |
| Acquisition method / structure | — | Public HTML product pages; `__NEXT_DATA__.props.initialState.productPage.productHeader.payload.productBase`; historical category SSR only 8 items / load-more avoided | Public HTML product pages; JSON-LD `Product` on product page; historical category JSON-LD `OfferCatalog` and pagination avoided for v1 | — |
| Contact channel | Public site help/contact | Webmaster `advcake.com/lp/citilink/`; corporate `/about/corporate/`; feedback `/feedback-new/` | Public site contacts/feedback; legal index `/about/legal` | Public site contact |
| Terms/robots review date | 2026-12-19: robots saved; legal not reviewed (challenge) | 2026-12-19: robots saved; agreement `/doc/agreement/` note retained; owner risk accepted ADR 0003 | 2026-12-19: robots saved; agreement `/about/legal/user_agreement` note retained; owner risk accepted ADR 0003 | 2026-12-19: robots saved; legal not reviewed (challenge) |
| robots evidence | `evidence/2026-12-19/robots/dns-shop.txt` | `evidence/2026-12-19/robots/citilink.txt` | `evidence/2026-12-19/robots/regard.txt` | `evidence/2026-12-19/robots/onlinetrade.txt` |
| Permitted collection | Not permitted until authorized route; technical block | Policy allowed within polite limits; implemented worker requires explicit owner-run `collect --live`/`retry --live` and private evidence/DB targets | Policy allowed within polite limits; implemented worker requires explicit owner-run `collect --live`/`retry --live` and private evidence/DB targets | Not permitted until authorized route; technical block |
| Retention / republication / attribution | — | Bounded fixtures/facts; factual price/seller/link; no copied photos/long descriptions; attribution to Citilink. Initial raw-body ceilings: ordinary 30 days, failed-only diagnostic 7 days; manual review/retirement only (no auto-expiry). | Bounded fixtures/facts; factual price/seller/link; no copied photos/long descriptions; attribution to Regard. Same initial raw-body ceilings and manual retention review. | — |
| Rate limit / quota | 0 until route exists | Observed sequential ≥1.2 s spacing; 200 HTML; conservative target ≤1 req/s, stop on 403/429. Implemented safety-v2: sequential in-flight, 1.2 s min spacing, 6 durable reservations/origin/Moscow date, 2 dispatches/key, 20 s request timeout, 4 MiB decoded cap, end margin 15 s. | Observed sequential ≥1.2 s; category/product 200; **pricelist `/api/site/pricelist` 403 «Запрещено»**, unused/no retry/bypass. Same safety-v2 limits apply. | 0 until route exists |
| Stable item identifiers | Unknown | Numeric product `id` (e.g. `2100619`); stable slug/URL; MPN derived from square brackets in title | Numeric product SKU/id from `/product/{id}/...` (e.g. `493607`); MPN derived from parentheses in title | Unknown |
| Price definitions observed | Unknown | Historical category `price` integer RUB; product page `price.current` (string RUB), `old` list, `club` separate lane (0 in sample), `clubPriceViewType`, `discount`; shipping/tax unknown; club/card conditions need modeling. Implemented decoder uses regular `price.current` only. | Historical JSON-LD `price` integer/decimal RUB, `priceCurrency=RUB`; no member/credit fields observed in JSON-LD; shipping/tax unknown. | Unknown |
| Availability observed | Unknown | Historical category `isAvailable:true` but `stock.maxCountInStock:"0"`; product page `maxCountInStock:"2"`, `lastAvailable` placeholder `1970-01-01...`; **stock semantics discrepancy and unpriced out-of-stock shape remain open**. Implemented product-page decoder maps `isAvailable`/`isPreorderVAD`; unknown/out-of-stock/unpriced handling needs live manual validation. | Historical JSON-LD `availability=InStock`, page text «В наличии»; no quantity/shipping fields. | Unknown |
| Pagination / completeness semantics | Unknown | Category SSR only 8 products; `foundProductsCount=162`; `available.all total=130`; JS «Показать ещё»; watchlist avoids load-more | Category 24 offers initial, `goods_count=305`, `?page=2`, `?page=3`; watchlist avoids full pagination | Unknown |
| Expected cadence | — | Daily watchlist snapshot; one complete product-page capture per reviewed board | Daily watchlist snapshot; one complete product-page capture per reviewed board | — |
| Sample evidence / fixtures (historical, not live) | Homepage challenge only | `fixtures/sources/citilink/2026-12-19/`; raw 1,379,926 B category + 626,017 B product page (hashes in evidence doc) | `fixtures/sources/regard/2026-12-19/`; raw 1,334,313 B category + 840,710 B product page (hashes in evidence doc) | Homepage challenge only |
| Failure mode observed | Qrator `qauth` JS challenge | Untested rate limits/blocks; stock discrepancy; load-more incomplete without JS | `/api/site/pricelist` 403; category pagination not implemented | Servicepipe JS challenge / captcha loader |

## Current implementation status (Steps 2–4 and Step 5)

- **Steps 2–4 are implemented:** synthetic walking vertical slice; Regard fixture-backed real adapter
  and provenance; Citilink `__NEXT_DATA__` adapter; shared `ru-moscow` RF scope; three exact-board
  boards/product pages per reviewed source; configuration-level and exact-board comparisons;
  configuration-only fallback lane isolation (`match_kind=config|board`, exact-board lane requires
  reviewed board); saved-source/synthetic fixture labels and frozen evaluation; 36 h freshness from
  observation verification time. Saved watchlist comparisons are historical
  `saved-source-example` fixtures, not current prices.
- **Step 5 implements the operational ledger and worker** (heads 1–5): durable ledger
  identity/profiles, reviewed-config pins, Moscow civil-date enrollment/calendar, direct-session
  advisory writer lock + clock skew verification, attempt/dispatch evidence spine, strict daily
  decoders, safety-v2 quotas, verified private evidence root/dotfile, bounded native transport,
  shared baseline/30% drift gates, digest-bound `approve`/`reject`, offline `replay`/correction with
  CAS, independent `disable` kill switch and separate `enable`/origin-clear controls, status/plan,
  coverage read model, logical checkpoint (`npm run backup`), explicit restore rehearsal gate
  (`npm run restore:rehearse`; locally `restore not rehearsed` because clients are absent), runbooks
  and tests. No live store request, live baseline, calendar study, public export or deployment has
  been established.
- **Source controls are explicit and fail closed:** `daily disable --source KEY` is an independent
  short standalone transaction that immediately hides that source's offers while preserving
  history; `daily enable --source KEY --expected-disable-id ID` requires the writer lock and latest
  disable ID; `daily origin-clear` requires the observed `blocked_at` token. Genuine 403/429/challenge
  responses latch origin stops; there is no proxy, retry hammering, automatic clear, CAPTCHA bypass
  or automatic re-enable. `collect --live` and `retry --live` are the only store-contacting commands.
- **Dataset retention vs public release:** ADR 0003 permits private bounded collection for this
  project; it does not by itself approve public release/commercial use or prove current live
  behaviour. Step 6 public static export (trusted one-way filtered live-only artifact) is not
  implemented; no portfolio/deployment change is part of Step 5.

## Capture spike outcome (historical)

- **Policy gate:** cleared by ADR 0003. **Technical overlap gate:** cleared for 3 exact-board MPNs
  between Citilink and Regard (see `docs/decisions/0004-source-onboarding-step-1b.md` and
  `fixtures/sources/v1-watchlist.json`).
- **v1 source gate:** passed for a **curated watchlist of exact boards** (3 boards initially):
  complete snapshot = all declared watchlist product pages successfully captured and decoded.
  Full-category collection is not part of v1 because category enumeration uses JS
  load-more/pagination; do not assume category traversal is complete.
- **Remaining blind spots (still open unless noted):** explicit region authority for Regard (title
  is not proof; reviewed product-price-region rule required before live publication); Citilink
  first-live validation of selected `msk_cl` city state, `price.current` meaning, `Ret`/new/retailer
  counterparty, regular rights and actual availability; category vs product stock discrepancy and
  unpriced out-of-stock shapes; tax/shipping unknown; condition/seller structured fields incomplete;
  MPN derived from title must pass identity rules; Regard price-list endpoint 403 unused;
  DNS/OnlineTrade remain anti-bot blocked with no bypass.

## Next actions

1. Supply compatible PostgreSQL 18 `pg_dump`/`pg_restore` and run `npm run restore:rehearse`; keep
   the restore subgate OPEN until a genuine pass; complete the owner commissioning checklist in
   `docs/operations.md`.
2. Choose and verify the persistent operational direct-session database (Neon free-plan terms or
   local PG16+ fallback), private evidence root, private backup destination/independent medium,
   recovery point and scheduling host/login/privacy access; run fresh `migrate`, `provision`,
   `validate`, `evidence-init`, `validate`, `storage` and a baseline backup/restore check.
3. Shop-source commissioning only after explicit owner election: retained Citilink first-live
   inspection and manual validation/approval only if semantics hold; independent reviewed Regard
   price-region evidence before Regard can publish (otherwise remain hard-quarantined). No bypass,
   no live preflight probe, no invented batch/republication permission.
4. Preserve failures/gaps/holds in the fixed prospective seven-date Moscow study
   `[studyStart, studyStart+7)`; evaluate a later clean window and rolling 30-date metric separately;
   keep original reports immutable and disclose every unresolved discrepancy.
5. Revisit full-category crawling only with a reviewed pagination/capture path and updated source
   descriptor; do not reverse-engineer private/undocumented load-more APIs unless reviewed.
6. DNS/OnlineTrade stay technically blocked unless an authorized route or plain-HTML endpoint
   appears.
