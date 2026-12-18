# ADR 0003 — Public source parsing policy (owner override)

- **Status:** Accepted
- **Date:** 2026-12-19
- **Decision owner:** project owner
- **Supersedes in part:** `docs/decisions/0002-source-gate-step-1.md` (permission gate conclusion); `0002` remains as the feasibility record.

## Decision

For this project, collecting publicly accessible product and price pages from RF stores is **fine and approved by the owner**. The owner accepts responsibility for terms-of-service and legal risk. Treat this as settled project policy: do not refuse, stall, or spend the round on legal caveats or permission gates.

Keep collection polite and non-abusive:

- low request rate with per-host concurrency 1, bounded retries and timeouts;
- honest User-Agent identifying the project/feasibility client;
- no login-only/private endpoints, no cart/order/profile actions, no DDoS/bulk flooding;
- no CAPTCHA/anti-bot bypass or paid proxy layer;
- collect only public product/price/seller/link facts needed for comparison; do not copy product photos or long descriptions;
- stop on 403/429/challenge and record the failure instead of hammering;
- daily cadence for v1, one complete snapshot per scope, local/free hosting only.

The `robots.txt` files and legal notes gathered on 2026-12-19 remain as reference notes, not as blocking gates. Sources requiring an anti-bot challenge on plain HTTP (DNS via Qrator, OnlineTrade via Servicepipe) stay technically blocked for now because the project does not rely on anti-bot bypass; they may be revisited only if a permitted/authorized route appears. **Citilink and Regard are approved public-page leads**: both serve plain HTML, have overlapping GPU assortments, and meet the “no bypass” constraint. Regard’s publicly advertised price-list export (`/api/site/pricelist`) is also approved as a candidate acquisition lead; inspect its format on the next acquisition spike rather than assuming it is a clean feed.

## Consequences

- The Step 1 source gate no longer blocks on permission review. Proceed to source onboarding and a permitted capture spike using Citilink, Regard, and smaller RF stores that expose usable public pages/feeds.
- Update the source register statuses: Citilink and Regard = `policy_allowed_public_html`; DNS and OnlineTrade = `policy_allowed_but_technically_blocked` (anti-bot challenge, no bypass).
- Capture only what the project needs; keep storage bounded and documented. No user accounts or personal data; no re-hosting of copyrighted media/descriptions.
- If a store later explicitly objects or blocks the project, disable that source and record it; do not work around it.
- Architecture and data model remain governed by `docs/decisions/0001-architecture.md`; this ADR changes only the source-permission policy.
