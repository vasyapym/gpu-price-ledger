# ADR 0015 — Source releases in one ledger per market
- **Status:** Accepted (2026-12-28). Supersedes [0014](0014-supplemental-acquisition-deployment-and-common-market-cut.md) and the deployment, connection and membership rules of [0013](0013-us-online-market-and-sparse-coverage.md); the rest of 0013 stands.
## Decision
- Each market in `src/markets.ts` has one database and one evidence root, named by `GPU_LEDGER_US_*` and `GPU_LEDGER_RU_*`. The tick and the sheet need both markets' URLs; single-market commands may fall back to `DATABASE_URL`.
- A store is one `src/sources/KEY/source.ts` listed in `src/sources/registry.ts`. Its other keys are derived, and no code outside `src/sources/` names it. `productPage` reads ordinary US pages and requires every stated copy of a fact to agree.
- Each store is pinned by `release` in `sources.lock.json` and the `source_release` table (migration `0004`), both append-only. A new store or release changes no other pin and needs its own baseline approval.
- Each source publishes on its own. A market is still read at one cut, its latest accepted publication, and expired positions stay gaps.
- `daily tick` visits markets and sources in turn, enrolls releases never enrolled, collects what is due, and syncs the sheet once if anything was published. It never provisions, retries, approves, rejects, replays, clears, enables or disables; collection's own stale-attempt recovery still runs.
- `ops/tick.sh` runs it hourly from clean clones of `main`. Commands that can publish share a host lock (loopback TCP 41853), because the writer lock covers one database.
- Removed: deployments, supplements, the reviewed-config modules and JSON, and `GPU_LEDGER_DEPLOYMENT`, `GPU_LEDGER_OTHER_DATABASE_URL`, `GPU_LEDGER_PRIMARY_DATABASE_URL`, `GPU_LEDGER_RU_SUPPLEMENT_DATABASE_URL`.
## Why, and what was rejected
A pinned ledger could not take a new store. Each addition cost a database, an evidence root, pins and connection variables, and someone had to run it by hand every day. Scheduling that shape would automate the runs and keep the cost. Option A of the round's decision fits only if one or two more stores are ever added.
## Consequences
- v1 ledgers become a read-only archive. v1 days are not in v2, and v2 days are not in v1. Current code refuses a v1 database; until cutover, live v1 runs come only from tag `ledger-v1`.
- The owner cuts over into two new empty databases ([operations](../operations.md)). On 2026-12-28 that has not run, and three of at least four planned new stores are admitted. [STATE](../STATE.md) is current.
## Reopen
Reopen if only one or two more stores will ever be added; if one unbroken price history is required (keep this design and add a reviewed v1 import); if no host can stay up in the daily window (run the same tick on an always-on host); or if membership, activation or the common market cut changes.
