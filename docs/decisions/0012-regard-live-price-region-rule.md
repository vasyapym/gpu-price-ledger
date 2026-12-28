# ADR 0012 — Regard live Moscow price-region rule and Dec 20 replay exception

- **Status:** Accepted (2026-12-20); replay guard amended 2026-12-28
- **Related:** `0009-step5-live-watchlist.md`, `0011-step5-recovery-and-commissioning.md`

## Decision

- Reviewed Regard live price-region evidence comes from the server-rendered `script#__NEXT_DATA__` state of the product page: `props.initialState.town.cookieTownId` must be `44`, `props.initialState.meta.schedule.cityId` must be `44`, and `townsHits` must contain exactly one entry with id `44`, name `Москва`, `country_id` `1`. Missing, duplicate, malformed or mismatched state keeps the `REGION_EVIDENCE_UNVERIFIED` hard quarantine.
- Verified rows use `regionEvidence: Москва` and `regionStatus: verified`; the same rule feeds capture inspection diagnostics. Existing reviewed pins, boundary digests, adapter/rules/catalog versions and provision digest are unchanged; the rule lives inside `regard@2.0.0` with offline tests for verified and mismatched state.
- One-time exception: the Dec 20 live interpretation 1, quarantined solely for `REGION_EVIDENCE_UNVERIFIED`, was replayed offline under the pinned boundary (interpretation 2) and approved by literal digest (publication 1, three observations). **Amended 2026-12-28:** that exception is closed and its guard removed ([ADR 0015](0015-source-releases-one-ledger-per-market.md)). In a live ledger, replaying any unpublished hold, rejection or quarantine under the same adapter build, rules and catalog versions is refused with `REVIEW_BUILD_CHANGED` ("replay of an unpublished hold/quarantine requires a reviewed build/rules change"). Only a reviewed change to one of the three opens a path. The replay and approval above remain history; the region rule stands.

## Why

Three retained Dec 20 live Regard product pages consistently carried town 44 `Москва` with schedule city 44. ADR 0009 had no rule because only a compact fixture existed, and a pinned build change cannot be applied to the enrolled ledger without a separate transition design (enrollment and ledger identity pins are immutable).

## Alternative and reopen

- Alternative: a new build/pin and enrollment transition. Rejected this round because it adds continuity/transition machinery without changing the price facts.
- Reopen if Regard changes the town/schedule state shape, adds another price-region selector, or a new reviewed build/pin is adopted.
- Not claimed: Citilink first baseline, two-source reliability, clean window, backup/restore, scheduler or public export.
