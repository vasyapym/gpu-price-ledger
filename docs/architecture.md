# Architecture

A price is a claim made by a source, in a place, at a time, about a particular item and seller. The ledger preserves how we got from that claim to a comparison. It must be possible to correct the interpretation without pretending the source was observed again.

This is a map of the working system. [State](STATE.md) records what has actually been commissioned. Paths below are relative to the repository root; bare domain filenames are under `src/domain/`.

## Find a change

| If the question is… | Start here | Do not mistake it for… |
| --- | --- | --- |
| Are these the same product or seller? | Identity and scope | A price-normalization problem |
| Can we obtain and understand this page? | Acquisition and interpretation | Approval to publish |
| Can this attempt replace the visible snapshot? | Calendar and publication | A transport success |
| Why is this offer absent or this date a gap? | Reads and delivery | A reason to edit historical observations |
| Can a machine run or recover this ledger? | Isolation and recovery | A successful fixture test |
| Why did we choose this boundary? | Why these choices | Current commissioning status |

## Shape

A strict TypeScript modular monolith, separately runnable jobs and HTTP reads, SQL-first PostgreSQL migrations, Kysely queries and a private evidence store. One operator can run a daily job without keeping a server alive. The database is durable; the web process is not the ledger. No queue, event platform or second mutable current-offers database.

The first comparison was a curated Moscow desktop-GPU overlap, not a census of Russia; US and Moscow now share one codebase as independent pinned deployments. Regional price authority is a source-specific fact, and daily publication is not uptime. New markets add reviewed descriptors; a delta-only source needs different completeness semantics, not a flag pretending it supplied a snapshot.

Follow a price in this order:

    declared scope and intended date
        → acquisition attempt → capture and evidence
        → interpretation → identified claims
        → acceptance of a complete snapshot → publication
        → eligible offers at read time

This is a conceptual path, not an assertion that every stage has exactly one row or one predecessor. Retries, corrections and replay are why the distinctions matter.

Failure, quarantine, rejection and a missing date are meaningful outcomes. The chain does not guarantee a publication. Coverage explains the gaps independently of the shopping page.

## Identity and scope

A GPU family, a configuration and a physical board are different identities. So are the source, seller and listing. Do not merge configurations with different memory or promote a configuration-only match to an exact board. Preserve original identifiers and the history needed to interpret reused keys. Compare prices only in the appropriate market, condition and eligibility lane. Missing is not sold; demand proxies must be named as proxies.

Start at `identity.ts`, `catalog.ts` and `registry.ts` for identity, `money.ts` for amounts, and `db/migrations/0001_init.sql` for persisted relationships. The reviewed live boundary starts at `reviewed-config.ts` (`loadReviewedConfig`, closed `ru-moscow`/`us-online` descriptors and pins): RF uses `watchlist-v1.json` + `catalog/watchlist-v1.json`, US the `*-us-v1.json` pair; `GPU_LEDGER_MARKET` selects one. See `tests/identity.test.ts`, `tests/us-reviewed-config.test.ts` and `tests/watchlist-compare.test.ts`.

**Change boundary:** adding another board to a reviewed acquisition scope is not necessarily the same change as adding a catalog identity. Find out which one the request actually requires before editing either.

## Acquisition and interpretation

Source feasibility, allowed collection, successful transport, correct interpretation and permission to publish are separate questions. Prefer stable structured facts. Store-specific meaning belongs in the source adapter, not in a shopping query. Keep the saved-page path distinct from the stricter live path. A fixture proving a decoder is not evidence of a live region or a reviewed baseline.

- Source rules and evidence: [register](sources/register.md), [public-source policy](decisions/0003-public-source-policy.md) and [ADR 0013](decisions/0013-us-online-market-and-sparse-coverage.md), source adapters under `src/sources/` and `us-routes.ts`.
- Live collection and transport: `scripts/daily.ts` → `daily-collect.ts` (`collectDailyCurrentDay`, `retryFailedDailyRun`); transport boundary in `native-acquisition.ts` (`fetchBounded`, `createLiveAcquisition`). Check `tests/live-transport.test.ts`.
- Evidence and interpretation: `live-evidence.ts`, `interpretation.ts` (`stageInterpretationTx`), `watchlist-gate.ts` (`evaluateDailyGateTx`). Check `tests/live-evidence.test.ts`, `tests/regard-adapter.test.ts` and `tests/citilink-adapter.test.ts`.

Evidence has identity, provenance and retention constraints. Replaying retained evidence changes what we understand, not when we observed it. The relational history and the private bodies have different lifetimes; a database dump alone is not an evidence backup.

**Change boundary:** a new decoder must establish what the evidence means. It must not decide that missing region authority is acceptable, silently widen a reviewed scope, or make an HTTP success sufficient for publication.

## Calendar and publication

Enrollment declares the intended collection dates. Evaluate the market calendar in its own zone, not the machine's local date. A slot is not an attempt, an attempt is not a publication, and a retry is not a new date. Respect the reviewed per-origin safety state across invocations. A change to reviewed policy is an explicit versioned decision, not an operator shortcut.

One coordinated writer uses a direct PostgreSQL session; the independent disable control must remain usable while a writer is busy. A complete snapshot means completion of its declared boundary. Do not expose a partly replaced assortment. Keep review bound to the actual interpretation and its digest, and protect replacement against intervening publication changes.

- Calendar and durable state: `daily-calendar.ts`, `daily-ledger.ts` (`provisionReviewedLedger`, `enrollSources`, `disableSourceStandalone`, `reviewedOriginForSource`), `reviewed-origins.ts`, migrations `db/migrations/0002_daily_ledger.sql` and `db/migrations/0003_live_watchlist.sql`.
- Coordination and decisions: `writer-session.ts` (`runWithWriterSession`), `daily-review.ts` (`inspectInterpretation`, `reviewInterpretation`), `publication.ts` (`publishTx`). Check `tests/daily-ledger.test.ts`.
- Saved and synthetic ingestion: `source-ingest.ts`, `ingest.ts`; fixture composition in `scripts/lib/fixture-serve.ts` and `scripts/lib/watchlist-ingest.ts`. Check `tests/regard-ingest.test.ts` and `tests/vertical.test.ts`.

**Change boundary:** changing the meaning of a scheduled date affects historical measurement as well as future collection. Changing review or replacement semantics affects auditability as well as what appears on the shopping page.

## Reads and delivery

The shopping view selects eligible claims from accepted snapshots, not the last attempted run. Preserve scope, comparison grain, observation time and freshness. An offer may cease to be eligible without deleting its history. Operator reliability asks a different question: what happened on the dates we intended to cover? A successful status read is not a successful study.

- Shopping eligibility and presentation: `query.ts` (`getOffers`, `loadShoppingProjection`, `currentSnapshotAt`), `render.ts`.
- Operator coverage and reasons: `daily-facts.ts` (`loadDailyFacts`), `operation-coverage.ts` (`getOperationCoverage`, `readOperationProjection`), `render-coverage.ts` (`renderCoveragePage`); field meanings in [0010](decisions/0010-step5-coverage-and-reliability.md), “Operational field dictionary”.
- HTTP and read isolation: `src/http.ts`, `read-context.ts`, `read-snapshot.ts`. Check `tests/coverage-http.test.ts` and `tests/operation-coverage.test.ts`.

HTTP is read-only; the operator surface is not a public export schema. The public sheet at `/gpu-price-ledger/` is presentation only from typed accepted projections (`market-projection.ts`, `combined-sheet.ts`, `production-sheet.ts`, `two-market-sheet.ts`): `page:manual` renders the empty notice; `page:public` reads both selected ledgers (`DATABASE_URL` + explicit `GPU_LEDGER_OTHER_DATABASE_URL`) into independent historical editions and writes local paired HTML; `page:sync`/publication commands refresh the tracked portfolio path (footer-only no-op, paired failure fails closed). Preserve provenance, freshness, gaps and conservative delivery; see [0010](decisions/0010-step5-coverage-and-reliability.md) and [0013](decisions/0013-us-online-market-and-sparse-coverage.md).

**Change boundary:** presentation may explain an eligibility or reliability result; it must not independently reimplement the decision. A new public surface should consume the intended projection rather than expose operator internals.

## Isolation and recovery

Fixture time and simulation are not operational time. Demonstrations and ordinary tests use disposable databases. Operational entry points require explicit targets and the appropriate identity and profile. Do not relax those checks to make an example easier to run.

- Composition: `profile-guard.ts` (`getLedgerIdentity`, `assertLedgerProfile`), `scripts/lib/embedded-db.ts`, `tests/clocks-isolation.test.ts`.
- Schema and migration entry point: `db/migrations/`, `src/db/migrate.ts`, `scripts/cli.ts`, `tests/migration-cli.test.ts`.
- Checkpoint and restore proof: `scripts/lib/logical-backup.ts`, `scripts/restore-rehearsal.ts`, `tests/operations-recovery.test.ts`. Component tests are not a restore. Follow [recovery](recovery.md).

**Change boundary:** when a new state becomes necessary to reproduce a published result, ask where it persists, how it is retained and what would demonstrate its recovery. A migration alone may not be the whole change.

## Why these choices

Read by question, not number. An ADR can contain an enduring decision, a proposed design and observations made at its implementation gate. Those have different lifetimes. Its “next”, “not run” and verification statements are not today's operator state. Later explicit decisions supersede earlier ones within their scope.

- Why a snapshot ledger rather than an importer or an event platform? [0001](decisions/0001-architecture.md), especially “One-way parts” and “What would reopen this decision”. Its proposed delivery path is not a list of implemented features.
- Which sources were feasible? [0002](decisions/0002-source-gate-step-1.md) → [0003](decisions/0003-public-source-policy.md) supersedes the permission conclusion → [0004](decisions/0004-source-onboarding-step-1b.md) records actual onboarding evidence.
- How did the comparison acquire its semantics? [0005](decisions/0005-step2-walking-vertical-slice.md) slice, [0006](decisions/0006-step3-regard-real-adapter.md) evidence and replay, [0007](decisions/0007-step4-second-source-common-scope.md) common scope and comparison lanes.
- Why these operational boundaries? [0008](decisions/0008-step5-daily-ledger.md) calendar and review, [0009](decisions/0009-step5-live-watchlist.md) live source gates, [0010](decisions/0010-step5-coverage-and-reliability.md) reliability and public contract, [0011](decisions/0011-step5-recovery-and-commissioning.md) recovery design, [0013](decisions/0013-us-online-market-and-sparse-coverage.md) two-market deployment.

For procedures use [operations](operations.md) and [recovery](recovery.md), not historical command examples. For what is owed now use [STATE](STATE.md). If a current implementation contradicts an accepted rule, investigate the disagreement rather than inferring a policy change from the code.
