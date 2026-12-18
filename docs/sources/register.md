# Source register — RF GPU market (v1)

Reviewed: **2026-12-19** (initial feasibility review; updated with ADR 0003 policy override).

**Owner policy (ADR 0003):** collecting publicly accessible product/price pages is fine and approved for this project within polite limits (low rate, honest UA, no login/private endpoints, no DDoS, no CAPTCHA/anti-bot bypass, stop on 403/429). The owner accepts ToS/legal risk. `robots.txt` and legal notes are reference evidence, not blocking gates.

Status vocabulary: `lead` (unreviewed), `policy_allowed_public_html` (approved for public-page collection; onboarding pending), `policy_allowed_but_technically_blocked` (policy allows, but plain HTTP gets an anti-bot challenge; no bypass), `blocked_public_http` (technical block, no approval to bypass), `approved`, `rejected`.

## Candidate table

| Field | DNS | Citilink | Regard | OnlineTrade |
|---|---|---|---|---|
| Status | `policy_allowed_but_technically_blocked` (Qrator challenge; no bypass) | `policy_allowed_public_html` | `policy_allowed_public_html`; acquisition lead for public price list | `policy_allowed_but_technically_blocked` (Servicepipe challenge; no bypass) |
| Enabled for public use | No (technical block) | Yes (onboarding pending) | Yes (onboarding pending) | No (technical block) |
| Source key (proposed) | `dns` | `citilink` | `regard` | `onlinetrade` |
| Operator / store name | DNS (operator not verified) | Ситилинк / Citilink (operator not verified) | Регард / Regard (operator not verified) | OnlineTrade (operator not verified) |
| Homepage / allowed origin | `https://www.dns-shop.ru` | `https://www.citilink.ru` | `https://www.regard.ru` | `https://www.onlinetrade.ru` |
| Country / initial market | RU | RU | RU | RU |
| Channel / assortment candidate | Web; new standalone desktop GPUs (not yet enumerated) | Web; new standalone desktop GPUs (not yet enumerated) | Web; new standalone desktop GPUs (not yet enumerated; public price list may cover catalog) | Web; new standalone desktop GPUs (not yet enumerated) |
| Contact channel | Public site help/contact; not needed for policy gate | Affiliate/webmaster link `advcake.com/lp/citilink/`; corporate `/about/corporate/`; feedback `/feedback-new/` (observed) | Public site contacts/feedback; legal index `/about/legal`; price list in footer | Public site contact |
| Terms/robots review date | 2026-12-19: robots saved; legal terms not reviewed (anti-bot challenge) | 2026-12-19: robots saved; agreement `/doc/agreement/` note retained; **policy override: risk accepted by owner** | 2026-12-19: robots saved; agreement `/about/legal/user_agreement` note retained; **policy override: risk accepted by owner** | 2026-12-19: robots saved; legal terms not reviewed (anti-bot challenge) |
| robots evidence | `evidence/2026-12-19/robots/dns-shop.txt`; `User-agent: *` present, allows `/`, disallows query URLs/search/cart/profile; sitemap declared | `evidence/2026-12-19/robots/citilink.txt`; no wildcard group in snapshot; Yandex/Googlebot/Applebot groups; sitemap declared | `evidence/2026-12-19/robots/regard.txt`; `User-agent: *` allows category pages/configurator, disallows query strings/cart/profile; sitemap declared | `evidence/2026-12-19/robots/onlinetrade.txt`; disallows query paths/search/cart/etc. |
| Permitted collection | Policy allowed, technically blocked unless authorized route | Policy allowed (owner) under polite limits | Policy allowed (owner) under polite limits | Policy allowed, technically blocked unless authorized route |
| Retention / republication / attribution | Bounded project storage; facts only | Bounded; factual prices/sellers/links; no copied photos/long descriptions; attribution to store | Bounded; factual prices/sellers/links; no copied photos/long descriptions; attribution to store | Bounded; facts only |
| Quota / daily request budget | Until authorized route exists: 0 requests | To be measured in capture spike; start ≤1 req/s, sequential, stop on 403/429 | To be measured in capture spike; start ≤1 req/s, sequential, stop on 403/429 | Until authorized route exists: 0 requests |
| Region selection | Unknown | City selection observed; record selected region explicitly | City selection observed; record selected region explicitly | Unknown |
| Stable item identifiers | Unknown | Unknown; inspect HTML/structured data during capture spike | Unknown; inspect HTML/price-list during capture spike | Unknown |
| Price definitions (regular/member/credit/tax/shipping) | Unknown | Regular vs member/credit lanes must be separated (unverified) | Regular vs member/credit lanes must be separated (unverified) | Unknown |
| Pagination / completeness semantics | Unknown | Unknown; inspect category traversal | Unknown; inspect category traversal / price list | Unknown |
| Expected cadence | Daily target; not agreed | Daily target; complete snapshot per scope | Daily target; complete snapshot per scope | Daily target; not agreed |
| Sample evidence | Homepage anti-bot challenge only; no product capture | Homepage HTML reachable; no product capture yet | Homepage HTML reachable; public price-list link advertised; not downloaded yet | Homepage anti-bot challenge only; no product capture |
| Feasibility gate result | Technically blocked without bypass | **Policy approved; proceed to onboarding/capture spike** | **Policy approved; proceed to onboarding/capture spike** | Technically blocked without bypass |
| Failure mode observed | Qrator `qauth` JS challenge on plain HTTP | Untested anti-bot/rate limits; page structure unknown | Untested anti-bot/rate limits; price-list terms/format not verified | Servicepipe JS challenge / captcha loader on plain HTTP |

## Feasibility matrix observations (per architecture Step 1 fields)

- **DNS:** `permission=policy_allowed_by_owner`, `automatable_without_bypass=No` (Qrator challenge), `seller_identifiable=unknown`, `region_identifiable=unknown`, `price_semantics_known=No`, `stable_item_key=unknown`, `enumeration_boundary=unknown`, `publication_allowed=policy allowed (facts)`, `daily_request_budget=0 until authorized route`, `overlap=unknown`, `failure_modes=QAUTH challenge`.
- **Citilink:** `permission=policy_allowed_by_owner`, `automatable_without_bypass=HTML reachable`, `seller_identifiable=unknown`, `region_identifiable=city selection observed (not verified)`, `price_semantics_known=No` (member/credit lanes plausible), `stable_item_key=unknown`, `enumeration_boundary=unknown`, `publication_allowed=policy allowed (facts)`, `daily_request_budget=measure in capture spike`, `overlap=unknown`, `failure_modes=untested anti-bot/rate limits`.
- **Regard:** `permission=policy_allowed_by_owner`, `automatable_without_bypass=HTML reachable`, `seller_identifiable=unknown`, `region_identifiable=city selection observed (not verified)`, `price_semantics_known=No`, `stable_item_key=unknown`, `enumeration_boundary=unknown`, `publication_allowed=policy allowed (facts)`, `daily_request_budget=measure in capture spike`, `overlap=unknown`, `failure_modes=untested anti-bot/rate limits`.
- **OnlineTrade:** `permission=policy_allowed_by_owner`, `automatable_without_bypass=No` (Servicepipe challenge), `seller_identifiable=unknown`, `region_identifiable=unknown`, `price_semantics_known=No`, `stable_item_key=unknown`, `enumeration_boundary=unknown`, `publication_allowed=unknown/policy allowed facts`, `daily_request_budget=0 until authorized route`, `overlap=unknown`, `failure_modes=Servicepipe challenge`.

## Acquisition leads (next actions)

1. **Regard:** inspect `/api/site/pricelist` format and update cadence, plus a public category page capture spike; record region and price lanes. Public price list advertised in footer: «Прайс-лист (4.5 Мб)», «Обновлен 19.12.26».
2. **Citilink:** inspect public category/product HTML/structured metadata; record region, seller identity, price lanes, pagination/completeness; start low-rate capture.
3. **Smaller RF retailers:** identify stores with public pages or YML/XML/CSV exports; two independently operated complete-snapshot sources with overlapping configurations are required by the product gate.
4. **DNS and OnlineTrade:** remain technically blocked without anti-bot bypass; revisit only if an authorized route or plain-HTML endpoint appears.
5. **Source onboarding deliverable (when a source is captured):** versioned descriptor, acquisition policy, synthetic or permitted fixtures, expected normalized rows, documented blind spots, known-good baseline, operational kill switch.

## Source gate conclusion

**Policy gate cleared (ADR 0003); technical onboarding in progress.** Citilink and Regard are approved public-page candidates and should be probed next at polite rate; DNS and OnlineTrade remain blocked by plain-HTTP anti-bot challenges with no bypass attempted. Zero offer rows have been accepted yet.
