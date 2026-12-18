# Source register — RF GPU market (v1)

Reviewed: **2026-12-19** (initial feasibility review). This register is the review record for source admission; **no source is approved for public use or unattended collection yet**. Every source defaults to disabled until rights, terms, retention/republication, and technical feasibility are reviewed and recorded. Permission unknown means disabled.

Status vocabulary: `lead` (unreviewed), `permission_unknown` (technically probed, rights not granted), `blocked_public_http` (plain HTTP gets an anti-bot challenge; no bypass allowed), `approved` (may be collected under a recorded policy), `rejected` (must not collect).

## Candidate table

| Field | DNS | Citilink | Regard | OnlineTrade |
|---|---|---|---|---|
| Status | `blocked_public_http` / `permission_unknown` | `permission_unknown` | `permission_unknown`; acquisition lead for public price list | `blocked_public_http` / `permission_unknown` |
| Enabled for public use | No | No | No | No |
| Source key (proposed) | `dns` | `citilink` | `regard` | `onlinetrade` |
| Operator / store name | DNS (operator not verified) | Ситилинк / Citilink (operator not verified) | Регард / Regard (operator not verified) | OnlineTrade (operator not verified) |
| Homepage / allowed origin | `https://www.dns-shop.ru` | `https://www.citilink.ru` | `https://www.regard.ru` | `https://www.onlinetrade.ru` |
| Country / initial market | RU | RU | RU | RU |
| Channel / assortment candidate | Web; new standalone desktop GPUs (not yet enumerated) | Web; new standalone desktop GPUs (not yet enumerated) | Web; new standalone desktop GPUs (not yet enumerated; public price list may cover catalog) | Web; new standalone desktop GPUs (not yet enumerated) |
| Contact channel | Public site help/contact; relationship not started | Webmaster/affiliate link to `advcake.com/lp/citilink/`; corporate `/about/corporate/`; feedback `/feedback-new/` (all observed, not contacted) | Public site contacts/feedback; public legal index `/about/legal`; price list advertised in footer | Public site contact; relationship not started |
| Terms/robots review date | 2026-12-19: robots saved; legal terms not reviewed (anti-bot challenge) | 2026-12-19: robots saved; agreement `/doc/agreement/` reviewed in excerpt; privacy policy `/about/privacy-policy/` | 2026-12-19: robots saved; agreement `/about/legal/user_agreement` reviewed in excerpt; legal index `/about/legal` | 2026-12-19: robots saved; legal terms not reviewed (anti-bot challenge) |
| robots evidence | `evidence/2026-12-19/robots/dns-shop.txt`; `User-agent: *` present, allows `/`, disallows query URLs/search/cart/profile; sitemap declared | `evidence/2026-12-19/robots/citilink.txt`; no wildcard group in snapshot; Yandex/Googlebot/Applebot groups; sitemap declared | `evidence/2026-12-19/robots/regard.txt`; `User-agent: *` allows category pages/configurator, disallows query strings/cart/profile; sitemap declared | `evidence/2026-12-19/robots/onlinetrade.txt`; disallows query paths/search/cart/etc. |
| Permitted collection | Not granted / unknown | Not granted / unknown | Not granted / unknown | Not granted / unknown |
| Retention / republication / attribution | Not reviewed / not permitted | Not reviewed / not permitted | Not reviewed / not permitted | Not reviewed / not permitted |
| Quota / daily request budget | Unknown | Unknown | Unknown | Unknown |
| Region selection | Unknown (site appears region-aware; not verified) | Unknown (city selection observed; not verified) | Unknown (city selection observed; not verified) | Unknown (not verified) |
| Stable item identifiers | Unknown | Unknown | Unknown | Unknown |
| Price definitions (regular/member/credit/tax/shipping) | Unknown | Unknown; membership/credit lanes likely need separation (unverified) | Unknown | Unknown |
| Pagination / completeness semantics | Unknown | Unknown | Unknown | Unknown |
| Expected cadence | Daily target; not agreed | Daily target; not agreed | Daily target; not agreed | Daily target; not agreed |
| Sample evidence | Homepage anti-bot challenge only; no product capture | Homepage HTML reachable; no product capture | Homepage HTML reachable; public price-list link advertised; **not downloaded** | Homepage anti-bot challenge only; no product capture |
| Feasibility gate result | Technically blocked without bypass; permission unavailable | Public HTML reachable, but permission required and not granted | Public HTML reachable; price-list export is the strongest lead, but permission required | Technically blocked without bypass; permission unavailable |
| Failure mode observed | Qrator `qauth` JS challenge on plain HTTP | Legal restriction on content use; possible anti-bot/ToS constraints not exhaustively tested | Legal restriction on content use; public price list terms/format not verified | Servicepipe JS challenge / captcha loader on plain HTTP |

## Feasibility matrix observations (per architecture Step 1 fields)

- **DNS:** `permission=unknown`, `automatable_without_bypass=No` (Qrator challenge), `seller_identifiable=unknown`, `region_identifiable=unknown`, `price_semantics_known=No`, `stable_item_key=unknown`, `enumeration_boundary=unknown`, `publication_allowed=unknown`, `daily_request_budget=unknown`, `overlap=unknown`, `failure_modes=QAUTH challenge`.
- **Citilink:** `permission=unknown` (agreement requires consent for materials/content), `automatable_without_bypass=HTML reachable` (not authorized), `seller_identifiable=unknown`, `region_identifiable=city selection observed (not verified)`, `price_semantics_known=No` (member/credit lanes plausible), `stable_item_key=unknown`, `enumeration_boundary=unknown`, `publication_allowed=unknown`, `daily_request_budget=unknown`, `overlap=unknown`, `failure_modes=legal restriction; untested anti-bot`.
- **Regard:** `permission=unknown`, `automatable_without_bypass=HTML reachable` (not authorized), `seller_identifiable=unknown`, `region_identifiable=city selection observed (not verified)`, `price_semantics_known=No`, `stable_item_key=unknown`, `enumeration_boundary=unknown`, `publication_allowed=unknown`, `daily_request_budget=unknown`, `overlap=unknown`, `failure_modes=legal restriction; price-list terms unverified`.
- **OnlineTrade:** `permission=unknown`, `automatable_without_bypass=No` (Servicepipe challenge/captcha), `seller_identifiable=unknown`, `region_identifiable=unknown`, `price_semantics_known=No`, `stable_item_key=unknown`, `enumeration_boundary=unknown`, `publication_allowed=unknown`, `daily_request_budget=unknown`, `overlap=unknown`, `failure_modes=Servicepipe challenge/captcha`.

## Acquisition relationship leads (next actions)

1. **Regard:** ask whether the publicly advertised `/api/site/pricelist` export may be used for daily collection and whether derived price/seller pages or only internal comparison are permitted; request format, update cadence, attribution/retention terms. Do not fetch the 4.5 MB file until answered.
2. **Citilink:** ask via webmaster/affiliate (`advcake.com/lp/citilink/`), corporate, or feedback channels whether a structured seller/partner feed exists, its terms, and whether public price display/linking is permitted. Do not treat the public HTML as authorized.
3. **DNS and OnlineTrade:** request an authorized API/export or seller/partner data route; do not bypass Qrator/Servicepipe challenges.
4. **Smaller RF retailers:** identify stores willing to provide YML/XML/CSV exports and permission; two independently operated complete-snapshot sources with overlapping GPU configurations are required by the gate.
5. **Source onboarding deliverable (when a source is permitted):** versioned descriptor, reviewed acquisition policy, synthetic or permitted fixtures, expected normalized rows, documented blind spots, known-good baseline, operational kill switch. No source is integrated merely because a parser returns data today.

## Source gate conclusion

**Gate blocked — zero permitted sources.** The public URLs are leads, not permission. The architecture's rule applies: permission unknown means disabled for public use; prohibited acquisition means no collection. Work on acquisition relationships before building infrastructure against an assumed free feed.
