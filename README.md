# GPU Price Ledger

Long-term GPU price, seller/where-to-buy, and market-demand aggregator. The first market is Russia (RF); the design is intended to grow to multiple countries and heterogeneous sources with explicit provenance and trust.

## Current status

- **Architecture:** adopted option B — snapshot ledger. See `docs/decisions/0001-architecture.md`.
- **Delivery step 1 (source gate):** feasibility spike complete. Owner policy ADR 0003 approves polite public-page parsing; Citilink and Regard are approved public-HTML leads for onboarding, while DNS and OnlineTrade remain technically blocked by anti-bot challenges (no bypass). See `docs/decisions/0002-source-gate-step-1.md`, `docs/decisions/0003-public-source-policy.md`, and `docs/sources/register.md`.
- **Coverage:** policy gate cleared; onboarding/capture spike pending. No product/price content captured yet. Candidate leads and probes are recorded in `docs/sources/`.

## Repository layout

- `docs/decisions/` — architecture and other ADRs.
- `docs/sources/` — source register, permission review notes, and probe evidence.
- `docs/sources/evidence/2026-12-19/` — read-only feasibility probe evidence (public robots.txt snapshots and probe log).

## Next gate

Acquisition relationships and permission review: obtain two permitted, independently operated RF sources with overlapping GPU configurations and complete-snapshot semantics. Until then, do not build collectors around assumed free production feeds; a fixture-backed vertical slice can proceed separately.
