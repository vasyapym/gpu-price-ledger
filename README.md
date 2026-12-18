# GPU Price Ledger

Long-term GPU price, seller/where-to-buy, and market-demand aggregator. The first market is Russia (RF); the design is intended to grow to multiple countries and heterogeneous sources with explicit provenance and trust.

## Current status

- **Architecture:** adopted option B — snapshot ledger. See `docs/decisions/0001-architecture.md`.
- **Delivery step 1 (source gate):** policy approved (ADR 0003) and capture spike complete (ADR 0004). Citilink and Regard are approved public-HTML sources for a **v1 curated watchlist of exact boards** (3 overlapping MPNs found). DNS and OnlineTrade remain technically blocked by anti-bot challenges (no bypass). Regard's `/api/site/pricelist` returned 403 and is not used.
- **Coverage:** 3 exact-board watchlist overlaps captured across Citilink and Regard; regions currently differ (Citilink SPb default, Regard Moscow default) and must be aligned before public comparison. Synthetic fixtures and expected normalized rows are in `fixtures/sources/`.

## Repository layout

- `docs/decisions/` — architecture and other ADRs.
- `docs/sources/` — source register, permission review notes, and probe evidence.
- `docs/sources/evidence/2026-12-19/` — read-only feasibility probe evidence (public robots.txt snapshots and probe log).

## Next gate

Acquisition relationships and permission review: obtain two permitted, independently operated RF sources with overlapping GPU configurations and complete-snapshot semantics. Until then, do not build collectors around assumed free production feeds; a fixture-backed vertical slice can proceed separately.
