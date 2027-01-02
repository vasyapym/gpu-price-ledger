# Source register
The code is the register. This page keeps only the policy, the refusals and the evidence links that code does not show.
- The list of sources, in lock and sheet order: `src/sources/registry.ts`. Pinned contracts: `src/sources/sources.lock.json`.
- One store's products, URLs, reading rules, `release` and `status`: `src/sources/KEY/source.ts`, with fields defined in `src/sources/define.ts`. Boards: `data/catalog.json`. Markets: `src/markets.ts`.
- Practical site and transport notes: [technology-notes](../technology-notes.md). What has been observed live: [STATE](../STATE.md). Procedures: [operations](../operations.md) and [recovery](../recovery.md).
## Owner policy
[ADR 0003](../decisions/0003-public-source-policy.md), extended to US public retail pages by [ADR 0013](../decisions/0013-us-online-market-and-sparse-coverage.md), allows collecting public product and price pages within polite limits: a low rate, an honest project user agent, no login or private endpoint, no CAPTCHA or anti-bot bypass, and a stop on 403 or 429. The owner accepts terms-of-service and legal risk; `robots.txt` and legal notes are evidence, not blocking gates. If a store objects or blocks the project, disable it and record that. Permission to collect is not permission to publish, and neither is a reliability claim.
## Admission and review
- Admit a store only if its public page serves the exact manufacturer part number, the price and the stock state without a challenge. Record a refused candidate below with the reason.
- Add its `source.ts`, fixtures and one registry entry, then run `npm run source:lock`. The shared tests must read the expected values, reject a wrong part number and report an issue on an empty or challenge page. An ordinary US page uses `productPage`.
- Fixtures prove a decoder, not live eligibility. A first live result needs inspection of the retained evidence and a digest-bound `approve` or `reject` with actor and reason. Changed or stale holds are not forced. Past observations keep their original verification times; later enrollments and corrections are prospective only.
## Not admitted
- DNS and OnlineTrade: anti-bot challenges (`Qrator`, `Servicepipe`); rate 0, no bypass. Quill: not independent of Staples.
- Regard's `/api/site/pricelist` returned 403 and is unused. Its Moscow price-region rule is [ADR 0012](../decisions/0012-regard-live-price-region-rule.md).
- Evidence: [2026-12-19 probe](evidence/2026-12-19-source-probe.md), [capture spike](evidence/2026-12-19-capture-spike.md), `evidence/2026-12-19/robots/`.
