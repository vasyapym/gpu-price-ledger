# State

## Product

Daily, provenance-backed GPU comparisons, RF first. The working comparison is a curated Moscow watchlist, not nationwide coverage.

## Now

**Step 5 OPEN — live commissioning.** The daily ledger, live worker, coverage views and recovery tooling are implemented. Engineering acceptance is not evidence of successful collection, publication, reliability or restore.

Open round: none.

## Last round

**R3 · Foreground collector** — `npm run daily -- collect --live` and explicit `retry --live --run-id` now share a 15 s client-side deadline for ordinary writer SQL (both raw and Kysely paths), poison and boundedly dispose a timed-out session, preserve missing-commit-ack versus known-rejection and confirmed-commit semantics, emit sanitized phase lines on stderr, and check the reviewed provision digest before dispatch. The runbook is a short ordinary-day hierarchy; offline tests cover the boundaries. No live wake, collection, publication, reliability or rehearsal is claimed.

## Last observed

As of 2026-12-20 16:25 MSK (operator observation, not a live status feed): Neon was provisioned, the private evidence root bound, and both Moscow scopes enrolled for `[2026-12-19, 2026-12-26)`. On Dec 19 Citilink returned 429 and Regard timed out; no facts were retained. On Dec 20 an ordinary collect was stopped after 42m31s without a result (stall cause unlocated); a later 16:24–16:25 MSK off-VPN foreground `collect --live` finished in ~79 s with visible phases: Regard retained 3 live captures (interpretation 1 quarantined `REGION_EVIDENCE_UNVERIFIED`), Citilink returned HTTP_429 with cooldown until window close. No publication or observation; manual foreground operation; no scheduler installed.

The portfolio now carries a manual, source-rendered Moscow price sheet at `/gpu-price-ledger/`; an exporter and Step 6 automated public-static delivery are not implemented.

## Owed

- **Acquisition:** retain a publishable capture. Regard's Dec 20 live captures are quarantined; Citilink returned HTTP 429. Before any next authorized day recheck VPN off, ledger status, enrollment, Moscow window, cooldown and origin stops; an ordinary commissioned-day invocation is `D collect --live` once. The reviewed quota and cooldown policy stands; no backfill to erase a miss. [Operations](operations.md)
- **Source trust:** inspect the first retained Citilink candidate and approve only on verified semantics; Regard publication needs reviewed price-region evidence and its Dec 20 captures stay quarantined. Neither approval was established. [Register](sources/register.md)
- **Recovery:** restore not rehearsed (exit 4; PostgreSQL 18 dump/restore clients unavailable at handoff). Require a genuine successful rehearsal. Separately, no Neon backup yet; settle private destination, independent recovery copy, acceptable loss and retention. [Recovery](recovery.md)
- **Commissioning:** verify provider, TLS, connection/session and operating conditions; decide scheduling. Report the fixed first seven dates, a later clean window and rolling target separately. No two-source reliability sign-off while the source gate is unresolved. Next: review Regard's quarantined live captures/region evidence offline; a later authorized enrolled day may run one ordinary `collect --live` after resumption checks, without external warming. [Operations](operations.md)

These are independent gates, not instructions to perform live work. A collection can succeed without a publication; a publication does not prove a reliable study.
