# ADR 0002 — Step 1 source gate: RF GPU market feasibility spike

- **Status:** Accepted as feasibility record; **permission-policy conclusion superseded by ADR 0003** (public-page parsing approved by owner). Technical blocks for DNS/OnlineTrade remain.
- **Date:** 2026-12-19
- **Decision owner:** project owner/orchestrator under adopted architecture `docs/decisions/0001-architecture.md`
- **Related:** `docs/sources/register.md`, `docs/sources/evidence/2026-12-19-source-probe.md`, `docs/sources/evidence/2026-12-19/robots/`

## Context

The adopted architecture (snapshot ledger) says the source feasibility gate comes before infrastructure work. Step 1's exit condition is: *can explain how two candidate sources might be operated daily at zero subscription cost*; if not, work on acquisition relationships rather than infrastructure. Sources are to be pursued in order: authorized API/export, documented structured feed, permitted public structured metadata, narrowly scoped semantic HTML. No private endpoints, login automation, CAPTCHA workarounds, paid proxies, or headless-browser dependency. Permission unknown means disabled for public use; prohibited acquisition means no collection.

User constraints for v1: Russia (RF) first; prices and sellers by country (country, store/seller, link visible); daily first-iteration cadence; zero budget/free tiers/local only; senior technologies preferred; avoid fragile scraping.

## Findings (2026-12-19)

- **DNS (`dns-shop.ru`):** plain HTTP homepage receives a **Qrator QAUTH JavaScript challenge**, not the storefront. `robots.txt` is public and saved; disallows query/search/cart/profile paths and declares a sitemap. Legal terms were not reviewable through the challenged response; permission unknown. Bypassing the challenge (headless browser/JS) is disallowed by the architecture for a foundational dependency, so this is **blocked** without an authorized route.
- **OnlineTrade (`onlinetrade.ru`):** plain HTTP homepage receives a **Servicepipe JavaScript challenge/captcha loader**, not the storefront. `robots.txt` saved; permission unknown. **Blocked** without an authorized route.
- **Citilink (`citilink.ru`):** homepage HTML is reachable by a normal HTTP client (recorded as technical reachability, not authorization). `robots.txt` saved (no wildcard group in snapshot; Yandex/Googlebot/Applebot groups; sitemap declared). User agreement `/doc/agreement/` (linked as `/about/agreement/`) states in §5.2 that use of site materials/content is permitted only with the rightsholder's consent, and §5.1 states the agreement is not a license agreement and grants no IP rights. Affiliate/webmaster link `advcake.com/lp/citilink/` and corporate `/about/corporate/` observed as possible permission routes. **Permission unknown → disabled.**
- **Regard (`regard.ru`):** homepage HTML reachable (technical only). `robots.txt` saved (`User-agent: *` allows category/configurator pages, disallows query strings/cart/profile; sitemap declared). User agreement `/about/legal/user_agreement` limits use to a simple revocable license of the Site for its intended purpose; content/IP use requires Administration permission. Footer publicly advertises a price list: «Прайс-лист (4.5 Мб)» at `/api/site/pricelist`, «Обновлен 19.12.26». It was **not downloaded** pending permission/terms review; this is the strongest acquisition lead. **Permission unknown → disabled.**

No offer/price/product payload was captured. The only captured artifacts are public `robots.txt` snapshots and probe notes. No product row exists; zero live sources approved.

## Decision

1. **Do not pass the source gate yet.** No public HTML collector will be built against DNS, Citilink, Regard, or OnlineTrade; no source is enabled.
2. **Do not build infrastructure against an assumed free production feed.** The next work is acquisition relationships and permission review (Step 1 remains open until at least two permitted independent RF sources are confirmed).
3. **Keep the architecture's fallback path available:** a fixture-backed vertical slice (Step 2) with a synthetic feed can proceed independently of source permission, but its fixtures must never be mixed with live market statistics and it cannot be presented as live coverage.
4. **Do not download or republish Regard's price list** or any source content until permission/terms are recorded in the source register.

## Feasibility gate scorecard

| Criterion (architecture gate) | Status |
|---|---|
| Two permitted independently operated RF sources with overlapping configurations | **Not met — zero permitted sources** |
| Stable seller/listing identity, working links | Unverified (no approved source) |
| Complete-snapshot collection boundary known | Unverified |
| One week of observed daily change/failure checks | Not started (requires permitted capture) |
| Zero subscription cost plausible | Unknown until source permission/quotas confirmed; free-tier/local-only constraint remains |
| No continual bypasses required | Met by design: blocked sources are not bypassed; allowed routes are authorized API/export/feed or permissioned pages |

## Consequences and next actions

- **Immediate (owner/orchestrator):** contact the candidate stores' partnership/webmaster/legal channels and request permission plus format/terms/update cadence; record responses and permission decisions in `docs/sources/register.md`.
  - Regard: ask about `/api/site/pricelist` permission, format, update cadence, attribution/retention/republication limits.
  - Citilink: ask via `advcake.com/lp/citilink/`, corporate, or feedback channels for a structured partner feed and display/republication terms.
  - DNS and OnlineTrade: ask for an authorized API/export; do not attempt anti-bot bypass.
  - Identify smaller RF retailers willing to share YML/XML/CSV exports.
- **If a permitted source is obtained:** complete the source onboarding deliverable (descriptor, policy, fixtures, expected rows, blind spots, baseline, kill switch) before any collector runs daily.
- **If relationships remain blocked:** report coverage as blocked, not solved; keep the fixture-backed demo, curated catalog, and authorized manual imports usable; consider whether another permitted market/source can satisfy the two-source gate before investing in infrastructure.
- **Revision trigger:** any source permission decision, change in terms/robots, or new authorized feed format requires updating this ADR/source register and re-running the gate.

## Evidence hashes / artifacts

- Robots snapshots: `docs/sources/evidence/2026-12-19/robots/{dns-shop,citilink,regard,onlinetrade}.txt`
- Probe narrative: `docs/sources/evidence/2026-12-19-source-probe.md`
- Register: `docs/sources/register.md`
- Architecture decision: `docs/decisions/0001-architecture.md`
