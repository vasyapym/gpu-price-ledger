# ADR 0013 — US online market, sparse coverage and paired sheet

- **Status:** Accepted (2026-12-20); amended by 0015

## Decision

- Two independently pinned deployments selected by `GPU_LEDGER_MARKET`: `ru-moscow` (unchanged) and `us-online` (US, region null, `United States`, `America/New_York`, `en-US`, `web`, USD, trust class B, `US-online` region token). Each has its own empty Neon database, live identity, enrollment and private evidence root; RF golden inputs/digests and behavior are unchanged.
- US revision `us-1`, policy/boundary v1, builds `sourceKey@1.0.0`, contexts `sourceKey-us-online-v1`. Four one-page scopes cover three boards/two configurations: `beachaudio`/`hssl` share MSI `G506T-16V2CBP`; `staples` carries PNY `VCG50608DFXPB1-O`; `asus-eshop-us` carries `PRIME-RTX5060-O8G`. Per-origin safety stays six reservations per Moscow date.
- `/gpu-price-ledger/` is one static no-JS sheet from typed accepted live projections (US first, Moscow second, independent datelines, exact amount links, tax lanes, gaps, one UTC imprint). Export/sync requires `DATABASE_URL` and explicit `GPU_LEDGER_OTHER_DATABASE_URL`; invalid counterpart fails before writing. `page:public` writes local output; `page:sync` is explicit no-traffic resync; publication commands refresh automatically (footer-only no-op, path-only commit/push). Run publication writers and portfolio sync sequentially; the advisory lock is database-local.
- Adding/changing US membership or a pinned contract needs a new reviewed deployment decision; never mutate the populated ledger or append a fifth scope in place.

## Commissioning exception and first outcomes

- The orchestrator bound live US ledger `547a0244-9aea-41e5-94f7-fa23bbbeb5ee` on 2026-12-20 before the literal pin freeze and before PCNation's after-rollover opportunity; no PCNation traffic occurred. The Creative close ratified the existing identity post-binding with zero digest/fixture change and required authoritative literals committed before approvals. The true sequence is recorded here, not backdated.
- Dec 20 US collection held three baselines; interpretations 1–3 were approved by literal digest (publications 1–3, verified 18:42Z): Beach Audio/HSSL MSI `$962.02`/`$967.88` tax excluded; Staples PNY `$461.29` tax unknown; shipping null all. ASUS failed `CONNECT` before HTTP and remains an unpriced gap. The sheet has six offers; RF publication 1 is unchanged.

## Why, alternative and reopen

Separate deployments keep provisioning and evidence boundaries explicit without rewriting RF history; a sparse union avoids invented positions. Rejected: multi-revision database or marketplace table — membership evolution/replay is later work. Reopen if membership changes, evolution replaces isolation, or a contract needs replay.

## Not claimed

Step 5 OPEN: US future collection, ASUS first baseline, later days, RF Citilink gate, restore rehearsal, scheduling, reliability and Step 6 exporter-wide acceptance remain unestablished.
