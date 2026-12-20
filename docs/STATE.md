# State

## Product

Daily, provenance-backed GPU comparisons, RF first. The working comparison is a curated Moscow watchlist, not nationwide coverage.

## Now

**Step 5 OPEN — live commissioning.** The daily ledger, live worker, coverage views and recovery tooling are implemented. Engineering acceptance is not evidence of successful collection, publication, reliability or restore.

Open round: none.

## Last round

**R3 · Foreground collector** — `npm run daily -- collect --live` and explicit `retry --live --run-id` now share a 15 s client-side deadline for ordinary writer SQL (both raw and Kysely paths), poison and boundedly dispose a timed-out session, preserve missing-commit-ack versus known-rejection and confirmed-commit semantics, emit sanitized phase lines on stderr, and check the reviewed provision digest before dispatch. The runbook is a short ordinary-day hierarchy; offline tests cover the boundaries. No live wake, collection, publication, reliability or rehearsal is claimed.

## Last observed

As of 2026-12-20 16:43 MSK (operator observation, not a live status feed): Neon provisioned, evidence root bound, both Moscow scopes enrolled for `[2026-12-19, 2026-12-26)`. Dec 19: Citilink 429, Regard timeouts; no facts retained. Dec 20: an ordinary collect was stopped after 42m31s without a result (stall cause unlocated); a later 16:24–16:25 off-VPN foreground `collect --live` finished in ~79 s with visible phases: Regard retained 3 live captures, Citilink HTTP_429 (cooldown to window close); an owner-approved cooldown-override retry (run 6) also returned HTTP_429. Under the reviewed Moscow town rule (ADR 0012), interpretation 1 was replayed offline and approved (publication 1): Regard published 3 fresh board observations for Dec 20 (51,990 / 119,990 / 219,990 RUB); Citilink remains unpublished. Manual foreground operation; no scheduler.

The portfolio sheet at `/gpu-price-ledger/` renders the Dec 20 Regard publication via `npm run page:public` (3 prices, Citilink gaps) and publication-producing live commands refresh the sibling portfolio sheet automatically when present; no scheduler or Step 6 acceptance is claimed.

## Owed

- **Acquisition:** establish Citilink retained captures and continue both sources daily. Regard published its first live Moscow baseline (3 boards) on Dec 20; Citilink returned HTTP 429. Before any next authorized day recheck VPN off, status, enrollment, Moscow window, cooldown and origin stops; one `D collect --live`. Reviewed quota/cooldown stands; no backfill. [Operations](operations.md)
- **Source trust:** inspect the first retained Citilink candidate and approve only on verified semantics; Regard's reviewed Moscow town rule and first baseline are established (ADR 0012). Two-source sign-off still waits on Citilink. [Register](sources/register.md)
- **Recovery:** restore not rehearsed (exit 4; PostgreSQL 18 dump/restore clients unavailable at handoff). Require a genuine successful rehearsal. Separately, no Neon backup yet; settle private destination, independent recovery copy, acceptable loss and retention. [Recovery](recovery.md)
- **Commissioning:** verify provider, TLS, connection/session and operating conditions; decide scheduling. Report the fixed first seven dates, a later clean window and rolling target separately. No two-source reliability sign-off while the source gate is unresolved. Next: Citilink first live capture/review; continue enrolled days `[2026-12-19, 2026-12-26)` with one ordinary `collect --live` per authorized day after resumption checks, without external warming; scheduling decision remains open. [Operations](operations.md)

These are independent gates, not instructions to perform live work. A collection can succeed without a publication; a publication does not prove a reliable study.
